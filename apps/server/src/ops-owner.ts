import { randomUUID } from 'node:crypto'
import { type AgentRole, AgentRoleSchema } from '@contentops/contracts/domain/agents'
import { ROLE_LABEL } from '@contentops/contracts/domain/people'
import {
  CONTRACTOR_FORMAT_LABEL,
  type ContractorFormat,
  ContractorFormatSchema,
} from '@contentops/contracts/domain/promo'
import {
  type Db,
  isSwitchOn,
  logAction,
  SYSTEM_ACTOR,
  type Tx,
  values,
  withActorTx,
} from '@contentops/db'
import { HUB_AGENT_CODE } from '@contentops/hub'
import { hash } from '@node-rs/argon2'
import { sql } from 'drizzle-orm'
import { closeHubPerson } from './auth/hub-people'
import {
  newSecret,
  sha256,
  TOKEN_PREFIX,
  TOKEN_PREFIX_LENGTH,
  temporaryPassword,
} from './auth/secrets'
import { applySwitches, switchesOf } from './handlers/integrations'
import { genderOfName } from './handlers/people'
import { modelNames, modelsByCodes } from './handlers/shared'
import { raiseCustomCopies } from './intake/custom-copies'
import { NOT_CONTENT_KEY, notContentKey } from './legacy/inputs'
import { MODEL_CONFIG_KEY, parseModelConfig } from './originals/config'
import { HOLD_KEY } from './originals/hold'
import { BATCH_KEY } from './originals/release'

/**
 * The owner's commands from the VM shell (`ops.js agent`, `ops.js switch`, ops/README.md): what
 * «Агенты и токены» and «Интеграции» do, for a stack whose owner has no browser session — the
 * operator's import agent, the orders routine's agent, the scan of a source, «Агенты». Owner
 * stays people only (DESIGN §4.19): the agent gets `manager` or `reader`. The journal shows
 * the changes as the system's (`ops`).
 */

const context = (action: string) => ({
  actor: SYSTEM_ACTOR('ops'),
  action,
  requestId: randomUUID(),
})

export interface OpsAgentResult {
  agent: string
  id: string
  role: AgentRole
  models: string[]
  created: boolean
  /** The new token, shown once; the agent's earlier tokens are revoked. */
  token: string | null
  agents_enabled: boolean
}

async function liveModels(tx: Tx, id: string): Promise<string[]> {
  const { rows } = await tx.execute<{ code: string }>(sql`
    SELECT m.code FROM principal_grants g JOIN models m ON m.id = g.model_id
     WHERE g.principal_id = ${id}::uuid AND g.revoked_at IS NULL AND m.archived_at IS NULL
     ORDER BY m.id`)
  return rows.map((row) => row.code)
}

async function newToken(tx: Tx, id: string, name: string): Promise<string> {
  const { rows: revoked } = await tx.execute<{ id: string; token_prefix: string }>(sql`
    UPDATE api_tokens SET revoked_at = now()
     WHERE principal_id = ${id}::uuid AND revoked_at IS NULL
    RETURNING id, token_prefix`)
  for (const token of revoked) {
    await logAction(tx, {
      modelId: null,
      subjectKind: 'api_tokens',
      subjectId: token.id,
      subjectLabel: name,
      before: { Токен: `${token.token_prefix}… · действует` },
      after: { Токен: `${token.token_prefix}… · отозван` },
    })
  }
  const secret = newSecret(TOKEN_PREFIX)
  const { rows } = await tx.execute<{ id: string }>(sql`
    INSERT INTO api_tokens (principal_id, name, token_hash, token_prefix)
    VALUES (${id}::uuid, ${name}, ${sha256(secret)}, ${secret.slice(0, TOKEN_PREFIX_LENGTH)})
    RETURNING id`)
  await logAction(tx, {
    modelId: null,
    subjectKind: 'api_tokens',
    subjectId: rows[0]?.id ?? null,
    subjectLabel: name,
    after: { Токен: `${secret.slice(0, TOKEN_PREFIX_LENGTH)}…`, Срок: 'бессрочно' },
  })
  return secret
}

/**
 * `ops.js agent <name> --role manager|reader --models a,b [--token]`: the agent by its name —
 * made when there is none, given the models it lacks (none taken away); another role is
 * refused (changed only in «Агенты и токены»). With `--token` a new token, once.
 */
export async function opsAgent(
  db: Db,
  input: { name: string; role: string; models: readonly string[]; token: boolean },
): Promise<OpsAgentResult> {
  const name = input.name.trim()
  if (!name) throw new Error('the agent needs a name')
  const role = AgentRoleSchema.safeParse(input.role)
  if (!role.success) throw new Error(`role ${input.role}: an agent is manager or reader`)
  if (input.models.length === 0) throw new Error('the agent needs --models')
  const result = await withActorTx(db, context('agent.ops'), async (tx) => {
    const models = await modelsByCodes(tx, input.models)
    const { rows: found } = await tx.execute<{ id: string; role: string }>(sql`
      SELECT id, role FROM principals
       WHERE kind = 'agent' AND disabled_at IS NULL AND display_name = ${name}
       ORDER BY id FOR UPDATE`)
    if (found.length > 1) throw new Error(`${found.length} agents are named «${name}»`)
    let id = found[0]?.id
    const created = !id
    if (id && found[0]?.role !== role.data) {
      throw new Error(`«${name}» is ${found[0]?.role}: the role changes in «Агенты и токены»`)
    }
    if (!id) {
      const { rows } = await tx.execute<{ id: string }>(sql`
        INSERT INTO principals (kind, login, display_name, role)
        VALUES ('agent', ${`agent-${randomUUID()}`}, ${name}, ${role.data})
        RETURNING id`)
      id = rows[0]?.id
      if (!id) throw new Error('agent insert returned nothing')
    }
    const { rows: granted } = await tx.execute<{ code: string }>(sql`
      INSERT INTO principal_grants (model_id, principal_id)
      SELECT m.id, ${id}::uuid FROM models m
       WHERE m.id = ANY(${sql.param(models.map((model) => model.id))}::uuid[])
         AND NOT EXISTS (SELECT 1 FROM principal_grants g
                          WHERE g.model_id = m.id AND g.principal_id = ${id}::uuid
                            AND g.revoked_at IS NULL)
      RETURNING (SELECT code FROM models WHERE id = model_id) AS code`)
    const now = await liveModels(tx, id)
    if (created || granted.length > 0) {
      await logAction(tx, {
        modelId: null,
        subjectKind: 'principals',
        subjectId: id,
        subjectLabel: name,
        after: { Имя: name, Роль: ROLE_LABEL[role.data], Модели: await modelNames(tx, now) },
      })
    }
    const token = input.token ? await newToken(tx, id, name) : null
    return { id, created, models: now, token }
  })
  return {
    agent: name,
    id: result.id,
    role: role.data,
    models: result.models,
    created: result.created,
    token: result.token,
    agents_enabled: await isSwitchOn(db, 'agents.enabled'),
  }
}

export interface OpsHubAgentResult {
  agent: string
  id: string
  /** The hub agent whose hub key now acts as this agent; `null` — none. */
  hub_agent: string | null
  agents_enabled: boolean
}

/**
 * `ops.js hub-agent <name> --code <hub code>` / `--off` — which local agent an agent's Agency Hub
 * key acts as (ecosystem package M2): the hub agent's code is linked to the existing agent of
 * that name, never a new one; its role, models, switch and journal are that agent's. One code —
 * one agent; `--off` takes the link away at once (the agent's own tokens stay).
 */
export async function opsHubAgent(
  db: Db,
  input: { name: string; code: string | null },
): Promise<OpsHubAgentResult> {
  const name = input.name.trim()
  if (!name) throw new Error('the agent needs a name')
  if (input.code !== null && !HUB_AGENT_CODE.test(input.code)) {
    throw new Error(`hub code ${input.code}: lowercase latin letters, digits and '-'`)
  }
  const result = await withActorTx(db, context('agent.hubKey'), async (tx) => {
    const { rows: found } = await tx.execute<{ id: string; hub_agent_code: string | null }>(sql`
      SELECT id, hub_agent_code FROM principals
       WHERE kind = 'agent' AND disabled_at IS NULL AND display_name = ${name}
       ORDER BY id FOR UPDATE`)
    if (found.length !== 1) {
      throw new Error(
        found.length === 0
          ? `no agent named «${name}»: make it first (ops.js agent)`
          : `${found.length} agents are named «${name}»`,
      )
    }
    const agent = found[0] as { id: string; hub_agent_code: string | null }
    if (input.code !== null) {
      const { rows: taken } = await tx.execute<{ display_name: string }>(sql`
        SELECT display_name FROM principals
         WHERE hub_agent_code = ${input.code} AND id <> ${agent.id}::uuid`)
      if (taken[0]) {
        throw new Error(
          `${input.code} already acts as «${taken[0].display_name}»: --off there first`,
        )
      }
    }
    if (agent.hub_agent_code !== input.code) {
      await tx.execute(sql`UPDATE principals SET hub_agent_code = ${input.code},
        row_version = row_version + 1 WHERE id = ${agent.id}::uuid`)
      await logAction(tx, {
        modelId: null,
        subjectKind: 'principals',
        subjectId: agent.id,
        subjectLabel: name,
        before: { 'Ключ хаба': agent.hub_agent_code ?? 'нет' },
        after: { 'Ключ хаба': input.code ?? 'нет' },
      })
    }
    return { id: agent.id }
  })
  return {
    agent: name,
    id: result.id,
    hub_agent: input.code,
    agents_enabled: await isSwitchOn(db, 'agents.enabled'),
  }
}

export interface OpsPersonResult {
  login: string
  id: string
  name: string
  role: AgentRole
  models: string[]
  /** Shown once, as «Люди и доступ» shows it; the person changes it at the first sign-in. */
  temporary_password: string
}

/**
 * `ops.js person <login> --name <имя> --role manager|reader --models <a,b>` — «Добавить человека»
 * of «Люди и доступ» (DESIGN §4.19) for a stack whose owner has no browser session: the КМ who
 * confirms the labels of stage 3. A taken login is refused: more models — `ops.js grant`, a new
 * password — `contentops-db reset-password`.
 */
export async function opsPerson(
  db: Db,
  input: { login: string; name: string; role: string; models: readonly string[] },
): Promise<OpsPersonResult> {
  const login = input.login.trim().toLowerCase()
  const name = input.name.trim()
  if (!login || !name) throw new Error('the person needs a login and --name')
  const role = AgentRoleSchema.safeParse(input.role)
  if (!role.success) throw new Error(`role ${input.role}: a person here is manager or reader`)
  if (input.models.length === 0) throw new Error('the person needs --models')
  const password = temporaryPassword()
  const passwordHash = await hash(password)
  return withActorTx(db, context('person.ops'), async (tx) => {
    const models = await modelsByCodes(tx, input.models)
    const { rows: taken } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM principals WHERE login = ${login}`)
    if (taken.length > 0) {
      throw new Error(
        `login ${login} is taken: more models — ops.js grant ${login} --models <a,b>, a new password — contentops-db reset-password`,
      )
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO principals (kind, login, display_name, gender, role, password_hash)
      VALUES ('human', ${login}, ${name}, ${genderOfName(name)}, ${role.data}, ${passwordHash})
      RETURNING id`)
    const id = rows[0]?.id
    if (!id) throw new Error('person insert returned nothing')
    await tx.execute(sql`
      INSERT INTO principal_grants (model_id, principal_id)
      SELECT m.id, ${id}::uuid FROM models m
       WHERE m.id = ANY(${sql.param(models.map((model) => model.id))}::uuid[])`)
    const now = await liveModels(tx, id)
    await logAction(tx, {
      modelId: null,
      subjectKind: 'principals',
      subjectId: id,
      subjectLabel: name,
      after: { Логин: login, Роль: ROLE_LABEL[role.data], Модели: await modelNames(tx, now) },
    })
    return { login, id, name, role: role.data, models: now, temporary_password: password }
  })
}

export interface OpsGrantResult {
  login: string
  id: string
  name: string
  /** The models the person has now; `added` — those this command gave. */
  models: string[]
  added: string[]
}

/**
 * `ops.js grant <login> --models <a,b>` — the models a person already there lacks, as «Люди и
 * доступ» gives them (DESIGN §4.19): none taken away, the role stays. Nothing to add — nothing
 * is written. The journal shows «Модели» before and after, as the screen writes it.
 */
export async function opsGrant(
  db: Db,
  input: { login: string; models: readonly string[] },
): Promise<OpsGrantResult> {
  const login = input.login.trim().toLowerCase()
  if (!login) throw new Error('grant needs a login')
  if (input.models.length === 0) throw new Error('grant needs --models')
  return withActorTx(db, context('person.grant.ops'), async (tx) => {
    const models = await modelsByCodes(tx, input.models)
    const { rows: found } = await tx.execute<{ id: string; name: string }>(sql`
      SELECT id, display_name AS name FROM principals
       WHERE kind = 'human' AND disabled_at IS NULL AND login = ${login}
       FOR UPDATE`)
    const person = found[0]
    if (!person) throw new Error(`no person ${login}: ops.js person ${login} --name … adds one`)
    const before = await liveModels(tx, person.id)
    const { rows: granted } = await tx.execute<{ code: string }>(sql`
      INSERT INTO principal_grants (model_id, principal_id)
      SELECT m.id, ${person.id}::uuid FROM models m
       WHERE m.id = ANY(${sql.param(models.map((model) => model.id))}::uuid[])
         AND NOT EXISTS (SELECT 1 FROM principal_grants g
                          WHERE g.model_id = m.id AND g.principal_id = ${person.id}::uuid
                            AND g.revoked_at IS NULL)
      RETURNING (SELECT code FROM models WHERE id = model_id) AS code`)
    const now = await liveModels(tx, person.id)
    if (granted.length > 0) {
      await logAction(tx, {
        modelId: null,
        subjectKind: 'principals',
        subjectId: person.id,
        subjectLabel: person.name,
        before: { Модели: await modelNames(tx, before) },
        after: { Модели: await modelNames(tx, now) },
      })
    }
    return {
      login,
      id: person.id,
      name: person.name,
      models: now,
      added: granted.map((row) => row.code),
    }
  })
}

export interface OpsCloseHubPersonResult {
  login: string
  id: string
  name: string
  /** `false` — the access was closed already: nothing is written. */
  closed_now: boolean
}

/**
 * `ops.js close-hub-person <login>` — closes a person of Hub's registry whom Hub no longer has. Hub's
 * word reaches ContentOps only by their sign-in or the check of their live session, and «Люди и
 * доступ» leaves such a person to the registry: one who never comes again stays open. The row stays,
 * the journal names it; a person Hub gives access to is opened again by their next sign-in.
 */
export async function opsCloseHubPerson(
  db: Db,
  input: { login: string },
): Promise<OpsCloseHubPersonResult> {
  const login = input.login.trim().toLowerCase()
  if (!login) throw new Error('close-hub-person needs a login')
  return withActorTx(db, context('auth.hubPersonClosed'), async (tx) => {
    const { rows: found } = await tx.execute<{ id: string; name: string; from_hub: boolean }>(sql`
      SELECT id, display_name AS name, hub_person_code IS NOT NULL AS from_hub FROM principals
       WHERE kind = 'human' AND login = ${login}
       FOR UPDATE`)
    const person = found[0]
    if (!person) throw new Error(`no person ${login}`)
    if (!person.from_hub) {
      throw new Error(`${login} is not a person of Hub's registry: «Люди и доступ» closes them`)
    }
    const closed = await closeHubPerson(tx, person.id, 'в Hub этого человека больше нет')
    return { login, id: person.id, name: person.name, closed_now: closed }
  })
}

export interface OpsContractorResult {
  contractor: string
  id: string
  model: string
  channel: string | null
  contact: string | null
  format: ContractorFormat
  created: boolean
}

/**
 * `ops.js contractor <name> --model <m> [--channel <code>] [--contact <text>] [--format …]` —
 * «Добавить подрядчика» of «Модели и страницы» (DESIGN §4.19, owner only) for a stack whose owner
 * has no browser session: without a contractor «Подготовить передачу» has no recipient (PLAN
 * этап 7). A contractor of that name stays as it is; another channel or format is refused (they
 * change on the screen). The journal shows the system's `ops`.
 */
export async function opsContractor(
  db: Db,
  input: {
    name: string
    model: string
    channel?: string | undefined
    contact?: string | undefined
    format?: string | undefined
  },
): Promise<OpsContractorResult> {
  const name = input.name.trim()
  if (!name) throw new Error('the contractor needs a name')
  const format = ContractorFormatSchema.safeParse(input.format ?? 'upload')
  if (!format.success) throw new Error(`format ${input.format}: upload, master or compat`)
  const contact = input.contact?.trim() || null
  return withActorTx(db, context('contractor.ops'), async (tx) => {
    const [model] = await modelsByCodes(tx, [input.model])
    if (!model) throw new Error(`${input.model}: no such model`)
    let channel: { id: string; code: string; title: string } | null = null
    if (input.channel) {
      const { rows } = await tx.execute<{ id: string; code: string; title: string }>(sql`
        SELECT id, code, title FROM promo_channels
         WHERE model_id = ${model.id}::uuid AND archived_at IS NULL ORDER BY code`)
      channel = rows.find((row) => row.code === input.channel) ?? null
      if (!channel) {
        throw new Error(
          `channel ${input.channel}: none of the model (${rows.map((row) => row.code).join(', ') || 'no channels'})`,
        )
      }
    }
    const { rows: found } = await tx.execute<{
      id: string
      channel: string | null
      contact: string | null
      format: ContractorFormat
    }>(sql`
      SELECT c.id, ch.code AS channel, c.contact, c.format FROM contractors c
        LEFT JOIN promo_channels ch ON ch.model_id = c.model_id AND ch.id = c.channel_id
       WHERE c.model_id = ${model.id}::uuid AND c.name = ${name}
       FOR UPDATE OF c`)
    const existing = found[0]
    if (existing) {
      const differs =
        (input.channel !== undefined && existing.channel !== input.channel) ||
        (input.format !== undefined && existing.format !== format.data)
      if (differs) {
        throw new Error(
          `«${name}» is there with channel ${existing.channel ?? 'any'} and format ${existing.format}: ` +
            'they change in «Модели и страницы»',
        )
      }
      return {
        contractor: name,
        id: existing.id,
        model: input.model,
        channel: existing.channel,
        contact: existing.contact,
        format: existing.format,
        created: false,
      }
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO contractors (model_id, name, contact, channel_id, format)
      VALUES (${model.id}::uuid, ${name}, ${contact}, ${channel?.id ?? null}::uuid, ${format.data})
      RETURNING id`)
    const id = rows[0]?.id
    if (!id) throw new Error('contractor insert returned nothing')
    await logAction(tx, {
      modelId: model.id,
      subjectKind: 'contractors',
      subjectId: id,
      subjectLabel: name,
      after: [
        ['Подрядчик', name],
        ['Канал', channel?.title ?? 'любой'],
        ['Формат', CONTRACTOR_FORMAT_LABEL[format.data]],
      ],
    })
    return {
      contractor: name,
      id,
      model: input.model,
      channel: channel?.code ?? null,
      contact,
      format: format.data,
      created: true,
    }
  })
}

/**
 * `ops.js switch <integration> <name>=on|off …` — the switches of «Интеграции» by its ids:
 * `ydisk.lora scan=on`, `agents enabled=on`, `hub.lora-1 receive=off`.
 */
export async function opsSwitch(
  db: Db,
  integration: string,
  pairs: readonly string[],
): Promise<Record<string, boolean>> {
  const switches: Record<string, boolean> = {}
  for (const pair of pairs) {
    const match = /^([a-z_]+)=(on|off)$/.exec(pair)
    if (!match?.[1]) throw new Error(`${pair}: expected <switch>=on|off`)
    switches[match[1]] = match[2] === 'on'
  }
  if (Object.keys(switches).length === 0) throw new Error('no switch given: <switch>=on|off')
  const { rows } = await db.execute<{ code: string }>(sql`
    SELECT code FROM models WHERE archived_at IS NULL ORDER BY id`)
  const models = rows.map((row) => row.code)
  await withActorTx(db, context('integration.ops'), (tx) =>
    applySwitches(tx, { models, actorId: null }, integration, switches),
  )
  return switchesOf(db, models, integration)
}

export interface OpsPolicyResult {
  key: string
  scope: { model: string | null; page: string | null; type: string | null }
  before: unknown
  value: unknown
}

/**
 * `ops.js policy <key> <json|off> [--model m] [--page p] [--type PPV]` — a value of
 * `policy_settings` (schema §3.1) other than a switch: the thresholds of «Пороги» by their keys
 * (`hub_candidate_tolerance 30`), and what has no screen — `hub_ad_markers` of a page,
 * `import_batch_scope` of a model. `off` — not set (SQL NULL), the function is off there.
 * Switches go through `ops.js switch`.
 */
export async function opsPolicy(
  db: Db,
  input: {
    key: string
    value: string
    model?: string | undefined
    page?: string | undefined
    type?: string | undefined
  },
): Promise<OpsPolicyResult> {
  const allowedKeys: readonly string[] = [
    ...values.thresholdKeys,
    NOT_CONTENT_KEY,
    notContentKey('yandex_disk'),
    notContentKey('dropbox'),
    // What a batch of the PC's release may take (`originals/release.ts`): {files, bytes, first_files}.
    BATCH_KEY,
    // How long and how much of the staging the originals hold (`originals/hold.ts`): {hours, gb}.
    HOLD_KEY,
    MODEL_CONFIG_KEY,
  ]
  if (!allowedKeys.includes(input.key)) {
    throw new Error(
      `${input.key}: not a policy key (${allowedKeys.join(', ')}); switches — ops.js switch`,
    )
  }
  let value: unknown = null
  if (input.value !== 'off') {
    try {
      value = JSON.parse(input.value)
    } catch {
      throw new Error(`${input.value}: expected JSON (30, "x", [..], {..}) or off`)
    }
    if (value === null) throw new Error('null: use off')
  }
  if (input.key === MODEL_CONFIG_KEY) {
    // Where a model's originals and copies lie for rclone (SPEC §9.4): one model, checked here.
    if (!input.model || input.page || input.type) throw new Error(`${input.key} needs --model only`)
    if (value !== null) {
      const parsed = parseModelConfig(value)
      if (!parsed.ok) throw new Error(`${input.key}: ${parsed.error}`)
    }
  }
  if (input.type && (input.model || input.page)) throw new Error('--type goes alone')
  if (input.type && !(values.contentTypes as readonly string[]).includes(input.type)) {
    throw new Error(`${input.type}: expected one of ${values.contentTypes.join(', ')}`)
  }
  return withActorTx(db, context('policy.ops'), async (tx) => {
    let modelId: string | null = null
    let accountId: string | null = null
    let label = 'для всего'
    if (input.page) {
      const { rows } = await tx.execute<{ id: string; model_id: string; title: string }>(sql`
        SELECT a.id, a.model_id, a.title FROM accounts a JOIN models m ON m.id = a.model_id
         WHERE a.code = ${input.page}
           ${input.model ? sql`AND m.code = ${input.model}` : sql``}`)
      const account = rows[0]
      if (!account || rows.length > 1) throw new Error(`${input.page}: no such page`)
      modelId = account.model_id
      accountId = account.id
      label = `для страницы ${account.title}`
    } else if (input.model) {
      const { rows } = await tx.execute<{ id: string; title: string }>(sql`
        SELECT id, title FROM models WHERE code = ${input.model}`)
      const model = rows[0]
      if (!model) throw new Error(`${input.model}: no such model`)
      modelId = model.id
      label = `для модели ${model.title}`
    } else if (input.type) {
      label = `для типа ${input.type}`
    }
    const itemType = input.type ?? null
    const { rows: was } = await tx.execute<{ value: unknown }>(sql`
      SELECT value FROM policy_settings
       WHERE key = ${input.key} AND model_id IS NOT DISTINCT FROM ${modelId}::uuid
         AND account_id IS NOT DISTINCT FROM ${accountId}::uuid
         AND item_type IS NOT DISTINCT FROM ${itemType}
       FOR UPDATE`)
    const before = was[0]?.value ?? null
    const { rows: saved } = await tx.execute<{ id: string }>(sql`
      INSERT INTO policy_settings (model_id, account_id, item_type, key, value)
      VALUES (${modelId}::uuid, ${accountId}::uuid, ${itemType}, ${input.key},
              ${value === null ? null : JSON.stringify(value)}::jsonb)
      ON CONFLICT ON CONSTRAINT policy_settings_scope DO UPDATE
         SET value = excluded.value, updated_at = now(), updated_by = NULL,
             row_version = policy_settings.row_version + 1
      RETURNING id`)
    const word = (v: unknown) => (v === null ? 'не задано' : JSON.stringify(v))
    await logAction(tx, {
      modelId,
      subjectKind: 'policy_settings',
      subjectId: saved[0]?.id ?? null,
      subjectLabel: `${input.key} ${label}`,
      before: { [input.key]: word(before) },
      after: { [input.key]: word(value) },
    })
    return {
      key: input.key,
      scope: { model: input.model ?? null, page: input.page ?? null, type: itemType },
      before,
      value,
    }
  })
}

export interface OpsCustomCopiesResult {
  model: string
  /** Copies of customs outside their section the catalog holds now. */
  found: number
  /** New signals of this run; a repeat raises none. */
  raised: number
  /** Open signals of the model after the run. */
  open: number
}

/**
 * `ops.js custom-copies --model <m>` (SPEC §6.2 «Копии кастомов»): the signals for copies the
 * catalog already holds — files taken before the signal existed. Idempotent: an open or
 * dismissed signal of the same custom and path stays as it is.
 */
export async function opsCustomCopies(
  db: Db,
  input: { model: string | undefined },
): Promise<OpsCustomCopiesResult> {
  if (!input.model) throw new Error('custom-copies needs --model')
  const code = input.model
  return withActorTx(db, context('draft.custom_copy'), async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM models WHERE code = ${code} AND archived_at IS NULL`)
    const model = rows[0]
    if (!model) throw new Error(`${code}: no such model`)
    const { found, raised } = await raiseCustomCopies(tx, model.id, 'all')
    const { rows: open } = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM review_cases
       WHERE model_id = ${model.id}::uuid AND kind = 'custom_copy' AND state = 'open'`)
    return { model: code, found, raised, open: open[0]?.n ?? 0 }
  })
}
