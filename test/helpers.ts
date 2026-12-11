import pg from 'pg';
import { migrate } from '../src/ledger/db.js';
import { Authz, Ledger } from '../src/ledger/gatekeeper.js';
import { requireSecret } from '../src/util/vault.js';
import { newId } from '../src/util/ids.js';
import { Clock } from '../src/util/clock.js';

let migrated = false;

/** A ledger on the test database, with a fresh workspace id so tests never share history. */
export async function testLedger(authz?: Authz, clock = new Clock()) {
  if (!migrated) {
    await migrate(requireSecret('VALOR_TEST_DB_OWNER_URL'));
    migrated = true;
  }
  const pool = new pg.Pool({ connectionString: requireSecret('VALOR_TEST_DB_RUNTIME_URL'), max: 6 });
  const workspace = newId('ws');
  const ledger = new Ledger(pool, authz ?? openAuthz(), clock);
  return { ledger, pool, workspace, clock, close: () => pool.end() };
}

/** Everyone in `people` may do everything; nobody else may do anything. */
export function openAuthz(people = ['owner']): Authz {
  return { personMay: (_ws, person) => people.includes(person) };
}
