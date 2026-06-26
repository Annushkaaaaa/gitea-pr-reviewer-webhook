# gitea-pr-reviewer-webhook

Node.js webhook для автоматического review PR.

## Что проверяет

Сервис реагирует на PR в `develop` ветку. Он строит checkpoint по последнему актуальному набору аппрувов: все старые изменения до этого checkpoint считаются уже проверенными, а новые коммиты после него анализируются заново.

Файлы считаются так:

- `.cs` - код.
- `.csproj` - файл версий пакетов.
- Остальное - no-code.
- Config-like no-code: `.json`, `.yml`, `.yaml`, `.config`, `.xml`, `.props`, `.targets`, `.env`, `Dockerfile`, а также файлы, где в имени есть `config`, кроме `.cs`.

## Сценарии

| Сценарий | Действие webhook |
| --- | --- |
| В PR еще нет нужного количества аппрувов, но изменен config/no-code файл | `COMMENT`: `Найдены изменения файлов конфигурации или других no-code файлов. Проверьте, ожидаемые ли это изменения` |
| После актуальных аппрувов изменен config/no-code файл | `COMMENT`: `Найдены изменения файлов конфигурации или других no-code файлов. Проверьте, ожидаемые ли это изменения` |
| В `.csproj` появилась feature-версия пакета | `REQUEST_CHANGES`: `В проекте найдены feature-версии пакетов` |
| После актуальных аппрувов `.csproj` изменился с feature-версии на `develop` или стабильную версию, например `1.2.0` | `APPROVED`: `Версии пакетов изменены на стабильные` |
| После актуальных аппрувов изменился `.cs` файл | `REQUEST_CHANGES`: `Найдены изменения в коде. Требуется повторная проверка` |
| После `REQUEST_CHANGES` набралось нужное количество новых аппрувов и новых блокирующих изменений нет | `APPROVED`: `Блокирующих изменений не найдено` |

Мини-схемы:

```text
Коммит config/no-code
Webhook: COMMENT
```

```text
APPROVED
Коммит config/no-code
Webhook: COMMENT
```

```text
APPROVED
Коммит Project.csproj: 1.2.0 -> 1.2.0-feature
Webhook: REQUEST_CHANGES
```

```text
APPROVED
Коммит Project.csproj: 1.2.0-feature -> 1.2.0
Webhook: APPROVED
```

```text
APPROVED
Коммит Program.cs
Webhook: REQUEST_CHANGES
```

```text
Коммит Program.cs
Webhook: REQUEST_CHANGES
Человек ставит APPROVED
Webhook: APPROVED
```

```text
Коммит
Webhook: REQUEST_CHANGES
Человек ставит APPROVED
Webhook начинает смотреть только изменения после нового APPROVED checkpoint
```

## Переменные окружения

- `GITEA_BASE_URL` - адрес Gitea без `/api/v1`.
- `GITEA_TOKEN` - token пользователя/бота с правами читать PR/reviews/branch protection и писать review/comments.
- `GITEA_WEBHOOK_SECRET` - secret из настроек webhook. Если пустой, подпись не проверяется.
- `TARGET_BRANCH` - целевая ветка, по умолчанию `develop`.
- `FALLBACK_REQUIRED_APPROVALS` - запасное число аппрувов, если branch protection не удалось прочитать.

Тексты комментариев можно переопределить через:

- `NON_CODE_COMMENT`
- `FEATURE_PACKAGE_COMMENT`
- `REQUEST_CHANGES_MESSAGE`
- `CODE_CHANGED_AFTER_APPROVAL_MESSAGE`
- `PACKAGE_FIX_APPROVAL_MESSAGE`
- `AUTO_APPROVAL_MESSAGE`

## Какие события включить в Gitea

В настройках репозитория нужно добавить webhook и включить Pull Request events.

Минимально включить:

- `Запрос на слияние`
- `Синхронизация запроса на слияние`

Сервис принимает Gitea events:

- `pull_request`
- `pull_request_sync`
- `pull_request_review_approved`
- `pull_request_approved`

Comment/rejected events специально не обрабатываются, чтобы webhook не реагировал на собственные комментарии и не создавал циклы.
