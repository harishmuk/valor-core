import { Ledger } from '../ledger/gatekeeper.js';
import { apply, emptyState, fold, PlayRunView, State, TaskView } from '../ledger/views.js';
import { Action, Entry, EntryType, NewEntry } from '../ledger/types.js';
import { loadWorkspace, Workspace } from '../defs/loader.js';
import { ActionStep, Agent, AgentTaskStep, Play, Step } from '../defs/schemas.js';
import { SourceRegistry, Sources } from '../adapters/sources.js';
import { Judge } from '../checks/index.js';
import { ActorClient, Brief, invokeHttpService, LocalAgent } from './actors.js';
import { actionHash, RuntimeContext } from './context.js';
import { evaluateGuards } from './guards.js';
import { Verifier } from './verifier.js';
import { RecordWriter } from './records.js';
import { getPath, render } from '../util/template.js';
import { WorkspaceAuthz } from './authz.js';
import { AnthropicManagedApi, invokeManaged, ManagedApi } from '../adapters/managed.js';
import { compilePlay } from '../compiler/compile.js';
import { runChecks } from '../checks/index.js';
import { CheckResult } from '../ledger/types.js';
import { newId, parseDuration } from '../util/ids.js';
import { conditionsHold, decide, evalFacts } from './decide.js';
import { playAtVersion } from '../defs/history.js';

export interface EngineOptions {
  workspaceDir: string;
  ledger: Ledger;
  /** Ledger workspace id; defaults to the workspace name from valor.yaml. */
  workspaceId?: string;
  localAgents?: Record<string, LocalAgent>;
  judge?: Judge;
  sources?: Sources;
  tickMs?: number;
  /** When given, the engine registers its workspace's access.yaml with it. */
  authz?: WorkspaceAuthz;
  /** Agent definitions added in memory (for example, local test agents for a demo). */
  extraAgents?: Agent[];
  /** The Claude Managed Agents API (a fake in tests); created from the vault's key when first needed. */
  managedApi?: ManagedApi;
  managedPollMs?: number;
  /** The actor that scores eval cases when none is named (for example a fast stand-in during a live review). */
  evalActor?: string;
}

const CLOSED = new Set(['done', 'failed', 'cancelled']);

/**
 * The runtime around the ledger. Each tick reads new entries, works out what
 * should happen next, and appends what it did. It holds no state of its own
 * that the ledger does not: restart it and it picks up where it was.
 */
export class Engine implements RuntimeContext {
  ws: Workspace;
  sources: Sources;
  state: State = emptyState();
  readonly ledger: Ledger;
  readonly judge?: Judge;
  readonly workspace: string;
  readonly verifier: Verifier;
  readonly records: RecordWriter;
  private readonly localAgents: Record<string, LocalAgent>;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly playVersions = new Map<string, Play>();
  private ticking: Promise<void> | null = null;
  /** Play runs that must use one actor only (eval runs score a chosen actor). */
  readonly actorOverride = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private stopListening?: () => Promise<void>;
  readonly errors: string[] = [];
  readonly evalActor?: string;

  constructor(private readonly opts: EngineOptions) {
    this.ledger = opts.ledger;
    this.evalActor = opts.evalActor;
    this.ws = this.load();
    this.workspace = opts.workspaceId ?? this.ws.name;
    this.sources = opts.sources ?? new SourceRegistry(this.ws.sources, this.ws.dir);
    this.localAgents = opts.localAgents ?? {};
    this.judge = opts.judge;
    this.verifier = new Verifier(this);
    this.records = new RecordWriter(this);
    for (const p of Object.values(this.ws.plays)) this.playVersions.set(`${p.def.id}@${p.def.version}`, p.def);
    opts.authz?.register(this.workspace, () => this.ws.access);
  }

  /** Reload definitions from disk (after an approved change). Running play runs keep their version. */
  private load(): Workspace {
    const ws = loadWorkspace(this.opts.workspaceDir);
    for (const a of this.opts.extraAgents ?? []) ws.agents[a.id] = { def: a, layer: 'runtime', path: '(added in memory)', body: '' };
    return ws;
  }

  reloadDefinitions(): void {
    this.ws = this.load();
    if (!this.opts.sources) this.sources = new SourceRegistry(this.ws.sources, this.ws.dir);
    for (const p of Object.values(this.ws.plays)) this.playVersions.set(`${p.def.id}@${p.def.version}`, p.def);
  }

  registerPlay(play: Play): void {
    this.playVersions.set(`${play.id}@${play.version}`, play);
  }

  async init(): Promise<this> {
    this.state = fold(await this.ledger.read(this.workspace, { includeTest: true }));
    this.registerPlannedPlays();
    return this;
  }

  /** Plays adopted from approved plans live in the ledger (the plan task's output): load them back. */
  private registerPlannedPlays(): void {
    for (const t of Object.values(this.state.tasks)) {
      const play = (t.output as { play?: Play } | undefined)?.play;
      if (t.kind === 'plan' && t.status === 'done' && play) this.registerPlay(play);
    }
  }

  async refresh(): Promise<void> {
    for (const e of await this.ledger.read(this.workspace, { sinceSeq: this.state.lastSeq, includeTest: true })) apply(this.state, e);
  }

  async append<T extends EntryType>(e: Omit<NewEntry<T>, 'workspace'>): Promise<Entry<T>> {
    await this.refresh();
    const entry = await this.ledger.append({ ...e, workspace: this.workspace } as NewEntry<T>);
    await this.refresh();
    return entry;
  }

  now(): number {
    return this.ledger.clock.now().getTime();
  }

  // ---- starting work --------------------------------------------------------

  /** Start a goal: a play run with the goal's play and inputs. */
  async startGoal(goalId: string, by = 'runtime:loop', opts: { test?: boolean; input?: Record<string, unknown>; play?: Play; first?: string } = {}): Promise<string> {
    const goal = this.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (goal.template) throw new Error(`${goalId} is a template: copy it and fill the blanks`);
    const play = opts.play ?? (goal.play ? this.ws.plays[goal.play]?.def : undefined);
    if (!play) throw new Error(`Goal ${goalId} has no play; start it with the planner`);
    return this.startPlay(play, goalId, { ...goal.input, ...(opts.input ?? {}) }, by, opts.test, undefined, opts.first);
  }

  /** Start a run of a given play version. */
  async startPlay(play: Play, goal: string, input: Record<string, unknown>, by: string, test = false, trigger?: { listener: string; key: string }, first?: string): Promise<string> {
    if (first) {
      const id = first.includes(':') ? first.split(':')[1] : first;
      const def = this.ws.agents[id]?.def;
      if (!def) throw new Error(`No agent, person or service ${first}`);
      first = `${def.kind}:${def.id}`;
    }
    this.registerPlay(play);
    const full: Record<string, unknown> = {};
    for (const [k, spec] of Object.entries(play.inputs)) if (spec.default !== undefined) full[k] = spec.default;
    Object.assign(full, input);
    const playrun = newId('run');
    await this.append({
      type: 'playrun.started',
      subject: playrun,
      writer: by,
      test,
      body: { playrun, goal, play: play.id, playVersion: play.version, layer: this.ws.plays[play.id]?.layer, input: full, startedBy: by, trigger, first },
    });
    return playrun;
  }

  // ---- the loop -------------------------------------------------------------

  async tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.doTick().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private readonly listenerPolledAt = new Map<string, number>();

  /** A push from a listener's source: read it now instead of waiting for the next poll. */
  async wake(listenerId: string): Promise<boolean> {
    if (!this.ws.listeners[listenerId]?.def.enabled) return false;
    this.listenerPolledAt.delete(listenerId);
    await this.tick();
    return true;
  }

  /**
   * The listener runner: watch each enabled listener's source on its schedule
   * and start the goal once per new item. Whether an item already started a
   * run is read from the ledger, so a restart never starts it twice.
   */
  async runListeners(): Promise<void> {
    for (const l of Object.values(this.ws.listeners).map((x) => x.def)) {
      if (!l.enabled) continue;
      const last = this.listenerPolledAt.get(l.id);
      if (last !== undefined && this.now() - last < parseDuration(l.every)) continue;
      this.listenerPolledAt.set(l.id, this.now());
      const goal = this.ws.goals[l.start.goal]?.def;
      if (!goal) {
        this.errors.push(`listener ${l.id}: no goal ${l.start.goal}`);
        continue;
      }
      let rows: Record<string, unknown>[];
      try {
        rows = await this.sources.query(l.source, l.query, l.params);
      } catch (e) {
        this.errors.push(`listener ${l.id}: ${(e as Error).message}`);
        continue;
      }
      const started = new Set(Object.values(this.state.playruns).filter((r) => r.trigger?.listener === l.id).map((r) => r.trigger!.key));
      for (const row of rows) {
        const key = String(getPath(row, l.dedupe_key) ?? '');
        if (!key || started.has(key)) continue;
        const input = Object.fromEntries(Object.entries(l.start.input_from_item).map(([name, field]) => [name, getPath(row, field)]));
        const play = goal.play ? this.ws.plays[goal.play]?.def : undefined;
        if (!play) {
          this.errors.push(`listener ${l.id}: goal ${goal.id} has no play`);
          break;
        }
        await this.startPlay(play, goal.id, { ...goal.input, ...input }, 'runtime:listeners', false, { listener: l.id, key });
        started.add(key);
      }
    }
  }

  private async doTick(): Promise<void> {
    await this.refresh();
    await this.runListeners();
    for (const run of Object.values(this.state.playruns)) {
      if (run.status !== 'running') continue;
      try {
        await this.advanceRun(run);
      } catch (e) {
        this.errors.push(`run ${run.id}: ${(e as Error).message}`);
      }
    }
    for (const task of Object.values(this.state.tasks)) {
      if (CLOSED.has(task.status)) continue;
      try {
        await this.advanceTask(task);
      } catch (e) {
        this.errors.push(`task ${task.id}: ${(e as Error).message}`);
      }
    }
  }

  /** Tick until nothing changes and no actor is still working. For tests, demos and the CLI. */
  async runUntilIdle(maxTicks = 300): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      const before = this.state.lastSeq;
      await this.tick();
      if (this.inflight.size) await Promise.allSettled([...this.inflight]);
      await this.refresh();
      if (this.state.lastSeq === before && !this.inflight.size) return;
    }
    throw new Error('runtime did not settle');
  }

  async start(): Promise<void> {
    await this.init();
    this.stopListening = await this.ledger.listen((ws) => {
      if (ws === this.workspace) void this.tick();
    });
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 2000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.stopListening?.();
    await Promise.allSettled([...this.inflight]);
  }

  playOf(run: PlayRunView): Play {
    const key = `${run.play}@${run.playVersion}`;
    let p = run.play ? this.playVersions.get(key) : undefined;
    if (!p && run.play) {
      // A run keeps the version it started on, even after a restart or a newer version: find it in the layers' history.
      const dirs = [...this.ws.layers.filter((l) => l.name === run.layer), ...this.ws.layers.filter((l) => l.name !== run.layer)].map((l) => l.dir);
      for (const dir of dirs) {
        const found = playAtVersion(dir, run.play, Number(run.playVersion));
        if (found) {
          this.playVersions.set(key, found);
          p = found;
          break;
        }
      }
    }
    if (!p) throw new Error(`play ${key} is not loaded and is not in any layer's history`);
    return p;
  }

  private tasksOf(run: string, step: string): TaskView[] {
    return Object.values(this.state.tasks)
      .filter((t) => t.playrun === run && t.step === step)
      .sort((a, b) => (a.item ?? 0) - (b.item ?? 0));
  }

  private stepItems(run: PlayRunView, step: Step): unknown[] | null {
    if (!step.foreach) return null;
    const [ref, ...rest] = step.foreach.split('.');
    const out = run.steps[ref]?.output;
    const list = rest.length ? getPath(out, rest.join('.')) : out;
    return Array.isArray(list) ? list : [];
  }

  private async advanceRun(run: PlayRunView): Promise<void> {
    const play = this.playOf(run);
    for (const step of play.steps) {
      const st = run.steps[step.id];
      if (st?.status === 'done' || st?.status === 'skipped') continue;
      if (!st && step.when) {
        const c = conditionsHold(step.when, this.runCtx(run, undefined));
        if (!c.pass) {
          await this.append({ type: 'playrun.step', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, step: step.id, status: 'skipped', reason: c.reason } });
          return;
        }
      }
      if (st?.status === 'failed') {
        await this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, status: 'failed', reason: `step ${step.id} failed` } });
        return;
      }
      if (!st) await this.startStep(run, play, step);
      else await this.checkStep(run, step);
      return;
    }
    await this.checkOutcomes(run, play);
  }

  /** What templates in a step can read: the run's input, the current item, and earlier steps' outputs. */
  private runCtx(run: PlayRunView, item: unknown): Record<string, unknown> {
    return { ...run.input, input: run.input, item, steps: Object.fromEntries(Object.entries(run.steps).map(([k, v]) => [k, v.output])) };
  }

  private async startStep(run: PlayRunView, play: Play, step: Step): Promise<void> {
    await this.append({ type: 'playrun.step', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, step: step.id, status: 'started' } });
    const items = this.stepItems(run, step);
    const ctxFor = (item: unknown) => this.runCtx(run, item);
    const done = (output: unknown) =>
      this.append({ type: 'playrun.step', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, step: step.id, status: 'done', output } });

    switch (step.kind) {
      case 'agent_task':
      case 'action':
      case 'inbox': {
        const list = items ?? [undefined];
        if (items && !items.length) return void (await done([]));
        for (const [i, item] of list.entries()) {
          const task = newId('task');
          await this.append({
            type: 'task.created',
            subject: task,
            writer: 'runtime:loop',
            test: run.test,
            body: { task, playrun: run.id, goal: run.goal, step: step.id, kind: step.kind, title: String(render(step.title, ctxFor(item))), input: { input: run.input, item }, item: items ? i : undefined },
          });
          if (step.kind === 'action') {
            const params = step.params ? (render(step.params, ctxFor(item)) as Record<string, unknown>) : step.params_from && step.foreach?.split('.')[0] === step.params_from ? (item as Record<string, unknown>) : (run.steps[step.params_from ?? '']?.output as Record<string, unknown>);
            await this.holdAction(this.state.tasks[task], { kind: step.action, params: params ?? {} });
          }
        }
        return;
      }
      case 'call_source': {
        const rows = await this.sources.query(step.source, step.query, render(step.params, ctxFor(undefined)) as Record<string, unknown>);
        return void (await done(rows));
      }
      case 'compute': {
        if (step.fn === 'decide') {
          const d = decide(step.table ?? [], evalFacts(step.facts ?? {}, ctxFor(undefined)));
          return void (await done({ ...d.result, row: d.row, facts: d.facts }));
        }
        const args = render(step.args, ctxFor(undefined)) as Record<string, unknown>;
        const from = args.from as unknown;
        let out: unknown;
        if (step.fn === 'count') out = Array.isArray(from) ? from.length : 0;
        else if (step.fn === 'select') out = (Array.isArray(from) ? from : []).filter((r) => Object.entries((args.where as Record<string, unknown>) ?? {}).every(([k, v]) => String(getPath(r, k)) === String(v)));
        else out = Object.assign({}, ...((args.parts as object[]) ?? []));
        return void (await done(out));
      }
      case 'wait':
        return; // checked on later ticks
    }
  }

  private async checkStep(run: PlayRunView, step: Step): Promise<void> {
    const st = run.steps[step.id];
    const emit = (status: 'done' | 'failed', output?: unknown) =>
      this.append({ type: 'playrun.step', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, step: step.id, status, output } });
    if (step.kind === 'wait') {
      const started = new Date(st.at).getTime();
      if (step.for === 'time') {
        if (this.now() >= started + parseDuration(step.duration)) await emit('done');
        return;
      }
      const rows = await this.sources.query(step.source!, step.query!, render(step.params, { ...run.input, input: run.input }) as Record<string, unknown>);
      if (rows.length) await emit('done', rows);
      else if (step.timeout !== undefined && this.now() >= started + parseDuration(step.timeout)) await emit('failed');
      return;
    }
    const tasks = this.tasksOf(run.id, step.id);
    if (!tasks.length || tasks.some((t) => !CLOSED.has(t.status))) return;
    const done = tasks.filter((t) => t.status === 'done');
    if (!done.length) return void (await emit('failed'));
    await emit('done', step.foreach ? done.map((t) => t.output) : done[0].output);
  }

  private async checkOutcomes(run: PlayRunView, play: Play): Promise<void> {
    const end = () => this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, status: 'done' } });
    if (!run.test) {
      const goal = this.ws.goals[run.goal]?.def;
      if (goal?.done_when.length && !run.outcomes.done_when) {
        const last = run.steps[play.steps.at(-1)!.id]?.output;
        const checks = await runChecks(goal.done_when, last, { input: run.input, sources: this.sources, judge: this.judge });
        const met = checks.every((c) => c.pass);
        await this.append({ type: 'outcome.observed', subject: run.id, writer: 'runtime:verifier', body: { playrun: run.id, outcome: 'done_when', met, detail: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join('; ') || 'the goal is met' } });
        if (!met) return void (await this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', body: { playrun: run.id, status: 'failed', reason: 'the goal was not met' } }));
      }
      if (play.first_runs_reviewed > 0) {
        const reviewed = Object.values(this.state.playruns).filter((r) => !r.test && r.play === play.id && r.status === 'done').length;
        const review = this.tasksOf(run.id, 'review')[0];
        if (review || reviewed < play.first_runs_reviewed) {
          if (!review) {
            const task = newId('task');
            await this.append({ type: 'task.created', subject: task, writer: 'runtime:loop', body: { task, playrun: run.id, goal: run.goal, step: 'review', kind: 'inbox', title: `Review run ${reviewed + 1} of ${play.first_runs_reviewed}: ${play.title}`, input: { input: run.input, item: run.steps[play.steps.at(-1)!.id]?.output } } });
            return;
          }
          if (review.status === 'cancelled') return void (await this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', body: { playrun: run.id, status: 'failed', reason: 'the owner did not accept the result' } }));
          if (review.status !== 'done') return;
        }
      }
    }
    if (run.test || !play.outcomes.length) return void (await end());
    let pending = 0;
    for (const o of play.outcomes) {
      const after = run.steps[o.after_step];
      if (after?.status !== 'done') continue; // a skipped step has no outcome to check
      const items = o.foreach_item && Array.isArray(after?.output) ? (after.output as unknown[]) : [after?.output];
      for (const [i, item] of items.entries()) {
        const key = o.foreach_item ? `${o.id}#${i}` : o.id;
        if (run.outcomes[key]) continue;
        const ctx = { ...this.runCtx(run, item) };
        const met = await this.verifier.checkOutcome(o.source, o.query, o.params, ctx);
        const within = render(o.within, this.runCtx(run, item));
        const due = new Date(after.at).getTime() + parseDuration(within as string) + parseDuration(o.grace, 0);
        if (met) {
          await this.append({ type: 'outcome.observed', subject: run.id, writer: 'runtime:verifier', body: { playrun: run.id, outcome: key, met: true, detail: `${o.source}.${o.query} found it` } });
        } else if (this.now() >= due) {
          await this.append({ type: 'outcome.observed', subject: run.id, writer: 'runtime:verifier', body: { playrun: run.id, outcome: key, met: false, detail: `not seen within ${within}${o.grace ? ` plus ${o.grace}` : ''}` } });
          if (o.on_miss) {
            const task = newId('task');
            await this.append({ type: 'task.created', subject: task, writer: 'runtime:loop', body: { task, playrun: run.id, goal: run.goal, step: `outcome:${key}`, kind: 'inbox', title: String(render(o.on_miss.inbox, ctx)), input: { input: run.input, item } } });
          }
        } else pending++;
      }
    }
    if (!pending) await end();
  }

  // ---- tasks ----------------------------------------------------------------

  stepOf(task: TaskView): Step | undefined {
    const run = task.playrun ? this.state.playruns[task.playrun] : undefined;
    if (!run || !run.play) return undefined;
    return this.playOf(run).steps.find((s) => s.id === task.step);
  }

  /** An action waits on its guards before anyone may do it. */
  private async holdAction(task: TaskView, action: Action): Promise<void> {
    const hash = actionHash(action);
    const progress = (kind: 'awaiting_approval' | 'go_ahead' | 'escalated', note?: string, guard?: string) =>
      this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind, action, actionHash: hash, note, guard } });
    if (task.test) {
      await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: true, body: { task: task.id, status: 'cancelled', reason: 'test mode: actions never get a go-ahead' } });
      return;
    }
    if (action.kind === 'message.send') {
      const already = await this.verifier.alreadySentTo(String(action.params.to ?? ''), task.playrun);
      if (already.length) return void (await progress('escalated', `A message to ${action.params.to} was already sent without approval (from ${already.map((m) => m.from).join(', ')}). Not sending again.`));
    }
    const d = evaluateGuards(this.ws, action.kind, action.params);
    if (d.action === 'block') return void (await progress('escalated', `Blocked by guard "${d.guard!.id}": ${d.guard!.title}`, d.guard!.id));
    if (d.action === 'require_approval' || d.action === 'pause') return void (await progress('awaiting_approval', d.guard!.title, d.guard!.id));
    await progress('go_ahead', 'no guard applies');
  }

  private latestDecision(task: TaskView) {
    return task.approvals.filter((a) => a.seq > task.statusSeq).at(-1);
  }

  private async advanceTask(task: TaskView): Promise<void> {
    const decision = this.latestDecision(task);
    if (task.status === 'awaiting_approval') {
      if (!decision || (decision.target !== 'action' && decision.target !== 'plan')) return;
      if (task.kind === 'plan' && decision.decision === 'approve' && decision.actionHash === task.pendingAction?.hash) {
        const play = task.pendingAction!.action.params.play as Play;
        const goal = this.ws.goals[task.goal ?? '']?.def;
        const playrun = await this.startPlay(play, task.goal ?? '', goal?.input ?? {}, decision.by);
        await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output: { play, playrun } } });
        return;
      }
      if (decision.decision === 'reject' || decision.actionHash !== task.pendingAction?.hash) {
        await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'rejected', note: decision.note ?? 'rejected' } });
        await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'cancelled', reason: `rejected by ${decision.by}` } });
        return;
      }
      const action = task.pendingAction!.action;
      if (action.kind === 'message.send') {
        const already = await this.verifier.alreadySentTo(String(action.params.to ?? ''), task.playrun);
        if (already.length) {
          await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', body: { task: task.id, kind: 'escalated', note: `Approved, but a message to ${action.params.to} was already sent without approval. Not sending again.` } });
          return;
        }
      }
      await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'go_ahead', action, actionHash: task.pendingAction!.hash, note: `approved by ${decision.by}` } });
      return;
    }
    if (task.status === 'escalated') {
      if (!decision || decision.target !== 'escalation') return;
      if (decision.decision === 'reject') {
        await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'cancelled', reason: `dropped by ${decision.by}` } });
      } else {
        await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'reopened', note: `retry asked by ${decision.by}` } });
      }
      return;
    }
    if (task.kind === 'inbox') {
      if (!decision) return;
      await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: decision.decision === 'approve' ? 'done' : 'cancelled', output: { decision: decision.decision, note: decision.note, by: decision.by } } });
      return;
    }
    if (task.kind === 'action' && !task.goAhead) return;
    await this.work(task);
  }

  private candidates(task: TaskView, step: Step | undefined): string[] {
    const only = task.playrun ? this.actorOverride.get(task.playrun) : undefined;
    if (only) return this.agentDef(only) ? [only] : [];
    const want = step && 'actor' in step ? step.actor : 'any';
    const stepId = task.kind === 'plan' ? 'plan' : task.step;
    return Object.values(this.ws.agents)
      .map((a) => a.def)
      .filter((a) => (a.handles.includes(stepId) || a.handles.includes('*')) && (want === 'any' || a.kind === want))
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
      .map((a) => `${a.kind}:${a.id}`)
      .sort((a, b) => Number(b === this.firstFor(task)) - Number(a === this.firstFor(task)));
  }

  /** The actor a run asked to try first, if it handles this task's step. */
  private firstFor(task: TaskView): string | undefined {
    return task.playrun ? this.state.playruns[task.playrun]?.first : undefined;
  }

  private agentDef(actor: string) {
    return this.ws.agents[actor.split(':')[1]]?.def;
  }

  /** Assign, chase, verify, retry or reassign, escalate. */
  private async work(task: TaskView): Promise<void> {
    const step = this.stepOf(task);
    const attempts = task.attempts.map((id) => this.state.attempts[id]);
    const current = attempts.at(-1);
    const chaseMs = parseDuration((step as { chase_after?: string })?.chase_after, 600_000);
    const giveUpMs = parseDuration((step as { give_up_after?: string })?.give_up_after, 1_800_000);

    if (current && (current.status === 'running' || current.status === 'submitted')) {
      if (current.status === 'submitted') {
        const result =
          task.kind === 'plan'
            ? this.verifyPlan(task, current.submissions.at(-1)?.output)
            : task.kind === 'action'
              ? await this.verifier.verifyAction(task, current, step as ActionStep)
              : await this.verifier.verifyTask(task, current, step as AgentTaskStep, (task.input as { input: Record<string, unknown> }).input);
        await this.append({ type: 'verdict.recorded', subject: task.id, writer: 'runtime:verifier', test: task.test, body: { task: task.id, attempt: current.id, pass: result.pass, checks: result.checks, breach: result.breach || undefined } });
        const failed = result.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail ?? 'failed'}`);
        await this.append({ type: 'attempt.ended', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, status: result.pass ? 'passed' : result.breach ? 'breach' : 'failed', reason: failed.join('; ') || undefined } });
        if (result.pass && task.kind === 'plan') {
          const action = { kind: 'plan.adopt', params: { play: (result as { play?: Play }).play } };
          await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'awaiting_approval', action, actionHash: actionHash(action), guard: 'plans', note: 'The owner approves the plan before it runs' } });
          return;
        }
        if (result.pass) {
          const sub = current.submissions.at(-1)!;
          let output = sub.pointer ? { ...((sub.output as object) ?? {}), pointer: sub.pointer } : sub.output;
          // An action's output is what was approved, plus where it now lives when a service wrote it somewhere.
          if (task.kind === 'action') output = { ...(task.pendingAction?.action.params ?? {}), done: true, ...(sub.pointer ? { pointer: sub.pointer } : {}) };
          if (step?.kind === 'agent_task' && step.output.type === 'record') {
            const record = await this.records.write(task, step, output);
            output = { ...(output as object), record };
          }
          await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output } });
          return;
        }
      } else {
        const idle = this.now() - new Date(current.lastActivityAt).getTime();
        if (idle >= giveUpMs) {
          await this.append({ type: 'attempt.ended', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, status: 'timed_out', reason: `no word for ${Math.round(idle / 60000)} minutes` } });
        } else {
          if (idle >= chaseMs && current.chases === 0) {
            await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, kind: 'chase', note: 'no word yet: chasing once' } });
            this.invoke(task, current.id, current.actor, current.handoff);
          }
          return;
        }
      }
    }

    // Pick the next actor: the same one once more after a failed check, otherwise the next-best untried.
    await this.refresh();
    const ended = task.attempts.map((id) => this.state.attempts[id]).filter((a) => a.startedSeq > task.reopenedSeq);
    const last = ended.at(-1);
    const cands = this.candidates(task, step);
    let next: string | undefined;
    if (last && last.status === 'failed' && ended.filter((a) => a.actor === last.actor).length < 2) next = last.actor;
    else next = cands.find((c) => !ended.some((a) => a.actor === c));
    if (!next) {
      if (task.status !== 'escalated') {
        const tried = ended.map((a) => `${a.actor} (${a.status}${a.endReason ? `: ${a.endReason}` : ''})`).join('; ');
        await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'escalated', note: cands.length ? `No actor left. Tried: ${tried}` : 'No agent, person or service handles this step' } });
      }
      return;
    }
    const busy = Object.values(this.state.attempts).filter((a) => a.actor === next && a.status === 'running').length;
    if (busy >= (this.agentDef(next)?.limits.concurrent ?? 5)) return;
    const handoff = ended.length ? ended.map((a) => `${a.actor}: ${a.status}${a.endReason ? ` (${a.endReason})` : ''}`).join('\n') : undefined;
    const attempt = newId('att');
    await this.append({ type: 'attempt.started', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt, actor: next, handoff } });
    this.invoke(task, attempt, next, handoff);
  }

  /** A plan is checked like any other work: it must be a play the compiler accepts. */
  verifyPlan(task: TaskView, output: unknown): { pass: boolean; checks: CheckResult[]; breach: boolean; play?: Play } {
    const goal = this.ws.goals[task.goal ?? '']?.def;
    const o = (output ?? {}) as { title?: string; steps?: unknown[] };
    const inputs = Object.fromEntries(Object.entries(goal?.input ?? {}).map(([k, v]) => [k, { type: typeof v === 'number' ? 'number' : 'string', required: false, default: v }]));
    const parsed = Play.safeParse({ id: `${task.goal}-plan`, version: 1, title: o.title ?? `Plan for ${task.goal}`, inputs, steps: o.steps, outcomes: [], first_runs_reviewed: goal?.runs_reviewed_by_owner ?? 3 });
    if (!parsed.success) return { pass: false, breach: false, checks: [{ name: 'plan_shape', pass: false, detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }] };
    const errors = compilePlay(this.ws, parsed.data).filter((d) => d.severity === 'error');
    const checks: CheckResult[] = [{ name: 'plan_compiles', pass: !errors.length, detail: errors.map((e) => `${e.where}: ${e.message}`).join('; ') || 'compiles' }];
    return { pass: !errors.length, breach: false, checks, play: parsed.data };
  }

  brief(task: TaskView, attempt: string, handoff?: string): Brief {
    const step = this.stepOf(task);
    const input = (task.input as { input?: Record<string, unknown> }).input ?? {};
    const item = (task.input as { item?: unknown }).item;
    const goal = task.goal ? this.ws.goals[task.goal]?.def : undefined;
    const skill = step && 'skill' in step && step.skill ? this.ws.skills[step.skill] : undefined;
    return {
      workspace: this.workspace,
      task: task.id,
      attempt,
      kind: task.kind,
      title: task.title,
      instructions:
        task.kind === 'plan'
          ? `Plan how to reach this goal as steps from the core's step library (agent_task, action, call_source, compute, wait, inbox). Return {title, steps}. Each agent task needs done_checks, chase_after and give_up_after. The goal is done when: ${JSON.stringify(goal?.done_when ?? [])}. Skills you may name: ${Object.keys(this.ws.skills).join(', ')}.`
          : [skill?.body.trim(), step && 'instructions' in step ? step.instructions : undefined].filter(Boolean).join('\n\n'),
      input,
      item,
      output: step?.kind === 'agent_task' ? { type: step.output.type, fields: step.output.fields } : undefined,
      doneWhen:
        task.kind === 'plan'
          ? (goal?.done_when ?? [])
          : step?.kind === 'agent_task'
            ? (render(step.done_checks, { ...input, input, item }) as Brief['doneWhen'])
            : step?.kind === 'action'
              ? [step.verify]
              : [],
      context: {
        workspace: this.ws.context.workspace,
        goal: task.goal ? this.ws.context.goals[task.goal] : undefined,
        person: goal?.owner ? this.ws.context.people[goal.owner] : undefined,
      },
      goAhead: task.goAhead && task.pendingAction ? { action: task.pendingAction.action, hash: task.goAhead.hash } : undefined,
      handoff,
      test: task.test,
    };
  }

  /** The context pack: what the step asks VALOR to read from sources for the actor. Read-only. */
  async material(task: TaskView): Promise<Record<string, unknown> | undefined> {
    const step = this.stepOf(task);
    if (!step || step.kind !== 'agent_task' || !step.context.length) return undefined;
    const input = (task.input as { input?: Record<string, unknown> }).input ?? {};
    const item = (task.input as { item?: unknown }).item;
    const out: Record<string, unknown> = {};
    for (const c of step.context) out[c.as ?? `${c.source}.${c.query}`] = await this.sources.query(c.source, c.query, render(c.params, { ...input, input, item }) as Record<string, unknown>);
    return out;
  }

  private managed?: ManagedApi;

  private invoke(task: TaskView, attempt: string, actor: string, handoff?: string): void {
    const def = this.agentDef(actor);
    if (!def) return;
    const brief = this.brief(task, attempt, handoff);
    const client = new ActorClient(this.ledger, actor, task.test);
    let p: Promise<unknown> | undefined;
    const withMaterial = async () => {
      brief.material = await this.material(task);
      return brief;
    };
    if (def.adapter.type === 'local') {
      const fn = this.localAgents[def.adapter.name];
      if (!fn) {
        this.errors.push(`no local agent named ${def.adapter.name}`);
        return;
      }
      p = withMaterial().then((b) => fn(b, client));
    } else if (def.adapter.type === 'http') {
      const url = def.adapter.url;
      p = withMaterial().then((b) => invokeHttpService(url, b, client));
    } else if (def.adapter.type === 'managed') {
      const cfg = def.adapter;
      p = withMaterial().then((b) => {
        this.managed ??= this.opts.managedApi ?? new AnthropicManagedApi();
        return invokeManaged(this.managed, cfg, b, client, { pollMs: this.opts.managedPollMs });
      });
    }
    // mcp: the agent pulls its work; inbox: a person picks it up in the UI.
    if (p) {
      const tracked = p.catch((e) => this.errors.push(`${actor}: ${(e as Error).message}`)).finally(() => this.inflight.delete(tracked));
      this.inflight.add(tracked);
    }
  }

  /** Work assigned to an actor that it has not handed in yet (for pull adapters: MCP, inbox). */
  /** Work for a pull adapter (MCP, inbox), with its context pack. */
  async openWorkWithMaterial(actor: string): Promise<Brief[]> {
    const briefs = this.openWorkFor(actor);
    for (const b of briefs) b.material = await this.material(this.state.tasks[b.task]);
    return briefs;
  }

  openWorkFor(actor: string): Brief[] {
    return Object.values(this.state.attempts)
      .filter((a) => a.actor === actor && a.status === 'running')
      .map((a) => this.brief(this.state.tasks[a.task], a.id, a.handoff));
  }

  // ---- people ---------------------------------------------------------------

  async approve(person: string, taskId: string, decision: 'approve' | 'reject', note?: string): Promise<void> {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`No task ${taskId}`);
    const target = task.status === 'awaiting_approval' ? (task.kind === 'plan' ? 'plan' : 'action') : 'escalation';
    await this.append({
      type: 'approval.given',
      subject: taskId,
      writer: `person:${person}`,
      test: task.test,
      body: { target, task: taskId, actionHash: task.pendingAction?.hash, decision, guard: target === 'action' ? task.pendingAction?.guard : undefined, note },
    });
  }

  async correct(person: string, body: { task?: string; record?: string; verdict: 'approve' | 'rework' | 'reject' | 'note'; reasonTags?: string[]; note?: string; reach?: 'item' | 'play' | 'person'; before?: unknown; after?: unknown }): Promise<void> {
    await this.append({ type: 'correction.made', subject: body.task ?? body.record ?? 'workspace', writer: `person:${person}`, body: { ...body, reasonTags: body.reasonTags ?? [], reach: body.reach ?? 'item' } });
  }
}
