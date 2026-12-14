# ContentOps

Учёт и оборот контента агентства: каталог, забор с Я.Диска, план, размещения и сверка с
Agency Hub (`README.md`, `PRD.md`).

- **Язык документов — русский, без жаргона.** Происхождение (не lineage), забор
  с диска (не ингест), дубли (не дедуп), обкатка (не staging), превью (не прокси).
  Английский — только для кода, команд, названий продуктов (Docker, Tailscale,
  Agency Hub) и ID (`PPV-073`). Имена файлов — по смыслу (`naming.md`), а не по
  фазе процесса («бриф», «синтез», «обзор»).
- **Состав репо фиксирован:** `README.md`, `AGENTS.md` (общие инструкции для агентов), `PRD.md` (зачем), `SPEC.md` (как
  устроено; §13 — открытые вопросы), `PLAN.md` (этапы 1–10), справочники
  `docs/reference/{naming,legacy-and-import,infrastructure,compression,schema,hub-media-discovery}.md`
  (у последнего папка улик `hub-media-discovery/`; `annotation.md` появится на этапе 8а),
  итоги слепого просмотра `docs/blind-2026-09-06.json.gz`, `tools/`, `design/DESIGN.md`
  (образец интерфейса 1б, принят 28.09.2026; прототип перенесён в корень в 1а, исходный
  образец — тег `design-1b`) и код продукта в корне: `apps/`, `packages/`, `vendor/` (копия вида хаба), `ops/`, `Dockerfile` с `.dockerignore`, `docker-compose.yml`,
  `.env.example`, `.github/` (CI), файлы pnpm workspace (решение владельца 30.09.2026).
  Новых каталогов под процесс (`plans/`, `evidence/`, `decisions/`, брифы, обзоры) не
  заводить; черновики и пробы — в scratchpad, не в репо.
- Норма — PRD/SPEC/PLAN и разделы справок, на которые они прямо ссылаются как на
  правило (naming §1–9 и §11 — приложение SPEC; `schema.md` — задание на миграции,
  при расхождении побеждает SPEC); `design/DESIGN.md` — принятый образец интерфейса;
  остальное в `docs/reference/` — датированные факты, замеры и обоснования.
- Продукт делается целиком, продуктовых волн нет (PRD §1, PLAN). С 1а продукт работает
  в ВМ Hyper-V `contentops` на winpc (вход `ssh contentops-vm`, доступы —
  `~/code/8-docs/server-inventory.md`): до этапа 3 — тестовые прогоны, с этапа 3 — живой
  экземпляр с настоящей базой; затем переезд на сервер (PLAN 9б–10). ИИ и автоматизация
  агентами — этап 8, после загрузки партии библиотеки; обкатка и полная приёмка — 8г,
  остаток библиотеки — 9а, отката на winpc нет (решения 12–13.09.2026); до ИИ работают
  импорт, ручные поля и общий API.
- Хостинг решён: всё локально, внешнее — только бэкап
  (`docs/reference/infrastructure.md` §1). Провайдеров не предлагать.
- **Код:** pnpm workspace в корне (`apps/`, `packages/`; `pnpm install
  --frozen-lockfile`); тестам с базой нужен запущенный Docker (Testcontainers). На winpc разработка — только в WSL
  (потолок 2 GB: T3 и лёгкие агенты); сборки и тесты — на Mac и в CI. Локально — только
  тайпчек, линт и тесты затронутого пакета (`pnpm --filter <пакет> typecheck`, `… test`,
  `pnpm biome check <пути>`). CI — GitHub Actions на GitHub-hosted `ubuntu-24.04` с
  первого PR 1а: `pnpm check` (тайпчек, Biome, тесты, Testcontainers). Медиатестам
  `@contentops/media` нужны закреплённые FFmpeg и libvips с HEIC, поэтому они идут в
  образе продукта (цель `media-test` в `Dockerfile`, в CI — джоб `media`); локально —
  `docker build --platform linux/amd64 --target media-test -t co-media . && docker run --rm co-media`.
  Сквозные сценарии в браузере — `apps/e2e` (Playwright, в CI — джоб `e2e`): стек с базой,
  воркерами и сборкой интерфейса поднимают сами, все интеграции выключены. Локально — по
  одному сценарию (нужны Docker и FFmpeg): `pnpm --filter @contentops/web build &&
  pnpm --filter @contentops/e2e e2e src/specs/<имя>.spec.ts`.
  Тесты, названные в PLAN, SPEC и схеме §9.4, — норма и пишутся вместе со своим этапом. Auto-merge
  выключен: код — в своём worktree, одна задача — один готовый PR, сливай сам после
  зелёного CI (`gh pr merge --squash`). В описании PR — какие пункты «Готово, когда»
  PLAN закрыты. Подэтап закрывает агент, когда закрыты все его пункты, — отчётом со
  скриншотами; владелец смотрит, когда хочет (решение владельца 30.10.2026). Правки только
  документов — сразу в `main`.
- **Как увидеть:** `pnpm dev` → `localhost:5173/lora/library`, роль —
  `?as=km|owner|reader`. В разработке на запросы отвечает заглушка `packages/mock-api`,
  кроме путей из `apps/web/src/data/server-routes.ts` — они идут на сервер (`/api` →
  `127.0.0.1:$SERVER_PORT`, по умолчанию 3000); в сборке продукта заглушки нет. Сервер с
  базой — `pnpm dev:server` (PostgreSQL 18 в Docker `contentops-dev-pg`, миграции,
  bootstrap из `packages/db/bootstrap.example.json`, сервер на :3000), вход `dmitriy` /
  `contentops-dev`, КМ с неделей плана — `diana` с тем же паролем; окружение — `apps/server/src/config.ts`. «Приехало» с источником —
  `DEV_FAKE_SOURCE=1 pnpm dev:server`: поддельный Dropbox Лоры со сгенерированными FFmpeg
  кадрами, скан включён, роль `worker` рядом (`DEV_PG_CONTAINER`/`DEV_PG_PORT`/`PORT` —
  свой стенд рядом с чужим). «Сверить» и состояния Hub в плане — `DEV_FAKE_HUB=1 pnpm
  dev:server`: поддельный Hub с выдуманными постами по плану разработки, получение и
  автосверка включены (`DEV_HUB_PORT` — свой порт). Разметка ИИ в карточке — `DEV_FAKE_AI=1
  pnpm dev:server`: поддельные OpenAI и Anthropic, согласие, бюджет и маршруты PPV/CUS/FYP
  заданы, объекты с кадрами размечаются сами (PPV и FYP — «черновик · ИИ», CUS — отказ;
  `DEV_AI_PORT` — свой порт). Забыт пароль в ВМ —
  `contentops-db reset-password <login>` (пароль из `CONTENTOPS_NEW_PASSWORD` или stdin).
  После правки таблицы маршрутов —
  `pnpm --filter @contentops/server openapi` (файл описания в репо; CI его с таблицей не
  сверяет: сервер отдаёт описание прямо из таблицы).
  Клиенты Я.Диска и Dropbox — `packages/sources` (только чтение); живая проверка Я.Диска —
  `node packages/sources/scripts/live-smoke.ts` (токен из Keychain `ydisk-audit`, печатает только счёт).
- **Ключ хаба агента** (SPEC §11.1, `ops/README.md` «Ключ хаба агента»): Bearer `agency_hub_agent_…`
  проверяется в хабе по sha256 (`HUB_INTROSPECT_KEY` — свой ключ с `introspect:agent_keys`; пусто —
  не принимается) и действует как агент ContentOps со связью `principals.hub_agent_code`
  (`ops.js hub-agent "<имя>" --code <код>`, снять — `--off`); кода без связи нет — 403. Код —
  `apps/server/src/auth/hub-agent-keys.ts`, права — `apps/server/src/hub-agent-keys.test.ts`.
- **База задачи** — своя: `DEV_PG_CONTAINER=contentops-<тема>-pg DEV_PG_PORT=<порт>
  PORT=<порт> pnpm dev:server` или свой `docker run postgres:18.6` (например, под
  восстановленный бэкап) с `--tmpfs /var/lib/postgresql -e PGDATA=/var/lib/pgdata` — тогда
  база лежит в самом контейнере, а не в безымянном томе образа. Задача закончена — база
  удаляется вместе с томом: `docker rm -fv <контейнер>`; без `-v` том базы, созданной до
  05.11.2026 или своим `docker run` без этих флагов, остаётся висеть — сотни МБ, с бэкапом
  гигабайты. Чужие базы не трогать.
- **Where this project stands in the system.** The home of the content: files and copies,
  production (intake, library, the work on an order's files) and the content plan. Never a
  second copy of what lives elsewhere: people and sign-in, sales, custom orders as a fan's
  purchase and matters live in Agency Hub, accounting in the ledger; here only links to them.
  Sign-in: ContentOps' own form (since 15.11.2026, C4) — its server asks Hub by login and password
  (`sso/password`, key `signin:contentops`), else its own accounts; the owner enters from Hub by the
  one-time code; a content manager's invitation lands on `/join#…` here (`ops/README.md` «Вход через
  хаб»). The one map: `~/code/SYSTEM.md` on the owner's machine.
- **Вид** — образец 1б (`design/DESIGN.md`, `packages/ui/src/globals.css`). Из `vendor/hub-look` берём
  формат дат (обновление из чистого коммита хаба — `node scripts/vendor-look.mjs`).
- **Продукт КМ** — меню «Приехало · Библиотека · План · Журнал» (с 14.12.2026), у роли «Только кастомы» —
  «Съёмка · Ждут вас». «Сегодня», «Ждут вас», «Публикации», «Статистика» и «Съёмка» — вне меню, по адресу
  (`design/DESIGN.md` §2.4а); заказы Hub — в Библиотеке, Кастомы › Заказы. Люди и роли входа («Контент-менеджер»,
  «Только кастомы») приходят из реестра Hub в ответе входа; учётка КМ в Hub открывает только ContentOps. «Съёмка»
  (вкладки «Кастомы» и «ТЗ») читает заказы и пишет шаги КАК ВОШЕДШИЙ ЧЕЛОВЕК — через дверь человека Hub
  (`/api/v1/person/custom-orders/*`, ключ входа и грант из сессии, `packages/hub/src/person-door.ts`); кто ведёт
  шаг, решает Hub. «Публикации» (`/<модель>/publications`) читают посты, расписания и настройки страниц так же,
  через дверь человека, и спрашивают Hub о МОДЕЛИ (`modelSlug` — обратное `HUB_MODEL_MAP`), не через
  `accounts.hub_page_ref`; «Статистика» (`/<модель>/stats`) берёт страницы Fansly модели оттуда же и читает
  `person/stats/*`. Своя учётка без гранта видит последнее фоновое чтение (ключ агента) и шагов не делает. Тестовая модель Hub `test` сопоставлена с моделью
  `smoke` через `HUB_MODEL_MAP` в `.env` ВМ: переменная должна доходить до сервиса `web` в `docker-compose.yml`, иначе
  тестовая КМ видит «У вас нет доступа».
- **Как ContentOps ходит в Hub.** Двумя путями, и их не путать. (1) **От имени вошедшего человека** — дверь
  Hub `/api/v1/person/…` (`services/person-door.ts` в hub): ключ ContentOps с `signin:contentops` плюс живой вход
  этого человека; права и журнал — человека. Через неё ходят «Публикации», «Статистика» и заказы кастомов (Кастомы › Заказы
  и «Съёмка»: заказы и шаги). Экранов публикаций и статистики контента в Hub больше нет: их старые адреса Hub ведут сюда. (2) **Ключом агента ContentOps** (`/api/v1/agent/…`,
  права ключа): фоновое чтение заказов кастомов, черновики публикаций из плана, дела (шага заказа за человека у
  ключа больше нет: `person_step` убран в hub #1345); вход (`sso/redeem|check|password|link|password-change|logout|waiting`). Новое действие человека — строка в
  таблице двери человека в hub, а не новое право ключа.
- **Живой экземпляр:** `https://contentops.gosling-agency.ru` из интернета,
  `http://10.66.66.1:8088` при включённом VPN агентства или `http://contentops.tail1d911a.ts.net`
  в tailnet (`ops/README.md`, «Вход из интернета», «Вход через VPN агентства»).
- **Выкатка:** в ВМ из тега — `ops/README.md`, «Стек и выкатка» (`ops/up.sh`); до этапа 3
  там тестовые прогоны, с этапа 3 — настоящая база.
- **Опасно:** копия Я.Диска на winpc (и через `/mnt/c` из WSL) — ничего не удалять, не
  переносить и не переименовывать: уедет в облако при следующем запуске клиента; клиент
  Я.Диска запускает и закрепление в копии меняет только задача `ContentOps-Originals-YDisk`,
  в `E:\Ari` удаляет только `ContentOps-Originals-Ari` (`ops/README.md` «Освобождение на ПК»); Я.Диск
  моделей ContentOps только читает; в Dropbox моделей пишет только работа `originals_copy` и только в
  свои папки `Архив Я.Диска/` и `Загрузки ContentOps/` (пока папка есть в `exclude.dropbox` и
  `legacy.not_content.dropbox` модели), ничего там не удаляет и не затирает; в MEGA — только под
  `originals/` (SPEC §9.4); любая другая запись в облака моделей — только по «да» владельца;
  `drizzle-kit push` — схема меняется только миграциями; агенты и тестовые стеки в ВМ
  пилота не запускаются: с этапа 3 там единственная настоящая база, бэкапа нет.
- **Грабли:** маршрут вида `{id}:verb` (таблица маршрутов в `packages/contracts`)
  Fastify 5 не разбирает — `/:id::verb` даёт один параметр `id::verb`; преобразователь
  маршрутов пишет `:id(^[^:/]+)::verb`.
  Образцы настроек — сами конфиги: Vite и Tailwind 4 — `apps/web/vite.config.ts`, Drizzle —
  `packages/db/drizzle.config.ts`.
- Код следует PRD/SPEC/PLAN и `design/DESIGN.md`. При расхождении или пробеле — самый
  простой рабочий вариант (принцип MVP), выбор — в описании PR, норма правится тем же PR;
  владельца спрашивают только по стоп-листу (решение владельца 30.10.2026).
- **Репо публичное** (с 29.10.2026). Медиа моделей, имена фанов, ключи и выгрузки с
  дисков и из Hub в git не класть (медиафикстуры без людей — можно): снимки Я.Диска — в
  `~/Documents/contentops/ydisk-snapshots/` на Mac. История до 29.10.2026 и PR #1–#4 — в
  закрытом `goslingmanagment/contentops-archive`.
- **Миграции** — по этапам (`docs/reference/schema.md` §9.5). До тега `schema-freeze`
  (первый день этапа 3) файлы правятся на месте, тестовая база пересоздаётся заново;
  после — только новые файлы вперёд. `schema.sql` и зеркало Drizzle (`drizzle-kit pull`)
  порождаются из миграций в том же PR, что и миграция, командой
  `pnpm --filter @contentops/db generate` (нужен Docker); руками не правятся. Базу создаёт
  хост с владельцем `contentops_migrate`; миграции идут от этой роли, приложение — от
  `contentops_app`.
