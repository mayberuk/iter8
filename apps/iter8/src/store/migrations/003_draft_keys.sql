ALTER TABLE notes ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX notes_page_idempotency_key ON notes(page_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
