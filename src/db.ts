import { DatabaseSync } from 'node:sqlite'

export type Db = DatabaseSync

/**
 * Opens (and creates) a SQLite database file.
 *
 * Scenario invocations always pass a path that does not exist yet, so no state
 * can leak from one run into the next.
 */
export function openDatabase(path: string): Db {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON')
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
  return db
}

const SCHEMA = `
CREATE TABLE checkouts (
  id TEXT PRIMARY KEY,
  amount INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE payment_attempts (
  id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL REFERENCES checkouts(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  outcome TEXT NOT NULL,
  client_timed_out INTEGER NOT NULL DEFAULT 0,
  payment_reference TEXT
);

CREATE TABLE charges (
  id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL REFERENCES checkouts(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  reference TEXT NOT NULL,
  amount INTEGER NOT NULL,
  charged_at_ms INTEGER NOT NULL
);

-- Phase 1 flaw, on purpose: orders has no unique key on checkout_id, and the
-- handler inserts unconditionally. One logical checkout can therefore be
-- written twice. The later fix adds UNIQUE(checkout_id) plus idempotent
-- checkout handling; this table stays as-is so the bug remains demonstrable.
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  checkout_id TEXT NOT NULL REFERENCES checkouts(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  charge_reference TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
);
`

export type SchemaMode = 'buggy' | 'fixed'

/**
 * `buggy` keeps the Phase 1 schema exactly (no uniqueness on orders), so a
 * strict replay and the duplicate demo are unchanged. `fixed` adds the Phase 4
 * constraint: at most one persisted order per logical checkout. Payment
 * idempotency is a separate concern and is not addressed by this index.
 */
export function migrate(db: Db, mode: SchemaMode = 'buggy') {
  db.exec(SCHEMA)
  if (mode === 'fixed') db.exec('CREATE UNIQUE INDEX orders_one_per_checkout ON orders (checkout_id)')
}
