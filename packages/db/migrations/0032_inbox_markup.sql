-- 0032_inbox_markup: an agent marks up a group of «Приехало» before a person looks at it
-- (SPEC §6.1, DESIGN §4.8; owner's decision 15.12.2026). The agent only proposes — whether it is
-- sure, its question, a short reason, «не контент», what it checked and the chat messages it was
-- judged by; a person decides with one click. Title, description, tags, type and order are not
-- here: the agent writes them into the fields of the group (`inbox.update`), as a person does.
--
-- The markup holds only for the files it was written for (`markup_drafts`, the open drafts of
-- the group at the time): a new file, a split or a merge makes it stale, and the server shows
-- none until the agent marks the group again. Nullable, nothing dropped.

ALTER TABLE inbox_groups
  ADD COLUMN markup jsonb
    CONSTRAINT inbox_groups_markup_object CHECK (jsonb_typeof(markup) = 'object'),
  ADD COLUMN markup_drafts uuid[],
  ADD COLUMN markup_by uuid REFERENCES principals (id) ON DELETE RESTRICT,
  ADD COLUMN markup_at timestamptz,
  ADD CONSTRAINT inbox_groups_markup_whole CHECK (
    (markup IS NULL AND markup_drafts IS NULL AND markup_by IS NULL AND markup_at IS NULL)
    OR (markup IS NOT NULL AND markup_drafts IS NOT NULL AND markup_by IS NOT NULL
        AND markup_at IS NOT NULL));
