import { join, resolve } from 'node:path';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { withSummary } from '../defs/summary.js';
import { migrate, runtimePool } from '../ledger/db.js';
import { Ledger } from '../ledger/gatekeeper.js';
import { fold } from '../ledger/views.js';
import { loadWorkspace } from '../defs/loader.js';
import { compileWorkspace } from '../compiler/compile.js';
import { Engine } from '../runtime/engine.js';
import { WorkspaceAuthz } from '../runtime/authz.js';
import { startUi, UiExtensions } from '../ui/server.js';
import { startHooks } from '../ui/hooks.js';
import { serveMcp } from '../adapters/mcp.js';
import { makeTestAgents } from '../adapters/testAgents.js';
import { claudeJudge } from '../runtime/judge.js';
import { serve } from './serve.js';
import { secret } from '../util/vault.js';
import { stableJson } from '../util/ids.js';
import { extraCommands, uiExtensions } from './extra.js';

/**
 * valor <command> [workspace dir] [options]
 *
 *   migrate                       create the ledger tables and grants (owner role)
 *   compile   <ws>                check every definition in a workspace
 *   summarize <layer dir>         write each play file's plain-words block (the definition is left as it is)
 *   run       <ws>                run the runtime, the UI (:7070), MCP (:7071) and push hooks (:7072)
 *                                 [--hooks-host 0.0.0.0] lets a container reach the hooks
 *   start     <ws> <goal>         start a goal  [--as person] [--set key=value ...] [--first actor]
 *   approve   <ws> <task>         approve (or --reject) as a person [--as person]
 *   log       <ws> [subject]      print entries
 *   rebuild   <ws>                rebuild every view from the entries, twice, and compare
 */
export function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  const sets: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--set') {
      const [k, ...v] = argv[++i].split('=');
      sets[k] = v.join('=');
    } else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    } else pos.push(a);
  }
  return { pos, flags, sets };
}

export async function makeEngine(wsDir: string, flags: Record<string, string | true> = {}) {
  const authz = new WorkspaceAuthz();
  const ledger = new Ledger(runtimePool(), authz);
  const dir = resolve(wsDir);
  const localAgents = flags['test-agents'] ? makeTestAgents({ registryPath: join(dir, 'data', 'erp.json') }) : {};
  const extraAgents = flags['test-agents']
    ? [{ id: 'test-agent', kind: 'agent' as const, title: 'Scripted test agent', handles: ['*'], can: [], adapter: { type: 'local' as const, name: String(flags['test-agents'] === true ? 'good' : flags['test-agents']) }, rank: 0, limits: { concurrent: 5 }, test_setup: { mail_from: 'test-agent@agents.test' } }]
    : [];
  const engine = new Engine({ workspaceDir: dir, ledger, authz, localAgents, extraAgents, judge: claudeJudge(), tickMs: 1000 });
  await engine.init();
  return engine;
}

const coerce = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags, sets } = parseArgs(rest);
  const ws = pos[0] ?? process.env.VALOR_WORKSPACE ?? '.';
  switch (cmd) {
    case 'migrate':
      // On a fresh hosted database, VALOR_DB_RUNTIME_PASSWORD also creates the runtime role.
      await migrate(undefined, 'valor_runtime', secret('VALOR_DB_RUNTIME_PASSWORD'));
      console.log('ledger ready');
      return;
    case 'serve':
      await serve();
      return;
    case 'summarize': {
      const dir = join(resolve(ws), 'plays');
      for (const id of existsSync(dir) ? readdirSync(dir) : []) {
        const p = join(dir, id, 'PLAY.md');
        if (!existsSync(p)) continue;
        const before = readFileSync(p, 'utf8');
        const after = withSummary(before);
        if (after !== before) writeFileSync(p, after);
        console.log(`${after !== before ? 'wrote' : 'unchanged'} ${p}`);
      }
      return;
    }
    case 'compile': {
      const r = compileWorkspace(loadWorkspace(ws));
      for (const d of [...r.errors, ...r.warnings]) console.log(`${d.severity.padEnd(7)} ${d.where}: ${d.message}`);
      console.log(r.ok ? 'compiles' : `${r.errors.length} error(s)`);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case 'run': {
      const engine = await makeEngine(ws, flags);
      await engine.start();
      const ext: UiExtensions = uiExtensions(engine);
      const uiPort = Number(flags['ui-port'] ?? 7070);
      const mcpPort = Number(flags['mcp-port'] ?? 7071);
      await startUi(engine, uiPort, ext);
      await serveMcp(engine, mcpPort);
      const hooksPort = Number(flags['hooks-port'] ?? 7072);
      const hooksHost = String(flags['hooks-host'] ?? '127.0.0.1');
      await startHooks(engine, hooksPort, hooksHost);
      console.log(`VALOR running for ${engine.workspace}\n  UI     http://127.0.0.1:${uiPort}\n  MCP    http://127.0.0.1:${mcpPort}/mcp\n  Hooks  http://${hooksHost}:${hooksPort}/hooks/<listener>`);
      return;
    }
    case 'start': {
      const engine = await makeEngine(ws);
      const input = Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, coerce(v)]));
      const run = await engine.startGoal(pos[1], flags.as ? `person:${flags.as}` : 'runtime:loop', { input, first: typeof flags.first === 'string' ? flags.first : undefined });
      console.log(run);
      break;
    }
    case 'approve': {
      const engine = await makeEngine(ws);
      await engine.approve(String(flags.as ?? ''), pos[1], flags.reject ? 'reject' : 'approve', typeof flags.note === 'string' ? flags.note : undefined);
      console.log('recorded');
      break;
    }
    case 'log': {
      const engine = await makeEngine(ws);
      for (const e of await engine.ledger.read(engine.workspace, { subject: pos[1], includeTest: !!flags.test })) {
        console.log(`${String(e.seq).padStart(6)}  ${e.at.toISOString()}  ${e.type.padEnd(18)} ${e.subject.padEnd(22)} ${e.writer.padEnd(22)} ${JSON.stringify(e.body).slice(0, 120)}`);
      }
      break;
    }
    case 'rebuild': {
      const engine = await makeEngine(ws);
      const entries = await engine.ledger.read(engine.workspace, { includeTest: true });
      const a = fold(entries);
      const b = fold(entries);
      const same = stableJson(a) === stableJson(b);
      console.log(`${entries.length} entries → ${Object.keys(a.tasks).length} tasks, ${Object.keys(a.playruns).length} runs, ${Object.keys(a.records).length} records; rebuilds ${same ? 'match' : 'DIFFER'}`);
      process.exitCode = same ? 0 : 1;
      break;
    }
    default: {
      if (cmd && extraCommands[cmd]) {
        await extraCommands[cmd](ws, pos, flags, sets);
        break;
      }
      console.log('commands: migrate, compile, run, start, approve, log, rebuild, ' + Object.keys(extraCommands).join(', '));
      return;
    }
  }
  process.exit(process.exitCode ?? 0);
}

if (process.argv[1]?.match(/main\.(ts|js)$|valor(\.mjs)?$/)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
