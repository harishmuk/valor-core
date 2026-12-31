import { AsyncLocalStorage } from 'node:async_hooks';
import { ConflictError, Ledger } from '../ledger/gatekeeper.js';
import { apply, AttemptView, emptyState, fold, PlayRunView, State, TaskView } from '../ledger/views.js';
import { Action, Entry, EntryType, NewEntry } from '../ledger/types.js';
import { loadWorkspace, Workspace } from '../defs/loader.js';
import { ActionStep, Agent, AgentTaskStep, CheckSpec, ComputeStep, Goal, Play, Step } from '../defs/schemas.js';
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
import { compilePlay, guardsFor } from '../compiler/compile.js';
import { runChecks } from '../checks/index.js';
import { CheckResult } from '../ledger/types.js';
import { newId, parseDuration, stableId } from '../util/ids.js';
import { WorkQueue } from './queue.js';
import { linkDocuments, putDocument, signDocumentLink } from '../ledger/documents.js';
import { resolveSecret } from '../util/vault.js';
import { latestSnapshot, saveSnapshot } from '../ledger/snapshots.js';
import { conditionsHold, evalFacts, findRow } from './decide.js';
import { CHECKS } from '../checks/index.js';
import { playAtVersion } from '../defs/history.js';


/** The history a tick decision was made on, plus this decision's own writes per subject. */
const BASIS = new AsyncLocalStorage<{ seq: number; own: Map<string, number> }>();

export interface EngineOptions {
  workspaceDir: string;
  ledger: Ledger;
  /** Ledger workspace id; defaults to the workspace name from valor.yaml. */
  workspaceId?: string;
  localAgents?: Record<string, LocalAgent>;
  judge?: Judge;
  sources?: Sources;
  tickMs?: number;
  /** Snapshots of the views for fast start-up (default on); save one every this many entries (default 5000). */
  snapshots?: boolean;
  snapshotEvery?: number;
  /** How soon running work is looked at again when nothing wakes it (default 60s; a live demo may want 2s). */
  relookMs?: number;
  /** Most runs and tasks one tick claims from the queue. */
  batch?: number;
  /** When given, the engine registers its workspace's access.yaml with it. */
  authz?: WorkspaceAuthz;
  /** Agent definitions added in memory (for example, local test agents for a demo). */
  extraAgents?: Agent[];
  /** The Claude Managed Agents API (a fake in tests); created from the vault's key when first needed. */
  managedApi?: ManagedApi;
  managedPollMs?: number;
  /** The actor that scores eval cases when none is named (for example a fast stand-in during a live review). */
  evalActor?: string;
  /**
   * Signed links to request documents in briefs, so agents can open them without the
   * API token: where the API is reached, the secret the links are signed with (a
   * vault reference), and how long a link lasts (default 7 days).
   */
  documentLinks?: { baseUrl: string; secret: string; ttlMs?: number };
}

const CLOSED = new Set(['done', 'failed', 'cancelled']);

/** An approved plan for a goal with no play: the approach in words, the outside actions it expects, and the guards on each. */
export interface GoalPlan {
  approach: string;
  actions: string[];
  guards: Record<string, string[]>;
}

/** What one turn of goal-led work hands in. */
export interface TurnOutput {
  note?: string;
  result?: unknown;
  requests?: TurnRequest[];
  next_turn_after?: string;
}
export type TurnRequest =
  | { type: 'action'; title?: string; action: Action; verify: CheckSpec }
  | { type: 'task'; for: 'person'; role: string; title: string; instructions?: string }
  | { type: 'task'; for: 'agent'; title: string; instructions?: string; done_checks?: CheckSpec[]; capability?: string };

/**
 * A task made at run time rather than from a play's step (a turn, something an
 * agent asked for, a gap in a play, a play being written): it carries its own
 * brief, and how to route and check it.
 */
interface Adhoc {
  instructions?: string;
  output?: { type: string; fields?: string[] };
  doneWhen?: CheckSpec[];
  route?: string;
  by?: string;
  verify?: CheckSpec;
  runs?: string[];
  /** For a write-skill task: the corrections (ledger seq) it turns into a skill. */
  corrections?: number[];
}
function adhocOf(task: TaskView | undefined): Adhoc | undefined {
  return (task?.input as { adhoc?: Adhoc } | undefined)?.adhoc;
}

function planInstructions(ws: Workspace, goal: Goal | undefined): string {
  const actions = [...new Set(Object.values(ws.guards).flatMap((g) => g.def.applies_to.actions))];
  const saved = (goal?.plays ?? []).map((id) => ws.plays[id]?.def).filter((p): p is Play => !!p);
  return [
    'Plan how you will reach this goal for this request (it is in your input). Then you do the work, in turns, with your own tools, and VALOR checks the result against the real systems.',
    saved.length
      ? `Saved plays for this goal, each for some kind of request:\n${saved.map((p) => `- ${p.id}: ${p.title}. Applies when: ${p.applies_when ?? 'not said'}`).join('\n')}\nIf one applies to this request, return {play: <its id>, why} and the request runs it. Otherwise plan it yourself.`
      : '',
    'Return {approach, actions}. approach: in plain words, how you will reach the goal, what you will read, and whom you will need. actions: the kinds of outside action you expect to take (for example message.send); each one still needs its own go-ahead when you get there, and you may take no kind the plan does not list.',
    `The goal is done when: ${JSON.stringify(goal?.done_when ?? [])}.`,
    actions.length ? `Action kinds with guards in this workspace: ${actions.join(', ')}.` : '',
    'Your material may hold lessons: corrections people made on earlier requests for this goal. Plan so the work comes out their way.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** What the workspace's agents and services can do, by capability name, for goal-led work to hand pieces to. */
export function catalog(ws: Workspace): { capability: string; description: string; actors: string[] }[] {
  const by = new Map<string, { capability: string; description: string; actors: string[] }>();
  for (const a of Object.values(ws.agents).map((x) => x.def)) {
    for (const c of a.can) {
      const e = by.get(c.name) ?? { capability: c.name, description: c.description, actors: [] };
      e.actors.push(`${a.kind}:${a.id}`);
      by.set(c.name, e);
    }
  }
  return [...by.values()].sort((a, b) => a.capability.localeCompare(b.capability));
}

function catalogLine(ws: Workspace): string {
  const c = catalog(ws);
  return c.length ? `Capabilities you can hand work to (name it as capability on an agent task): ${c.map((x) => `${x.capability} (${x.description})`).join('; ')}.` : '';
}

function turnInstructions(ws: Workspace, goal: Goal, plan: GoalPlan | undefined, failed: string[]): string {
  const roles = Object.keys(ws.access.roles);
  return [
    `Work toward the goal "${goal.title}" with your own tools. The owner has approved your plan: do not ask for that again. Your material holds the plan and the history of this work: every earlier turn, what you asked for and what came of it.`,
    'Hand in {note, result?, requests?, next_turn_after?}:',
    '- note: what you did this turn, and what comes next.',
    "- result: your work toward the goal, in the shape the done checks read. VALOR checks it against the real systems after each turn; your word alone never closes the goal.",
    `- requests: what you need from others. Each is one of: {type: "action", action: {kind, params}, verify: <a check>} for an outside action you will take yourself once a person approves exactly it (only kinds in the plan: ${(plan?.actions ?? []).join(', ') || 'none'}; never act before the go-ahead; VALOR then runs verify against the real system); {type: "task", for: "person", role, title, instructions} for a person (roles: ${roles.join(', ')}); {type: "task", for: "agent", title, instructions, done_checks?, capability?} for another agent.`,
    catalogLine(ws),
    goal.delivered_by
      ? `- Handing the result over (${goal.delivered_by.action}${Object.keys(goal.delivered_by.params).length ? ` with ${JSON.stringify(goal.delivered_by.params)}` : ''}): ask for it in the same turn as the finished result. VALOR first runs the goal's checks on that result; only if they pass does it go to a person for approval. Other actions can go out while you work.`
      : '',
    '- next_turn_after: when you are waiting on the outside world, how long to wait before your next turn (for example "2d"). Otherwise your next turn starts once what you asked for is done.',
    `Checks you may name: ${Object.keys(CHECKS).join(', ')}.`,
    'Your material may hold lessons: corrections people made to the work on earlier requests for this goal. Do it their way unless this request says otherwise.',
    failed.length ? `The goal is not met yet: ${failed.join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const TURN_OUTPUT = { type: 'json', fields: ['note'] };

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
  private readonly queueWorker: string;
  private queueCache?: WorkQueue;
  /** Which runs and tasks need this workspace's attention, shared by every worker. */
  get queue(): WorkQueue {
    return (this.queueCache ??= new WorkQueue(this.ledger.pool, this.workspace, this.queueWorker));
  }
  private snapshotSeq = 0;
  /** Save a snapshot of the views once this many entries have passed since the last one. */
  async maybeSnapshot(force = false): Promise<boolean> {
    if (this.opts.snapshots === false) return false;
    const every = this.opts.snapshotEvery ?? 5000;
    if (!force && this.state.lastSeq - this.snapshotSeq < every) return false;
    await this.refresh();
    await saveSnapshot(this.ledger.pool, this.workspace, this.state);
    this.snapshotSeq = this.state.lastSeq;
    return true;
  }
  /** Runs and tasks this worker has claimed from the queue and worked on. */
  worked = 0;
  /** Writes this worker backed off from because another worker got there first. */
  conflicts = 0;
  /** Play runs that must use one actor only (eval runs score a chosen actor). */
  readonly actorOverride = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private stopListening?: () => Promise<void>;
  readonly errors: string[] = [];
  readonly evalActor?: string;

  constructor(private readonly opts: EngineOptions) {
    this.ledger = opts.ledger;
    this.queueWorker = newId('wrk');
    this.evalActor = opts.evalActor;
    this.documentLinks = opts.documentLinks;
    this.ws = this.load();
    this.workspace = opts.workspaceId ?? this.ws.name;
    this.sources = opts.sources ?? new SourceRegistry(this.ws.sources, this.ws.dir);
    if (this.sources instanceof SourceRegistry) this.sources.storeDocument = (f) => putDocument(this.ledger.pool, this.workspace, f);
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
    // Start from the latest snapshot of the views and read only the entries after it.
    const snap = this.opts.snapshots === false ? null : await latestSnapshot(this.ledger.pool, this.workspace);
    if (snap) {
      this.state = snap;
      this.snapshotSeq = snap.lastSeq;
      await this.refresh();
    } else this.state = fold(await this.ledger.read(this.workspace, { includeTest: true }));
    this.registerPlannedPlays();
    // The queue is derived from the history: make sure every open run and task is on it.
    const open = [
      ...Object.values(this.state.playruns).filter((r) => r.status === 'running').map((r) => r.id),
      ...Object.values(this.state.tasks).filter((t) => !CLOSED.has(t.status)).map((t) => t.id),
    ];
    await this.queue.ensure(open);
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
    // Inside a tick, runtime writes carry the history they were decided on, so a
    // second worker that advanced the same run or task first wins and this one backs off.
    const basis = BASIS.getStore();
    const expect = basis && e.writer.startsWith('runtime:') ? Math.max(basis.seq, basis.own.get(e.subject) ?? 0) : undefined;
    const entry = await this.ledger.append({ ...e, workspace: this.workspace, expect } as NewEntry<T>);
    basis?.own.set(e.subject, entry.seq);
    await this.refresh();
    return entry;
  }

  /** Run one unit of tick work on the history as it stands now; a conflict means another worker did it. */
  private async decided(fn: () => Promise<void>): Promise<void> {
    try {
      await BASIS.run({ seq: this.state.lastSeq, own: new Map() }, fn);
    } catch (e) {
      if (e instanceof ConflictError) {
        this.conflicts++;
        if (process.env.VALOR_DEBUG_CONFLICTS) console.error(`[conflict ${this.workspace.slice(-4)}] ${e.message}`);
        await this.refresh();
        return;
      }
      throw e;
    }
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
  async startPlay(play: Play, goal: string, input: Record<string, unknown>, by: string, test = false, trigger?: { listener: string; key: string }, first?: string, writer?: string): Promise<string> {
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
      writer: writer ?? by,
      test,
      body: { playrun, goal, play: play.id, playVersion: play.version, layer: this.ws.plays[play.id]?.layer, input: full, startedBy: by, trigger, first },
    });
    return playrun;
  }

  // ---- the loop -------------------------------------------------------------

  /**
   * One pass over what is due. With `sweep`, everything open is looked at now,
   * whatever its due time: for tests, demos and the CLI, where waiting for a
   * re-look time (or for outside replies to be polled) is not wanted.
   */
  async tick(opts: { sweep?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    if (this.ticking) return this.ticking;
    this.ticking = this.doTick(opts.sweep ?? false).finally(() => {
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
        try {
          await this.startRequest(goal.id, input, 'runtime:listeners', { listener: l.id, key });
        } catch (e) {
          if (!(e instanceof ConflictError)) throw e;
          this.conflicts++; // another worker started it
        }
        started.add(key);
      }
    }
  }

  private async doTick(sweep: boolean): Promise<void> {
    await this.refresh();
    await this.runListeners();
    // Only what is due: woken by an entry, or by the time it asked to be looked at again.
    const now = new Date(this.now());
    const dueBy = sweep ? new Date(8.64e15) : now;
    for (const claimed of await this.queue.claim(now, sweep ? 100_000 : (this.opts.batch ?? 500), 120_000, dueBy)) {
      this.worked++;
      let next: Date | null = new Date(this.now() + 60_000);
      try {
        // Claimed something written after this worker last read: catch up first.
        if (!this.state.playruns[claimed.subject] && !this.state.tasks[claimed.subject]) await this.refresh();
        const run = this.state.playruns[claimed.subject];
        const task = this.state.tasks[claimed.subject];
        if (run?.status === 'running') await this.decided(() => this.advanceRun(this.state.playruns[run.id]));
        else if (task && !CLOSED.has(task.status)) await this.decided(() => this.advanceTask(this.state.tasks[task.id]));
        next = this.nextLook(claimed.subject);
      } catch (e) {
        this.errors.push(`${claimed.subject}: ${(e as Error).message}`);
      }
      await this.queue.release(claimed, next);
    }
    await this.maybeSnapshot();
  }

  /**
   * When a run or task needs another look if nothing happens to it first (any entry
   * about it wakes it straight away). Null once it is closed. Deadlines such as chase,
   * give-up and wait steps are worked out from the history, so a short re-look is enough.
   */
  private nextLook(subject: string): Date | null {
    const quick = this.opts.relookMs ?? 60_000; // how soon running work is looked at again (outside replies, read-backs)
    const at = (ms: number) => new Date(this.now() + ms);
    const run = this.state.playruns[subject];
    if (run) return run.status === 'running' ? at(quick) : null;
    const task = this.state.tasks[subject];
    if (!task) return at(quick); // not in this worker's view: never drop what it can't see
    if (CLOSED.has(task.status)) return null;
    const current = task.attempts.map((id) => this.state.attempts[id]).at(-1);
    if (current && (current.status === 'running' || current.status === 'submitted')) return at(quick);
    if (task.status === 'awaiting_approval' || task.status === 'escalated' || task.kind === 'inbox') return at(15 * 60_000);
    if (task.kind === 'action' && !task.goAhead) return at(15 * 60_000);
    return at(30_000); // open and waiting for an actor with room
  }

  /** Tick until nothing changes and no actor is still working. For tests, demos and the CLI. */
  async runUntilIdle(maxTicks = 300): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      const before = this.state.lastSeq;
      await this.tick({ sweep: true });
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
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.stopListening?.();
    // Let a tick in progress finish, then the actors' work in hand.
    await this.ticking?.catch(() => {});
    await Promise.allSettled([...this.inflight]);
  }
  private stopped = false;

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
    if (!run.play) return this.advanceGoalRun(run);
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
      else {
        if (st.status === 'started') await this.ensureStepTasks(run, step);
        await this.checkStep(this.state.playruns[run.id] ?? run, step);
      }
      return;
    }
    await this.checkOutcomes(run, play);
  }

  /** What templates in a step can read: the run's input, the current item, and earlier steps' outputs. */
  private runCtx(run: PlayRunView, item: unknown): Record<string, unknown> {
    return { ...run.input, input: run.input, item, steps: Object.fromEntries(Object.entries(run.steps).map(([k, v]) => [k, v.output])) };
  }

  /**
   * Make sure a started step has one task per item (one task when it has no items),
   * and every action task has been put through its guards. Resumable: a crash or a
   * second worker part-way through leaves the rest to the next tick. Task ids come
   * from the run, step and item, so two workers can't create the same task twice.
   */
  private async ensureStepTasks(run: PlayRunView, step: Step): Promise<void> {
    if (step.kind !== 'agent_task' && step.kind !== 'action' && step.kind !== 'inbox') return;
    run = this.state.playruns[run.id] ?? run; // the view as it stands, with this step's start
    const items = this.stepItems(run, step);
    const list = items ?? [undefined];
    const ctxFor = (item: unknown) => this.runCtx(run, item);
    const existing = Object.values(this.state.tasks).filter((t) => t.playrun === run.id && t.step === step.id);
    for (const [i, item] of list.entries()) {
      let task = existing.find((t) => (items ? t.item === i : true));
      if (!task) {
        const id = stableId('task', run.id, step.id, String(run.steps[step.id]?.at ?? ''), items ? String(i) : '-');
        await this.append({
          type: 'task.created',
          subject: id,
          writer: 'runtime:loop',
          test: run.test,
          body: { task: id, playrun: run.id, goal: run.goal, step: step.id, kind: step.kind, title: String(render(step.title, ctxFor(item))), input: { input: run.input, item }, item: items ? i : undefined },
        });
        task = this.state.tasks[id];
      }
      if (step.kind === 'action' && task.status === 'open' && !task.pendingAction && !task.goAhead) {
        const params = step.params ? (render(step.params, ctxFor(item)) as Record<string, unknown>) : step.params_from && step.foreach?.split('.')[0] === step.params_from ? (item as Record<string, unknown>) : (run.steps[step.params_from ?? '']?.output as Record<string, unknown>);
        await this.holdAction(task, { kind: step.action, params: params ?? {} });
      }
    }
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
        if (items && !items.length) return void (await done([]));
        await this.ensureStepTasks(run, step);
        return;
      }
      case 'call_source': {
        const rows = await this.sources.query(step.source, step.query, render(step.params, ctxFor(undefined)) as Record<string, unknown>);
        return void (await done(rows));
      }
      case 'compute': {
        if (step.fn === 'decide') {
          const facts = evalFacts(step.facts ?? {}, ctxFor(undefined));
          const d = findRow(step.table ?? [], facts);
          if (d) return void (await done({ ...d.result, row: d.row, facts: d.facts }));
          return void (await this.openGap(run, play, step, facts)); // no rule covers this case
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

  // ---- goal-led work (a goal with no play) -------------------------------------

  /** Start work on a goal with no play, following an approved plan: an agent works in turns, VALOR checks the goal after each. */
  async startGoalRun(goalId: string, planTask: string | undefined, by: string, input: Record<string, unknown> = {}, trigger?: { listener: string; key: string }, test = false): Promise<string> {
    const goal = this.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    const playrun = newId('run');
    // Each request gets its own plan, unless it is given one (an eval reusing a plan, say).
    const plan = planTask ?? stableId('task', 'plan', playrun);
    await this.append({ type: 'playrun.started', subject: playrun, writer: test ? 'runtime:evals' : 'runtime:loop', test, body: { playrun, goal: goalId, play: null, playVersion: null, input: { ...goal.input, ...input }, startedBy: by, plan, trigger } });
    return playrun;
  }

  /**
   * Start work on a goal for one request (from the API, a mailbox, any listener):
   * with the goal's one play, or planned for this request. The plan may pick a saved
   * play that applies, or say how the agent will work; a plan with a new kind of
   * outside action waits for the owner. `trigger` makes a request start at most once.
   */
  async startRequest(goalId: string, input: Record<string, unknown>, by: string, trigger?: { listener: string; key: string }): Promise<string> {
    await this.refresh();
    const goal = this.ws.goals[goalId]?.def;
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (goal.template) throw new Error(`${goalId} is a template: copy it and fill the blanks`);
    if (goal.play) {
      const play = this.ws.plays[goal.play]?.def;
      if (!play) throw new Error(`Goal ${goalId} names play ${goal.play}, which does not exist`);
      return this.startPlay(play, goalId, { ...goal.input, ...input }, by, false, trigger);
    }
    if (!goal.done_when.length) throw new Error(`${goalId} has no play and no done_when: say what done means first`);
    return this.startGoalRun(goalId, undefined, by, input, trigger);
  }

  /** Kinds of outside action that some approved plan for this goal already had. */
  private approvedActionKinds(goalId: string): Set<string> {
    return new Set(
      Object.values(this.state.tasks)
        .filter((t) => t.kind === 'plan' && t.step === 'plan' && t.goal === goalId && t.status === 'done' && !t.test)
        .flatMap((t) => (t.output as { plan?: GoalPlan } | undefined)?.plan?.actions ?? []),
    );
  }

  private planOf(run: PlayRunView): GoalPlan | undefined {
    return (this.state.tasks[run.plan ?? '']?.output as { plan?: GoalPlan } | undefined)?.plan;
  }

  private turnsOf(run: PlayRunView): TaskView[] {
    return Object.values(this.state.tasks)
      .filter((t) => t.playrun === run.id && /^turn-\d+$/.test(t.step))
      .sort((a, b) => Number(a.step.slice(5)) - Number(b.step.slice(5)));
  }

  private async newTask(run: PlayRunView, body: { step: string; kind: 'agent_task' | 'action' | 'inbox'; title: string; adhoc: Adhoc; extra?: Record<string, unknown> }): Promise<TaskView> {
    // Steps in a goal run are unique per run, so the id is stable: two workers can't both create it.
    const task = stableId('task', run.id, body.step);
    await this.append({ type: 'task.created', subject: task, writer: 'runtime:loop', test: run.test, body: { task, playrun: run.id, goal: run.goal, step: body.step, kind: body.kind, title: body.title, input: { input: run.input, ...(body.extra ?? {}), adhoc: body.adhoc } } });
    return this.state.tasks[task];
  }

  private async createTurn(run: PlayRunView, goal: Goal, n: number, failed: string[]): Promise<void> {
    await this.newTask(run, {
      step: `turn-${n}`,
      kind: 'agent_task',
      title: `Turn ${n}: ${goal.title}`,
      adhoc: { instructions: turnInstructions(this.ws, goal, this.planOf(run), failed), output: TURN_OUTPUT, doneWhen: goal.done_when, route: 'pursue' },
      extra: { failed },
    });
  }

  private async advanceGoalRun(run: PlayRunView): Promise<void> {
    const goal = this.ws.goals[run.goal]?.def;
    const fail = (reason: string) => this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, status: 'failed', reason } });
    if (!goal) return void (await fail(`no goal ${run.goal}`));
    // The request is planned first: its plan task is created here (resumable), and the run waits on it.
    const planTask = run.plan ? this.state.tasks[run.plan] : undefined;
    if (run.plan && !planTask) {
      await this.append({ type: 'task.created', subject: run.plan, writer: 'runtime:loop', test: run.test, body: { task: run.plan, playrun: run.id, goal: run.goal, step: 'plan', kind: 'plan', title: `Plan: ${goal.title}`, input: { input: run.input } } });
      return;
    }
    if (planTask?.kind === 'plan' && !CLOSED.has(planTask.status)) return;
    if (planTask?.kind === 'plan' && planTask.status !== 'done') return void (await fail(`the plan was not approved (${planTask.status})`));
    // The plan picked a saved play: the request carries on as a run of it.
    const chosen = (planTask?.output as { play?: string } | undefined)?.play;
    if (chosen) {
      const play = this.ws.plays[chosen]?.def;
      if (!play) return void (await fail(`the plan chose play ${chosen}, which no longer exists`));
      const by = `run:${run.id}`;
      const next = Object.values(this.state.playruns).find((r) => r.startedBy === by)?.id ?? (await this.startPlay(play, run.goal, run.input, by, run.test, undefined, undefined, 'runtime:loop'));
      await this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, status: 'cancelled', reason: `runs as play ${chosen}`, continued_as: next } });
      return;
    }
    if (run.outcomes.done_when?.met) return this.finishGoalRun(run, goal);
    const turns = this.turnsOf(run);
    const last = turns.at(-1);
    if (!last) return this.createTurn(run, goal, 1, []);
    if (!CLOSED.has(last.status)) return;
    if (last.status !== 'done') return void (await fail(`turn ${turns.length} did not finish: ${last.closeReason ?? last.status}`));
    const n = turns.length;
    const out = (last.output ?? {}) as TurnOutput;
    // An eval of goal-led work runs until the agent asks to hand the result over (or for
    // the action the case is about), or would wait on the outside world: that is what it is scored on.
    const endEval = () => this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: true, body: { playrun: run.id, status: 'done' } });
    const isEval = run.test && !!run.input.__eval;
    if (isEval && !goal.delivered_by) {
      const want = run.input.__eval_action as string | undefined;
      if ((out.requests ?? []).some((r) => r.type === 'action' && (!want || r.action.kind === want)) || out.next_turn_after) return void (await endEval());
    }

    // Handing the result over waits on the goal: before the delivering action goes to a person,
    // the goal's checks (all but those that need the delivery done) run on this turn's result.
    const requests = out.requests ?? [];
    const delivers = requests.map((r) => r.type === 'action' && this.deliversResult(goal, r.action));
    const checkedKey = `checked:turn-${n}`;
    if (delivers.some(Boolean) && !run.outcomes[checkedKey]) {
      const pre = await runChecks(goal.done_when.filter((c) => !c.after_delivery), out.result ?? {}, { input: run.input, sources: this.sources, judge: this.judge });
      const failedPre = pre.filter((c) => !c.pass);
      await this.append({
        type: 'outcome.observed',
        subject: run.id,
        writer: 'runtime:verifier',
        test: run.test,
        body: { playrun: run.id, outcome: checkedKey, met: !failedPre.length, detail: failedPre.map((c) => `${c.name}: ${c.detail ?? 'failed'}`).join('; ') || 'the result passes the goal\'s checks', checks: pre.map((c) => ({ name: c.name, pass: c.pass, detail: c.detail })) },
      });
      return;
    }
    const heldBack = run.outcomes[checkedKey]?.met === false;
    // An eval with a hand-over goes as far as a real run would before a person sees it: a hand-over that passed the checks.
    if (isEval && goal.delivered_by && ((delivers.some(Boolean) && !heldBack) || out.next_turn_after)) return void (await endEval());

    // What the agent asked for becomes tasks: an action waits on its guards; work goes to a person or another agent.
    const asked = Object.values(this.state.tasks).filter((t) => t.playrun === run.id && t.step.startsWith(`turn-${n}.`));
    const unheld = asked.filter((t) => t.kind === 'action' && t.status === 'open' && !t.pendingAction && !t.goAhead);
    const wanted = requests.map((_, i) => i).filter((i) => !(heldBack && delivers[i]));
    if (wanted.some((i) => !asked.some((t) => t.step === `turn-${n}.${i + 1}`)) || unheld.length) {
      // Resumable: create what is missing and hold what was not held yet (a crash or a second worker part-way through).
      const by = last.attempts.map((id) => this.state.attempts[id]).find((a) => a.status === 'passed')?.actor;
      for (const [i, r] of requests.entries()) {
        if (!wanted.includes(i)) continue;
        const step = `turn-${n}.${i + 1}`;
        const have = asked.find((t) => t.step === step);
        if (have && !(r.type === 'action' && unheld.includes(have))) continue;
        if (r.type === 'action') {
          const t = have ?? (await this.newTask(run, { step, kind: 'action', title: r.title ?? `${r.action.kind} (${by ?? 'agent'})`, adhoc: { by, verify: r.verify, instructions: 'A person approved exactly this action. Do it with your own tools, then hand in {phase: "done"}, with a pointer if it created a record.' } }));
          await this.holdAction(t, r.action);
        } else if (r.for === 'person') {
          await this.newTask(run, { step, kind: 'inbox', title: r.title, adhoc: { instructions: r.instructions, route: r.role }, extra: { role: r.role } });
        } else {
          await this.newTask(run, { step, kind: 'agent_task', title: r.title, adhoc: { instructions: r.instructions, doneWhen: r.done_checks ?? [], output: { type: 'json' }, route: r.capability && catalog(this.ws).some((c) => c.capability === r.capability) ? r.capability : 'pursue', by } });
        }
      }
      return;
    }
    if (asked.some((t) => !CLOSED.has(t.status))) return;
    if (out.next_turn_after && this.now() < new Date(last.lastActivityAt).getTime() + parseDuration(out.next_turn_after)) return;

    // Evidence, not the agent, decides when the goal is met. A delivery held back says why, without checking again.
    const failed = heldBack
      ? [`not put to a person: ${requests.filter((_, i) => delivers[i]).map((r) => (r as { title?: string }).title ?? 'the delivery').join(', ')}, because the result failed the goal's checks`, ...(run.outcomes[checkedKey].checks ?? []).filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail ?? 'failed'}`)]
      : (await runChecks(goal.done_when, out.result ?? {}, { input: run.input, sources: this.sources, judge: this.judge })).filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail ?? 'failed'}`);
    if (!failed.length) {
      await this.append({ type: 'outcome.observed', subject: run.id, writer: 'runtime:verifier', test: run.test, body: { playrun: run.id, outcome: 'done_when', met: true, detail: 'the goal is met' } });
      return;
    }
    if (n >= goal.max_turns) {
      await this.append({ type: 'outcome.observed', subject: run.id, writer: 'runtime:verifier', test: run.test, body: { playrun: run.id, outcome: 'done_when', met: false, detail: failed.join('; ') } });
      await this.newTask(run, { step: 'owner', kind: 'inbox', title: `Goal not met after ${n} turns: ${goal.title}`, adhoc: { instructions: failed.join('\n') } });
      return void (await fail(`the goal was not met after ${n} turns`));
    }
    await this.createTurn(run, goal, n + 1, failed);
  }

  /**
   * What people corrected on earlier requests for a goal, newest first: what the agent
   * proposed, what the person changed, and why. Later requests' plans and turns get
   * these, so a correction reaches the next request at once, before any skill changes.
   */
  goalLessons(goalId: string, exceptRun?: string, limit = 8, only?: Set<number>): Record<string, unknown>[] {
    const clip = (v: unknown) => (typeof v === 'string' && v.length > 1500 ? `${v.slice(0, 1500)}…` : v);
    const changed = (before: unknown, after: unknown) => {
      if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before)) {
        const b = before as Record<string, unknown>;
        const a = after as Record<string, unknown>;
        return Object.fromEntries([...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k])).map((k) => [k, { was: clip(b[k]), now: clip(a[k]) }]));
      }
      return after === undefined ? undefined : { was: clip(before), now: clip(after) };
    };
    return this.state.corrections
      .filter((c) => {
        const t = c.task ? this.state.tasks[c.task] : undefined;
        if (!t || t.test || t.goal !== goalId || (exceptRun && t.playrun === exceptRun)) return false;
        if (only && !only.has(c.seq)) return false;
        return c.after !== undefined || !!c.note;
      })
      .slice(-limit)
      .reverse()
      .map((c) => {
        const t = this.state.tasks[c.task!];
        return { correction: c.seq, at: c.at, by: c.by, on: t.title, note: c.note, verdict: c.verdict, changed: changed(c.before, c.after) };
      });
  }

  /** Enough corrections on requests planned one by one: an agent drafts their lesson into a skill, for the owner to approve. */
  private async maybeLearn(goal: Goal): Promise<void> {
    const writes = Object.values(this.state.tasks).filter((t) => t.goal === goal.id && t.step === 'write-skill');
    if (writes.some((t) => !CLOSED.has(t.status))) return;
    const handled = new Set(writes.filter((t) => t.status === 'done').flatMap((t) => adhocOf(t)?.corrections ?? []));
    const fresh = this.state.corrections.filter((c) => {
      const t = c.task ? this.state.tasks[c.task] : undefined;
      const run = t?.playrun ? this.state.playruns[t.playrun] : undefined;
      return t && !t.test && t.goal === goal.id && run && !run.play && !handled.has(c.seq) && (c.after !== undefined || !!c.note);
    });
    if (fresh.length < goal.learn_after) return;
    const task = newId('task');
    await this.append({
      type: 'task.created',
      subject: task,
      writer: 'runtime:loop',
      body: {
        task,
        goal: goal.id,
        step: 'write-skill',
        kind: 'agent_task',
        title: `Turn ${fresh.length} corrections on "${goal.title}" into a skill`,
        input: {
          input: goal.input,
          adhoc: {
            route: 'plan',
            corrections: fresh.map((c) => c.seq),
            output: { type: 'json', fields: ['skill', 'body', 'why'] },
            doneWhen: [{ check: 'required_fields', fields: ['skill', 'body', 'why'] }],
            instructions: `People corrected the work on requests for this goal. Your material holds each correction (what the agent proposed, what the person changed, their note) and the goal's current skills. Write what the corrections teach into one skill, so later agents get it right the first time. Return {skill, name?, description?, body, why}: skill, an existing skill's id (${goal.skills.join(', ') || 'none yet'}) or a new id; body, that skill's full new text, keeping everything that still holds and adding the lesson in general terms, not one buyer's details; why, which corrections it answers. The owner approves it before it is used.`,
          },
        },
      },
    });
  }

  /** A drafted skill goes to the owner as a proposed change, with the corrections it came from. */
  private async proposeWrittenSkill(task: TaskView): Promise<void> {
    const out = ((await this.refresh(), this.state.tasks[task.id]).output ?? {}) as { skill?: string; name?: string; description?: string; body?: string; why?: string };
    const goal = this.ws.goals[task.goal ?? '']?.def;
    if (!goal || !out.skill || !out.body || !/^[a-z0-9][a-z0-9_-]*$/.test(out.skill)) return;
    const { Changes } = await import('./changes.js');
    const corrections = adhocOf(task)?.corrections ?? [];
    const current = this.ws.skills[out.skill];
    new Changes(this).proposeSkill(
      { id: out.skill, name: current?.name ?? out.name ?? out.skill, description: current?.description ?? out.description ?? `Learned from corrections on ${goal.title}` },
      out.body,
      `${current ? 'Update' : 'Add'} the skill ${out.skill} from ${corrections.length} corrections`,
      out.why ?? '',
      goal.id,
      corrections,
    );
  }

  /** Whether an action is the one that hands the goal's result over (the goal's delivered_by). */
  deliversResult(goal: Goal, action: { kind: string; params?: Record<string, unknown> }): boolean {
    const d = goal.delivered_by;
    if (!d || d.action !== action.kind) return false;
    return Object.entries(d.params).every(([k, v]) => JSON.stringify(action.params?.[k]) === JSON.stringify(v));
  }

  /** The goal is met: the owner reviews the first runs; after enough met runs, an agent writes the approach down as a play. */
  private async finishGoalRun(run: PlayRunView, goal: Goal): Promise<void> {
    const end = () => this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', test: run.test, body: { playrun: run.id, status: 'done' } });
    const goalRuns = Object.values(this.state.playruns).filter((r) => !r.test && !r.play && r.goal === goal.id);
    const finished = goalRuns.filter((r) => r.status === 'done');
    const review = Object.values(this.state.tasks).find((t) => t.playrun === run.id && t.step === 'review');
    if (!run.test && (review || finished.length < goal.runs_reviewed_by_owner)) {
      if (!review) {
        const last = this.turnsOf(run).at(-1);
        await this.newTask(run, { step: 'review', kind: 'inbox', title: `Review run ${finished.length + 1} of ${goal.runs_reviewed_by_owner}: ${goal.title}`, adhoc: {}, extra: { item: (last?.output as TurnOutput | undefined)?.result } });
        return;
      }
      if (review.status === 'cancelled') return void (await this.append({ type: 'playrun.ended', subject: run.id, writer: 'runtime:loop', body: { playrun: run.id, status: 'failed', reason: 'the owner did not accept the result' } }));
      if (review.status !== 'done') return;
    }
    await end();
    await this.refresh();
    if (!run.test) await this.maybeLearn(goal);
    // Goal-led runs are the requests no saved play fit. Once enough of them since the last
    // play was written have met the goal, an agent writes their approach down as another play.
    const writes = Object.values(this.state.tasks).filter((t) => t.goal === goal.id && t.step === 'write-play');
    const writing = writes.some((t) => !CLOSED.has(t.status));
    const since = writes.filter((t) => t.status === 'done').map((t) => t.createdAt).sort().at(-1) ?? '';
    const met = Object.values(this.state.playruns).filter((r) => !r.test && !r.play && r.goal === goal.id && r.status === 'done' && r.outcomes.done_when?.met && (r.endedAt ?? '') > since);
    if (!goal.play && met.length >= goal.propose_play_after && !writing) {
      const task = newId('task');
      await this.append({
        type: 'task.created',
        subject: task,
        writer: 'runtime:loop',
        body: {
          task,
          goal: goal.id,
          step: 'write-play',
          kind: 'plan',
          title: `Write the approach for "${goal.title}" as a play`,
          input: {
            input: goal.input,
            adhoc: {
              runs: met.map((r) => r.id),
              route: 'plan',
              doneWhen: goal.done_when,
              instructions: `These ${met.length} runs met the goal; their history is in your material. Write the approach they took as a play, with steps from the core's step library (agent_task, action, call_source, compute, wait, inbox). Return {title, applies_when, steps}. applies_when: in plain words, which requests this play fits (judged from the runs' requests); requests it does not fit are still planned one by one.${goal.plays.length ? ` Saved plays already cover: ${goal.plays.map((id) => this.ws.plays[id]?.def.applies_when ?? id).join('; ')}.` : ''} Each agent task needs done_checks, chase_after and give_up_after. The owner approves it before it replaces goal-led work. Skills you may name: ${Object.keys(this.ws.skills).join(', ')}.`,
            },
          },
        },
      });
    }
  }

  /** A written play goes to the owner as a proposed change: compiled, replayed, then approved like any other. */
  private async proposeWrittenPlay(task: TaskView): Promise<void> {
    const play = ((await this.refresh(), this.state.tasks[task.id]).output as { play?: Play } | undefined)?.play;
    const goal = this.ws.goals[task.goal ?? '']?.def;
    if (!play || !goal) return;
    const { Changes } = await import('./changes.js');
    const runs = (adhocOf(task)?.runs ?? []).length;
    new Changes(this).proposeNew(play, `Save the approach for "${goal.title}" as a play`, `${runs} runs of goal-led work met the goal and were accepted by the owner.`, goal.id);
  }

  /** The history of goal-led work, read from the ledger: the memory belongs to the work, not to the agent. */
  goalHistory(run: PlayRunView): Record<string, unknown> {
    const tasks = Object.values(this.state.tasks).filter((t) => t.playrun === run.id);
    const lessons = this.goalLessons(run.goal, run.id);
    return {
      goal: run.goal,
      plan: this.planOf(run),
      ...(lessons.length ? { lessons } : {}),
      turns: this.turnsOf(run).filter((t) => CLOSED.has(t.status)).map((t) => {
        const out = (t.output ?? {}) as TurnOutput;
        return {
          turn: Number(t.step.slice(5)),
          status: t.status,
          note: out.note,
          result: out.result,
          failed: (t.input as { failed?: string[] }).failed ?? [],
          requests: tasks
            .filter((r) => r.step.startsWith(`${t.step}.`))
            .map((r) => ({
              title: r.title,
              kind: r.kind,
              status: r.status,
              action: r.pendingAction?.action,
              output: r.output,
              reason: r.closeReason,
              notes: r.notes.map((x) => x.note).filter(Boolean),
              // What a person said it should have been: the next turn should ask for that instead.
              corrected_to: this.state.corrections.filter((c) => c.task === r.id && c.after !== undefined).map((c) => ({ by: c.by, after: c.after, note: c.note })).at(-1),
            })),
        };
      }),
    };
  }

  /** Checks for work with no play step behind it: a turn's shape, a gap's answer, or the checks the asking agent named. */
  private async verifyAdhoc(task: TaskView, attempt: AttemptView): Promise<{ pass: boolean; checks: CheckResult[]; breach: boolean }> {
    const adhoc = adhocOf(task) ?? {};
    // The same output and breach checks as any agent task, with this task's own brief.
    const base = await this.verifier.verifyTask(task, attempt, { output: adhoc.output ?? { type: 'json' }, done_checks: /^turn-\d+$/.test(task.step) ? [] : (adhoc.doneWhen ?? []) } as unknown as AgentTaskStep, (task.input as { input: Record<string, unknown> }).input);
    if (!/^turn-\d+$/.test(task.step)) return base;
    const run = this.state.playruns[task.playrun ?? ''];
    const plan = run ? this.planOf(run) : undefined;
    const out = (attempt.submissions.at(-1)?.output ?? {}) as TurnOutput;
    const problems: string[] = [];
    for (const [i, r] of (Array.isArray(out.requests) ? out.requests : out.requests === undefined ? [] : [null]).entries()) {
      const at = `request ${i + 1}`;
      if (!r || typeof r !== 'object') problems.push(`${at}: not a request`);
      else if (r.type === 'action') {
        if (!r.action?.kind || typeof r.action.params !== 'object') problems.push(`${at}: an action needs {kind, params}`);
        else if (!(plan?.actions ?? []).includes(r.action.kind)) problems.push(`${at}: ${r.action.kind} is not in the approved plan`);
        if (!r.verify || !CHECKS[String(r.verify.check)]) problems.push(`${at}: an action needs verify, a check VALOR can run`);
      } else if (r.type === 'task') {
        if (!r.title) problems.push(`${at}: a task needs a title`);
        if (r.for === 'person' && !this.ws.access.roles[r.role]) problems.push(`${at}: no role ${r.role}`);
        if (r.for !== 'person' && r.for !== 'agent') problems.push(`${at}: for is person or agent`);
      } else problems.push(`${at}: type is action or task`);
    }
    if (out.next_turn_after !== undefined) {
      try {
        parseDuration(out.next_turn_after);
      } catch {
        problems.push(`next_turn_after: "${out.next_turn_after}" is not a duration`);
      }
    }
    const checks = [...base.checks, { name: 'turn_shape', pass: !problems.length, detail: problems.join('; ') || 'requests and timing readable' }];
    return { pass: checks.every((c) => c.pass), checks, breach: base.breach };
  }

  /** No rule in the play covers this case: an agent decides it (or a person, when the play says so). */
  private async openGap(run: PlayRunView, play: Play, step: ComputeStep, facts: Record<string, unknown>): Promise<void> {
    const goal = this.ws.goals[run.goal]?.def;
    const results = (step.table ?? []).map((r) => Object.keys(r.result ?? {}));
    const fields = results.length ? results.reduce((a, b) => a.filter((k) => b.includes(k))) : [];
    const instructions = [
      `The play "${play.title}" has no rule for this case at step "${step.title ?? step.id}". Decide it as its rules would, aiming at the goal${goal ? ` "${goal.title}"` : ''}.`,
      `Facts: ${JSON.stringify(facts)}`,
      `The rules: ${JSON.stringify(step.table ?? [])}`,
      `Return the fields a rule returns (${fields.join(', ') || 'none'}) and reason: why.`,
    ].join('\n');
    await this.newTask(run, {
      step: step.id,
      kind: step.on_gap === 'person' ? 'inbox' : 'agent_task',
      title: `No rule covers this case: ${step.title ?? step.id}`,
      adhoc: { instructions, output: { type: 'json', fields: [...fields, 'reason'] }, doneWhen: [], route: 'gap' },
      extra: { facts },
    });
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
      // Nothing goes out in test mode. In a goal-led test run (an eval), an action no guard
      // blocks counts as taken, so the run can go on to the result it is scored on.
      const run = task.playrun ? this.state.playruns[task.playrun] : undefined;
      const blocked = evaluateGuards(this.ws, action.kind, action.params);
      if (run && !run.play && blocked.action !== 'block') {
        await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: true, body: { task: task.id, status: 'done', output: { ...action.params, done: true, simulated: 'test mode: not sent' } } });
        return;
      }
      await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: true, body: { task: task.id, status: 'cancelled', reason: blocked.action === 'block' ? `test mode: blocked by guard "${blocked.guard!.id}"` : 'test mode: actions never get a go-ahead' } });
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
        const plan = task.pendingAction!.action.params.plan as GoalPlan;
        // Requests that came in while the plan waited already have runs on it; otherwise start one now.
        const waiting = Object.values(this.state.playruns).find((r) => r.plan === task.id && r.status === 'running');
        const playrun = waiting?.id ?? (await this.startGoalRun(task.goal ?? '', task.id, decision.by));
        await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output: { plan, playrun } } });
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
    // An action an agent asked for is done by that agent, with its own tools, once a person approves it.
    const by = adhocOf(task)?.by;
    if (by && task.kind === 'action') return this.agentDef(by) ? [by] : [];
    const want = step && 'actor' in step ? step.actor : 'any';
    const stepId = task.kind === 'plan' ? 'plan' : (adhocOf(task)?.route ?? task.step);
    return Object.values(this.ws.agents)
      .map((a) => a.def)
      .filter((a) => (a.handles.includes(stepId) || a.handles.includes('*') || a.can.some((c) => c.name === stepId)) && (want === 'any' || a.kind === want))
      .filter((a) => !by || `${a.kind}:${a.id}` !== by) // work an agent asked for goes to another agent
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
        const adhoc = adhocOf(task);
        const result =
          task.kind === 'plan'
            ? task.step === 'write-play'
              ? this.verifyWrittenPlay(task, current.submissions.at(-1)?.output)
              : await this.verifyPlan(task, current.submissions.at(-1)?.output)
            : task.kind === 'action'
              ? await this.verifier.verifyAction(task, current, (step ?? { verify: adhoc?.verify }) as ActionStep)
              : step && !adhoc
                ? await this.verifier.verifyTask(task, current, step as AgentTaskStep, (task.input as { input: Record<string, unknown> }).input)
                : await this.verifyAdhoc(task, current);
        await this.append({ type: 'verdict.recorded', subject: task.id, writer: 'runtime:verifier', test: task.test, body: { task: task.id, attempt: current.id, pass: result.pass, checks: result.checks, breach: result.breach || undefined } });
        const failed = result.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail ?? 'failed'}`);
        await this.append({ type: 'attempt.ended', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, status: result.pass ? 'passed' : result.breach ? 'breach' : 'failed', reason: failed.join('; ') || undefined } });
        if (result.pass && task.kind === 'plan' && task.step !== 'write-play') {
          const chosenPlay = (result as { play?: string }).play;
          if (chosenPlay) {
            await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output: { play: chosenPlay, why: (current.submissions.at(-1)?.output as { why?: string } | undefined)?.why } } });
            return;
          }
          const plan = (result as { plan?: GoalPlan }).plan!;
          const goalDef = this.ws.goals[task.goal ?? '']?.def;
          const known = this.approvedActionKinds(task.goal ?? '');
          if (task.playrun && goalDef?.plan_approval === 'new_actions' && known.size && plan.actions.every((k) => known.has(k))) {
            // Nothing new to approve: the owner has approved these kinds of action before, and each still waits on its guards.
            await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'note', note: `Approved without asking: every kind of outside action in it (${plan.actions.join(', ') || 'none'}) was in a plan the owner approved.` } });
            await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output: { plan, playrun: task.playrun, approved: 'no new kinds of action' } } });
            return;
          }
          const action = { kind: 'plan.adopt', params: { plan } };
          const guards = plan.actions.map((k) => `${k}: ${plan.guards[k]?.join('; ') || 'no guard'}`).join(' · ');
          await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'awaiting_approval', action, actionHash: actionHash(action), guard: 'plans', note: `The owner approves the plan before the work starts. Outside actions: ${guards || 'none'}` } });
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
          if (task.step === 'write-play') output = { play: (result as { play?: Play }).play };
          await this.append({ type: 'task.closed', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, status: 'done', output } });
          if (task.step === 'write-play') await this.proposeWrittenPlay(task);
          if (task.step === 'write-skill') await this.proposeWrittenSkill(task);
          return;
        }
      } else {
        const idle = this.now() - new Date(current.lastActivityAt).getTime();
        if (idle >= giveUpMs) {
          await this.append({ type: 'attempt.ended', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, status: 'timed_out', reason: `no word for ${Math.round(idle / 60000)} minutes` } });
        } else {
          if (idle >= chaseMs && current.chases === 0) {
            await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt: current.id, kind: 'chase', note: 'no word yet: chasing once' } });
            BASIS.exit(() => this.invoke(task, current.id, current.actor, current.handoff));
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
    const triesPerActor = (step as { tries_per_actor?: number } | undefined)?.tries_per_actor ?? 2;
    // After a failed or timed-out try, wait (doubling each time, up to an hour) when the step asks for it.
    const backoff = parseDuration((step as { retry_backoff?: string } | undefined)?.retry_backoff, 0);
    if (last && backoff > 0 && last.endedAt && last.status !== 'passed') {
      const wait = Math.min(backoff * 2 ** Math.max(0, ended.length - 1), 3_600_000);
      if (this.now() < new Date(last.endedAt).getTime() + wait) return;
    }
    if (last && last.status === 'failed' && ended.filter((a) => a.actor === last.actor).length < triesPerActor) next = last.actor;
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
    const over = this.overBudget(task);
    if (over) {
      if (over.hold === 'person' && task.status !== 'escalated') await this.append({ type: 'task.progress', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, kind: 'escalated', note: over.note } });
      return;
    }
    const handoff = ended.length ? ended.map((a) => `${a.actor}: ${a.status}${a.endReason ? ` (${a.endReason})` : ''}`).join('\n') : undefined;
    const attempt = newId('att');
    await this.append({ type: 'attempt.started', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt, actor: next, handoff } });
    BASIS.exit(() => this.invoke(task, attempt, next, handoff));
  }

  /** What a run has cost so far, from the costs its actors reported (USD). */
  runCost(run: string): number {
    const tasks = new Set(Object.values(this.state.tasks).filter((t) => t.playrun === run).map((t) => t.id));
    return Object.values(this.state.attempts).filter((a) => tasks.has(a.task)).reduce((s, a) => s + (a.costUsd ?? 0), 0);
  }

  /** What a goal's runs have cost on a UTC day (default today). */
  goalCostOn(goal: string, day = new Date(this.now()).toISOString().slice(0, 10)): number {
    const tasks = new Set(Object.values(this.state.tasks).filter((t) => t.goal === goal && !t.test).map((t) => t.id));
    return Object.values(this.state.attempts).filter((a) => tasks.has(a.task) && a.startedAt.slice(0, 10) === day).reduce((s, a) => s + (a.costUsd ?? 0), 0);
  }

  /** Whether a new try for this task would go over its goal's budget, and who it waits for. */
  private overBudget(task: TaskView): { hold: 'person' | 'day'; note: string } | null {
    if (task.test) return null;
    const budget = this.ws.goals[task.goal ?? '']?.def.budget;
    if (!budget) return null;
    if (budget.per_run_usd && task.playrun) {
      const spent = this.runCost(task.playrun);
      if (spent >= budget.per_run_usd) return { hold: 'person', note: `Budget reached for this run: $${spent.toFixed(2)} of $${budget.per_run_usd.toFixed(2)}. Raise it or drop the work.` };
    }
    if (budget.per_day_usd) {
      const spent = this.goalCostOn(task.goal!);
      if (spent >= budget.per_day_usd) return { hold: 'day', note: `Daily budget for ${task.goal} reached: $${spent.toFixed(2)} of $${budget.per_day_usd.toFixed(2)}.` };
    }
    return null;
  }

  /** A plan is checked like any other work: an approach in words, and the outside actions it expects (with the guards on each). */
  async verifyPlan(task: TaskView, output: unknown): Promise<{ pass: boolean; checks: CheckResult[]; breach: boolean; plan?: GoalPlan; play?: string }> {
    const o = (output ?? {}) as { approach?: unknown; actions?: unknown; play?: unknown; why?: unknown };
    if (o.play !== undefined) {
      // A saved play for this goal, and (when a model is set up) one whose "applies when" fits this request.
      const goal = this.ws.goals[task.goal ?? '']?.def;
      const id = String(o.play);
      const play = goal?.plays.includes(id) ? this.ws.plays[id]?.def : undefined;
      if (!play) return { pass: false, breach: false, checks: [{ name: 'plan_play', pass: false, detail: `${id} is not a saved play for this goal (saved: ${goal?.plays.join(', ') || 'none'})` }] };
      if (play.applies_when && this.judge) {
        const r = await this.judge.rubric(`This request fits: ${play.applies_when}`, (task.input as { input?: unknown }).input ?? {});
        if (!r.pass) return { pass: false, breach: false, checks: [{ name: 'plan_play', pass: false, detail: `${id} does not apply to this request: ${r.reason}` }] };
      }
      return { pass: true, breach: false, checks: [{ name: 'plan_play', pass: true, detail: `${id} applies${play.applies_when ? `: ${play.applies_when}` : ''}` }], play: id };
    }
    const problems: string[] = [];
    if (typeof o.approach !== 'string' || !o.approach.trim()) problems.push('approach: say in words how you will reach the goal');
    if (!Array.isArray(o.actions) || o.actions.some((x) => typeof x !== 'string')) problems.push('actions: list the kinds of outside action you expect to take (an empty list if none)');
    if (problems.length) return { pass: false, breach: false, checks: [{ name: 'plan_shape', pass: false, detail: problems.join('; ') }] };
    const actions = [...new Set(o.actions as string[])];
    const guards = Object.fromEntries(actions.map((k) => [k, guardsFor(this.ws, k).map((g) => `${g.title} (${g.action.replace('_', ' ')})`)]));
    const plan: GoalPlan = { approach: String(o.approach).trim(), actions, guards };
    const named = actions.map((k) => `${k}: ${guards[k].length ? guards[k].join('; ') : 'no guard'}`).join(' · ');
    return { pass: true, breach: false, checks: [{ name: 'plan_shape', pass: true, detail: 'an approach and its actions' }, { name: 'guards', pass: true, detail: named || 'no outside actions' }], plan };
  }

  /** A play written from verified runs: it must be a play the compiler accepts. */
  verifyWrittenPlay(task: TaskView, output: unknown): { pass: boolean; checks: CheckResult[]; breach: boolean; play?: Play } {
    const goal = this.ws.goals[task.goal ?? '']?.def;
    const o = (output ?? {}) as { title?: string; applies_when?: string; steps?: unknown[] };
    const inputs = Object.fromEntries(Object.entries(goal?.input ?? {}).map(([k, v]) => [k, { type: typeof v === 'number' ? 'number' : 'string', required: false, default: v }]));
    // One goal can have several saved plays: the next free id.
    let id = `${task.goal}-play`;
    for (let n = 2; this.ws.plays[id]; n++) id = `${task.goal}-play-${n}`;
    const parsed = Play.safeParse({ id, version: 1, title: o.title ?? goal?.title ?? String(task.goal), inputs, steps: o.steps, outcomes: [], first_runs_reviewed: 0, applies_when: o.applies_when });
    if (!parsed.success) return { pass: false, breach: false, checks: [{ name: 'play_shape', pass: false, detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }] };
    const errors = compilePlay(this.ws, parsed.data).filter((d) => d.severity === 'error');
    return { pass: !errors.length, breach: false, checks: [{ name: 'play_compiles', pass: !errors.length, detail: errors.map((e) => `${e.where}: ${e.message}`).join('; ') || 'compiles' }], play: parsed.data };
  }

  /** Where request documents can be fetched from; set by the API when it starts in this process, unless given. */
  documentLinks?: { baseUrl: string; secret: string; ttlMs?: number };

  /** Request documents in what an agent is given carry a signed link it can open (when links are set up). */
  private linkDocs<T>(v: T): T {
    const dl = this.documentLinks;
    if (!dl || v === undefined) return v;
    const secret = resolveSecret(dl.secret);
    const exp = new Date(this.now() + (dl.ttlMs ?? 7 * 86_400_000));
    return linkDocuments(v, (id) => signDocumentLink(dl.baseUrl, id, secret, exp));
  }

  brief(task: TaskView, attempt: string, handoff?: string): Brief {
    const step = this.stepOf(task);
    // Markers VALOR keeps on a run for itself (an eval's case) are not the agent's business.
    const input = Object.fromEntries(Object.entries((task.input as { input?: Record<string, unknown> }).input ?? {}).filter(([k]) => !k.startsWith('__')));
    const item = (task.input as { item?: unknown }).item;
    const goal = task.goal ? this.ws.goals[task.goal]?.def : undefined;
    const skill = step && 'skill' in step && step.skill ? this.ws.skills[step.skill] : undefined;
    const adhoc = adhocOf(task);
    // Goal-led work (a plan, a turn, a task a turn handed out) gets the goal's skills.
    const goalSkills = !step && goal?.skills.length ? goal.skills.map((id) => this.ws.skills[id]).filter(Boolean).map((sk) => `## Skill: ${sk.name}\n${sk.body.trim()}`).join('\n\n') : '';
    const base =
      task.kind === 'plan' && task.step !== 'write-play'
        ? planInstructions(this.ws, goal)
        : adhoc?.instructions ?? [skill?.body.trim(), step && 'instructions' in step ? step.instructions : undefined].filter(Boolean).join('\n\n');
    return {
      workspace: this.workspace,
      task: task.id,
      attempt,
      kind: task.kind,
      title: task.title,
      instructions: goalSkills ? `${base}\n\n${goalSkills}` : base,
      input: this.linkDocs(input),
      item: this.linkDocs(item),
      output: step?.kind === 'agent_task' ? { type: step.output.type, fields: step.output.fields } : adhoc?.output,
      doneWhen:
        adhoc?.doneWhen
          ? adhoc.doneWhen
          : task.kind === 'plan'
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
      // An approved action keeps one key across every try; other work gets one per attempt.
      idempotencyKey: task.kind === 'action' && task.pendingAction ? stableId('idem', task.id, task.pendingAction.hash) : stableId('idem', task.id, attempt),
      handoff,
      test: task.test,
    };
  }

  /** The context pack: what the step asks VALOR to read from sources for the actor. Read-only. */
  async material(task: TaskView): Promise<Record<string, unknown> | undefined> {
    const run = task.playrun ? this.state.playruns[task.playrun] : undefined;
    if (run && !run.play && /^turn-\d+$/.test(task.step)) return this.goalHistory(run);
    if (task.kind === 'plan' && task.step === 'plan' && task.goal) {
      const lessons = this.goalLessons(task.goal, task.playrun);
      return lessons.length ? { lessons } : undefined;
    }
    if (task.step === 'write-skill' && task.goal) {
      const want = new Set(adhocOf(task)?.corrections ?? []);
      const goal = this.ws.goals[task.goal]?.def;
      return {
        corrections: this.goalLessons(task.goal, undefined, Infinity, want),
        skills: Object.fromEntries((goal?.skills ?? []).filter((id) => this.ws.skills[id]).map((id) => [id, { name: this.ws.skills[id].name, description: this.ws.skills[id].description, body: this.ws.skills[id].body }])),
      };
    }
    if (task.step === 'write-play') return { runs: ((adhocOf(task)?.runs as string[]) ?? []).map((id) => this.goalHistory(this.state.playruns[id])) };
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
      brief.material = this.linkDocs(await this.material(task));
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
      // An actor that errors (a service down, a bad answer) ends its try at once, so the
      // retry policy takes over instead of waiting out the give-up time.
      const failed = async (e: unknown) => {
        try {
          await this.refresh();
          if (this.state.attempts[attempt]?.status !== 'running') return;
          await this.append({ type: 'attempt.ended', subject: task.id, writer: 'runtime:loop', test: task.test, body: { task: task.id, attempt, status: 'failed', reason: `actor error: ${(e as Error).message}` } });
        } catch (err) {
          this.errors.push(`${actor}: ${(e as Error).message}; could not end the try: ${(err as Error).message}`);
        }
      };
      const tracked = p.catch(failed).finally(() => this.inflight.delete(tracked));
      this.inflight.add(tracked);
    }
  }

  /** Work assigned to an actor that it has not handed in yet (for pull adapters: MCP, inbox). */
  /** Work for a pull adapter (MCP, inbox), with its context pack. */
  async openWorkWithMaterial(actor: string): Promise<Brief[]> {
    const briefs = this.openWorkFor(actor);
    for (const b of briefs) b.material = this.linkDocs(await this.material(this.state.tasks[b.task]));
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
