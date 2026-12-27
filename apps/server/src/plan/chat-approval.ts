import { createHmac, timingSafeEqual } from 'node:crypto'
import type { ConfirmPostsCommand } from '@contentops/contracts/commands/plan'
import type { Tx } from '@contentops/db'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Actor, ModelScope } from '../context'
import { ApiProblem } from '../errors'
import { agentSendRefusal } from '../hub/publish-rules'
import type { RowRecord } from './records'

/** One Telegram reader, one agent and page. The reader checks the actual reply
 * against the exact proposal it rendered. A bearer token alone cannot sign it. */
const settings = z.object({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  agent: z.uuid(),
  account: z.string(),
  chats: z.array(z.int()),
  people: z.record(z.string(), z.uuid()),
})

function deny(): never {
  throw new ApiProblem('forbidden', 'Не удалось подтвердить ответ в Telegram на эти посты')
}

function configured(raw: string | undefined) {
  if (!raw) return deny()
  try {
    return settings.parse(JSON.parse(Buffer.from(raw, 'base64').toString('utf8')))
  } catch {
    return deny()
  }
}

export function verifyReply(
  raw: string | undefined,
  actor: Actor,
  model: string,
  body: ConfirmPostsCommand,
  now = Date.now(),
): string {
  const config = configured(raw)
  const { account, chat, proposal, message, sender, at, rows, signature } = body
  const person = config.people[String(sender)]
  const age = now / 1000 - at
  if (
    actor.type !== 'agent' ||
    actor.id !== config.agent ||
    !person ||
    account !== config.account ||
    !config.chats.includes(chat) ||
    (chat > 0 && chat !== sender) ||
    message <= proposal ||
    age < -60 ||
    age > 1800 ||
    new Set(rows.map((row) => row.id)).size !== rows.length
  )
    return deny()
  const data = JSON.stringify([
    'plan.telegram.v1',
    model,
    account,
    chat,
    proposal,
    message,
    sender,
    at,
    rows.map(({ id, version }) => [id, version]),
  ])
  const expected = createHmac('sha256', Buffer.from(config.key, 'hex')).update(data).digest()
  const given = Buffer.from(signature, 'hex')
  if (given.length !== expected.length || !timingSafeEqual(expected, given)) return deny()
  return person
}

/** The mapping identifies a person, it does not confer any rights on that person. */
export async function chatApprover(tx: Tx, model: ModelScope, id: string) {
  const { rows } = await tx.execute<{ id: string; display_name: string; role: string }>(sql`
    SELECT id, display_name, role FROM principals
     WHERE id = ${id}::uuid AND kind = 'human' AND role IN ('owner', 'manager')
       AND disabled_at IS NULL FOR SHARE`)
  const person = rows[0]
  if (!person) return deny()
  if (person.role === 'manager') {
    const grants = await tx.execute(sql`
      SELECT id FROM principal_grants WHERE principal_id = ${id}::uuid
       AND model_id = ${model.id}::uuid AND revoked_at IS NULL FOR SHARE`)
    if (!grants.rows.length) return deny()
  }
  return person
}

export function chatPostAllowed(row: RowRecord): boolean {
  // A plan edit makes its old draft stale. The new version may be confirmed, but
  // sending it still requires a fresh draft. Never ignore edits or findings in Hub.
  const stale = row.hub_prepared_version !== null && row.hub_prepared_version < row.row_version
  const refusal = agentSendRefusal({
    ...row,
    approved_version: row.row_version,
    hub_prepared_version: stale ? row.row_version : row.hub_prepared_version,
  })
  // This channel handles free wall posts and explicit vault entries. FYP has its own operator.
  return (
    row.platform === 'fansly' &&
    (row.surface === 'wall' || row.surface === 'vault') &&
    (row.item_type === 'LIFE' || row.item_type === 'SET') &&
    row.expected_type === null &&
    row.price_mills === null &&
    row.slot_time !== null &&
    refusal === null
  )
}
