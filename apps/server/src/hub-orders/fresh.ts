import type { Db } from '@contentops/db'
import { type HubCustomOrder, isHubError } from '@contentops/hub'
import { sql } from 'drizzle-orm'
import type { ModelScope } from '../context'
import { HUB_DONE, readHubOrders } from './view'
import { type HubOrdersClientFactory, modelMapping, modelOfOrder } from './work'
import { ENDED } from './writes'

/** How long a person waits for Hub's answer about one order. */
const FRESH_MS = 10_000

/**
 * A `K-<n>` the last read of Hub does not have yet. The orders are read every 5 minutes, and a
 * person links a file to an order recorded a minute ago: it is asked of Hub by its code at once,
 * outside any transaction, and added to the read when it is this model's and not cancelled (one
 * given or closed in Hub still takes the files waiting for it, SPEC §8.2). Hub away,
 * an unknown code or another model's order — the read stays as it was, and the command answers
 * «нет в последнем чтении Hub» as before.
 */
export async function freshHubOrder(
  db: Db,
  client: HubOrdersClientFactory | null | undefined,
  model: ModelScope,
  code: string,
): Promise<void> {
  const read = await readHubOrders(db, model.id)
  if (read.read_at === null || read.orders.some((order) => order.code === code)) return
  const hub = client?.() ?? null
  if (!hub) return
  let found: HubCustomOrder | undefined
  try {
    const list = await hub.customOrders(
      { state: 'all', code, limit: 1 },
      AbortSignal.timeout(FRESH_MS),
    )
    found = list.orders.find((order) => order.code === code)
  } catch (error) {
    if (isHubError(error) || (error instanceof Error && error.name === 'TimeoutError')) return
    throw error
  }
  // Given or closed in Hub, it still takes the files waiting for it; cancelled takes none.
  if (!found || (ENDED.includes(found.state) && !HUB_DONE.includes(found.state))) return
  if (modelOfOrder(found, await modelMapping(db)) !== model.id) return
  await db.execute(sql`
    UPDATE hub_order_reads
       SET orders = orders || ${JSON.stringify([found])}::jsonb
     WHERE model_id = ${model.id}::uuid
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(orders) AS one
                        WHERE one ->> 'code' = ${code})`)
}
