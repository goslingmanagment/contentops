# Памятка: ловушки ПК и ВМ

Пилот ContentOps — ВМ Hyper-V `contentops` на winpc (SPEC §12.1–12.2). Состояние на
30.10.2026; подробная история хоста — `~/code/8-docs/server-inventory.md`, раздел winpc.

## Вход

- `ssh contentops-vm` — ВМ: Ubuntu 26.04, пользователь `dmitriy`, sudo без пароля, вход
  только ключом мака (Tailscale 100.75.114.22 через `winpc`).
- `ssh winpc` — Windows 11, сразу в pwsh 7. Кавычки и `$` по ssh ломаются: сложное — только
  скриптом через stdin: `ssh winpc 'pwsh -NoProfile -Command -' < script.ps1`, в WSL —
  `ssh winpc 'wsl -e bash -l' < script.sh`. Прямо — только простые команды (`Get-VM`,
  `schtasks`).
- Адрес ВМ в Default Switch меняется при каждом старте ВМ и после перезагрузки ПК (29.10:
  172.28 → 172.20) — его нигде не записывать. Постоянные адреса: внутренняя сеть хост–ВМ
  `contentops-int` (хост 10.77.0.1, ВМ 10.77.0.2) и Tailscale.
- Tailscale в ВМ ходит к своему серверу только через порт 443 (`TS_FORCE_NOISE_443=true` в
  `/etc/default/tailscaled`, 30.10): через порт 80 карта сети не приходила (`map response
  long-poll timed out`), и узел после перезапуска ВМ висел offline. Запасной вход, если
  узел offline: `ssh -o HostKeyAlias=100.75.114.22 -J winpc dmitriy@10.77.0.2`.

- Провайдер ПК режет TLS 1.3 к Cloudflare (Docker Hub, npm, API ИИ), если в приветствии есть
  постквантовый обмен ключей (X25519MLKEM768, по умолчанию у OpenSSL 3.5, Go и Node):
  соединение открывается, ответа нет (`TLS handshake timeout`). Windows (Schannel) и мак это
  не задевает. Поэтому в ВМ `GODEBUG=tlsmlkem=0` у dockerd
  (`/etc/systemd/system/docker.service.d/tls-classic.conf`) и у клиента `docker` (`/etc/environment`:
  сборка берёт токен Docker Hub на стороне клиента), 30.10; Node в образе — только с
  классическими группами (`OPENSSL_CONF`, Dockerfile), а `curl` из ВМ к таким адресам — с
  `--curves X25519:P-256`.

## Что не трогать

- **Копия Я.Диска** `C:\Users\dmsrg\Yandex.Disk` (в ВМ — `/mnt/ydisk`): ничего не удалять,
  не переносить и не переименовывать ни из Windows, ни из ВМ — уедет в облако при
  следующем запуске клиента. Закрепление файлов меняет и клиент запускает только задача
  `ContentOps-Originals-YDisk` («Оригиналы: два места»). В ВМ она только для чтения: cifs `ro` по внутренней сети,
  подключается при первом обращении (`x-systemd.automount` в `/etc/fstab`), пароль —
  `/etc/contentops/ydisk.cred` (600); на Windows доступ только у `PC\contentops-ro`, порт
  445 открыт только для 10.77.0.2.
- D: — архив владельца. На E: — папки владельца; наше там только `E:\vm\contentops\`. В
  `E:\Ari` удаляет только задача `ContentOps-Originals-Ari`, когда владелец её включил, и только
  файлы, отданные ContentOps и проверенные суммой Dropbox.
- Дистрибутивы WSL, другие ВМ, политика Windows Update, клиент Я.Диска (его запускает и
  закрывает только `ContentOps-Originals-YDisk`).
- В ВМ не запускать агентов и тестовые стеки: там единственная настоящая база, внешней
  копии нет.

## Диски ВМ

| Файл на Windows | Размер | В ВМ | Рабочие папки |
|---|---|---|---|
| `C:\vm\contentops\os.vhdx` | 40 GB | `/` | система, Docker |
| `C:\vm\contentops\data.vhdx` | 1 TiB, растущий | ext4 `co-data` → `/srv/vol/data` | `/srv/content` (блобы, загрузки, вывод кодера рядом с блобами), `/srv/db` (Postgres) |
| `E:\vm\contentops\derived.vhdx` | 300 GiB, растущий | ext4 `co-derived` → `/srv/vol/derived` | `/srv/derived` (`DERIVED_ROOT`: превью, кадры, миниатюры), `/srv/tmp` (предзабор, выдачи, scratch 60 GB) |

- Рабочие папки — bind-монтирования папок с дисков (`/etc/fstab`, блок `contentops data
  disks`); все шесть точек проверяются `mountpoint -q`. У всех `nofail`, диск ждут 10 с:
  ВМ загрузится и без него. Docker стартует после монтирований.
- Пустые точки монтирования на системном диске неизменяемые (`chattr +i`): если диск не
  смонтирован, запись туда падает с ошибкой, а не ложится тихо на системный диск. Внутри
  контейнера том всегда выглядит смонтированным — `mountpoint -q` проверяется на хосте.
- Если пропал E:, Hyper-V не запустит ВМ вовсе (нет файла диска). Поднять без превью:
  `Remove-VMHardDiskDrive contentops -ControllerType SCSI -ControllerNumber 0
  -ControllerLocation 2` — ВМ стартует, `/srv/derived` и `/srv/tmp` пусты и закрыты на
  запись. Вернуть — при выключенной ВМ `Add-VMHardDiskDrive contentops -ControllerType
  SCSI -ControllerNumber 0 -ControllerLocation 2 -Path E:\vm\contentops\derived.vhdx`, затем
  `Start-VM contentops`.
- Владелец рабочих папок — uid/gid 1000 (`dmitriy`, под ним же пойдут контейнеры),
  `/srv/db` — 0700. Postgres в compose — `user: "1000:1000"`, иначе образ при первом старте
  сам сменит владельца на своего.
- Переименование между `/srv/content` и `/srv/db` или между `/srv/derived` и `/srv/tmp` не
  работает (разные монтирования): атомарный rename — только внутри одного корня.
- Какой диск какой: SCSI LUN 1 — data, LUN 2 — derived; WWN диска в ВМ
  (`lsblk -o NAME,WWN`) содержит хвост `DiskIdentifier` из `Get-VHD` на Windows.
- Разметка воспроизводится скриптом `ops/vm/setup-disks.sh`:
  `ssh contentops-vm 'sudo bash -s' < ops/vm/setup-disks.sh` (на пустых дисках ≈ 5 мин).
  Повтор безопасен: размеченный диск не трогается, пустой размечается, только если он
  целиком из нулей; иначе — стоп. Он же ставит swap (ниже, «Память») и ежедневный `fstrim`
  («Место»); только swap, ничего больше не трогая, — `ssh contentops-vm 'sudo bash -s -- swap'
  < ops/vm/setup-disks.sh`, только `fstrim` — `… -- fstrim`.

## Место

- Диски растущие: удаление файлов в ВМ не уменьшает файл на Windows. Правда о месте —
  свободное на C: и E: в Windows (SPEC §12.2), не `df` в ВМ.
- VHDX растёт блоками по 32 MB. С настройками ext4 по умолчанию пустой data.vhdx занимал
  17 GB на C:, поэтому метаданные собраны в одну область (`-G 4096`), а inode меньше:
  data — 4M, derived — 4.9M (`df -i`).
- Пока идёт импорт, `derived.vhdx` растёт примерно на 50 GB в сутки (предзабор в `/srv/tmp`
  и производные): 06.11.2026 — 233.6 GiB при 75 GB занятого в ВМ. `data.vhdx` растёт блобами и
  после освобождения в ВМ («Оригиналы: два места») сам не уменьшается. Поэтому сжатие — ночью,
  само:
  - 04:00 МСК — `fstrim` в ВМ: `fstrim.timer` ежедневно, без случайной задержки (у Ubuntu —
    раз в неделю); ставит `ssh contentops-vm 'sudo bash -s -- fstrim' < ops/vm/setup-disks.sh`.
  - 04:30 МСК и через 10 мин после загрузки Windows — задача `ContentOps-Compact` (SYSTEM,
    `ops/winpc/ContentOps-Compact.ps1`, ставит `register-tasks.ps1`). Сжимать `derived.vhdx` —
    если на E: свободно меньше 160 GB (предупреждение `SPACE_WARN_GB`); `data.vhdx` — если на C:
    меньше 200 GB и ВМ с прошлого сжатия `data.vhdx` удалила с него больше 20 GB: итог берётся с
    маршрута `GET /api/v1/admin/originals/vm-freed` токеном агента ПК
    (`C:\vm\contentops\secrets\originals-agent.token`), итог прошлого сжатия — в
    `C:\vm\contentops\logs\compact-data.json`; маршрут не ответил — `data.vhdx` в эту ночь не
    сжимается. Ничего не нужно — запись `not needed` с обоими замерами. Нужно — выключает сторожа,
    гасит гостя, `Optimize-VHD -Mode Full` для `derived.vhdx` (раз ВМ выключена — всегда) и при
    необходимости `data.vhdx`, затем `Start-VM` каждые 30 с до 30 мин и включает сторожа обратно. Сразу после сжатия у Windows может не быть свободных 22 GB для
    ВМ (06.11 так прошло 25 мин), поэтому каждая неудача старта — в журнале с причиной; не
    включилась за 30 мин — дальше её включает сторож.
  - Днём (вне 00–06) и при выключенном руками стороже задача ВМ не трогает. Оборвалась на
    середине (перезагрузка) — сторожа включит следующий запуск. Журнал —
    `C:\vm\contentops\logs\compact.log`.
  - Сжать сразу оба, в том числе днём (ВМ встанет на несколько минут), — `-Force` в отдельном
    процессе, чтобы обрыв ssh не оставил ВМ выключенной: `ssh winpc 'Invoke-CimMethod
    -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe
    -NoProfile -ExecutionPolicy Bypass -File C:\vm\contentops\ops\ContentOps-Compact.ps1 -Force" }'`.
- Замер 30.10.2026 после разметки и сжатия: data.vhdx 772 MB, derived.vhdx 612 MB; свободно
  C: 522.9 GB, E: 340.1 GB; в ВМ доступно data 1022 GiB, derived 298 GiB.
- Сжатие руками 06.11.2026: `derived.vhdx` 233.6 → 146.9 GiB, гость выключался 97 с,
  `Optimize-VHD` — 103 с; на E: стало свободно 197.7 GB.

## Вход для людей — `tailscale serve`

- Сейчас HTTP: `sudo tailscale serve --bg --http=80 http://127.0.0.1:8080` в ВМ —
  `http://contentops.tail1d911a.ts.net` → nginx стека (порт 8080 только на loopback), только
  внутри tailnet. `--bg` — настройка переживает перезагрузку; проверка — `tailscale serve
  status`. Funnel (публичный доступ) не включать.
- HTTPS ждёт владельца: в tailnet выключены HTTPS-сертификаты (`Serve is not enabled on your
  tailnet`). Включает владелец: админка Tailscale → DNS → HTTPS Certificates → Enable (имя
  машины с сертификатом навсегда попадает в публичный журнал сертификатов). Затем в ВМ
  `sudo tailscale serve --bg --https=443 http://127.0.0.1:8080`, `sudo tailscale serve --http=80
  off`, в `/opt/contentops/.env` — `PUBLIC_URL=https://…` (cookie станут `Secure`),
  `ops/up.sh`, и сторож на новый адрес: `register-tasks.ps1 -Enable -HealthUrl
  https://contentops.tail1d911a.ts.net/healthz`.

## Вход через VPN агентства

У Дианы и владельца на ноутбуках уже стоит WireGuard агентства (сервер `194.58.37.39`, сеть
`10.66.66.0/24`), поэтому Tailscale им не нужен: адрес **`http://10.66.66.1:8088`** открывается
при включённом VPN (решение 02.11.2026, проще общего доступа в tailnet; адрес в `PUBLIC_URL`
не меняется). Внутри VPN трафик шифрует WireGuard, между сервером VPN и ВМ — SSH.

- В ВМ служба `contentops-vpn-tunnel` держит обратный туннель SSH до сервера VPN: порт
  `10.66.66.1:8088` → `127.0.0.1:8080` nginx стека; перезапускается сама, ключ —
  `/etc/contentops/tunnel_ed25519` (только в ВМ). Проверка: `systemctl status
  contentops-vpn-tunnel`, снаружи `curl http://10.66.66.1:8088/healthz`.
- На сервере VPN — пользователь `contentops-tunnel` без оболочки; в его `authorized_keys`
  ключ ограничен (`restrict,port-forwarding,permitlisten="10.66.66.1:8088"`), настройка sshd —
  `/etc/ssh/sshd_config.d/60-contentops-tunnel.conf`.
- Порт закрыт для всех участников VPN, кроме перечисленных: `ufw status | grep 8088` на сервере
  VPN (сейчас `diana-macbook` 10.66.66.7, `diana-iphone` 10.66.66.6, `mbp-pro-16` владельца
  10.66.66.2). Новый человек — адрес из `/etc/wireguard/wg0.conf` и `ufw allow in on wg0 from
  <адрес> to 10.66.66.1 port 8088 proto tcp comment contentops`.
- Скорость скачивания упирается в исходящий канал домашнего интернета, около 4 МиБ/с.

## Вход из интернета — `https://contentops.gosling-agency.ru`

Запись A `contentops` у REG.RU ведёт на `agency-de` (`152.53.191.242`). HTTPS принимает
[nginx на agency-de](nginx/agency-de.conf). До ВМ на winpc у него отдельный обратный
SSH-туннель. Приложение, PostgreSQL и медиа остаются в ВМ. Перезапуск VPN или туннеля
`contentops-vpn-tunnel` не требуется.

- На `agency-de` системный пользователь `contentops-tunnel` с оболочкой `/usr/sbin/nologin`.
  В `authorized_keys` у ключа ВМ префикс
  `restrict,port-forwarding,permitlisten="127.0.0.1:8088"`. В конце `/etc/ssh/sshd_config`
  блок `Match User contentops-tunnel` с `AuthenticationMethods publickey`, `MaxSessions 0`,
  `AllowTcpForwarding remote`, `PermitListen 127.0.0.1:8088`, `GatewayPorts no`,
  `AllowStreamLocalForwarding no`, `PermitOpen none`. Перед перечитыванием проверить `sshd -t`.
  Порт 8088 слушает только loopback.
- В ВМ закрытый ключ `/etc/contentops/de_tunnel_ed25519` доступен только root.
  Ключ хоста Ed25519 в `/etc/contentops/de_tunnel_known_hosts` сверять через доверенный
  доступ к серверу. Установить [службу](vm/contentops-de-tunnel.service) в
  `/etc/systemd/system/`, затем `systemctl daemon-reload` и
  `systemctl enable --now contentops-de-tunnel`.
- С 30.12.2026 адрес `agency-de` не открывается из России, поэтому туннель идёт через посредника:
  дополнение `/etc/systemd/system/contentops-de-tunnel.service.d/agency-way.conf` подставляет в `ssh`
  скрипт `/usr/local/bin/agency-way`. Он пробует `vpn-ams-private`, потом K.pl, потом прямой путь.
  Исходники в репозитории OS, `scripts/gengar/pc-tunnel/`: тем же путём ходит туннель Генгара к ПК.
  Какой путь выбран: `journalctl -u contentops-de-tunnel`. Сам адрес `contentops.gosling-agency.ru`
  ведёт на `agency-de`, из России он открывается только с VPN.
- Конфигурация nginx на сервере — `/etc/nginx/sites-available/contentops`, ссылка в
  `sites-enabled`. Certbot продлевает сертификат через webroot `/var/www/letsencrypt`.
  На чистом сервере сначала включить только блок HTTP, выпустить сертификат, затем
  включить HTTPS. Проверка перед применением — `nginx -t && systemctl reload nginx`.
- Внешний nginx задаёт `X-Forwarded-For` из адреса соединения и `X-Forwarded-Proto: https`.
  nginx стека передаёт их `web` для ограничения попыток входа и установки `Secure` на cookie.
  Прямые входы VPN и tailnet работают по HTTP. Участник этих сетей может подставить
  оба заголовка, поскольку внутри ВМ все три пути ведут на один порт.
- Проверить последовательно `curl -fsS http://127.0.0.1:8080/healthz` в ВМ,
  `curl -fsS http://127.0.0.1:8088/healthz` на `agency-de` и
  `curl -fsS https://contentops.gosling-agency.ru/healthz` снаружи.

## Вход через хаб

С 15.11.2026 (пакет C4) у ContentOps свой вход: на любом адресе форма «Логин», «Пароль», «Войти».
Сервер спрашивает Hub (`sso/password` ключом с `signin:contentops`; один реестр, одна учётная запись,
блокировка и журнал — Hub'а), на «не подходят» — учётную запись самого ContentOps (Диана и другие,
заведённые здесь руками, входят как раньше); Hub не отвечает — форма так и пишет, свои учётные записи
работают. Пароль ContentOps не хранит и не пишет в журнал. Логин владельца Hub не проверяет здесь:
«Владелец входит через Hub» и одна кнопка. Приглашение контент-менеджера из Hub ведёт на
`/join#…` здесь («Придумайте пароль»), «Сменить пароль» и «Выйти» такой сессии идут в Hub. Новых
настроек нет: нужны те же `HUB_SIGNIN_ORIGIN`, `HUB_BASE_URL` и ключ, что ниже, и Hub с этими дверями.

Ниже — вход через хаб, который остаётся для владельца и молчаливой попытки (SPEC §11.1): кто вошёл в Agency
Hub, открывает ContentOps без второго пароля. Пароль остаётся ниже; на адресах VPN и tailnet —
только пароль. Внешний nginx передаёт имя `contentops.gosling-agency.ru` в `Host`, nginx стека ведёт
`/auth/hub/` в `web` (`ops/nginx/contentops.conf`).

- В Hub: у ключа ContentOps (тот, что в `HUB_API_KEY`) — право `signin:contentops`, либо
  отдельный ключ с этим правом в `HUB_SIGNIN_KEY`. В Hub адрес возврата ContentOps —
  `https://contentops.gosling-agency.ru/auth/hub/callback` (`WEB_SIGNIN_CLIENTS` Hub, по
  умолчанию уже он).
- В `/opt/contentops/.env`: `HUB_SIGNIN_ORIGIN=https://contentops.gosling-agency.ru`,
  `HUB_SIGNIN_OWNER=<логин владельца в ContentOps>`; `HUB_BASE_URL` — имя консоли хаба
  (`https://hub.gosling-agency.ru`): туда уходит браузер, там же обменивается код. Затем
  `ops/up.sh`. В логе `web` при старте — `hub sign-in offered`.
- Связь людей: владелец хаба при первом входе через хаб связывается с владельцем ContentOps из
  `HUB_SIGNIN_OWNER` (запись в журнале «Вход через хаб: …»). Остальных людей заводит Hub (план
  продуктов 15.11.2026 §4.1): контент-менеджер по реестру Hub становится «Контент-менеджером» на
  моделях своих рабочих страниц, человек с «ведёт кастомы» — «Только кастомы» (заказы и «Ждут
  вас»); человек, заведённый здесь руками, с логином, равным коду в Hub, связывается с ним при
  первом входе. Роль и модели такого человека задаёт Hub при каждой проверке (раз в минуту), ушёл
  по реестру Hub — доступ здесь закрыт. Кого Hub не называет — «У вас нет доступа к ContentOps.
  Попросите владельца». Нужен Hub с ответом о человеке (`person` в `sso/redeem` и `sso/check`);
  старый Hub его не шлёт, и всё работает как раньше. Коды моделей здесь — те же, что в Hub.
  «Ждут вас» читает дела человека в Hub по его же входу (`sso/waiting`, ответ держится минуту).
- Сессия через хаб раз в минуту спрашивает хаб, вошёл ли человек; вышел или отозван там —
  сессия здесь закрыта. Хаб не отвечает (выкатка, сеть) — до 30 мин держится последний ответ,
  дальше отказ, пока хаб не ответит; пароль работает всегда.
- Молчаливый вход: страница без сеанса один раз уходит в хаб без его экрана входа (`silent=1`,
  нужен Hub с этим флагом для сервисов — выкатывать после Hub). Вошли в хабе — сразу внутри,
  нет — экран входа; следующая попытка не раньше чем через 10 минут, после «Выйти» — только по
  «Войти через хаб». Хаб лежит — сервер видит это по `/api/v1/health` и сразу ведёт на экран
  входа с паролем.
- Выключить — убрать `HUB_SIGNIN_ORIGIN` и `ops/up.sh`: кнопка пропадёт, сессии через хаб
  перестанут приниматься, парольные останутся.

## Ключ хаба агента

Агент может прийти с ключом агента Agency Hub (`Authorization: Bearer agency_hub_agent_…`) вместо
токена ContentOps (SPEC §11.1). `web` шлёт хабу только sha256 ключа своим ключом с правом
`introspect:agent_keys` и действует как агент ContentOps, связанный с кодом агента хаба.

- В Hub: ключу из `HUB_SIGNIN_KEY` добавить право `introspect:agent_keys` (или отдельный ключ
  службы только с ним). В `/opt/contentops/.env` — `HUB_INTROSPECT_KEY=<этот ключ>`, `HUB_BASE_URL`
  уже есть; затем `ops/up.sh`. В логе `web` — `agents may call with their hub key`.
- Связь: `docker compose exec -T worker node dist/ops.js hub-agent "<имя агента>" --code <код в хабе>`;
  снять — `--off`. Только существующий агент, один код — один агент; права, модели, выключатель
  «Агенты» и журнал — этого агента. Кода без связи нет — 403.
- Ответ хаба живёт минуту (отзыв в хабе виден за минуту); хаб молчит — до часа держится последний
  ответ «действует», «не действует» не продлевается, дальше 503. Каждый вызов — строка
  `hub_agent_calls` под кодом агента. Токены агентов работают как прежде.
- Выключить — убрать `HUB_INTROSPECT_KEY` и `ops/up.sh`.

## Стек и выкатка

- Стек — один Compose (SPEC §12.1): `db` (PostgreSQL 18.6), одноразовый `migrate`, `web`,
  `worker`, `worker-video`, `worker-image` (пять из одного образа) и `proxy` (nginx с
  интерфейсом). Снаружи открыт только `127.0.0.1:8080`. Логи — stdout, ротацию делает Docker
  (`local`, 20m×5, `/etc/docker/daemon.json`): `docker compose logs -f web`.
- Ставится из тега в `/opt/contentops` (владелец `dmitriy`, только чтение: правок там нет,
  агентов и тестовых стеков в ВМ нет):
  `cd /opt/contentops && git fetch --tags && git checkout --detach vX.Y.Z && ops/up.sh`.
  `ops/up.sh` проверяет `.env` (0600) и монтирования, собирает образ, ждёт `/healthz`.
  Повтор безопасен; `migrate` повторно ничего не меняет.
- `.env` — `/opt/contentops/.env` (0600, все переменные — `.env.example`); пароли БД в нём
  же. Первый пароль владельца — только `/etc/contentops/owner-initial-password` (root, 0600).
- Начальные данные (модели, страницы, счётчики, общий словарь тегов, владелец; образец —
  `packages/db/bootstrap.example.json`) — один раз командой bootstrap,
  повтор ничего не меняет:
  `docker compose run --rm -T -e CONTENTOPS_OWNER_PASSWORD -v /etc/contentops/bootstrap.json:/bootstrap.json:ro web node dist/db.js bootstrap /bootstrap.json`.
  Сброс пароля человека — `node dist/db.js reset-password <логин>` тем же способом.
- Пробного каталога в образе нет (с 04.12.2026): в ВМ настоящая база, а вымышленный
  каталог несёт людей с паролем разработки. Он — только для стенда разработки и тестов, из
  исходников: `pnpm --filter @contentops/server seed lora [--media] [--plan]`.
- Хранилище и медиаконвейер (`node dist/ops.js` в контейнере `worker`): `verify-blobs --wait`
  — сверка хэшей и список блобов без ссылок; `purge-blobs --report <id>` — что удалила бы
  команда владельца по отчёту (с `--yes` — удаляет; это стоп-лист, только владелец).
  Один файл (личный документ, попавший в приёмку по ошибке) — сначала отклонить в «Приехало»,
  затем `purge-blobs --only <sha256>`: удалит его и превью, остальное не тронет; файл, на
  который что-то ссылается, останется. До
  приёмки (2в) прогон на настоящем файле: скопировать его с `/mnt/ydisk` в `/srv/tmp`
  (читать с `/mnt` работам нельзя), затем `stage /srv/tmp/<файл> --model lora` (кадры и
  превью, мастер) и `render <sha256 мастера> --model lora` («Для заливки» без плана).
- Снимок источника (SPEC §6.3) — только командой, сам не ставится, и
  ставится ДО включения скана: `docker compose exec worker node dist/ops.js freeze lora
  "Я.Диск"` (дата — сегодня модели, повтор той же даты находит ту же работу), затем `ops.js
  switch ydisk.lora scan=on`, затем та же команда снимка с `--wait`. Пока снимок источника в
  очереди или идёт, штатный скан этого источника ничего не берёт (`waiting_for_snapshot` в
  отчёте): без курсора его первое окно — полный обход, и он завёл бы черновики и скачивания
  всего старого диска. Оборванный или частичный проход ничего не закрепляет и повторяется
  сам. Реестр готового снимка: `docker compose exec -T worker node dist/ops.js freeze-export
  lora [ГГГГ-ММ-ДД] > реестр.jsonl`.
- Разбор старых имён по снимку (SPEC §6.3–6.4) — командами CLI с токеном агента или
  владельца: выгрузка реестра PPV — `pnpm contentops legacy inputs --model lora --body
  @inputs.json` (`{"registry": "<таблица Markdown, CSV или TSV>"}`; там же `vault_albums` и
  `not_content` — пути папок и файлов снимка, которые не контент: без заявок и черновика);
  сухой прогон — `pnpm contentops import plan --model lora --wait --json` (отчёт в операции,
  ничего не пишет); его отчёт для чтения — `docker compose exec -T worker node dist/ops.js
  import-report lora > прогон.md` — с настоящими именами, в git не класть; проход —
  `pnpm contentops import parse --model lora --wait`: заявки, номера, спорное в «Разбор
  старого», затем резерв счётчиков. До прохода приёмка не выдаёт номера типов с легаси
  (`number_not_issued`); повтор с той же версией правил ничего не меняет.
- Байты старого корпуса — по корням в порядке SPEC §6.3 (PPV → секстинги → …): `pnpm
  contentops import bytes --model lora --root "1. PPV" --wait` (`--folder` — одна папка).
  Перед каждой партией обновить список копии (`Start-ScheduledTask ContentOps-CopyList`):
  воркер читает `/ydisk` (копия, только чтение) лишь там, где список говорит «байты на
  месте» и совпали размер и MD5; остальное — через API. Группа без спора принимается сама;
  спорное — в «Разбор старого» и ◆ в «Приехало». Повтор команды принимает то, что стало
  готово, и больше ничего не меняет. Партия — ключ `import_batch_scope` модели (список
  `resource_id`): остальное получает черновик «отложено» без скачивания. Сверка со снимком —
  `pnpm contentops import reconcile --model lora --wait --json`, Markdown — `ops.js
  import-report lora reconcile > сверка.md` (вне git).
- Заявки старых имён, которые пропустил алиас (до 05.11.2026 файл-алиас не переносил `used*` на
  объект, а алиас импорта не писал свой путь), — `docker compose exec -T worker node dist/ops.js
  claims lora`: печатает, сколько путей и заявок допишет, ничего не меняя; с `--yes` — пишет
  (пути-алиасы, размещения с уликой `import`). Повтор ничего не меняет.
- «Можно освобождать» (SPEC §12.2) — `docker compose exec -T worker node dist/ops.js
  release-report lora > освобождать.md` (вне git, настоящие имена; свежий список копии — как
  перед партией): корни, целиком взятые в импорт, с зелёной сверкой и мастерами на месте, по
  каждому файлу — размер, байты в копии, объект, SHA-256 источника и мастер; итог — ожидаемый
  выигрыш. Команда только читает. Освобождает копию по файлу задача Windows
  `ContentOps-Originals-YDisk` («Оригиналы: два места»); ничего не удаляется.
- Владелец из оболочки ВМ — то же, что «Агенты и токены» и «Интеграции», без входа в браузер
  (`node dist/ops.js` в контейнере `worker`, в журнале — «система · ops»): агент по имени с
  ролью КМ или «Только чтение» и моделями (нет — заводится, недостающие модели добавляются,
  другая роль — отказ; владельцем агент не бывает) — `ops.js agent "Оператор" --role manager
  --models lora`, с `--token` — новый токен один раз в stdout (прежние токены агента
  отзываются); человек с ролью КМ или «Только чтение» (то же, что «Добавить человека»; занятый
  логин — отказ, новый пароль — `contentops-db reset-password`) — `ops.js person diana --name
  "Диана" --role manager --models lora`, временный пароль один раз в stdout; уже заведённому
  человеку — недостающие модели, как в «Люди и доступ» (ни одна не отбирается, роль и пароль
  прежние, в журнале — «Модели» до и после) — `ops.js grant diana --models ari`; закрыть
  человека из реестра Hub, которого в Hub больше нет (сам он уже не войдёт, а «Люди и доступ» людей
  реестра не закрывает), — `ops.js close-hub-person <логин>`: вход, сессии и модели закрыты, запись о
  человеке остаётся, в журнале — «Hub закрыл доступ»; подрядчик модели,
  как «Модели и страницы» (без него «Подготовить передачу» некому) — `ops.js contractor "<имя>"
  --model lora --channel twitter` (`--format upload|master|compat`, по умолчанию «для заливки»;
  есть — остаётся как был, другой канал или формат — отказ, их меняет экран); выключатели по коду интеграции — `ops.js switch ydisk.lora scan=on`, `ops.js
  switch agents enabled=on`, `ops.js switch hub.lora-1 receive=off`. Токен печатается
  только в stdout: сразу в файл, не на экран. Пороги по ключам схемы и настройки без экрана
  (метки рекламы страницы, партия импорта) — `ops.js policy hub_candidate_tolerance 30`,
  `ops.js policy hub_ad_markers '{"tags":["#ads"],"own_handles":["loravie"]}' --page lora-1`,
  `ops.js policy import_batch_scope '[…]' --model lora`; `off` — не задано (функция выключена).
- Без диска E: (или любого из `REQUIRE_HOST_MOUNTS`) `ops/up.sh` поднимает `db`, `web` и
  `proxy`, а воркеры — нет; `/healthz` красный с `volumes`. Проверка в контейнере — файл-метка
  `.contentops-volume` в корне хранилища: её пишет `ops/up.sh` после `mountpoint -q`; без
  диска корень — пустая неизменяемая папка, метки там нет, и воркер ждёт, ничего не беря.
- Перезагрузка ВМ: контейнеры поднимает Docker сам (`restart: unless-stopped`), `migrate`
  не повторяется. После правки `.env` или нового тега — снова `ops/up.sh`.
- Воркеры — с пониженным приоритетом (`nice`, вес CPU) и квотой (`VIDEO_CPUS=11`,
  `IMAGE_CPUS=4` из 16): ядро всегда остаётся `web`. При нехватке памяти первыми гибнут
  воркеры (`oom_score_adj`), `db` — последней.
- База — единственная настоящая, внешней копии нет: `docker compose down -v` и удаление
  `/srv/db` запрещены. Схема заморожена тегом `schema-freeze`: миграции только вперёд.

## Превью, собранное заранее

- Когда пересобираются превью всей библиотеки (новый рецепт `video.preview`, SPEC §9.1), часть
  работы может сделать другая машина: воркер ВМ идёт от новых мастеров к старым, помощник — от
  старых к новым. Помощник читает мастер из `/srv/content/blobs/…` (только чтение), собирает
  `preview.mp4` функцией продукта `buildVideoDerivatives({ kinds: ['preview'] })` из
  `packages/media` того же тега, что стоит в ВМ, и кладёт файл в
  `/srv/tmp/prebuilt/preview/<sha256 мастера>.<digest рецепта>.mp4` (сначала `.part`, потом
  `mv`). Digest — `recipe_digests->>'video.preview'` текущей строки `pipeline_versions`.
- Воркер, дойдя до такого мастера, не кодирует: сверяет файл с мастером (H.264 `yuv420p`,
  размер кадра, длительность, звук), ставит его действующим превью и удаляет из папки; в отчёте
  работы — `adopted: true`. Файл, который не подошёл, не берётся: воркер собирает сам и пишет
  об этом в журнал.
- Версии FFmpeg и x264 у помощника могут отличаться от образа: профиль и команда те же, но
  байты не те, что дал бы воркер. Для превью это допустимо; мастера и копии для платформы так
  не собираются. HDR-мастера помощнику не давать, если в его FFmpeg нет `zscale`.
- 18.11.2026 так помогал Mac владельца (скрипт — `~/Documents/contentops/preview-2026-11-17/mac/`,
  в git не лежит: в нём адреса машин).

## Облака моделей (2в)

- Источники модели — строки `sources` из `models[].sources` в `/etc/contentops/bootstrap.json`
  (`label`, `kind`, `root`, `credentials_ref`; повтор bootstrap добавляет новые, старые не
  меняет). Токены — только в `.env`: `YDISK_TOKEN` (OAuth Яндекса с `cloud_api:disk.read`),
  `DROPBOX_REFRESH_TOKEN` + `DROPBOX_APP_KEY` (+ `DROPBOX_APP_SECRET`, если приложение не PKCE).
  Скан включает владелец в «Интеграции» по источнику; перед первым сканом источника — его
  снимок (`ops.js freeze`, раздел «Стек и выкатка»; SPEC §6.3).
- Dropbox Лоры подключён 02.11.2026: приложение `contentops-lora` (только чтение, PKCE, без
  секрета), ключи — в `.env` ВМ и в `~/.config/agency/secrets.env` на маке
  (`CONTENTOPS_DROPBOX_*`). Следующая модель — так же:
- Вторая и следующие модели — то же приложение `contentops-lora`, авторизованное под Dropbox модели
  (ссылка authorize ниже, PKCE): свой refresh token в своей переменной, имя переменной —
  `credentials_ref` источника в `/etc/contentops/bootstrap.json`, и та же строка в
  `docker-compose.yml` у `web` и `worker` (Ари — `DROPBOX_REFRESH_TOKEN_ARI`, 03.11.2026).
- Dropbox для новой модели: dropbox.com/developers/apps → Create app →
  Scoped access → Full Dropbox → имя `contentops-<модель>`; Permissions — только
  `files.metadata.read` и `files.content.read` → Submit; Settings → App key (и App secret).
  Refresh token: открыть
  `https://www.dropbox.com/oauth2/authorize?client_id=<APP_KEY>&response_type=code&token_access_type=offline`
  под аккаунтом модели, «Allow», код обменять одним запросом
  `curl https://api.dropboxapi.com/oauth2/token -d code=<код> -d grant_type=authorization_code -u <APP_KEY>:<APP_SECRET>`
  → `refresh_token` в `.env` как `DROPBOX_REFRESH_TOKEN`, ключ — `DROPBOX_APP_KEY`, секрет —
  `DROPBOX_APP_SECRET`; затем `ops/up.sh`. Запросы на запись приложению не нужны и не даны.

## Разметка ИИ (8а)

- Выключено всё, пока владелец не задаст: без согласия, маршрута и бюджета работы разметки не
  ставятся и наружу ничего не уходит (SPEC §8.3). Команды — `node dist/ops.js annotation …` в
  контейнере `worker` (`docker compose exec -T worker …`); каждая запись — в «Журнал» как «Из
  консоли ВМ задано», включение отпускает работы, которые его ждали. Всё в силе, есть ли ключи
  (без значений), потрачено, остановки и очередь — `annotation status --model ari`.
- Ключи — только в `.env`: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` (для замера — отдельные учётки
  и ключи, PLAN 8а), затем `ops/up.sh`; ключ получает только `worker`. Без ключа работы ждут с
  причиной `annotation.key.<поставщик>` и идут сами, когда `worker` стартует с ключом.
- Согласие на поставщика — кто, какие типы и стадии, с кадрами или без, режим хранения, цены:
  `ops.js annotation consent openai --types PPV,CUS,FYP --stages observe,aggregate,texts
  --privacy "store=false; 30 дней на проверку злоупотреблений" --price <модель>=<вход>/<выход>
  --by Дмитрий` (цены — $ за миллион токенов; Claude Opus, Sonnet и Haiku 5.5 код знает сам,
  без цены запрос не уходит; `--no-frames` — без кадров, только тексты). Отзыв — `consent
  openai off`. Тип или стадия вне согласия поставщику не отправляются вовсе.
- Деньги: `annotation budget 25` — окно расходов с этой минуты (первый замер $25, первый
  транш старого корпуса $100 — новое окно той же командой), `annotation limit openai 15` —
  доля поставщика. Резерв берётся до отправки; когда не хватает, работа ждёт
  `annotation.budget` или `annotation.limit.<поставщик>` и идёт сама после новой суммы.
- Замер (PLAN 8а): объекты по ID, поставщик и модель — `--with`, ответы только сравниваются и в
  поля не попадают: `ops.js annotation probe ari PPV-012 CUS-031 FYP-0044 --with
  openai:<модель>[:low]` (стадии по типу: кадры → поля, у PPV ещё тексты; `--stages observe` —
  только кадры, `--frames 48` — сколько кадров). Тексты другим поставщиком — тот же объект с
  `--with anthropic:claude-opus-5-5 --stages texts`: возьмёт сводку фактов прошлого прогона.
  От обычного к откровенному — с паузами по 48 ч. Отчёт — `ops.js annotation report ari
  --probe > замер.md`: запросы, отказы, цены и рядом с полями карточки (эталон КМ) — что
  написал каждый поставщик; там настоящий контент, в git не класть. Итог словами —
  `docs/reference/annotation.md`.
- Маршруты — после замера и «да» владельца на матрицу: `ops.js annotation route PPV observe
  openai:<модель>,anthropic:claude-opus-5-5 [--frames 48] [--max-usd 10]` (второй — запасной:
  получает только то, от чего отказался первый); `aggregate` — те же поставщики, поля —
  `--fields title,title_en,tags,description,chronology`; `texts` — например
  `anthropic:claude-opus-5-5`. Свой маршрут модели — `--model ari`, снять — `route PPV observe
  off`. Типам без поставщика (смешанные SET, LIFE, RAW) маршрут не задаётся: их размечает КМ
  или агент.
- Включить: `annotation on` (одна модель — `--model ari`), тексты — `annotation texts on`;
  поставить объекты — `annotation run ari PPV-012 …` или траншем `annotation run ari --type FYP
  --limit 50`. Повтор не шлёт заново того, на что уже есть ответ или отказ. Выключить —
  `annotation off`: новые запросы прекращаются, ждущие встают с причиной, отправленный
  успевает завершиться. В карточке у КМ — «черновик · ИИ», «Подтвердить» у поля и «не удалось ·
  разметить вручную» после отказа.
- Остановки: непринятый ключ останавливает поставщика по всем маршрутам, размыкатель (≥ 20 %
  отказов на 30 объектах типа) — по типу; после разбора — `annotation resume openai`.
  Квитанции запросов — в «Журнале», «Кто: система»: «Запрос к ИИ: PPV-012 · кадры · openai … ·
  отказано · $0.0123». «Исход неизвестен» (таймаут после отправки) оплачен по резерву и сам не
  повторяется.

## Место с Windows

- Задача `ContentOps-Space` (SYSTEM, при загрузке и каждые 5 мин) пишет свободное и полное
  место C: и E: в `C:\vm\contentops\host\space.json`. Папка — общая `contentops-host`, только
  чтение и только для `PC\contentops-ro` (тот же вход, что у `ydisk-ro`; в копию Я.Диска
  ничего не пишется). В ВМ — `/mnt/host` (cifs `ro`, automount, `ops/vm/setup-host-share.sh`),
  в контейнер `web` — `/host` только для чтения.
- Отчёт старше 15 мин на экране — «нет данных». Пороги пилота по дискам — предупреждение
  C: 200 ГБ, E: 160 ГБ (остановка и scratch 60 ГБ над ней), остановка забора — 100 ГБ на любом
  диске (`.env`: `SPACE_WARN_GB=200,E:=160`, `SPACE_STOP_GB=100`; число без диска — для всех
  дисков, `E:=…` — своё значение диска). Журнал ошибок задачи —
  `C:\vm\contentops\logs\space.log`.

## Список копии Я.Диска

- Из ВМ атрибуты Cloud Files не видны, а чтение заглушки через `/mnt/ydisk` запустило бы
  скачивание клиентом (SPEC §12.2). Поэтому задача `ContentOps-CopyList` (SYSTEM, pwsh 7,
  по запросу, без своего расписания; до и после каждого прогона её запускает
  `ContentOps-Originals-YDisk`) запускает `ydisk-copy-list.ps1`: обходит копию, читая
  только метаданные (файлы не открываются, в копию ничего не пишется), и пишет в общую папку
  `ydisk-copy-list.jsonl` (строка на файл или папку: путь от корня копии как на диске, размер,
  время, атрибуты, `bytes_present`) и сводку `ydisk-copy-list.meta.json`. В ВМ —
  `/mnt/host/…`, в контейнерах `web` и `worker` — `/host/…`; читает `CopyList` из
  `@contentops/legacy`.
- Обновлять перед каждой партией импорта: `ssh winpc 'Start-ScheduledTask
  ContentOps-CopyList'` (≈ 3 с); готово, когда в сводке новое `finished_at`. Журнал —
  `C:\vm\contentops\logs\copy-list.log`. Ставится вместе с остальными задачами
  (`register-tasks.ps1`).
- Байты на месте — у файла нет `RECALL_ON_DATA_ACCESS` (0x400000, в том числе у частично
  скачанных), `RECALL_ON_OPEN` (0x40000), `OFFLINE` (0x1000) и `SPARSE_FILE` (0x200: заглушка
  разрежена, скачанный файл — нет). Остальное, всё, чего нет в списке, и файлы, чей размер не
  совпал с API, идут через API (SPEC §6.3). Папки с `RECALL_ON_OPEN` / `OFFLINE` не обходятся
  (`listed: false`): их обход позвал бы клиент.
- В списке настоящие имена (есть ники фанов): он лежит только в общей папке хоста; в git, PR
  и отчёты — только итоги.
- Замер 30.10.2026: 16 480 файлов, 545 папок, 1 446 GB; байты на месте у 11 218 (1 236 GB),
  заглушек 5 262 (210 GB), из них 2 378 (107 GB) — в закреплённых папках; обход — 2,3 с. Все
  11 218 файлов с байтами видны в `/mnt/ydisk` с тем же размером.

## Оригиналы: два места

- Правило владельца 24.11.2026 и таблица мест — SPEC §9.4. Решает только ContentOps: он сам
  пишет копии (ниже, «Копирование в ВМ») и проверяет их (ниже, «Проверка в ВМ»), ПК
  освобождает то, что отдаёт маршрут (ниже, «Освобождение на ПК»), а диск ВМ — сам ContentOps
  (ниже, «Освобождение в ВМ»).
- Входы кладутся в общую папку хоста `C:\vm\contentops\host\originals\` (в контейнере
  `worker` — `/host/originals/`) на Windows от `dmsrg` (у него rclone и его конфиг):
  - список MEGA старого Я.Диска Лоры —
    `rclone lsjson -R --files-only mega:originals/lora/yadisk > C:\vm\contentops\host\originals\mega-lora-yadisk.json`
    (pwsh 7 пишет UTF-8; BOM, UTF-16 и CRLF команда тоже читает);
  - ночная сверка `verify-mega.ps1` — папка `C:\gosling\mega-copy\verify` целиком
    (`Copy-Item -Recurse`: время файлов сохраняется, а время `<корень>.ya.md5` — начало
    сверки корня);
  - манифест Ари — `C:\gosling\mega-copy\ari-manifest.tsv`.
- В ВМ сначала без `--yes` (только счёт того, что запишется), затем с ним:

  ```sh
  cd /opt/contentops
  docker compose exec -T worker node dist/ops.js originals seed lora \
    --mega /host/originals/mega-lora-yadisk.json --checks /host/originals/verify
  docker compose exec -T worker node dist/ops.js originals seed ari \
    --manifest /host/originals/ari-manifest.tsv
  docker compose exec -T worker node dist/ops.js originals status
  ```

- `seed` пишет только `original_copies` и одну строку журнала, повтор ничего не меняет.
  Источники — из базы: проверены, если импорт прочёл байты и они совпали с суммой облака.
  Копия в MEGA проверена, только если в сверке строка `=`, её MD5 совпал с MD5 ревизии, размер
  узла тот же и узел не новее сверки; почему остальные нет — `mega.unchecked`
  (`md5_not_of_revision`, `size_differs`, `node_newer_than_check`, `check:*`, `no_check`).
  Новый узел по тому же пути при следующем `seed` снимает проверку. Папка MEGA списка — по
  умолчанию `originals/<модель>/yadisk` (`--mega-root`), манифеста — `originals/<модель>`
  (`--manifest-root`).
- `status` — по каждой модели: оригиналы, надёжны, решены, можно освобождать (`totals`); то же
  по месту на ПК (`holders`: `yandex_disk` — копия Я.Диска, `dropbox` — файлы Dropbox модели,
  у Ари их копия — `E:\Ari`, `web_upload` — загрузки на нашем диске); почему не решены
  (`undecided`); строки по облакам (`places`). Имён и путей в выводе нет.
- В общей папке настоящие имена: они остаются там, в git и отчёты — только итоги.

### Проверка в ВМ

- Роль `worker` сама проверяет копии (SPEC §9.4): `originals_check` раз в 10 минут (проход не
  дольше 30 минут) качает копию из MEGA или из Dropbox модели обратно один раз и сравнивает
  MD5, SHA-256 и хеш Dropbox с суммами оригинала (копию в Dropbox — без скачивания, когда хеш
  Dropbox оригинала уже известен); `originals_audit` раз в сутки (03:00 по Москве) только
  читает списки Я.Диска, Dropbox и MEGA: кто на месте, кто пропал две ночи подряд, сколько
  свободно. Работы — в своём слоте, по одной; внутри прохода — `ORIGINALS_STREAMS` потоков
  (по умолчанию 8); медленный MEGA не держит забор.
- rclone в образе свой (v1.76.1). Его запускает сам `worker` (`rclone rcd` на
  сокете в закрытой папке), только когда есть конфигурация; без неё проверка спит.
- Положить конфигурацию (делает владелец, один раз):
  1. в ВМ — папка с записью для пользователя контейнера:
     `sudo install -d -m 0700 -o 1000 -g 1000 /srv/rclone` (другая — `RCLONE_DIR` в `.env`);
  2. с ПК — из `C:\Users\dmsrg\AppData\Roaming\rclone\rclone.conf` только разделы
     `[mega]`, `[yadisk-lora]`, `[dropbox-lora]`, `[dropbox-ari]` в
     `/srv/rclone/rclone.conf` ВМ, затем `sudo chown 1000:1000 /srv/rclone/rclone.conf &&
     sudo chmod 600 /srv/rclone/rclone.conf`; промежуточную копию на маке удалить;
  3. `cd /opt/contentops && ops/up.sh` (папка монтируется в `worker` как `/rclone`,
     `RCLONE_CONFIG=/rclone/rclone.conf`).
  rclone пишет в этот файл обновлённые токены Я.Диска и Dropbox, поэтому папка с записью.
  Если после этого ПК или ВМ начнёт получать «token expired» по Я.Диску, у ВМ должна быть своя
  авторизация: `rclone authorize "yandex"` на машине с браузером и новый токен в раздел
  `[yadisk-lora]` файла ВМ. В конфигурации есть права записи в Dropbox моделей; `worker` пишет
  только своими тремя командами и только под оградой (ниже, «Копирование в ВМ»), любую другую
  запись отклоняет до отправки в rclone.
- Пути модели для rclone (`--model`, у каждой своё; JSON проверяется командой):

  ```sh
  docker compose exec -T worker node dist/ops.js policy originals.model_config --model lora \
    '{"yandex_disk":"yadisk-lora:","dropbox":"dropbox-lora:","mega":"mega:originals/lora","copies":{"yandex_disk":"yadisk","dropbox":"dropbox"},"dropbox_copies":{"yandex_disk":"Архив Я.Диска"},"exclude":{"yandex_disk":["_ydisk-test"],"dropbox":["Архив Я.Диска","Загрузки ContentOps"]},"pc":["ydisk_copy"]}'
  docker compose exec -T worker node dist/ops.js policy originals.model_config --model ari \
    '{"dropbox":"dropbox-ari:","mega":"mega:originals/ari","copies":{"dropbox":"Вне каталога"},"exclude":{"dropbox":["Загрузки ContentOps"]},"pc":["e_ari"]}'
  ```

  `yandex_disk`, `dropbox` — корень источника модели в rclone (по ним ночная сверка проверяет
  источники суммами из списка, из них копирование берёт байты); `mega` — папка копий модели в
  MEGA (под `originals/`); `copies` — куда в MEGA копирование кладёт каждый источник: новый
  оригинал сам получает строку копии `<mega>/<папка>/<путь в источнике>` (старые файлы Ари
  лежат под именами ContentOps по манифесту, `originals seed`; новые идут в `Вне каталога`, как
  у ночной копии ПК); `dropbox_copies` — копия источника в Dropbox самой модели
  `<папка>/<путь в источнике>` (у Лоры Я.Диск → `Архив Я.Диска`; папка — только одна из папок
  ContentOps); `exclude` — папки источника, которые не оригиналы: свои копии ContentOps в
  облаке модели («Архив Я.Диска» и «Загрузки ContentOps» в Dropbox) и пробы; их не считают, не
  копируют и не освобождают; `pc` — где модель лежит на ПК (`ydisk_copy` — копия Я.Диска на C:,
  `e_ari` — `E:\Ari`): эти файлы проверяются первыми. `off` вместо JSON — модель не
  проверяется.
- Включить и выключить (на экране «Интеграции» выключателя нет):

  ```sh
  docker compose exec -T worker node dist/ops.js originals on
  docker compose exec -T worker node dist/ops.js originals audit   # сверка сейчас, не ждать ночи
  docker compose exec -T worker node dist/ops.js originals check   # проход проверки сейчас
  docker compose exec -T worker node dist/ops.js originals copy    # проход копирования сейчас
  docker compose exec -T worker node dist/ops.js originals free    # освобождение диска ВМ сейчас
  docker compose exec -T worker node dist/ops.js originals off
  ```

  Выключено — работы встают с `switch_off:originals.enabled`, ничего не читают и не пишут;
  включение их отпускает. Модель выключается отдельно: `ops.js policy originals.model_config off --model …`.
- Что вышло: `ops.js originals status` (счёт по моделям и облакам), строка «Оригиналы» в
  «Настройки › Состояние» (раздел «Место и бэкап») с ▲ и причинами, итоги прогонов — в
  `work_operations.report` видов `originals_check`, `originals_copy` и `originals_audit` (в
  итогах нет путей). Логи — `docker compose logs -f worker | grep -E 'originals|rclone'`. У
  строки копии `error` говорит, почему она не проверена: `mismatch: …` — байты не те (повтор
  через сутки, ▲; копирование переносит их в `Копии/заменённые …` и пишет заново один раз),
  `mismatch: copy: …` — сам источник отдаёт не те байты (ничего не записано, ▲),
  `timeout: …` — облако не отдавало или не принимало байты (повтор через 30 минут),
  `absent: …` — копии под путём ещё нет (её пишет копирование), `no_source: …` — байт для копии
  нет: файл в облаке модели пропал или заменён (повтор через неделю), `failed: …` — прочее.
- Когда проверка в ВМ прошла две ночи без пропаж, ночной `verify-mega.ps1` на ПК больше не
  нужен: его итоги брал только `originals seed`.

### Копирование в ВМ

- `originals_copy` раз в 10 минут (проход не дольше 30 минут, `ORIGINALS_STREAMS` записей
  сразу) пишет копии, которых ещё нет (SPEC §9.4): в MEGA — источники моделей по `copies`
  (Dropbox Лоры → `originals/lora/dropbox/…`, Я.Диск Лоры → `originals/lora/yadisk/…`, новые
  файлы Ари → `originals/ari/Вне каталога/…`); в Dropbox Лоры — её Я.Диск по `dropbox_copies`
  (`Архив Я.Диска/…`, так продолжается `ydisk-dropbox.ps1`); каждая веб-загрузка обеих моделей —
  в MEGA `originals/<модель>/Загрузки ContentOps/<ГГГГ-ММ>/<id>_<имя>` и в Dropbox модели
  `Загрузки ContentOps/<ГГГГ-ММ>/<id>_<имя>`. Байты — из предзабора или блоба в ВМ, иначе облако
  → облако; на диск ВМ ничего не ложится.
- Уже лежащее под путём с размером оригинала не заливается заново: копия берёт его узел, байты
  сверяет проверка (у копии в Dropbox — по хешу Dropbox, если он известен). Другой файл под путём
  переносится в `Копии/заменённые <ГГГГ-ММ-ДД>/…` той же папки (у MEGA — `originals/<модель>/Копии/…`,
  у Dropbox — `<папка ContentOps>/Копии/…`), никогда не затирается.
- Ограда записи (в коде, до rclone): MEGA — только под `originals/`; Dropbox — только
  `Архив Я.Диска/` и `Загрузки ContentOps/`, и только пока папка есть в `exclude.dropbox` модели
  (выше) и в её `legacy.not_content.dropbox`; Я.Диск — никогда; удаляется только свой
  `<путь>.co-part` в MEGA и дубль командой владельца (ниже, «Дубли MEGA»); в Dropbox не удаляется
  ничего (неудачная часть уходит в
  `Копии/неверные <ГГГГ-ММ-ДД>/`). Папку не отделили — проход туда не пишет: `refused` в отчёте и
  ▲ «копия <модель>: в «…» не пишем» на «Состоянии». Отделить (делает владелец; Лоре нужна только
  вторая папка):

  ```sh
  docker compose exec -T worker node dist/ops.js policy legacy.not_content.dropbox --model lora \
    '{"paths":["Архив Я.Диска","Загрузки ContentOps"]}'
  docker compose exec -T worker node dist/ops.js policy legacy.not_content.dropbox --model ari \
    '{"paths":["Загрузки ContentOps"]}'
  ```

  и `exclude.dropbox` в `originals.model_config` (выше).
- Скопированное так считается проверенным в своём месте: через запись прошли и сошлись с
  оригиналом те самые байты, облако вернуло на них узел (у Dropbox — и свой хеш, равный
  посчитанному). Не те байты не дописываются вовсе: последний кусок ждёт, пока суммы не сойдутся.
- Скорость: `ORIGINALS_STREAMS` (по умолчанию 8; один поток MEGA — ~2 МиБ/с, десять — ~7 МиБ/с) и
  `ORIGINALS_BWLIMIT` — расписание `--bwlimit` rclone по Москве, по умолчанию `01:00,off 08:00,4M`
  (ночью без предела, днём 4 МиБ/с в каждую сторону, как у ночной копии ПК); оба — в `.env`.
  К MEGA — по HTTP (как у rclone по умолчанию): HTTPS-загрузки у провайдера пилота не идут.
- Что выводится: на ПК задачи `Gosling-MegaCopy` (`mega-copy.ps1`) и `Gosling-YdiskDropbox`
  (`ydisk-dropbox.ps1`, сейчас на паузе) — после двух ночей, когда `originals_copy` и
  `originals_audit` прошли без `failed`, `refused` и пропаж, и строка «Оригиналы» без ▲: на winpc
  `Disable-ScheduledTask Gosling-MegaCopy`, `Gosling-YdiskDropbox` остаётся выключенной, через
  неделю обе удаляются вместе с `C:\gosling\mega-copy` (манифест Ари и `verify` до того
  скопировать в `~/Documents/contentops/` на маке). До этого ПК и ВМ могут писать одно и то же: ВМ
  берёт уже лежащий файл размера оригинала, а не заливает второй. Но `mega-copy.ps1` уносит в
  MEGA весь Dropbox модели: прежде чем отделять `Загрузки ContentOps` у модели, при живой
  `Gosling-MegaCopy` в ней нужен `--exclude '/Загрузки ContentOps/**'` (у Лоры — в задании
  `lora-dropbox`, у Ари — в списке `NewFiles`), иначе веб-загрузки лягут в MEGA второй раз; и
  зеркалу Ари на E: (`ari_mirror.py` в `~/fansly/OS`) эта папка не нужна — исключить её там.

### Освобождение в ВМ

- `originals_free` раз в 30 минут (тот же слот и выключатель, облака не читает — решает реестр)
  удаляет с диска ВМ байты, которые не мастер, у надёжного оригинала (SPEC §9.1, §9.4):
  - веб-загрузку — когда обе её копии (MEGA и Dropbox модели `Загрузки ContentOps/…`) проверены и
    она решена (мастер проверен и не равен её байтам, или она отклонена, или алиас): сначала
    `raw_released_at` и `raw_archive_ref` (хеш и проверенные копии), черновик начинает отдавать
    мастер как исходник, затем блоб уходит. Загрузка, чьи байты и есть мастер, остаётся навсегда;
  - блоб без ссылок, чьи байты — надёжного оригинала (ревизия облака модели, отпущенная загрузка).
    Блоб неизвестного происхождения остаётся команде владельца `purge-blobs`.
  Удаление — по протоколу файлов под блокировкой хеша: ссылки, входы и выходы незавершённых работ
  и превью, которые ещё показывает черновик, перепроверяются под ней. Кто — «worker:originals»:
  строки `action_log` (`originals.release`, `originals.remove`) и `storage_operations` с владельцем
  `worker:originals:…`. Итог прогона — `work_operations.report` вида `originals_free`
  (`released`, `removed`, `removed_bytes`, `kept`).
- Предзабор (`/srv/tmp/staging`) после проверки мастера держится, пока оригинал не надёжен, —
  при включённой проверке, не для импорта старого корпуса, не дольше 24 ч с проверки мастера и не
  больше 20 GB удерживаемых (сверх — уходят старые, копия в MEGA тогда идёт из Dropbox):
  `ops.js policy originals.staging_hold '{"hours":24,"gb":20}'`. Удерживаемое входит в
  `FETCH_AHEAD_GB`: пока копии не догнали, забор видео ждёт («предзабор полон»). В логе `worker` —
  `staging: N sources (… bytes) held until their copies are checked`.
- До выкатки: на модели должны быть `originals.model_config` и включённая проверка, иначе ничего
  не освобождается. Отклонённые и алиасы веб-загрузок с `0030` держатся до двух копий и больше не
  попадают в `purge-blobs`.
- Удалённое с `data.vhdx` возвращается на C: ночным сжатием (ниже, «Место»); сколько удалено —
  `GET /api/v1/admin/originals/vm-freed` (владелец и агент ПК) и «ВМ N ГБ» в строке «Оригиналы».

### Освобождение на ПК

- Маршрут `GET /api/v1/admin/originals/release?model=lora&holder=ydisk_copy` (копия Я.Диска) и
  `…?model=ari&holder=e_ari` (`E:\Ari`) отдаёт партию того, что можно освободить, по свежему
  списку держателя в общей папке (`/host` у `web`, `ORIGINALS_HOST_DIR`); пустой ответ говорит
  почему (`blocked`: `switch_off`, `list_stale`, `list_errors`, `client_running`,
  `session_running`, …). Видят только владелец и агент ПК.
- Задачи Windows (`ops/winpc/ContentOps-Originals.ps1`, ставит `register-tasks.ps1`):
  - `ContentOps-Originals-YDisk` — от `dmsrg` (клиент — приложение рабочего стола, задача
    работает, пока `dmsrg` вошёл), при входе и каждые 20 мин: список копии → маршрут → снять
    PINNED со всей копии → UNPINNED разрешённым файлам (их байты на месте, размер и время те
    же) → клиент, пока байты не уйдут (≤ 60 мин), закрыть, убрать автозапуск, служба — Manual
    → снова список. Сеанс — в `C:\vm\contentops\host\originals-host.json` (`running`,
    `released_total`). Клиент, запущенный не задачей, она не трогает. Ставится выключенной
    без `-Enable`; с `-Enable` выключает старую `Gosling-YdiskFree` (`free-verified.ps1`,
    `unpin.ps1` в `C:\gosling\mega-copy` больше не нужны; задачу можно удалить после проверки
    первой партии).
  - `ContentOps-Originals-Ari` — от SYSTEM, каждые 20 мин: свой список `E:\Ari`
    (`ari-copy-list.jsonl` и `.meta.json` в общей папке, с `removed_total`) → маршрут →
    удалить файл, если он внутри корня типа, не в `_опись`, размер и время те же, не менялся
    24 ч и сумма Dropbox его байтов равна сумме ревизии → опустевшие папки (корни типов и
    `_опись` остаются) → снова список. **Выключена даже с `-Enable`**: включается после того,
    как на маке выкачена правка `ari_mirror.py` из PR #45 репо `~/fansly/OS` (`--sync-to`
    берёт архив из Dropbox, `--move` терпит пропавшую папку на E:), командой
    `pwsh -NoProfile -File C:\vm\contentops\ops\register-tasks.ps1 -Enable -EnableAri`;
    дальше повтор `register-tasks.ps1` её не выключает.
  - Журнал обеих — `C:\vm\contentops\logs\originals.log`. Первая партия держателя — 50 файлов
    (`originals.release_batch`, `first_files`), дальше 200 файлов и 50 GB
    (`ops.js policy originals.release_batch '{"files":200,"bytes":50000000000,"first_files":50}'`).
- Агент ПК — один раз, в ВМ и на маке:

  ```sh
  ssh contentops-vm 'cd /opt/contentops && docker compose exec -T worker node dist/ops.js \
    agent "ПК" --role reader --models lora,ari --token' | jq -r .token > ~/.originals-agent.token
  scp ~/.originals-agent.token winpc:C:/vm/contentops/secrets/originals-agent.token && rm ~/.originals-agent.token
  ssh contentops-vm 'cd /opt/contentops && docker compose exec -T worker node dist/ops.js \
    originals host-agent "ПК"'
  ```

  Токен лежит только в `C:\vm\contentops\secrets\` (SYSTEM, администраторы и `dmsrg`; не в
  общей папке и не в git). Нужны включённые «Агенты» (`ops.js switch agents enabled=on`).
- Остановить: `ops.js originals off` (выключатель `originals.enabled`: маршрут сразу пуст),
  или `ops.js originals host-agent --off` (токен ПК больше не принимается), или на winpc
  `Disable-ScheduledTask ContentOps-Originals-YDisk` / `ContentOps-Originals-Ari`. Сеанс,
  оборванный посреди, следующий прогон закрывает сам: клиент, автозапуск, `running: false`.

### Дубли MEGA

- В `mega:originals/lora/yadisk` рядом с каноническими копиями лежат файлы, которые ночная копия
  ПК когда-то залила из копии Я.Диска на C: под именами Windows (`:` → `-`, пробел в конце части
  пути → `-`): 24.11.2026 там 17 577 файлов / 2 019 GB против 17 224 / 1 468 GB на Я.Диске, лишних
  356 (~513 GiB). Удаляет их команда владельца `originals mega-dedupe` (SPEC §9.4, «Дубли MEGA»;
  «да» владельца 24.11.2026): дубль уходит навсегда, мимо корзины, только когда байты и его, и
  канонической копии (скачиванием) дали MD5 ревизии Я.Диска. Неоднозначное и необъяснённое
  остаётся. `rclone cleanup` не запускать: он чистит всю корзину аккаунта.
- Когда: после освобождения копии Я.Диска на ПК (выше) — команда качает из MEGA все дубли
  (~513 GiB) и те канонические копии, что ещё не проверены (их проверяет и сама работа
  `originals_check`; 24.11.2026 проверено 3 367 из 17 224). Сколько скачает — `pairs.download` в
  сухом прогоне; на ~7 МиБ/с 513 GiB — около 21 часа. У команды свой rclone рядом с rclone
  `worker`: `ORIGINALS_STREAMS` и `ORIGINALS_BWLIMIT` из `.env` — у каждого свои.
- Сначала без `--yes` (только счёт и байты: ничего не качается и не пишется), с `--list` — с
  путями (настоящие имена: в файл в ВМ, не в git и не в отчёты); затем с `--yes` в фоне, чтобы
  обрыв ssh его не остановил:

  ```sh
  cd /opt/contentops
  docker compose exec -T worker node dist/ops.js originals mega-dedupe lora
  docker compose exec -T worker node dist/ops.js originals mega-dedupe lora --list > ~/mega-dedupe-plan.json
  nohup docker compose exec -T worker node dist/ops.js originals mega-dedupe lora --yes \
    > ~/mega-dedupe.json 2> ~/mega-dedupe.log &
  tail -f ~/mega-dedupe.log    # «mega-dedupe: 12 / 356 pairs, deleted 10 (14.2 GiB), …»
  ```

- Ждём в сухом прогоне: `pairs.files` 356, `pairs.bytes` ~513 GiB, `skipped` пуст. Причины в
  `skipped`, если есть: `unexplained` — ничем не объясняется, `ambiguous` — имя Windows двух путей
  Я.Диска, `size_differs` — другой размер, `no_canonical` — канонической копии нет в MEGA (тогда
  «дубль» — единственная копия), `canonical_not_in_ledger`, `listed_twice`, `no_md5`,
  `no_revision`, `ledger_node`. Всё это команда не трогает; разбирает владелец по `--list`.
- Итог `--yes`: `deleted` (файлы и байты), `not_deleted` по причинам (`duplicate_mismatch`,
  `canonical_mismatch` — байты не те, ▲ разобрать; `node_changed`, `canonical_changed`,
  `refused` — под путём уже другой узел; `stalled`, `failed` — повтор), `gone` — уже не было,
  `canonical_verified` — канонических копий проверено попутно (проверка остаётся в таблице,
  `verified_by = 'ops:mega-dedupe'`), `downloaded`, `stopped`. Прогон — одна строка журнала
  «Дубли MEGA: lora» с путями и узлами удалённого. Повтор находит, что осталось; два прогона
  сразу не идут.
- Остановить: `sudo pkill -INT -f 'dist/ops.js originals mega-dedupe'` в ВМ — новые пары не
  начинаются, уже отправленное удаление доходит, прогон пишется в журнал; повтор продолжит.
- Проверка после: на ПК `rclone lsf -R --files-only mega:originals/lora/yadisk | Measure-Object`
  — 17 224 и то, что осталось в `skipped`; `rclone about mega:` — минус ~513 GiB.

## Перезагрузки, питание, память

- Windows Update: установка ежедневно в 04:00, перезагрузка через 15 мин после установки,
  активные часы 06–23 (с 29.10). Первое обновление по новому окну — проверить около 11.11.
- ВМ стартует с Windows сама, без входа (задержка 30 с); при выключении ПК гость
  выключается штатно; авточекпоинтов нет. Плановый тест перезагрузки пройден 29.10.
- Fast Startup выключен: гибернации нет (`powercfg /a`), `HiberbootEnabled` = 0 (было 1,
  исправлено 30.10). BIOS `Restore on AC power loss = Power On` удалённо не проверить —
  смотрит владелец на самом ПК.
- С 18.11.2026 у ВМ 16 GB и 24 vCPU (было 8 GB и 16; у ПК 32 GB и 24 потока, Windows остаётся
  около 5 GB свободных) — слово владельца 18.11: «ускорить всё максимально». В `.env` —
  `ENCODE_JOBS=1` и `VIDEO_CPUS=18`: один кодер 4K теперь идёт без swap (18.11 — 6,0 GB у FFmpeg,
  вся ВМ 7,7 GB; без кодеров — 1,5 GB), а два на пике берут 17,7–19,3 GB (SPEC §12.2) и в 16 GB
  не помещаются — два кодера по-прежнему только при 22 GB. 18 ядер видео и 4 ядра изображений
  оставляют серверу и базе два ядра из 24.
  На время пересборки превью всей библиотеки (SPEC §9.1; 17–18.11, 2 763 превью за 16 часов)
  стояли `ENCODE_JOBS=4` и `VIDEO_CPUS=24`: четыре сборки превью берут около 5 GB и около
  21,5 ядра из 24 (три — около 20,5). Так можно снова, пока в очереди только превью: мастер,
  пришедший в это время, занимает одно из четырёх мест, а два мастера 4K сразу уйдут в swap —
  после пересборки число кодеров возвращается к одному. Ниже — как было до этого.
- Память ВМ статическая. С 14.11.2026 — снова 8 GB и `ENCODE_JOBS=1` (Ари хватает одного
  кодера, ≈ 7 GB): 14.11 у ВМ было 8 GB, а в `.env` оставалось `ENCODE_JOBS=2` — два кодера
  на 8 GB уходят в swap, число кодеров возвращено к одному. 12.11.2026 на время импорта
  кастомов Лоры ставили 22 GB и `ENCODE_JOBS=2` (слово владельца 12.11: «бери Лору»; у Windows
  остаётся ≈ 2 GB); память и число кодеров меняются только вместе. Три кодера на этом
  ПК не помещаются: 23.9 GB и swap (`docs/reference/compression.md`, «JOBS и `lp`»), на 8 GB
  один 4K-кодер уходит в swap. Смена: `ENCODE_JOBS` в `.env`; на winpc —
  скриптом-файлом (`powershell -File`; через stdin блок `try` не исполняется): выключить
  сторожа, `Stop-VM contentops; Set-VMMemory contentops -StartupBytes 22GB; Start-VM
  contentops`, включить сторожа; после загрузки — `ops/up.sh`. Динамическая
  память не годится: добавляет ≈ 1 GB за 10+ с, рывок кодера убивает OOM (проверено 29.10).
- Swap в ВМ — `/swapfile` 8 GiB на системном диске (SPEC §12.2): рывок памяти замедляет
  кодер, а не убивает его. Ставит `ops/vm/setup-disks.sh` (строка в `/etc/fstab`, переживает
  перезагрузку); место выделено `fallocate` без записи, `os.vhdx` растёт, только когда
  страницы реально уходят в swap; на работающей ВМ включается без перезапуска (`swapon`).
  Включён 30.10 так (`setup-disks.sh -- swap`): активен, `swapfile.swap` в `swap.target`.
- WSL — только разработка: потолок `.wslconfig` 2 GB, 4 CPU, swap 4 GB; сборки и тесты — на
  Mac и в CI. Keep-alive WSL пилоту не нужен.
- Клиент Я.Диска: автозапуск убран (29.10, значение —
  `C:\Users\dmsrg\yandex-autostart-backup-2026-10-29.txt`), служба `YandexDiskUpdateService`
  — Manual. Обновление 13.10 вернуло автозапуск: после любого обновления клиента проверить
  `HKCU\…\Run` и тип службы. Клиент запускает и закрывает только задача
  `ContentOps-Originals-YDisk`; после каждого сеанса она сама убирает автозапуск и ставит
  службе Manual.

## Сторож `ContentOps-Watchdog`

- Задача Windows (SYSTEM, при загрузке и каждые 5 мин) запускает
  `C:\vm\contentops\ops\ContentOps-Watchdog.ps1`; ставит её вместе с `ContentOps-Space` и
  `ContentOps-Compact` `ops/winpc/register-tasks.ps1` (копирует скрипты туда же и печатает
  проверку настроек хоста): `scp ops/winpc/*.ps1 winpc:C:/vm/contentops/ops/`, затем
  `ssh winpc 'pwsh -NoProfile -File C:\vm\contentops\ops\register-tasks.ps1 -Enable'`.
- Выключенную ВМ (`Off`) включает на каждой проверке, пока не включится, без счётчика
  неудач и без «раз в час». Неудачный старт — одна строка журнала с причиной и памятью хоста:
  `start failed: … Not enough memory in the system to start the virtual machine …; VM Off;
  host memory 1.1 GB available, 0.0 GB modified`. Не включает, пока Windows сама
  выключается (событие 1074 после загрузки, за последние 30 мин).
- Работающую проверяет по `http://contentops.tail1d911a.ts.net/healthz` (после включения
  HTTPS — адрес `-HealthUrl` при регистрации). После трёх неудач подряд — штатное выключение
  гостя (через 3 мин — принудительное) и старт; не чаще раза в час и не раньше часа после
  того, как сторож включил выключенную ВМ: свежую загрузку не обрывает. Пауза, сохранённое
  или «критическое» состояние (например, кончилось место на C:) — только запись в журнал.
  Пока на самом ПК не работает Tailscale, неудачи не считаются: перезапуск ВМ не помог бы, а
  долгое кодирование оборвал бы.
- Полный диск: пока на C: или E: свободно меньше 50 GB (или диска нет), сторож ВМ не
  включает и не перезапускает, в журнале — `start skipped: C: 42.1 GB free (below 50 GB)`
  (у работающей — `restart skipped: …`).
  Hyper-V при полном C: или E: ставит ВМ на «критическую» паузу; по умолчанию через 30 мин
  выключает её, а сторож включил бы снова — круг жёстких выключений базы без бэкапа. Поэтому
  пауза держится сутки (`AutomaticCriticalErrorActionTimeout` 1440 мин — предел Hyper-V: 1441
  и больше он отвергает с `0x80041008`; на работающей ВМ меняется; ставит
  `register-tasks.ps1`, проверка — `Get-VM contentops | fl AutomaticCriticalError*`). Не
  освободили место за сутки — ВМ выключится один раз, и сторож её не включит.
  Освободив место, ВМ продолжают `Resume-VM contentops`.
- Журнал — `C:\vm\contentops\logs\watchdog.log`, счётчик и время последнего старта —
  `watchdog-state.json` рядом.
- Включает выкатка (`register-tasks.ps1 -Enable`; без `-Enable` задача регистрируется
  выключенной). На время работ с ВМ руками — `Disable-ScheduledTask ContentOps-Watchdog`,
  иначе он включит выключенную ВМ на ближайшей проверке (до 5 мин); сжатие выключает и
  включает его само. Без диска E: `/healthz` красный, и перезапуск ВМ не поможет: на это
  время сторожа выключить.
- Решение проверки — функция `Get-WatchdogDecision` без побочных действий. Подключённый через
  `. .\ContentOps-Watchdog.ps1 -LogDir <временная папка>` скрипт только объявляет функции:
  так решение прогоняется на подставных состояниях, не трогая ВМ (06.11.2026: выключенная ВМ
  включается на каждой проверке, «раз в час» — только для перезапуска работающей).
- Проверено 30.10: запуск от SYSTEM (имя в tailnet находится, неудача засчитана), штатный
  перезапуск — гость выключился за 6 с, диски смонтировались сами. Порог места: сторож под
  Windows PowerShell 5.1 с `-MinFreeGB 100000` записал `restart skipped: C: 532.5 GB free, E:
  350.9 GB free (below 100000 GB)`, ВМ осталась Running.

## Проверки стека (этап 6)

- **Smoke** — `ops/smoke.sh` в `/opt/contentops`, ≈ 10–20 с. Снаружи: `/healthz` на loopback и
  по адресу tailnet, все шесть служб. Затем набор в контейнере образа, через nginx: чтение
  каждого раздела всех моделей (библиотека, сводка страниц, поиск, карточка, миниатюра,
  журнал, план, заказы, промо, «Сверить», «Приехало», разбор старого, состояние, счётчики,
  интеграции Hub, Я.Диск, Dropbox) и одно скачивание небольшого файла с квитанцией. Запись —
  только в модель `smoke` «Проверки»: две крошечные PNG (градиент, без людей) через tus →
  приёмка SET и CUS → заказ создан, сдан этим CUS и закрыт (повтор с тем же ключом
  идемпотентности отдаёт тот же ответ) → две строки плана, отметка и отмена → подборка
  промо, ZIP передачи «Проверочному подрядчику», «передано». Каждый прогон — новые строки,
  ничего не удаляется. Таблица `ok / warn / skip / FAIL`, выход 0/1; `--reads-only` — без
  записи. Внешние модели и ИИ не нужны.
- Один раз перед первым прогоном: `ops/smoke.sh --setup --token`. Это модель `smoke` обычным
  bootstrap (две вымышленные страницы Fansly без Hub, канал промо, без источников, счётчики
  без легаси), «Проверочный подрядчик», агент «Смоук-проверки» (роль КМ, все модели) и его
  токен — один раз в stdout, прежние токены этого агента отзываются. Токен — в `.env`
  строкой `SMOKE_TOKEN=`. Повтор без `--token` ничего не меняет, только добавляет агенту
  новые модели. Агенты работают, пока владелец держит включёнными «Агенты» (Настройки ›
  Интеграции); иначе прогон падает на «agent token». Модель `smoke` видна владельцу в списке
  моделей, КМ — нет.
- **Восстановление** — `ops/smoke-recovery.sh`, только по требованию: каждая проверка ломает
  стек на минуту-две. В ВМ годятся `worker` (SIGKILL воркера посреди `verify-blobs`: одна
  строка блобов держится блокировкой, работа ждёт на ней; после убийства новый воркер ждёт
  конца аренды 60 с, забирает работу со следующим поколением и доводит; одна строка, каждый
  блоб посчитан раз), `db` (`docker compose stop db`, затем `start db`: `/healthz` красный,
  потом зелёный, web и воркеры переподключаются сами, smoke проходит, ничего не потеряно) и
  `restart` (весь стек `stop` + `ops/up.sh`: одна строка на поток и интервал, без дублей,
  работ с мёртвой арендой нет, smoke-чтение проходит). Только локально, с `--local`: `offline` (Hub и
  Я.Диск на закрытом порту → интеграции «недоступен», smoke с записью проходит) и `mounts`
  (развилка `ops/up.sh` без диска: воркеры стоят, `/healthz` 503 `volumes`, после возврата
  диска — зелёный). С `--local` скрипт отказывается там, где в `.env` задан
  `REQUIRE_HOST_MOUNTS`, — это ВМ.
- Локальный стек на Mac — тот же `docker-compose.yml` и `ops/up.sh` со своим `.env`:
  `COMPOSE_PROJECT_NAME`, свои `PROXY_PORT` и `STACK_SUBNET`, папки во временном каталоге,
  пустой `REQUIRE_HOST_MOUNTS`, `MOUNT_PROPAGATION=rprivate` (в Docker Desktop нет rslave),
  `VIDEO_CPUS`/`IMAGE_CPUS` не больше ядер Docker. Docker Desktop (virtiofs) ломает жёсткие
  ссылки: блоб веб-загрузки отвечает `ESTALE` во всех контейнерах, поэтому `/srv/content`
  локально — том Docker через второй файл compose в `COMPOSE_FILE` (метку
  `.contentops-volume` в нём ставят один раз руками).

## После перезагрузки

- Windows: `ssh winpc 'pwsh -NoProfile -Command -' < ops/winpc/after-reboot-check.ps1` — время
  и причина загрузки (события 1074 / 6008 / 41, ночное окно 00–06), установки Windows Update
  и ждущая перезагрузка, ВМ Running и её heartbeat, задачи `ContentOps-Watchdog`,
  `ContentOps-Space` и `ContentOps-Compact` (включены, отработали после загрузки, код 0, хвост
  журнала сторожа),
  Tailscale на ПК, `/healthz` по tailnet, клиент Я.Диска не запущен, автозапуска в `Run` нет,
  `YandexDiskUpdateService` — Manual, свободно на C: и E:.
- ВМ: `ssh contentops-vm 'cd /opt/contentops && ops/vm/after-reboot-check.sh'` — загрузка и
  чистое выключение перед ней, шесть монтирований, общие папки Windows (`/mnt/host` со свежим
  `space.json`, `/mnt/ydisk` смонтирована — файлы копии не читаются), Docker и все службы,
  `/healthz` на loopback и по tailnet, `tailscale serve`, работы, взятые воркерами после
  загрузки, и их последний пульс, работы с мёртвой арендой, очередь, последний опрос Hub и
  скан Я.Диска/Dropbox.
- Оба скрипта только читают (БД — в транзакции только для чтения), выход 1 при FAIL.
  Первая проверка по ночному окну — после обновления около 11.11.
