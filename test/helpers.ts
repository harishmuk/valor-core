import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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

import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A throwaway copy of the example company and customer repos, side by side as
 * in the real layout, so tests can change files and commit freely.
 */
export function exampleWorkspace(): { root: string; company: string; customer: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'valor-'));
  const company = join(root, 'valor-example-company');
  const customer = join(root, 'valor-example-customer');
  const filter = (src: string) => !src.includes('/.git');
  // The example repos sit beside this one (as on a laptop and in CI).
  const siblings = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  cpSync(join(siblings, 'valor-example-company'), company, { recursive: true, filter });
  cpSync(join(siblings, 'valor-example-customer'), customer, { recursive: true, filter });
  return { root, company, customer, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import YAML from 'yaml';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceAuthz } from '../src/runtime/authz.js';
import { makeTestAgents } from '../src/adapters/testAgents.js';
import { MailpitClient } from '../src/adapters/sources.js';
import { LocalAgent } from '../src/runtime/actors.js';

export interface TestAgentSpec {
  id: string;
  behavior: string;
  rank?: number;
  handles?: string[];
  kind?: 'agent' | 'service' | 'person';
  adapter?: Record<string, unknown>;
}

export const mail = () => new MailpitClient(requireSecret('VALOR_MAIL_API'));

/** A runtime on a fresh copy of the example workspaces, with test agents and an empty mail catcher. */
export async function testEngine(agents: TestAgentSpec[], opts: { extraAgents?: Record<string, LocalAgent>; keepRecommendedAgent?: boolean } = {}) {
  const ex = exampleWorkspace();
  execFileSync('git', ['init', '-q', ex.customer]);
  execFileSync('git', ['-C', ex.customer, 'add', '-A']);
  execFileSync('git', ['-C', ex.customer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  if (!opts.keepRecommendedAgent) {
    for (const d of [ex.company, ex.customer]) {
      const p = join(d, 'agents', 'research-agent.yaml');
      if (existsSync(p)) unlinkSync(p);
    }
  }
  for (const a of agents) {
    writeFileSync(
      join(ex.customer, 'agents', `${a.id}.yaml`),
      YAML.stringify({ id: a.id, kind: a.kind ?? 'agent', handles: a.handles ?? ['shortlist', 'draft', 'send'], adapter: a.adapter ?? { type: 'local', name: a.behavior }, rank: a.rank ?? 10, test_setup: { mail_from: `${a.id}@agents.test` } }),
    );
  }
  await mail().clear();
  const authz = new WorkspaceAuthz();
  const t = await testLedger(authz);
  const engine = new Engine({
    workspaceDir: ex.customer,
    ledger: t.ledger,
    workspaceId: t.workspace,
    authz,
    localAgents: { ...makeTestAgents({ registryPath: join(ex.customer, 'data', 'erp.json') }), ...(opts.extraAgents ?? {}) },
  });
  await engine.init();
  return {
    engine,
    ex,
    clock: t.clock,
    ledger: t.ledger,
    close: async () => {
      await engine.stop();
      await t.close();
      ex.cleanup();
    },
  };
}

export const MIN = 60_000;
export const DAY = 86_400_000;
