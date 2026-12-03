import type { Route } from '@contentops/contracts/api/route'
import { type Db, isSwitchOn } from '@contentops/db'
import { sql } from 'drizzle-orm'
import type { Actor, Authorize, ModelScope } from './context'
import { ApiProblem } from './errors'
import { hostAgentId } from './originals/release'

/**
 * Who may call a route (SPEC §11.1, DESIGN §2.3, §4.19). Routes under a model (`/{model}/…`)
 * are read by everyone with the model and changed by the owner and managers; the rest of
 * `/admin/…` is the owner's, except what this table opens wider. `host` — the owner, or the one
 * agent the owner named the PC's (`originals.host_agent`, `ops.js originals host-agent`): what the
 * PC may free carries real file names, so no manager, reader or other agent sees it. `reporter` —
 * the owner, or an agent with a manager's rights (the nightly copy of the database reports itself
 * with such a token, Hub's `scripts/backup/pull-contentops-backup.sh`): no person but the owner,
 * so a manager cannot make «Состояние» say a copy is fresh.
 */
export type Access = 'public' | 'signed' | 'human' | 'staff' | 'owner' | 'host' | 'reporter'

const ROUTE_ACCESS: Record<string, Access> = {
  'auth.signIn': 'public',
  'auth.join': 'public',
  'auth.signInMethods': 'public',
  // «Выйти» always answers: whatever this browser's session is, it ends.
  'auth.signOut': 'public',
  // A person's own session and profile; agents have neither.
  'auth.signOutEverywhere': 'human',
  'admin.me': 'human',
  'settings.mySessions': 'human',
  'settings.revokeMySession': 'human',
  'settings.updateProfile': 'human',
  'settings.changePassword': 'human',
  'settings.closeFirstDay': 'human',
  'admin.counters': 'signed',
  'admin.models': 'signed',
  'admin.tags': 'signed',
  'admin.state': 'signed',
  'admin.operation': 'signed',
  // «Интеграции» — КМ только смотрит; пороги нужны его экранам.
  'admin.integrations': 'staff',
  'admin.thresholds': 'staff',
  // The nightly copy of the database reports itself with an agent token (SPEC §12.3).
  'admin.reportBackup': 'reporter',
  // The Windows tasks of the PC ask what they may free (SPEC §12.2), with the host agent's token.
  'admin.originalsRelease': 'host',
  // …and the nightly compaction asks what the VM removed from its data disk (SPEC §12.2).
  'admin.originalsVmFreed': 'host',
  // «Только чтение» видит превью, но не скачивает (SPEC §11.1).
  'media.download': 'staff',
  // «Приехало» и разбор старых имён — разделы КМ и владельца; «Только чтение» видит
  // Библиотеку, План и Журнал (DESIGN §2.3).
  'inbox.list': 'staff',
  'inbox.get': 'staff',
  'inbox.source': 'staff',
  'legacy.get': 'staff',
  // «Публикации» и «Статистика» — у владельца и КМ (план продуктов §2.4): деньги страниц и
  // посты Hub, «Только чтение» их не видит.
  'publications.feed': 'staff',
  'publications.card': 'staff',
  'publications.switches': 'staff',
  'stats.screen': 'staff',
  'stats.media': 'staff',
  // Заказы кастомов живут в Hub с пакета N: архив ContentOps до Hub только читается, новый заказ —
  // на доске Hub, сдача — в «Съёмке». Историю правит один владелец: запись КМ или агента сюда
  // Hub не увидел бы никогда.
  'orders.create': 'owner',
  'orders.update': 'owner',
  'orders.markPart': 'owner',
  'orders.addRevision': 'owner',
  'orders.completeRevision': 'owner',
  'orders.reopenRevision': 'owner',
  'orders.linkDelivery': 'owner',
  'orders.retractDelivery': 'owner',
  'orders.addMessage': 'owner',
  'orders.close': 'owner',
  'orders.cancel': 'owner',
}

export function accessOf(key: string, route: Route): Access | 'model' {
  const explicit = ROUTE_ACCESS[key]
  if (explicit) return explicit
  return route.path.startsWith('/api/v1/admin/') ? 'owner' : 'model'
}

const STAFF = new Set(['owner', 'manager'])

/**
 * «Только кастомы» (`customs`, products plan §2.4): a person who leads customs in Hub sees the custom
 * orders of their models and «Ждут вас», and changes nothing but their own profile and sessions. THIS
 * TABLE and nothing else: a route added later stays closed to the role until it is written here.
 */
export const CUSTOMS_ROUTES: ReadonlySet<string> = new Set([
  'auth.signOutEverywhere',
  'admin.me',
  'admin.counters',
  'admin.models',
  'settings.mySessions',
  'settings.revokeMySession',
  'settings.updateProfile',
  'settings.changePassword',
  'settings.closeFirstDay',
  'hubOrders.list',
  'hubOrders.get',
  'hubOrders.step',
  'waiting.list',
])

/** The writes «Только кастомы» makes (package C3): a step of «Съёмка», as themselves in the hub. */
const CUSTOMS_WRITES: ReadonlySet<string> = new Set(['hubOrders.step'])

function forbidden(message: string): ApiProblem {
  return new ApiProblem('forbidden', message)
}

/**
 * Agents work only while the owner keeps them on: all of them and this token (SPEC §8). An agent
 * with its hub key has no token of ours: «Агенты» and its link (`principals.hub_agent_code`).
 */
export async function agentSwitchedOn(
  db: Db,
  tokenId: string | null,
  hubAgent: string | null | undefined = null,
): Promise<boolean> {
  if (!(await isSwitchOn(db, 'agents.enabled'))) return false
  if (!tokenId) return typeof hubAgent === 'string' && hubAgent !== ''
  const { rows } = await db.execute<{ off: boolean }>(sql`
    SELECT value = 'false'::jsonb AS off FROM policy_settings
     WHERE key = ${`agents.token.${tokenId}`} AND model_id IS NULL`)
  return rows[0]?.off !== true
}

async function modelByCode(db: Db, code: string): Promise<ModelScope | undefined> {
  const { rows } = await db.execute<ModelScope & Record<string, unknown>>(sql`
    SELECT id, code, title AS name FROM models WHERE code = ${code} AND archived_at IS NULL`)
  return rows[0]
}

/**
 * 403 on a model without rights whether the object exists or not; 404 only inside the
 * allowed scope (SPEC §11.2). Only the owner learns that a model code does not exist.
 */
async function modelScope(db: Db, actor: Actor, code: string): Promise<ModelScope> {
  if (actor.role !== 'owner' && !actor.models.includes(code)) {
    throw forbidden('Нет доступа к этой модели')
  }
  const model = await modelByCode(db, code)
  if (!model) throw new ApiProblem('not_found', 'Такой модели нет')
  return model
}

export function createAuthorize(db: Db): Authorize {
  return async ({ key, route, actor, params }) => {
    const access = accessOf(key, route)
    if (access === 'public') return null
    if (!actor) throw new ApiProblem('unauthenticated', 'Нужно войти')
    if (actor.type === 'agent' && !(await agentSwitchedOn(db, actor.tokenId, actor.hubAgent))) {
      throw forbidden('Агенты выключены владельцем')
    }
    if (access === 'human' && actor.type !== 'person') throw forbidden('Только для людей')
    if (actor.role === 'customs' && !CUSTOMS_ROUTES.has(key)) {
      throw forbidden('Роль «Только кастомы» видит заказы и «Ждут вас»')
    }
    if (access === 'staff' && !STAFF.has(actor.role)) throw forbidden('Недостаточно прав')
    if (
      access === 'reporter' &&
      actor.role !== 'owner' &&
      !(actor.type === 'agent' && STAFF.has(actor.role))
    ) {
      throw forbidden('Только владелец и агент')
    }
    if (access === 'owner' && actor.role !== 'owner') throw forbidden('Это может только владелец')
    if (
      access === 'host' &&
      actor.role !== 'owner' &&
      !(actor.type === 'agent' && actor.id === (await hostAgentId(db)))
    ) {
      throw forbidden('Только владелец и агент ПК')
    }
    // «Только чтение» не меняет ничего, кроме своего профиля и сессий (DESIGN §2.3).
    if (
      access === 'model' &&
      route.method !== 'GET' &&
      !STAFF.has(actor.role) &&
      !(actor.role === 'customs' && CUSTOMS_WRITES.has(key))
    ) {
      throw forbidden('Только чтение')
    }
    const code = params.model
    return code === undefined ? null : modelScope(db, actor, code)
  }
}
