import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { catalog, Engine } from '../runtime/engine.js';
import { RefusedError } from '../ledger/gatekeeper.js';
import { inbox, type TaskView } from '../ledger/views.js';
import { ConflictError } from '../ledger/gatekeeper.js';
import { documentLinkValid, getDocument, putDocument, type DocumentRef } from '../ledger/documents.js';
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
 *   GET  /v1/reviews             everything waiting on a person: actions and plans to approve,
 *                                escalations, person tasks; with the request and the work behind each
 *   POST /v1/tasks/<id>/decision { by, decision: approve | reject, note? }
 *   POST /v1/tasks/<id>/correction { by, after, note?, verdict? }  what it should have been
 *   GET  /v1/proposals           proposed changes to plays and skills, with the corrections behind them
 *   POST /v1/proposals/<id>/decision { by, decision: approve | reject, note? }
 *
 * Decisions and corrections are written as the person named in `by`; the
 * gatekeeper checks that person's role, as for any other writer.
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
  // Agents' briefs get signed links to request documents, reached where this API is.
  engine.documentLinks ??= { baseUrl: publicUrl, secret: tokenRef };

  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'GET' && path === '/v1/health') {
        return send(res, 200, { ok: true, workspace: engine.workspace, lastSeq: engine.state.lastSeq, due: await engine.queue.dueCount(new Date(engine.now())) });
      }
      // A request document opens with the API token, or with a signed link VALOR put in an agent's brief.
      const doc = /^\/v1\/documents\/([\w-]+)$/.exec(path);
      if (req.method === 'GET' && doc) {
        const q = new URL(req.url ?? '/', 'http://x').searchParams;
        if (!authorized(req) && !documentLinkValid(doc[1], q.get('exp'), q.get('sig'), resolveSecret(tokenRef), new Date(engine.now()))) return send(res, 401, { error: 'unauthorized' });
        const d = await getDocument(engine.ledger.pool, engine.workspace, doc[1]);
        if (!d) return send(res, 404, { error: 'no such document' });
        res.writeHead(200, { 'content-type': d.type, 'content-length': d.bytes.length, 'content-disposition': `attachment; filename="${d.name.replace(/"/g, '')}"` }).end(d.bytes);
        return;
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
        // A request handed to a saved play carries on as that play's run: report the run doing the work.
        let r = engine.state.playruns[run[1]];
        if (!r) return send(res, 404, { error: 'no such run' });
        const started = r.id;
        for (let hops = 0; r.continuedAs && engine.state.playruns[r.continuedAs] && hops < 5; hops++) r = engine.state.playruns[r.continuedAs];
        const tasks = Object.values(engine.state.tasks).filter((t) => t.playrun === r.id);
        return send(res, 200, {
          run: r.id,
          ...(r.id !== started ? { started_as: started } : {}),
          goal: r.goal,
          play: r.play ?? null,
          status: r.status,
          ...(r.endReason ? { reason: r.endReason } : {}),
          steps: Object.fromEntries(Object.entries(r.steps).map(([k, v]) => [k, { status: v.status, output: v.output }])),
          outcomes: r.outcomes,
          cost_usd: engine.runCost(r.id),
          tasks: tasks.map((t) => ({ id: t.id, step: t.step, kind: t.kind, title: t.title, status: t.status, output: t.output })),
        });
      }

      if (req.method === 'GET' && path === '/v1/catalog') return send(res, 200, { capabilities: catalog(engine.ws) });

      if (req.method === 'GET' && path === '/v1/reviews') {
        await engine.refresh();
        return send(res, 200, { reviews: inbox(engine.state).map((t) => review(engine, t)) });
      }

      // Proposed changes to definitions (a play written from runs, a skill drafted from corrections), for the owner.
      if (req.method === 'GET' && path === '/v1/proposals') {
        const { Changes } = await import('../runtime/changes.js');
        const c = new Changes(engine);
        return send(res, 200, {
          proposals: c
            .list()
            .filter((p) => p.status === 'open')
            .map((p) => ({ id: p.id, title: p.title, source: p.source, goal: p.goal, play: p.play || undefined, skill: p.skill, reason: p.reason, created_at: p.createdAt, body: p.body, current: p.skill ? engine.ws.skills[p.skill.id]?.body : undefined, corrections: engine.goalLessons(p.goal ?? '', undefined, Infinity, new Set(p.corrections ?? [])), blocked: c.blockers(p) })),
        });
      }
      const prop = /^\/v1\/proposals\/([\w-]+)\/decision$/.exec(path);
      if (req.method === 'POST' && prop) {
        const b = (await readBody(req)) as { by?: unknown; decision?: unknown; note?: unknown };
        const by = String(b.by ?? '');
        if (!engine.ws.access.people.some((p) => p.id === by)) return send(res, 400, { error: `by must be a person in access.yaml, not "${by}"` });
        if (b.decision !== 'approve' && b.decision !== 'reject') return send(res, 400, { error: 'decision is approve or reject' });
        const { Changes } = await import('../runtime/changes.js');
        const c = new Changes(engine);
        try {
          c.get(prop[1]);
        } catch {
          return send(res, 404, { error: 'no such proposal' });
        }
        try {
          const p = b.decision === 'approve' ? await c.approve(by, prop[1], b.note ? String(b.note) : undefined) : await c.reject(by, prop[1], b.note ? String(b.note) : undefined);
          return send(res, 200, { proposal: p.id, status: p.status });
        } catch (e) {
          if (e instanceof RefusedError) return send(res, 403, { error: `refused: ${e.reason}` });
          if (/^Cannot approve/.test((e as Error).message)) return send(res, 409, { error: (e as Error).message });
          throw e;
        }
      }

      const decide = /^\/v1\/tasks\/([\w-]+)\/(decision|correction)$/.exec(path);
      if (req.method === 'POST' && decide) {
        const b = (await readBody(req)) as { by?: unknown; decision?: unknown; note?: unknown; after?: unknown; verdict?: unknown };
        await engine.refresh();
        const task = engine.state.tasks[decide[1]];
        if (!task) return send(res, 404, { error: 'no such task' });
        const by = String(b.by ?? '');
        if (!engine.ws.access.people.some((p) => p.id === by)) return send(res, 400, { error: `by must be a person in access.yaml, not "${by}"` });
        try {
          if (decide[2] === 'decision') {
            if (b.decision !== 'approve' && b.decision !== 'reject') return send(res, 400, { error: 'decision is approve or reject' });
            await engine.approve(by, task.id, b.decision, b.note ? String(b.note) : undefined);
          } else {
            if (b.after === undefined) return send(res, 400, { error: 'after is required: what it should have been' });
            const before = task.pendingAction?.action.params ?? task.output;
            const verdict = ['approve', 'rework', 'reject', 'note'].includes(String(b.verdict)) ? (b.verdict as 'rework') : 'rework';
            await engine.correct(by, { task: task.id, verdict, before, after: b.after, note: b.note ? String(b.note) : undefined });
          }
        } catch (e) {
          if (e instanceof RefusedError) return send(res, 403, { error: `refused: ${e.reason}` });
          throw e;
        }
        await engine.refresh();
        return send(res, 200, { task: task.id, status: engine.state.tasks[task.id].status });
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

/** One item waiting on a person, with what they need to decide: the request, the work behind it, and its history. */
function review(engine: Engine, t: TaskView) {
  const s = engine.state;
  const run = t.playrun ? s.playruns[t.playrun] : undefined;
  // In goal-led work, the turn that asked for this action carries the agent's result and its evidence.
  const turnStep = /^(turn-\d+)\.\d+$/.exec(t.step)?.[1];
  const turn = turnStep && run ? Object.values(s.tasks).find((x) => x.playrun === run.id && x.step === turnStep) : undefined;
  const turnOut = turn?.output as { note?: string; result?: unknown } | undefined;
  const corrections = s.corrections.filter((c) => c.task === t.id).map((c) => ({ by: c.by, at: c.at, verdict: c.verdict, after: c.after, note: c.note }));
  return {
    task: t.id,
    kind: t.kind,
    status: t.status,
    title: t.title,
    goal: t.goal,
    run: run?.id,
    request: run?.input,
    due: (run?.input as { due_by?: string } | undefined)?.due_by ?? null,
    action: t.pendingAction?.action,
    guard: t.pendingAction?.note,
    // A run review shows the run's finished result; a plan, the plan; anything else, what the task produced.
    work: turnOut
      ? { note: turnOut.note, result: turnOut.result }
      : t.step === 'review'
        ? { result: (t.input as { item?: unknown } | undefined)?.item }
        : t.kind === 'plan'
          ? t.pendingAction?.action.params
          : t.output,
    // What VALOR found when it checked the result before putting the delivery to a person.
    checks: turnStep && run ? run.outcomes[`checked:${turnStep}`]?.checks : undefined,
    notes: t.notes.slice(-5),
    corrections,
    cost_usd: run ? engine.runCost(run.id) : 0,
  };
}
