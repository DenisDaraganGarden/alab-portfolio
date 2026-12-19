import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
    buildContactPayload,
    createContactSubmissionController,
    FORM_ENDPOINT,
    SUBMISSION_STATUS
} from '../js/utils/contact-form.js';
import { sanitizeAnalyticsUrl } from '../js/utils/analytics.js';
import {
    hasAnalyticsConsent,
    isYandexMetricaEnabled,
    sanitizeMetricaUrl
} from '../js/utils/cookie-consent.js';
import {
    classifyLinkGoal,
    createMetricaGoalTracker,
    METRICA_GOALS,
    trackMetricaGoal
} from '../js/utils/metrica-goals.js';

const payload = Object.freeze({
    name: 'Иван',
    email: 'person@example.test',
    phone: '',
    messenger: '@person',
    industry: 'Дизайн',
    message: 'Тест',
    consent: true,
    consentRevision: '12.10.2026',
    formName: 'contact'
});

const response = (body, ok = true) => ({ ok, json: async () => body });

test('network retry and recreated controller reuse technical ID; no fields persisted', async () => {
    const records = new Map();
    globalThis.sessionStorage = { getItem: (key) => records.get(key), setItem: (key, value) => records.set(key, value), removeItem: (key) => records.delete(key) };
    const requests = [];
    const fetchImpl = async (_, options) => { requests.push(JSON.parse(options.body)); throw new Error('network'); };
    const first = createContactSubmissionController({ endpoint: 'https://function.example.test', fetchImpl });
    await first.submit(payload);
    await first.submit(payload);
    await createContactSubmissionController({ endpoint: 'https://function.example.test', fetchImpl }).submit(payload);
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map((request) => request.attemptId)).size, 1);
    assert.doesNotMatch(JSON.stringify([...records]), /person@example|Иван|message|phone/);
    delete globalThis.sessionStorage;
});

test('uncertain response is non-retryable, retained ID still permits safe status replay', async () => {
    const ids = [];
    const controller = createContactSubmissionController({ endpoint: 'https://function.example.test', fetchImpl: async (_, options) => {
        ids.push(JSON.parse(options.body).attemptId);
        return response({ code: 'DELIVERY_UNCERTAIN', retryable: false }, false);
    } });
    const result = await controller.submit(payload);
    assert.equal(result.retryable, false);
    assert.equal(ids.length, 1);
    await controller.submit(payload);
    assert.equal(ids[0], ids[1]);
});

test('429/YDB failure keep payload and attempt ID, confirmed success clears ID', async () => {
    const before = JSON.stringify(payload); const requests = []; let count = 0;
    const controller = createContactSubmissionController({ endpoint: 'https://function.example.test', fetchImpl: async (_, options) => {
        requests.push(JSON.parse(options.body)); count++;
        return count < 3 ? response({ code: count === 1 ? 'RATE_LIMITED' : 'PROTECTION_UNAVAILABLE', retryable: true }, false)
            : response({ ok: true, accepted: true });
    } });
    await controller.submit(payload); await controller.submit(payload); await controller.submit(payload); await controller.submit(payload);
    assert.equal(requests[0].attemptId, requests[2].attemptId);
    assert.notEqual(requests[2].attemptId, requests[3].attemptId);
    assert.equal(JSON.stringify(payload), before);
});

const createStorage = (initial = {}) => {
    const values = new Map(Object.entries(initial));
    return {
        get length() { return values.size; },
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: (key) => values.delete(key),
        key: (index) => [...values.keys()][index] ?? null
    };
};

test('production-предохранители по умолчанию отключают отправку и Метрику', () => {
    assert.equal(FORM_ENDPOINT, '');
    assert.equal(isYandexMetricaEnabled(), false);
});

test('cookie consent принимает только актуальный положительный выбор', () => {
    const storage = createStorage({
        alab_cookie_consent: JSON.stringify({ status: 'accepted', selectedAt: new Date().toISOString() })
    });
    globalThis.window = { localStorage: storage };
    assert.equal(hasAnalyticsConsent(), true);

    storage.setItem('alab_cookie_consent', JSON.stringify({ status: 'rejected', selectedAt: new Date().toISOString() }));
    assert.equal(hasAnalyticsConsent(), false);

    storage.setItem('alab_cookie_consent', JSON.stringify({
        status: 'accepted',
        selectedAt: new Date(Date.now() - (366 * 24 * 60 * 60 * 1000)).toISOString()
    }));
    assert.equal(hasAnalyticsConsent(), false);
    assert.equal(storage.getItem('alab_cookie_consent'), null);
    delete globalThis.window;
});

test('форма и cookie-баннер содержат согласованные элементы без автосогласия', async () => {
    const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const cookieModule = await readFile(new URL('../js/utils/cookie-consent.js', import.meta.url), 'utf8');
    const allHtml = await Promise.all([
        '../index.html',
        '../consent/index.html',
        '../cookie-consent/index.html',
        '../privacy-policy/index.html'
    ].map((path) => readFile(new URL(path, import.meta.url), 'utf8')));
    const warningText = 'Не указывайте сведения о здоровье, религиозных и политических взглядах, национальной принадлежности и другие специальные категории персональных данных';
    assert.match(indexHtml, /id="personal-data-consent"[^>]*required/);
    assert.doesNotMatch(indexHtml, /id="personal-data-consent"[^>]*checked/);
    assert.match(indexHtml, /<button type="submit" class="submit-btn" disabled>/);
    assert.match(indexHtml, /мессенджер, сфера деятельности, текст обращения, IP-адрес/);
    assert.match(indexHtml, /href="\/consent\/"[^>]*target="_blank"/);
    assert.match(indexHtml, /href="\/privacy-policy\/"[^>]*target="_blank"/);
    assert.equal(indexHtml.match(/aria-describedby="sensitive-data-warning"/g)?.length, 2);
    assert.equal(indexHtml.match(/id="sensitive-data-warning"/g)?.length, 1);
    assert.equal(indexHtml.split(warningText).length - 1, 1);
    assert.match(indexHtml, /<form id="contact-form" class="[^"]*ym-hide-content[^"]*">/);
    assert.equal(indexHtml.match(/<(?:input|textarea)[^>]*ym-disable-keys[^>]*>/g)?.length, 7);
    assert.doesNotMatch(indexHtml, /ym-record-keys/);
    assert.match(cookieModule, /data-consent-choice="accepted">Принять</);
    assert.match(cookieModule, /data-consent-choice="rejected">Отклонить</);
    assert.match(cookieModule, /href="\/cookie-consent\/"[^>]*target="_blank"/);
    assert.equal(cookieModule.match(/https:\/\/mc\.yandex\.ru\/metrika\/tag\.js/g)?.length, 1);
    allHtml.forEach((html) => assert.doesNotMatch(html, /mc\.yandex\.ru\/metrika\/tag\.js/));
});

test('payload формы включает подтверждённые поля и актуальную редакцию согласия', () => {
    const formData = new FormData();
    formData.set('name', ' Иван ');
    formData.set('email', 'person@example.test');
    formData.set('phone', '');
    formData.set('messenger', ' @person ');
    formData.set('industry', ' Дизайн ');
    formData.set('message', ' Тестовая заявка ');
    formData.set('personalDataConsent', 'on');

    assert.deepEqual(buildContactPayload(formData), {
        name: 'Иван',
        email: 'person@example.test',
        phone: '',
        messenger: '@person',
        industry: 'Дизайн',
        message: 'Тестовая заявка',
        consent: true,
        consentRevision: '12.10.2026',
        formName: 'contact'
    });
});

for (const telegramNotified of [true, false]) {
    test(`accepted:true + telegramNotified:${telegramNotified} считается success`, async () => {
        const controller = createContactSubmissionController({
            endpoint: 'https://function.example.test',
            fetchImpl: async () => response({ ok: true, accepted: true, telegramNotified })
        });
        const result = await controller.submit(payload);
        assert.equal(result.status, SUBMISSION_STATUS.SUCCESS);
        assert.equal(result.accepted, true);
        assert.equal(result.telegramNotified, telegramNotified);
    });
}

test('DELIVERY_FAILED сохраняет retryable failure', async () => {
    const controller = createContactSubmissionController({
        endpoint: 'https://function.example.test',
        fetchImpl: async () => response({
            ok: false,
            accepted: false,
            code: 'DELIVERY_FAILED',
            retryable: true
        }, false)
    });
    const result = await controller.submit(payload);
    assert.deepEqual(result, { status: 'failure', code: 'DELIVERY_FAILED', retryable: true });
});

test('network failure возвращает безопасный retryable failure', async () => {
    const controller = createContactSubmissionController({
        endpoint: 'https://function.example.test',
        fetchImpl: async () => { throw new Error('private network details'); }
    });
    const result = await controller.submit(payload);
    assert.equal(result.code, 'NETWORK_ERROR');
    assert.equal(result.retryable, true);
});

test('malformed response не считается success', async () => {
    const controller = createContactSubmissionController({
        endpoint: 'https://function.example.test',
        fetchImpl: async () => response({ ok: true, accepted: 'yes' })
    });
    const result = await controller.submit(payload);
    assert.equal(result.code, 'MALFORMED_RESPONSE');
});

test('double submit выполняет один fetch', async () => {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const controller = createContactSubmissionController({
        endpoint: 'https://function.example.test',
        fetchImpl: async () => {
            calls += 1;
            await gate;
            return response({ ok: true, accepted: true, telegramNotified: true });
        }
    });
    const first = controller.submit(payload);
    const second = controller.submit(payload);
    assert.equal(calls, 1);
    release();
    assert.deepEqual(await second, await first);
    assert.equal(calls, 1);
});

test('endpoint missing не вызывает fetch и не имитирует success', async () => {
    let calls = 0;
    const controller = createContactSubmissionController({
        endpoint: '',
        fetchImpl: async () => { calls += 1; }
    });
    const result = await controller.submit(payload);
    assert.equal(result.code, 'ENDPOINT_MISSING');
    assert.equal(result.status, SUBMISSION_STATUS.FAILURE);
    assert.equal(calls, 0);
});

test('click goals классифицируются без двойного external события', () => {
    const base = 'https://alabspace.com/';
    assert.deepEqual(Object.values(METRICA_GOALS), [
        'form_success',
        'telegram_click',
        'external_click'
    ]);
    assert.equal(classifyLinkGoal('https://t.me/ALEXANDRALARI', base), METRICA_GOALS.TELEGRAM_CLICK);
    assert.equal(classifyLinkGoal('tel:+70000000000', base), null);
    assert.equal(classifyLinkGoal('mailto:test@example.test', base), null);
    assert.equal(classifyLinkGoal('https://example.test/', base), METRICA_GOALS.EXTERNAL_CLICK);
    assert.equal(classifyLinkGoal('/privacy-policy/', base), null);
});

test('цель отправляется официальным reachGoal без параметров и PII', () => {
    const calls = [];
    const track = createMetricaGoalTracker({
        canTrack: () => true,
        send: (...args) => calls.push(args)
    });

    assert.equal(track(METRICA_GOALS.EXTERNAL_CLICK), true);
    assert.deepEqual(calls, [[108408263, 'reachGoal', 'external_click']]);
    assert.equal(track('unknown_goal'), false);
    assert.equal(calls.length, 1);
});

test('цели не ставятся без активной Метрики и согласия', () => {
    const calls = [];
    const track = createMetricaGoalTracker({
        canTrack: () => false,
        send: (...args) => calls.push(args)
    });

    assert.equal(track(METRICA_GOALS.TELEGRAM_CLICK), false);
    assert.deepEqual(calls, []);
});

test('ошибка ym подавляется защищённой обёрткой', () => {
    const track = createMetricaGoalTracker({
        canTrack: () => true,
        send: () => { throw new Error('blocked by extension'); }
    });
    assert.equal(track(METRICA_GOALS.TELEGRAM_CLICK), false);
});

test('URL Метрики не содержит query, hash или PII из них', () => {
    assert.equal(
        sanitizeMetricaUrl(
            'https://alabspace.com/?email=person%40example.test&utm_source=mail#contacts',
            'https://alabspace.com/'
        ),
        'https://alabspace.com/'
    );
    assert.equal(
        sanitizeMetricaUrl('/privacy-policy/?phone=79990000000', 'https://alabspace.com/'),
        'https://alabspace.com/privacy-policy/'
    );
});

test('first-party аналитика также удаляет query и hash из URL', () => {
    assert.equal(
        sanitizeAnalyticsUrl(
            'https://alabspace.com/?email=person%40example.test&utm_campaign=private#contacts',
            'https://alabspace.com/'
        ),
        'https://alabspace.com/'
    );
});

test('goal code безопасен, если Метрика не загружена', () => {
    globalThis.window = {};
    assert.equal(trackMetricaGoal(METRICA_GOALS.FORM_SUCCESS), false);
    delete globalThis.window;
});
