import type { Tx } from '@contentops/db'
import { sql } from 'drizzle-orm'

/**
 * A group of «Приехало» is closed while none of its drafts is open (SPEC §6.1): «Отклонить»,
 * «Это копия», a duplicate that became an alias by itself and a merge leave nothing to decide
 * there; «Вернуть в работу», a new file of its folder and files moved into it open it again.
 * Without this a decided group stayed open with no file in it (a «zombie»: search found it and
 * the import of the old corpus kept walking it).
 *
 * A group another transaction holds is skipped, not waited for: a decision on it holds the
 * group and waits for its drafts, so waiting here, with a draft already held, could deadlock.
 */
export async function settleGroups(
  tx: Tx,
  modelId: string,
  groupIds: readonly (string | null | undefined)[],
): Promise<void> {
  const ids = [...new Set(groupIds.filter((id): id is string => Boolean(id)))]
  if (ids.length === 0) return
  await tx.execute(sql`
    WITH target AS (
      SELECT g.id, EXISTS (
               SELECT 1 FROM inbox_drafts d
                WHERE d.model_id = g.model_id AND d.group_id = g.id AND d.state <> 'resolved'
             ) AS open
        FROM inbox_groups g
       WHERE g.model_id = ${modelId}::uuid AND g.id = ANY (${sql.param(ids)}::uuid[])
       ORDER BY g.id
         FOR UPDATE OF g SKIP LOCKED
    )
    UPDATE inbox_groups g
       SET closed_at = CASE WHEN target.open THEN NULL ELSE now() END,
           updated_at = now(), row_version = g.row_version + 1
      FROM target
     WHERE g.model_id = ${modelId}::uuid AND g.id = target.id
       AND (g.closed_at IS NULL) IS DISTINCT FROM target.open`)
}
