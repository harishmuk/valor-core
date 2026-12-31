import pg from 'pg';
import { requireSecret } from '../util/vault.js';

/**
 * Ledger storage. History is one table, `entries`. The runtime connects as a
 * role that may insert and read but never update or delete; a trigger also
 * refuses updates and deletes for every role, the owner included.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entries (
  seq        bigserial PRIMARY KEY,
  at         timestamptz NOT NULL,
  workspace  text NOT NULL,
  type       text NOT NULL,
  subject    text NOT NULL,
  writer     text NOT NULL,
  test       boolean NOT NULL DEFAULT false,
  body       jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_subject ON entries (workspace, subject);
CREATE INDEX IF NOT EXISTS entries_type ON entries (workspace, type);
CREATE INDEX IF NOT EXISTS entries_attempt ON entries ((body->>'attempt')) WHERE type = 'attempt.started';
CREATE INDEX IF NOT EXISTS entries_trigger ON entries (workspace, (body->'trigger'->>'listener'), (body->'trigger'->>'key')) WHERE type = 'playrun.started';

-- What needs the runtime's attention, and when. Not history: derived from the
-- entries and rebuilt from them at start-up, so it may be updated and deleted.
CREATE TABLE IF NOT EXISTS work_queue (
  workspace     text NOT NULL,
  subject       text NOT NULL,
  due_at        timestamptz NOT NULL,
  bump          bigint NOT NULL DEFAULT 0,
  claimed_by    text,
  claimed_until timestamptz,
  PRIMARY KEY (workspace, subject)
);
CREATE INDEX IF NOT EXISTS work_queue_due ON work_queue (workspace, due_at);

-- Folded views at a point in history, so start-up reads only the entries after
-- the latest one. Derived and disposable: any snapshot can be rebuilt from the entries.
CREATE TABLE IF NOT EXISTS view_snapshots (
  workspace  text NOT NULL,
  seq        bigint NOT NULL,
  version    text NOT NULL,
  state      jsonb NOT NULL,
  made_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, seq)
);

-- Files that came in with requests (attachments, uploads). Content, kept as it
-- arrived: insert-only for the runtime. Entries refer to them by id.
CREATE TABLE IF NOT EXISTS documents (
  workspace    text NOT NULL,
  id           text NOT NULL,
  name         text NOT NULL,
  content_type text NOT NULL,
  size         bigint NOT NULL,
  sha256       text NOT NULL,
  bytes        bytea NOT NULL,
  source       text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, id)
);

CREATE OR REPLACE FUNCTION entries_are_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'entries are append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS entries_no_update ON entries;
-- Per statement, not per row: an UPDATE or DELETE is refused even when it matches nothing.
CREATE TRIGGER entries_no_update BEFORE UPDATE OR DELETE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION entries_are_append_only();
DROP TRIGGER IF EXISTS entries_no_truncate ON entries;
CREATE TRIGGER entries_no_truncate BEFORE TRUNCATE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION entries_are_append_only();
`;

export function grantSql(runtimeRole: string): string {
  return `
REVOKE ALL ON entries FROM PUBLIC;
REVOKE ALL ON entries FROM ${runtimeRole};
GRANT SELECT, INSERT ON entries TO ${runtimeRole};
GRANT USAGE ON SEQUENCE entries_seq_seq TO ${runtimeRole};
GRANT SELECT, INSERT, UPDATE, DELETE ON work_queue TO ${runtimeRole};
GRANT SELECT, INSERT, DELETE ON view_snapshots TO ${runtimeRole};
GRANT SELECT, INSERT ON documents TO ${runtimeRole};
`;
}

export function ownerUrl(): string {
  return requireSecret('VALOR_DB_OWNER_URL');
}
export function runtimeUrl(): string {
  return requireSecret('VALOR_DB_RUNTIME_URL');
}

/**
 * Create the schema and grants. Runs as the owner role. With `runtimePassword`
 * (on a fresh hosted database), it also creates the runtime role, which may
 * connect, insert and read the ledger, and nothing else.
 */
export async function migrate(url = ownerUrl(), runtimeRole = 'valor_runtime', runtimePassword?: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (runtimePassword) {
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [runtimeRole]);
      const pw = runtimePassword.replace(/'/g, "''");
      await client.query(exists.rowCount ? `ALTER ROLE ${runtimeRole} LOGIN PASSWORD '${pw}'` : `CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${pw}'`);
      const db = (await client.query('SELECT current_database() AS d')).rows[0].d as string;
      await client.query(`GRANT CONNECT ON DATABASE "${db}" TO ${runtimeRole}; GRANT USAGE ON SCHEMA public TO ${runtimeRole};`);
    }
    await client.query(SCHEMA_SQL);
    await client.query(grantSql(runtimeRole));
  } finally {
    await client.end();
  }
}

export function runtimePool(url = runtimeUrl()): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 8 });
}
