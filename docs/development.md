# Разработка: стенд, поддельные сервисы, тесты

Коротко — `AGENTS.md`. Здесь то, что нужно не каждый раз. Стек и версии — `SPEC.md` §12.0.

## Стенд

`pnpm dev:server` (`apps/server/scripts/dev-stack.mjs`) поднимает PostgreSQL 18 в контейнере `contentops-dev-pg`,
применяет миграции, заводит модели из `packages/db/bootstrap.example.json` и выдуманный каталог с неделей плана,
запускает сервер на `127.0.0.1:3000`. `pnpm dev` (Vite, `:5173`) отдаёт `/api` этому серверу. Почти на всё отвечает
сервер, поэтому без него экраны пусты; заглушка `packages/mock-api` отвечает только на пути, которых нет в
`apps/web/src/data/server-routes.ts`, а `?as=` и `?demo=` меняют только её. В сборке продукта заглушки нет.

Входы: владелец (логин и пароль печатает стенд) и контент-менеджер (логин — `apps/server/scripts/dev-stack.mjs`, шаг
с неделей плана) с тем же паролем. С FFmpeg на `PATH` каталог
получает сгенерированные кадры и работают медиаворкеры.

| Переменная для `pnpm dev:server` | Что даёт |
|---|---|
| `DEV_FAKE_SOURCE=1` | поддельный Dropbox со сгенерированными файлами, скан включён: «Приехало» наполняется само |
| `DEV_FAKE_HUB=1` | поддельный Hub с постами по плану разработки: «Сверить», «Подготовить», «Отправить» (`DEV_HUB_PORT` — свой порт) |
| `DEV_FAKE_AI=1` | поддельные OpenAI и Anthropic, согласие, бюджет и маршруты PPV, CUS, FYP: PPV и FYP — «черновик · ИИ», CUS — отказ (`DEV_AI_PORT` — свой порт) |
| `DEV_MEDIA=0` | без медиаворкеров, даже если FFmpeg есть |
| `DEV_PG_CONTAINER`, `DEV_PG_PORT`, `PORT` | свой стенд рядом с чужим; Vite к нему — `SERVER_PORT=<PORT> pnpm dev` (Vite на другом порту — серверу ещё `DEV_PUBLIC_URL`) |
| `DEV_STORAGE` | своя папка файлов вместо общей временной `contentops-dev` |

Остальное окружение сервера — `apps/server/src/config.ts`, `.env.example`.

## Своя база на задачу

`DEV_PG_CONTAINER=contentops-<тема>-pg DEV_PG_PORT=<порт> PORT=<порт> pnpm dev:server`. Закончил — удали вместе с
томом: `docker rm -fv contentops-<тема>-pg`. Для своего `docker run postgres:18.6` (например, под восстановленный
дамп) добавь `--tmpfs /var/lib/postgresql -e PGDATA=/var/lib/pgdata`: иначе база ляжет в безымянный том и останется
висеть на гигабайты.

## Тесты

- Тесты с базой поднимают PostgreSQL сами (Testcontainers), нужен только запущенный Docker.
- Медиатесты `@contentops/media` требуют закреплённых FFmpeg и libvips с HEIC, поэтому идут в образе продукта
  (в CI — задание `media`):
  `docker build --platform linux/amd64 --target media-test -t co-media . && docker run --rm co-media`.
- Сквозные сценарии — `apps/e2e` (Playwright): базу, воркеры и сборку интерфейса поднимают сами, все интеграции
  выключены. Локально — один сценарий, нужны Docker и FFmpeg:
  `pnpm --filter @contentops/web build && pnpm --filter @contentops/e2e e2e src/specs/<имя>.spec.ts`.
  В CI идут на `main`, а не на PR; на своей ветке — `gh workflow run check.yml --ref <ветка>`.
- Отзывчивость экранов — `pnpm perf:stack`, затем `pnpm perf`; пороги — `SPEC.md` §12.0.

## Миграция

Новый файл `packages/db/migrations/NNNN_<о чём>.sql` со следующим номером, затем
`pnpm --filter @contentops/db generate` (нужен Docker): перепишет `schema.sql` и зеркало Drizzle, руками их не правят,
тест сверяет. `BEGIN`/`COMMIT` в файле не писать: транзакцию держит раннер. Списки значений — `packages/db/src/values.ts`.
Миграции идут от роли `contentops_migrate`, приложение — от `contentops_app`: права на новую таблицу оно получает само,
у неизменяемой таблицы её миграция отзывает `UPDATE` и `DELETE`.

## Маршрут API

Строка в таблице `packages/contracts/src/api/routes` — единственный источник: из неё сервер, клиент интерфейса, CLI и
OpenAPI. Новому пути — ещё строка в `apps/web/src/data/server-routes.ts`, иначе в разработке ответит заглушка. Файл
описания в репо обновляет `pnpm --filter @contentops/server openapi`. Действия вида `{id}:verb` Fastify 5 сам не
разбирает; `apps/server/src/routes.ts` переписывает их в `:id(^[^:/]+)::verb`.

## Общее с Hub и живые проверки

- `vendor/hub-look` — форматы дат и слова Hub. Руками не правится: из чистого коммита hub
  `node scripts/vendor-look.mjs <путь к contentops>/vendor/hub-look`.
- Клиенты дисков — `packages/sources`, только чтение. Живая проверка Я.Диска —
  `node packages/sources/scripts/live-smoke.ts` (токен из Keychain `ydisk-audit`), чтение Hub —
  `node packages/hub/scripts/live-smoke.ts` (`HUB_AGENT_KEY` из `~/.config/agency/secrets.env`); обе печатают только счёт.
- Образцы настроек — сами конфиги: Vite и Tailwind 4 — `apps/web/vite.config.ts`, Drizzle — `packages/db/drizzle.config.ts`.
