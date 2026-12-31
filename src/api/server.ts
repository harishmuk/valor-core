import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { catalog, Engine } from '../runtime/engine.js';
import { ConflictError } from '../ledger/gatekeeper.js';
import { getDocument, putDocument, type DocumentRef } from '../ledger/documents.js';
import { newId } from '../util/ids.js';
import { resolveSecret } from '../util/vault.js';

export interface ApiOptions {
  port: number;
  host?: string;
  /** Bearer token callers must send, as a vault reference (default secret://VALOR_API_TOKEN). */
  token?: string;
  /** The address callers and agents reach this API at, for document links. */
  publicUrl?: string;
  /** Largest request body accepted, in bytes (default 25 MB). */
  maxBody?: number;
}

/**
 * The request API: anything (a web form, a buyer's system, an AI agent) can start
 * work on a goal and follow it. Generic: it knows goals, runs and documents, not
 * what any goal is about.
 *
 *   POST /v1/requests            { goal, input?, documents?: [{ name, type?, content_base64 }], key? }
 *   GET  /v1/runs/<id>           status, what each step or turn produced, open tasks
 *   GET  /v1/documents/<id>      a file that came in with a request
 *   GET  /v1/catalog             what the workspace's agents and services can do
 *   GET  /v1/health              liveness, ledger position, work due
 *
 * `key` makes a request idempotent: the same key starts at most one run, and
 * sending it again returns that run.
 */
export function startApi(engine: Engine, opts: ApiOptions): Promise<Server> {
  const tokenRef = opts.token ?? 'secret://VALOR_API_TOKEN';
  const maxBody = opts.maxBody ?? 25 * 1024 * 1024;
  const publicUrl = (opts.publicUrl ?? `http://${opts.host ?? '127.0.0.1'}:${opts.port}`).replace(/\/$/, '');

  const authorized = (req: IncomingMessage) => {
    const want = Buffer.from(`Bearer ${resolveSecret(tokenRef)}`);
    const got = Buffer.from(String(req.headers.authorization ?? ''));
    return want.length === got.length && timingSafeEqual(want, got);
  };
  const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > maxBody) throw Object.assign(new Error('request too large'), { status: 413 });
      chunks.push(c as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('body is not JSON'), { status: 400 });
    }
  };
  const withUrl = (d: DocumentRef) => ({ ...d, url: `${publicUrl}/v1/documents/${d.id}` });

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'GET' && path === '/v1/health') {
        return send(res, 200, { ok: true, workspace: engine.workspace, lastSeq: engine.state.lastSeq, due: await engine.queue.dueCount(new Date(engine.now())) });
      }
      if (!authorized(req)) {
        for await (const _ of req);
        return send(res, 401, { error: 'unauthorized' });
      }

      if (req.method === 'POST' && path === '/v1/requests') {
        const b = (await readBody(req)) as { goal?: unknown; input?: unknown; documents?: unknown; key?: unknown };
        const goal = String(b.goal ?? '');
        if (!engine.ws.goals[goal]) return send(res, 404, { error: `no goal ${goal}` });
        if (b.input !== undefined && (typeof b.input !== 'object' || b.input === null || Array.isArray(b.input))) return send(res, 400, { error: 'input must be an object' });
        const docsIn = Array.isArray(b.documents) ? (b.documents as { name?: unknown; type?: unknown; content_base64?: unknown }[]) : [];
        if (docsIn.some((d) => typeof d?.content_base64 !== 'string')) return send(res, 400, { error: 'each document needs content_base64' });
        const key = b.key === undefined ? newId('req') : String(b.key);
        const trigger = { listener: 'api', key };
        const existing = Object.values(engine.state.playruns).find((r) => r.trigger?.listener === 'api' && r.trigger.key === key);
        if (existing) return send(res, 200, { run: existing.id, status: existing.status, duplicate: true });
        const documents: DocumentRef[] = [];
        for (const d of docsIn) {
          documents.push(await putDocument(engine.ledger.pool, engine.workspace, { name: String(d.name ?? 'file'), type: d.type ? String(d.type) : undefined, bytes: Buffer.from(String(d.content_base64), 'base64'), source: `api:${key}` }));
        }
        const input = { ...((b.input as Record<string, unknown>) ?? {}), ...(documents.length ? { documents: documents.map(withUrl) } : {}) };
        try {
          const run = await engine.startRequest(goal, input, 'runtime:intake', trigger);
          return send(res, 201, { run, status: 'running' });
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e;
          await engine.refresh();
          const won = Object.values(engine.state.playruns).find((r) => r.trigger?.listener === 'api' && r.trigger.key === key);
          return send(res, 200, { run: won?.id, status: won?.status, duplicate: true });
        }
      }

      const run = /^\/v1\/runs\/([\w-]+)$/.exec(path);
      if (req.method === 'GET' && run) {
        await engine.refresh();
        const r = engine.state.playruns[run[1]];
        if (!r) return send(res, 404, { error: 'no such run' });
        const tasks = Object.values(engine.state.tasks).filter((t) => t.playrun === r.id);
        return send(res, 200, {
          run: r.id,
          goal: r.goal,
          status: r.status,
          steps: Object.fromEntries(Object.entries(r.steps).map(([k, v]) => [k, { status: v.status, output: v.output }])),
          outcomes: r.outcomes,
          cost_usd: engine.runCost(r.id),
          tasks: tasks.map((t) => ({ id: t.id, step: t.step, kind: t.kind, title: t.title, status: t.status, output: t.output })),
        });
      }

      if (req.method === 'GET' && path === '/v1/catalog') return send(res, 200, { capabilities: catalog(engine.ws) });

      const doc = /^\/v1\/documents\/([\w-]+)$/.exec(path);
      if (req.method === 'GET' && doc) {
        const d = await getDocument(engine.ledger.pool, engine.workspace, doc[1]);
        if (!d) return send(res, 404, { error: 'no such document' });
        res.writeHead(200, { 'content-type': d.type, 'content-length': d.bytes.length, 'content-disposition': `attachment; filename="${d.name.replace(/"/g, '')}"` }).end(d.bytes);
        return;
      }
      for await (const _ of req);
      send(res, 404, { error: 'not found' });
    })().catch((e) => {
      const status = (e as { status?: number }).status ?? 500;
      if (status === 500) engine.errors.push(`api: ${(e as Error).message}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : (e as Error).message });
    });
  });
  return new Promise((resolve) => server.listen(opts.port, opts.host ?? '127.0.0.1', () => resolve(server)));
}
