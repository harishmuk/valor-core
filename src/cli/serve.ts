import { createServer, Server } from 'node:http';
import { Engine } from '../runtime/engine.js';
import { WorkspaceAuthz } from '../runtime/authz.js';
import { Ledger } from '../ledger/gatekeeper.js';
import { runtimePool } from '../ledger/db.js';
import { startApi } from '../api/server.js';
import { startHooks } from '../ui/hooks.js';
import { serveMcp } from '../adapters/mcp.js';
import { claudeJudge } from '../runtime/judge.js';

/**
 * Production entry point, configured by environment (secrets come from the
 * environment or the vault file):
 *
 *   VALOR_WORKSPACE   path to the workspace (the customer layer), default /workspace
 *   VALOR_ROLE        worker | api | all (default all)
 *   PORT              where the API (or, for a worker, its health check) listens
 *   VALOR_PUBLIC_URL  how callers reach the API, for document links
 *   VALOR_HOOKS_PORT, VALOR_MCP_PORT   optional extra servers (role all/api)
 *
 * Workers tick the work queue; any number can run side by side. API instances
 * take requests and answer status; they do not tick. SIGTERM stops cleanly.
 */
export async function serve(): Promise<void> {
  const role = (process.env.VALOR_ROLE ?? 'all') as 'worker' | 'api' | 'all';
  if (!['worker', 'api', 'all'].includes(role)) throw new Error(`VALOR_ROLE must be worker, api or all, not ${role}`);
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.VALOR_HOST ?? '0.0.0.0';
  const authz = new WorkspaceAuthz();
  const ledger = new Ledger(runtimePool(), authz);
  const engine = new Engine({
    workspaceDir: process.env.VALOR_WORKSPACE ?? '/workspace',
    ledger,
    authz,
    judge: claudeJudge(),
    tickMs: Number(process.env.VALOR_TICK_MS ?? 2000),
    relookMs: Number(process.env.VALOR_RELOOK_MS ?? 60000),
    batch: Number(process.env.VALOR_BATCH ?? 500),
    // A worker on its own still puts signed document links in briefs, pointing at the API.
    documentLinks: process.env.VALOR_PUBLIC_URL ? { baseUrl: process.env.VALOR_PUBLIC_URL, secret: 'secret://VALOR_API_TOKEN' } : undefined,
  });
  await engine.init();
  const servers: Server[] = [];

  if (role === 'worker' || role === 'all') await engine.start();
  if (role === 'api' || role === 'all') {
    servers.push(await startApi(engine, { port, host, publicUrl: process.env.VALOR_PUBLIC_URL }));
    if (process.env.VALOR_HOOKS_PORT) servers.push(await startHooks(engine, Number(process.env.VALOR_HOOKS_PORT), host));
    if (process.env.VALOR_MCP_PORT) await serveMcp(engine, Number(process.env.VALOR_MCP_PORT));
  } else {
    // A worker answers health checks only.
    const health = createServer((req, res) => {
      if (req.url === '/v1/health') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, role, workspace: engine.workspace, lastSeq: engine.state.lastSeq, worked: engine.worked, errors: engine.errors.length }));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => health.listen(port, host, r));
    servers.push(health);
  }
  console.log(`VALOR ${role} for ${engine.workspace} on :${port}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('stopping: finishing work in hand');
    for (const s of servers) s.close();
    await engine.stop();
    await ledger.pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}
