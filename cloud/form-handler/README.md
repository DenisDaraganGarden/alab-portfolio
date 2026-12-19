# A.LAB form handler — email-only

Node.js 22 (`>=22 <23`), entry point `index.handler`, обычная HTTP-интеграция
Yandex Cloud Functions. Telegram отключён в runtime даже при старых переменных.

Порядок настройки YDB, IAM, TTL и окружения: [YDB-SETUP.md](YDB-SETUP.md).
Состояние релиза: [form-ydb-delivery.md](../../docs/form-ydb-delivery.md).
Перечень переменных: [.env.example](.env.example). SMTP — порт 465, implicit TLS.
Секреты передаются только в окружении функции, никогда в VITE_* или Git.

YDB хранит технические статусы, HMAC и историю допуска; поля заявки находятся
только в письме. Допуск и лимиты транзакционные. Повтор принятого attemptId
возвращает 200 без нового SMTP; неопределённый результат требует ручной проверки.
После ошибки SMTP автоматической повторной отправки нет. Это не exactly-once.

Локальная проверка (внешние сервисы заменены тестовыми зависимостями):

```powershell
npm ci
npm test
```

Из корня сайта: `node --test test/contact-form.test.js`, затем `npm run build`.
Для упаковки с зависимостями: `npm ci --omit=dev --ignore-scripts` в этом каталоге,
затем из корня сайта `python cloud/form-handler/package-zip.py <output.zip>`.
Архив содержит только runtime-файлы и зависимости; схема применяется отдельно.
Не загружать локальные .env, тестовые события, журналы или секреты.
