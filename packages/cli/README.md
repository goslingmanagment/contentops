# contentops

The ContentOps API from the command line, for agents (SPEC §11.2). Every command is a
route of the table in `packages/contracts/src/api/routes`; nothing is written per route.
Runs from a copy of the repo after `pnpm install`, no build:

```sh
pnpm contentops <area> <name> …              # from the repo root
node packages/cli/bin/contentops.mjs …       # from anywhere
```

## Environment

| Variable | Meaning |
|---|---|
| `CONTENTOPS_URL` | server address without `/api/v1`; default `http://127.0.0.1:3000` (`pnpm dev:server`) |
| `CONTENTOPS_TOKEN` | agent token, sent as `Authorization: Bearer` |

## Syntax

```
contentops <area> <name> [--<param> value …] [--body @file.json | --body - | --body '<json>']
           [--json] [--wait [--timeout <s>]] [--if-match N] [--idempotency-key K] [--out <file>]
contentops <area> <name> --help     path params, query keys, body JSON Schema (--json for a machine)
contentops routes [--json]          every route: area.name, method, path; and the aliases
contentops help
```

- Path params and query keys are flags named as in the route: `--model lora --id PPV-073`.
  A query key may repeat (`--tag lace --tag dance`). Any other flag is a usage error.
- `--body`: a file (`@file.json`, relative to where you run it), stdin (`-`) or inline JSON.
- stdout gets only the result JSON: indented, or one line with `--json`. Everything else
  (keys, progress, errors) goes to stderr.
- An API error prints `code: message` to stderr; with `--json` its body
  `{code, message, details?, request_id}` also goes to stdout.
- A route that answers with a file (`media.*`) needs `--out <path>`; stdout gets
  `{file, size_bytes, content_type}`.

## Idempotency and versions

Every changing call sends one `Idempotency-Key` per run and prints it to stderr:
`idempotency-key: 3f0c…`. To repeat the same intent after a lost answer or a network error,
run the command again with `--idempotency-key <that key>`. The server replays the stored
answer. For `plan confirmPosts` the server always uses the chat and the original proposal
message as the key. A repeat cannot restore a revoked approval.

Changes of a versioned record need `--if-match <version>` (the `version` of the record you
read); a stale one answers 412, a missing one 428.

## Long operations: `--wait`

A 202 answer carries `{kind: "operation", operation_id, status_url}`. Without `--wait` the
command prints it and exits 0. With `--wait` it polls the status address (0.5 s, growing to
5 s), prints progress to stderr and the finished operation to stdout. `--timeout <s>`
(default 600) gives up with exit 2; the work goes on, and repeating the command with the
same `--idempotency-key` (or `contentops operations get … --wait`) follows it again.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | success; or accepted (202) without `--wait` |
| 1 | domain error: 400, 404, 409, 412, 422, 428, 429, or a failed operation |
| 2 | access or connection: 401, 403, 5xx, network failure, an answer outside the contract, `--wait` timeout |
| 64 | usage: the command cannot become a request (unknown command or flag, missing param or body, bad JSON) |

## Examples

```sh
export CONTENTOPS_URL=http://127.0.0.1:3000 CONTENTOPS_TOKEN=…

# Read a page's week norm
pnpm contentops plan norm --model lora --account lora-1 --json

# Change it: the version from the read, the body from a file
pnpm contentops plan updateNorm --model lora --account lora-1 --if-match 4 --body @norm.json

# Start a long operation and wait for its result
pnpm contentops admin verifyBlobs --wait --timeout 900 --json

# The routine customs-daily: is there an order for this card? (exit 1 `not_found` — no)
pnpm contentops orders find --model lora --tg https://t.me/c/2627984998/12/9844 --json

# A new card: the order from the card's fields (see `orders create --help` for the body)
pnpm contentops orders create --model lora --body @order.json --json

# «Копии кастомов»: the bytes of a custom outside its folder, open ones or what came since
pnpm contentops inbox alerts --model ari --state open --json
pnpm contentops inbox alerts --model ari --state all --since 2026-11-10T00:00:00Z --json

# Mark up a group of «Приехало»: the next group without a current markup, its fields with
# `inbox update`, the verdict with `inbox mark` by the group's version (`--body 'null'` clears).
# The markup must describe EVERY file (`inbox get` lists the keys), a video by its picture and
# its sound, or the server answers 422 `markup_incomplete` with the missing keys.
pnpm contentops inbox list --model ari --markup missing --json
pnpm contentops inbox update --model ari --group <id> --if-match 3 \
  --body '{"type":"custom","title":"Picnic in the park","tags":["picnic"]}'
pnpm contentops inbox mark --model ari --group <id> --if-match 4 --body @markup.json
# markup.json: {"sure":false,"question":"Это заказ K-12?","reason":"ответ на карточку заказа",
#   "not_content":false,"checks":[{"ok":false,"text":"Слышно имя","file_key":"<key>","at_s":222}],
#   "context":[],"files":[{"file_key":"<key>","look":"Одна у окна, …","sound":"Речи нет, музыка"}]}
```

## What an agent cannot do

The server answers an agent token 403 `forbidden` where a person must act (SPEC §11.1):
`plan approveWeek`, `plan revokeWeekApproval`, a `price_mills` in `plan createRows`
or a changed one in `plan updateRow`, `objects remove`, and `inbox dismissAlert` (the owner's
«Понятно» on a copy of a custom). A row without a price, an edit that leaves the price as it is,
and every read stay open to an agent.

## Aliases

`src/aliases.ts` maps friendly commands onto routes. An alias declares its flags and turns
them into the route's flags and body; it may read other routes first through `context.read`.

| Command | Calls | Flags |
|---|---|---|
| `objects open` | `objects.get` | `--link` — object page link from the interface |
| `orders find` | `orders.get` | `--model`, `--tg` — link to the order card in Telegram, any spelling |
| `plan prepare-week` | `plan.prepareMany` | `--model`, `--week` (ISO, `2026-W46`), `--account` |
| `plan send-week` | `plan.sendMany` | `--model`, `--week`, `--account` |

The order's address in other `orders` commands is its `id` from `orders find`
(`--order tg-2627984998-12-9844`).

An alias may print its own report instead of the route's answer, and may call nothing when
it finds nothing to do (stderr says so, exit 0).

### An agent runs a week

A person replies to the exact list of posts in Telegram. The trusted reader checks
the reply and submits the signed row versions with `plan confirmPosts`. An agent
cannot use `plan approveWeek` or produce an approval with its own token.
Both commands below read the week first
(`plan week`), act only on the rows the server would take, and print every row of the page's
week with its outcome — `{rows: [{id, row, ok, code}]}`:

```sh
pnpm contentops plan prepare-week --model ari --week 2026-W46 --account ari-1 --json
# Hub prepares the drafts in the background; read the week again a minute later, then:
pnpm contentops plan send-week --model ari --week 2026-W46 --account ari-1 --json
```

- `prepare-week` prepares the rows that can be prepared and have no current draft; the others
  get `hub_off` (the page publishes by hand), `manual` (a mass message, a surface Hub does not
  publish), `pending` (Hub is busy with the row), `prepared` (the draft is current) or
  `not_ready` (marked, out, waiting for a file).
- `send-week` sends only the rows with `hub.agent_send.allowed`: free posts (FYP, a set or a
  life on the wall, a vault album) the owner approved, the draft prepared from that version,
  nothing found by Hub. The others keep the rule's reason — `not_approved`, `changed` (edited
  after the approval or after «Подготовить»: ask the owner or prepare again), `spent` (sent
  once: the owner approves again), `paid` (a price or a PPV on the wall), `kind` (a story, a
  mass message), `release`, `hub_findings` — or `hub_off`, `pending`, `not_prepared`,
  `not_ready`. These rows stay for a person.

## Uploading files

The bytes of a web upload go by tus, not through the route table: `apps/server/scripts/upload.ts`
sends them in 50 MB chunks (a second run for the same files continues from the accepted
byte) and then runs `inbox upload` itself, with the same `CONTENTOPS_URL` and
`CONTENTOPS_TOKEN`:

```sh
node apps/server/scripts/upload.ts lora teaser --target PPV-089 teaser.mp4
node apps/server/scripts/upload.ts lora other --type set frame-01.jpg frame-02.jpg
```
