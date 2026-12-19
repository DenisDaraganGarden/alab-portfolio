# Релиз формы email-only — 19.12.2026

## Состав и подтверждения

Frontend: attemptId сохраняется при повторе и перезагрузке, ошибки защиты
показываются без очистки полей. Backend: транзакционные лимиты YDB, дедупликация,
безопасный отказ при неопределённом SMTP, Telegram отключён в runtime.
Прежняя диагностика Telegram сохранена в пакете, но runtime её не вызывает.
Дизайн, юридические документы, код Метрики, портфолио и анимации не менялись.

По подтверждению оператора: облачная функция обновлена; YDB Serverless настроена;
сервисный аккаунт подключён; SMTP — HTTP 200 и письмо получено; тот же attemptId
не создал дубль; записи form_guard подтверждены. Эти проверки повторно не запускались.

## Production-параметры

```dotenv
VITE_FORM_ENDPOINT=https://functions.yandexcloud.net/d4eku6iem1f7h2to8cpv
VITE_FORM_DELIVERY_ENABLED=true
VITE_YANDEX_METRIKA_ENABLED=true
```

Параметры заданы в `.github/workflows/deploy.yml`, `.env.example` и игнорируемом
локальном `.env.local`. Существующие согласие на аналитику, счётчик и цели сохранены.
Backend-секреты остаются только в окружении облачной функции.
Настройка backend: [YDB-SETUP.md](../cloud/form-handler/YDB-SETUP.md).

## Проверки релиза

- Node.js 22.23.3: `node --test test/contact-form.test.js cloud/form-handler/test/handler.test.js cloud/form-handler/test/protection.test.js` — 128/128 PASS, пропусков нет.
- `npm run build` — PASS, включая штатный prebuild; 44 модуля, изображения не изменены.
- `git diff --check` — PASS.
- Доступность функции/CORS из текущей среды не подтверждены: сетевые запросы OPTIONS/GET не получили HTTP-ответа (DNS/таймаут). Это не HTTP-ошибка функции; статус CORS остаётся открытым.
- Новые реальные заявки и письма при подготовке релиза не отправлялись.

Перед публикацией с доступной сети проверить OPTIONS с Origin `https://alabspace.com`,
Access-Control-Request-Method `POST` и Access-Control-Request-Headers `content-type`:
ожидаются 204, точный Access-Control-Allow-Origin, разрешённые POST/OPTIONS и Content-Type.
GET с тем же Origin должен вернуть 405 с CORS; посторонний Origin — 403 без Allow-Origin.
Эти запросы не запускают SMTP.

## Публикация после согласования email-only

1. Проверить состав коммита: только frontend формы, backend, тесты, workflow и инструкции.
   Не включать artifacts, dist, node_modules, .env.local, ZIP, тестовые события и секреты.
2. После явного согласования проверить актуальность origin/main, перенести релиз в main
   обычным fast-forward, выполнить обычный `git push origin main` без force.
3. Проверить GitHub Actions → Deploy to GitHub Pages: build и deploy должны завершиться
   success для релизного SHA. До этого релиз не считается опубликованным.
4. На опубликованном сайте вручную отправить три явно синтетические заявки с разными
   attemptId: email-only контакт, phone-only контакт, email+phone с messenger/industry.
   Заполнить только тестовые данные, каждое письмо пометить «СИНТЕТИЧЕСКАЯ ПРОВЕРКА».
   Проверить accepted:true, очистку формы и ровно три письма. Telegram не должен вызываться.
5. При действующем согласии на аналитику проверить вызовы и достижение `form_success`
   в существующем счётчике. Без согласия событие не ожидается.

Если проверка не проходит, остановить дальнейшие отправки и проверить письмо/статус
attemptId; не менять ID автоматически. Откат frontend: вернуть
VITE_FORM_DELIVERY_ENABLED=false в workflow и пересобрать обычным push.
Настройки Метрики, записи YDB и секреты при таком откате не менять.

## Неподтверждённые проверки

**Нагрузочная проверка лимитов на реальной YDB и фактическое удаление записей
по TTL ещё не подтверждены.** Локальные тесты используют модель транзакций и
двойник SDK, поэтому не заменяют эти проверки. Нагрузочный тест production не проводился.
SMTP не обеспечивает exactly-once; неопределённая доставка проверяется вручную.

Push, GitHub Actions и три синтетические заявки ожидают согласования и публикации.
