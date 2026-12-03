-- 0031_hub_customs: customs whose order's home is Agency Hub (SPEC §8.2, package N), before the
-- launch of Ari (audit 03.12.2026, W1-3).
--
-- 1) «Какой заказ?» of «Приехало» proposes the hub's orders (`K-<n>`): a candidate of a draft
--    names either ContentOps' old order (`order_id`) or the hub's (`hub_order_code`), never
--    both, and the same hub order is one candidate of a draft;
-- 2) the catalog index sees deliveries of hub orders as it sees those of the old orders: a CUS
--    delivered for a hub order shows when it was delivered and the order it went to
--    (`hub_order_code`), and the earliest delivery of either kind is its `delivered_at`.

ALTER TABLE inbox_draft_candidates
  ADD COLUMN hub_order_code text
    CONSTRAINT inbox_draft_candidates_hub_order_code_check
    CHECK (hub_order_code ~ '^K-[1-9][0-9]{0,15}$'),
  ADD CONSTRAINT inbox_draft_candidates_one_order
    CHECK (order_id IS NULL OR hub_order_code IS NULL),
  DROP CONSTRAINT inbox_draft_candidates_link,
  ADD CONSTRAINT inbox_draft_candidates_link
    UNIQUE NULLS NOT DISTINCT (model_id, draft_id, kind, order_id, hub_order_code, item_id, version_id);

DROP TRIGGER inbox_draft_candidates_fixed ON inbox_draft_candidates;
CREATE TRIGGER inbox_draft_candidates_fixed BEFORE UPDATE ON inbox_draft_candidates
  FOR EACH ROW EXECUTE FUNCTION forbid_change('model_id', 'id', 'draft_id', 'kind', 'order_id',
                                              'hub_order_code', 'item_id', 'version_id');

-- As in 0004, plus the first live delivery of a hub order (`hub_order_deliveries`, append-only:
-- a retraction is a row of its own that names the delivery).
CREATE OR REPLACE VIEW catalog_index WITH (security_invoker = true) AS
SELECT
  i.model_id,
  i.id AS item_id,
  public_item_id(i.type, i.number) AS public_id,
  i.type,
  i.number,
  i.title,
  i.title_en,
  coalesce(tg.slugs, '{}'::text[]) AS tags,
  CASE
    WHEN af.confirmed > 0 AND af.confirmed = af.total THEN 'confirmed'
    WHEN af.confirmed > 0 THEN 'partial'
    ELSE 'draft'
  END AS markup_state,
  cv.version_id AS cover_version_id,
  cv.width AS cover_width,
  cv.height AS cover_height,
  cv.thumb320_generation_id AS cover_thumb320_generation_id,
  cv.thumb640_generation_id AS cover_thumb640_generation_id,
  m.duration_ms,
  m.photo_count,
  m.video_count,
  m.version_count,
  coalesce(m.has_teaser, false) AS has_teaser,
  m.size_bytes,
  coalesce(arrival.arrived_at, i.created_at) AS arrived_at,
  i.shot_on,
  i.ppv_kind,
  i.raw_purpose,
  ppv.public_id AS ppv_made_as,
  coalesce(cd.name_in_media, i.name_in_media) AS name_in_media,
  i.has_second_person,
  CASE WHEN i.type = 'SET' THEN coalesce(m.selected_count, 0) END AS selected_count,
  CASE WHEN i.type = 'SET' THEN coalesce(m.processed_count, 0) END AS processed_count,
  CASE WHEN i.type = 'LIFE' THEN coalesce(m.life_unassigned, 0) END AS life_unassigned,
  CASE WHEN i.type = 'LIFE' THEN coalesce(m.life_chat_count, 0) END AS life_chat_count,
  CASE WHEN i.type = 'LIFE' THEN coalesce(m.life_feed_count, 0) END AS life_feed_count,
  (i.type = 'CUS' AND coalesce(m.video_count, 0) = 0 AND coalesce(m.photo_count, 0) > 0) AS photo_custom,
  coalesce(al.aliases, '{}'::text[]) AS aliases,
  pc.code AS promo_channel_code,
  i.created_at,
  i.updated_at,
  cd.order_id,
  least(cd.delivered_at, hd.delivered_at) AS delivered_at,
  hd.order_code AS hub_order_code
FROM content_items i
LEFT JOIN promo_channels pc ON pc.model_id = i.model_id AND pc.id = i.promo_channel_id
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT coalesce(merged.slug, t.slug) ORDER BY coalesce(merged.slug, t.slug)) AS slugs
    FROM item_tags it
    JOIN tags t ON t.id = it.tag_id
    LEFT JOIN tags merged ON merged.id = t.merged_into_tag_id
   WHERE it.model_id = i.model_id AND it.item_id = i.id
) tg ON true
-- Fields of the object and of its files' current versions: two index lookups, not an OR
-- that scans every field of the model for each object (docs/reference/infrastructure.md §5).
-- A field has exactly one target (annotation_fields_one_target): nothing is counted twice.
LEFT JOIN LATERAL (
  SELECT count(*) AS total,
         count(*) FILTER (WHERE f.confirmed_value_version = f.value_version) AS confirmed
    FROM (
      SELECT f.value_version, f.confirmed_value_version
        FROM annotation_fields f
       WHERE f.model_id = i.model_id AND f.item_id = i.id
      UNION ALL
      SELECT f.value_version, f.confirmed_value_version
        FROM annotation_fields f
       WHERE f.model_id = i.model_id
         AND f.version_id IN (
           SELECT a.current_version_id
             FROM item_memberships im
             JOIN assets a ON a.model_id = im.model_id AND a.id = im.asset_id
            WHERE im.model_id = i.model_id AND im.item_id = i.id
              AND im.kind = 'owned' AND im.removed_at IS NULL
         )
    ) f
) af ON true
LEFT JOIN LATERAL (
  SELECT v.id AS version_id, v.width, v.height,
         (SELECT g.id FROM rendition_generations g
           WHERE g.master_sha256 = v.master_sha256 AND g.kind = 'thumb320' AND g.is_active
             AND g.state = 'ready' AND NOT g.meta_stripped
           ORDER BY g.ready_at DESC LIMIT 1) AS thumb320_generation_id,
         (SELECT g.id FROM rendition_generations g
           WHERE g.master_sha256 = v.master_sha256 AND g.kind = 'thumb640' AND g.is_active
             AND g.state = 'ready' AND NOT g.meta_stripped
           ORDER BY g.ready_at DESC LIMIT 1) AS thumb640_generation_id
    FROM item_memberships im
    JOIN assets a ON a.model_id = im.model_id AND a.id = im.asset_id
    JOIN asset_versions v ON v.model_id = a.model_id
                         AND v.id = coalesce(im.pinned_version_id, a.current_version_id)
   WHERE im.model_id = i.model_id AND im.item_id = i.id
     AND (im.id = i.cover_membership_id OR (i.cover_membership_id IS NULL AND im.removed_at IS NULL))
   ORDER BY im.display_position NULLS LAST, im.added_at, im.id
   LIMIT 1
) cv ON true
LEFT JOIN LATERAL (
  SELECT (count(*) FILTER (WHERE a.media_kind = 'image' AND im.variant_no = 0))::integer AS photo_count,
         (count(*) FILTER (WHERE a.media_kind = 'video' AND im.variant_no = 0))::integer AS video_count,
         max(v.version_no) FILTER (WHERE im.kind = 'owned') AS version_count,
         bool_or(im.kind = 'owned' AND im.role = 'teaser') AS has_teaser,
         coalesce(
           max(v.duration_ms) FILTER (WHERE im.kind = 'owned' AND im.role = 'master' AND im.variant_no = 0),
           (sum(v.duration_ms) FILTER (WHERE a.media_kind = 'video' AND im.variant_no = 0))::bigint
         ) AS duration_ms,
         sum(b.byte_size)::bigint AS size_bytes,
         (count(*) FILTER (WHERE im.selected))::integer AS selected_count,
         (count(*) FILTER (WHERE im.role = 'ed'))::integer AS processed_count,
         (count(*) FILTER (WHERE im.life_use IS NULL))::integer AS life_unassigned,
         (count(*) FILTER (WHERE im.life_use IN ('chats', 'both')))::integer AS life_chat_count,
         (count(*) FILTER (WHERE im.life_use IN ('feed', 'both')))::integer AS life_feed_count
    FROM item_memberships im
    JOIN assets a ON a.model_id = im.model_id AND a.id = im.asset_id
    JOIN asset_versions v ON v.model_id = a.model_id
                         AND v.id = coalesce(im.pinned_version_id, a.current_version_id)
    JOIN blobs b ON b.sha256 = v.master_sha256
   WHERE im.model_id = i.model_id AND im.item_id = i.id AND im.removed_at IS NULL
) m ON true
LEFT JOIN LATERAL (
  SELECT min(coalesce(r.remote_created_at, r.detected_at)) AS arrived_at
    FROM item_memberships im
    JOIN asset_versions v ON v.model_id = im.model_id AND v.asset_id = im.asset_id
    JOIN source_revisions r ON r.model_id = v.model_id AND r.id = v.source_revision_id
   WHERE im.model_id = i.model_id AND im.item_id = i.id AND im.kind = 'owned'
) arrival ON true
LEFT JOIN LATERAL (
  SELECT public_item_id(c.type, c.number) AS public_id
    FROM provenance p
    JOIN content_items c ON c.model_id = p.model_id AND c.id = p.child_item_id
   WHERE p.model_id = i.model_id AND p.parent_item_id = i.id AND p.relation = 'ppv_from_custom'
     AND p.voided_by_id IS NULL AND c.deleted_at IS NULL
   ORDER BY c.number
   LIMIT 1
) ppv ON i.type = 'CUS'
LEFT JOIN LATERAL (
  SELECT array_agg(DISTINCT a.value_raw ORDER BY a.value_raw) AS aliases
    FROM aliases a
   WHERE a.model_id = i.model_id AND a.item_id = i.id
     AND a.kind IN ('legacy_id', 'merged_id', 'vault_album')
) al ON true
LEFT JOIN LATERAL (
  SELECT d.order_id, d.delivered_at, o.name_in_media
    FROM custom_order_deliveries d
    JOIN custom_orders o ON o.model_id = d.model_id AND o.id = d.order_id
   WHERE d.model_id = i.model_id AND d.item_id = i.id
     AND NOT EXISTS (SELECT 1 FROM custom_order_deliveries r WHERE r.retracts_id = d.id)
   ORDER BY d.delivered_at, d.id
   LIMIT 1
) cd ON i.type = 'CUS'
LEFT JOIN LATERAL (
  SELECT d.order_code, d.delivered_at
    FROM hub_order_deliveries d
   WHERE d.model_id = i.model_id AND d.item_id = i.id AND d.retracts_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM hub_order_deliveries r WHERE r.retracts_id = d.id)
   ORDER BY d.delivered_at, d.id
   LIMIT 1
) hd ON i.type = 'CUS'
WHERE i.deleted_at IS NULL;
