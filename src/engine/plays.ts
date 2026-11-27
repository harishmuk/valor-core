import { pathToFileURL } from "node:url";
import type { StepDef } from "../workspace/schema.js";
import { playFile } from "../workspace/load.js";
import type { Initiator, PlayRun, StepState } from "../ledger/state.js";
import { newId, newSpanId, newTraceId } from "../util/ids.js";
import { ms } from "../util/duration.js";
import { getPath, render } from "../util/template.js";
import { ContractError, OWNER_INITIATOR, type Engine, type Tx } from "./engine.js";
import { queryInTx, scheduleOutcome } from "./loop.js";

export interface StartPlaySpec {
  play: string;
  goal: string;
  inputs?: Record<string, unknown>;
  initiator?: Initiator;
  parent?: PlayRun["parent"];
  preferred_agent?: string;
  response_time?: PlayRun["response_time"];
  trace_id?: string;
}

/** Each time a goal uses a play, VALOR starts a play run. Its state is saved after every step, so a restart loses nothing. */
export function startPlayRunIn(eng: Engine, tx: Tx, spec: StartPlaySpec): PlayRun {
  const play = eng.ws.plays.get(spec.play);
  if (!play) throw new ContractError(`unknown play ${spec.play}`, "not_found");
  const goal = eng.ws.goals.get(spec.goal);
  if (!goal) throw new ContractError(`unknown goal ${spec.goal}`, "not_found");
  if (goal.front.status !== "active") throw new ContractError(`goal ${spec.goal} is ${goal.front.status}`, "conflict");
  if (goal.front.plays.length && !goal.front.plays.includes(spec.play) && !spec.parent) throw new ContractError(`goal ${spec.goal} does not use play ${spec.play}`, "forbidden");
  const inputs = spec.inputs ?? {};
  const missing = play.front.inputs.required.filter((k) => getPath(inputs, k) === undefined);
  if (missing.length) throw new ContractError(`play ${spec.play} needs inputs: ${missing.join(", ")}`);
  const run: PlayRun = {
    id: newId("P", tx.now.getTime()),
    play_id: play.id,
    play_version: play.front.version,
    goal_id: goal.id,
    inputs,
    initiator: spec.initiator ?? OWNER_INITIATOR,
    parent: spec.parent,
    status: "running",
    steps: Object.fromEntries(play.front.steps.map((s) => [s.id, { status: "pending" } as StepState])),
    started_at: tx.now.toISOString(),
    trace_id: spec.trace_id ?? newTraceId(),
    span_id: newSpanId(),
    preferred_agent: spec.preferred_agent,
    response_time: spec.response_time,
  };
  eng.emit(tx, "playrun.started", { run }, { playRunId: run.id, goalId: goal.id, actor: spec.initiator ? `${spec.initiator.kind}:${spec.initiator.ref}` : "owner" });
  return tx.s.playRuns.get(run.id)!;
}

export async function startPlayRun(eng: Engine, spec: StartPlaySpec): Promise<string> {
  return eng.tx(async (tx) => {
    const pr = startPlayRunIn(eng, tx, spec);
    await advancePlayRun(eng, tx, pr.id);
    return pr.id;
  });
}

function stepCtx(eng: Engine, pr: PlayRun, extra: Record<string, unknown> = {}) {
  const goal = eng.ws.goals.get(pr.goal_id)?.front;
  return {
    inputs: pr.inputs,
    steps: Object.fromEntries(Object.entries(pr.steps).map(([k, v]) => [k, { output: v.output, status: v.status }])),
    run: { id: pr.id, play: pr.play_id },
    goal: goal ? { id: goal.id, title: goal.title } : {},
    ...extra,
  };
}

const finished = (st?: StepState) => st?.status === "done" || st?.status === "skipped";

/** Advances one play run: starts steps whose predecessors finished, checks waits, children and agent steps. */
export async function advancePlayRun(eng: Engine, tx: Tx, prId: string): Promise<void> {
  const pr = tx.s.playRuns.get(prId);
  if (!pr || pr.status !== "running") return;
  const play = eng.ws.plays.get(pr.play_id);
  if (!play) return;
  const steps = play.front.steps;
  const handlers = new Set(steps.flatMap((s) => (s.kind === "children" && s.on_child_failed ? [s.on_child_failed] : [])));
  const mainline = steps.filter((s) => !handlers.has(s.id));
  const deps = (s: StepDef): string[] => {
    if (s.after) return s.after;
    const i = mainline.findIndex((m) => m.id === s.id);
    return i > 0 ? [mainline[i - 1].id] : [];
  };
  const patch = (step: string, p: Partial<StepState>) => eng.emit(tx, "playrun.step", { step, patch: p }, { playRunId: pr.id });

  for (const step of steps) {
    const st = pr.steps[step.id];
    if (st.status === "pending") {
      if (handlers.has(step.id)) continue;
      const cur = tx.s.playRuns.get(prId)!;
      const ds = deps(step);
      if (!ds.every((d) => finished(cur.steps[d]))) continue;
      if (ds.length && ds.every((d) => cur.steps[d].status === "skipped")) {
        patch(step.id, { status: "skipped", output: { skipped: "predecessors skipped" } });
        continue;
      }
      if (step.when && !conditionsHold(step.when, stepCtx(eng, cur))) {
        patch(step.id, { status: "skipped", output: { skipped: "condition false" } });
        continue;
      }
      await startStep(eng, tx, cur, step);
    } else if (st.status === "running" || st.status === "waiting") {
      await checkStep(eng, tx, pr, step, handlers);
    }
  }
  const after = tx.s.playRuns.get(prId)!;
  const failed = steps.find((s) => after.steps[s.id].status === "failed");
  if (failed) return finishPlayRun(eng, tx, after.id, "failed", `step ${failed.id}: ${after.steps[failed.id].error ?? "failed"}`);
  const busy = steps.some((s) => ["running", "waiting"].includes(after.steps[s.id].status));
  if (!busy && mainline.every((s) => finished(after.steps[s.id]))) finishPlayRun(eng, tx, after.id, "done");
}

async function startStep(eng: Engine, tx: Tx, pr: PlayRun, step: StepDef, extra: Record<string, unknown> = {}) {
  const play = eng.ws.plays.get(pr.play_id)!;
  const ctx = stepCtx(eng, pr, extra);
  const patch = (p: Partial<StepState>) => eng.emit(tx, "playrun.step", { step: step.id, patch: p }, { playRunId: pr.id });
  const started_at = tx.now.toISOString();
  switch (step.kind) {
    case "agent": {
      const text = eng.stepSpecFor(step, ctx);
      const task = eng.createTaskIn(tx, {
        goal_id: pr.goal_id,
        ...text,
        task_type: step.task_type,
        verify_mode: step.verify.mode,
        checks: step.checks,
        output: step.output,
        approval: step.approval ? { ...step.approval, action: String(render(step.approval.action, ctx)) } : undefined,
        risk: step.risk,
        skills: step.skills,
        requires_acts_as: step.requires_acts_as,
        preferred_agent: step.preferred_agent ?? pr.preferred_agent,
        priority: step.priority,
        inputs: { ...pr.inputs, ...extra, steps: ctx.steps },
        initiator: pr.initiator,
        expected_duration: step.expected_duration,
        budget: step.budget,
        response_time: pr.response_time,
        play_id: play.id,
        play_version: play.front.version,
        play_run_id: pr.id,
        step_id: step.id,
        trace_id: pr.trace_id,
        created_by: `play:${play.id}`,
      });
      patch({ status: "running", started_at, task_id: task.id });
      return;
    }
    case "code": {
      patch({ status: "running", started_at });
      try {
        const mod = await import(pathToFileURL(playFile(play, step.run)).href);
        const output = await mod.default({
          ...ctx,
          now: tx.now,
          list: (name: string) => tx.s.lists.get(name) ?? new Set<string>(),
          query: (source: string, query: string, params: Record<string, unknown> = {}) => queryInTx(eng, tx, null, pr.initiator, pr.goal_id, source, query, params),
        });
        // A code step may change ledger lists (list -> { add, remove }) and ask VALOR to act on company resources
        // (acts: [{ resource, action, params }]) for actions that need no owner approval, under a grant to the play.
        for (const [list, ch] of Object.entries((output?.lists ?? {}) as Record<string, { add?: string[]; remove?: string[] }>)) {
          const have = tx.s.lists.get(list) ?? new Set<string>();
          for (const v of ch.add ?? []) if (!have.has(String(v).toLowerCase())) eng.emit(tx, "list.appended", { list, value: v, by: `play:${play.id}` }, { playRunId: pr.id });
          for (const v of ch.remove ?? []) if (have.has(String(v).toLowerCase())) eng.emit(tx, "list.removed", { list, value: v, by: `play:${play.id}` }, { playRunId: pr.id });
        }
        const acts = (output?.acts ?? []) as { resource: string; action: string; params?: Record<string, unknown>; key?: string }[];
        acts.forEach((a, i) => tx.effects.push(() => eng.actForPlay(pr.id, step.id, a.resource, a.action, a.params ?? {}, a.key ?? `${pr.id}:${step.id}:${i}`)));
        patch({ status: "done", output: output ?? null });
      } catch (err: any) {
        patch({ status: "failed", error: err.message });
      }
      return;
    }
    case "wait": {
      const until = step.until ? new Date(String(render(step.until, ctx))) : new Date(tx.now.getTime() + ms(step.for ?? 0));
      if (isNaN(until.getTime())) return patch({ status: "failed", error: `bad wait time ${step.until}` });
      patch({ status: "waiting", started_at, wake_at: until.toISOString() });
      return;
    }
    case "wait_event": {
      const wake_at = step.timeout ? new Date(tx.now.getTime() + ms(step.timeout)).toISOString() : undefined;
      patch({ status: "waiting", started_at, wake_at, output: { match: render(step.match, ctx) } });
      return;
    }
    case "approval": {
      const item = eng.openInbox(tx, {
        kind: "approval",
        goal_id: pr.goal_id,
        play_run_id: pr.id,
        step_id: step.id,
        ask: String(render(step.ask, ctx)),
        priority: 1,
        due: step.due ? new Date(tx.now.getTime() + ms(step.due)).toISOString() : undefined,
        default_action: step.due ? "hold" : undefined,
        data: { inputs: pr.inputs, steps: ctx.steps },
      }, { playRunId: pr.id });
      patch({ status: "waiting", started_at, inbox_id: item.id });
      return;
    }
    case "children": {
      const raw = step.for_each ? render(step.for_each.startsWith("{{") ? step.for_each : `{{${step.for_each}}}`, ctx) : [null];
      const items = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
      const kids: string[] = [];
      for (const [i, item] of items.entries()) {
        const inputs = render(step.inputs, { ...ctx, item }) as Record<string, unknown>;
        const child = startPlayRunIn(eng, tx, {
          play: step.play,
          goal: pr.goal_id,
          inputs: { ...(item && typeof item === "object" ? (item as object) : { item }), ...inputs },
          initiator: pr.initiator,
          parent: { run_id: pr.id, step_id: step.id, item_index: i },
          preferred_agent: pr.preferred_agent,
          trace_id: pr.trace_id,
        });
        kids.push(child.id);
      }
      patch({ status: step.wait === "none" ? "done" : "waiting", started_at, children: kids, output: { children: kids } });
      for (const k of kids) await advancePlayRun(eng, tx, k);
      return;
    }
  }
}

async function checkStep(eng: Engine, tx: Tx, pr: PlayRun, step: StepDef, handlers: Set<string>) {
  const st = pr.steps[step.id];
  const patch = (p: Partial<StepState>) => eng.emit(tx, "playrun.step", { step: step.id, patch: p }, { playRunId: pr.id });
  switch (step.kind) {
    case "agent": {
      const t = st.task_id ? tx.s.tasks.get(st.task_id) : undefined;
      if (!t) return;
      if (t.status === "done") {
        // An approved action's output is the approved draft plus where it landed (output.pointer), so later steps can
        // follow it up: reply in the same thread, update the same booking.
        const f = t.final;
        const d = f?.deliverable;
        const output = d && typeof d === "object" && !Array.isArray(d) && f?.pointer ? { ...(d as object), pointer: f.pointer } : (d ?? f?.pointer ?? (t.record ? { record: t.record } : null));
        patch({ status: "done", output });
      }
      else if (t.status === "failed" || t.status === "cancelled") patch({ status: "failed", error: `task ${t.id} ${t.status}` });
      return;
    }
    case "wait":
      if (st.wake_at && tx.now >= new Date(st.wake_at)) patch({ status: "done", output: { waited_until: st.wake_at } });
      return;
    case "wait_event":
      if (st.wake_at && tx.now >= new Date(st.wake_at)) patch({ status: "done", output: { timed_out: true } });
      return;
    case "approval":
      return; // settled by the owner's correction
    case "children": {
      const kids = (st.children ?? []).map((id) => tx.s.playRuns.get(id)!).filter(Boolean);
      const done = kids.filter((k) => k.status === "done");
      const failed = kids.filter((k) => k.status === "failed");
      const running = kids.filter((k) => k.status === "running");
      if (step.wait === "any" && done.length) return patch({ status: "done", output: { children: st.children, first_done: done[0].id } });
      if (running.length) return;
      if (failed.length) {
        const handler = step.on_child_failed;
        const handled = (st.output as any)?.handled as string[] | undefined;
        if (handler && !handled) {
          const play = eng.ws.plays.get(pr.play_id)!;
          const hdef = play.front.steps.find((s) => s.id === handler)!;
          patch({ output: { children: st.children, handled: failed.map((f) => f.id) } });
          await startStep(eng, tx, tx.s.playRuns.get(pr.id)!, hdef, { failed_children: failed.map((f) => ({ id: f.id, inputs: f.inputs })) });
          return;
        }
        if (handler) {
          const hs = tx.s.playRuns.get(pr.id)!.steps[handler];
          if (hs.status === "done") return patch({ status: "done" });
          if (hs.status === "failed") return patch({ status: "failed", error: `handler ${handler} failed` });
          return;
        }
        if (step.wait === "all") return patch({ status: "failed", error: `${failed.length} child run(s) failed` });
      }
      if (step.wait === "all" && done.length === kids.length) return patch({ status: "done", output: { children: st.children } });
      return;
    }
  }
  void handlers;
}

function finishPlayRun(eng: Engine, tx: Tx, prId: string, status: "done" | "failed" | "cancelled", error?: string) {
  const pr = tx.s.playRuns.get(prId)!;
  eng.emit(tx, "playrun.finished", { status, error }, { playRunId: pr.id });
  if (status === "done") scheduleOutcome(eng, tx, pr.id);
  // A failed child goes to its parent's handler first and reaches the owner only when the parent has none.
  const parentPlay = pr.parent ? eng.ws.plays.get(tx.s.playRuns.get(pr.parent.run_id)?.play_id ?? "") : undefined;
  const parentStep = parentPlay?.front.steps.find((s) => s.id === pr.parent?.step_id);
  const handled = parentStep?.kind === "children" && !!parentStep.on_child_failed;
  if (status === "failed" && !handled)
    eng.openInbox(tx, { kind: "failure", goal_id: pr.goal_id, play_run_id: pr.id, ask: `Play run ${pr.play_id} stopped: ${error}`, priority: 2 }, { playRunId: pr.id });
}

/** Pausing or cancelling a run stops its children's pending work, never work already verified. */
export function cancelPlayRun(eng: Engine, tx: Tx, prId: string, why: string) {
  const pr = tx.s.playRuns.get(prId);
  if (!pr || pr.status !== "running") return;
  for (const st of Object.values(pr.steps)) {
    for (const k of st.children ?? []) cancelPlayRun(eng, tx, k, why);
    const t = st.task_id ? tx.s.tasks.get(st.task_id) : undefined;
    if (t && !["done", "failed", "cancelled"].includes(t.status)) {
      const run = t.current_run ? tx.s.runs.get(t.current_run) : undefined;
      if (run) {
        eng.emit(tx, "run.closed", { outcome: "superseded" }, { task: t, run });
        const ctx = eng.wakeContext(tx.s, t, run);
        tx.effects.push(() => eng.binding(run.agent).moved(ctx, why));
      }
      eng.emit(tx, "task.status", { status: "cancelled", reason: why }, { task: t });
    }
  }
  eng.emit(tx, "playrun.finished", { status: "cancelled", error: why }, { playRunId: pr.id });
  for (const it of tx.s.inbox.values()) if (!it.closed_at && it.play_run_id === prId) eng.closeInbox(tx, it.id, "cancelled", { playRunId: prId });
}

// ------------------------------------------------------------------ listeners and named events

function cond(event: Record<string, unknown>, c: { field: string; op: string; value?: unknown }): boolean {
  const v = getPath(event, c.field);
  const s = v == null ? "" : String(v).toLowerCase();
  const want = c.value;
  switch (c.op) {
    case "eq":
      return s === String(want).toLowerCase();
    case "neq":
      return s !== String(want).toLowerCase();
    case "in":
      return Array.isArray(want) && want.map((x) => String(x).toLowerCase()).includes(s);
    case "contains":
      return s.includes(String(want).toLowerCase());
    case "starts_with":
      return s.startsWith(String(want).toLowerCase());
    case "ends_with":
      return s.endsWith(String(want).toLowerCase());
    case "matches":
      return new RegExp(String(want), "i").test(v == null ? "" : String(v));
    case "exists":
      return v !== undefined && v !== null;
  }
  return false;
}

/** Evaluates a code-only condition set: every `all` holds and, when `any` is given, at least one of it. */
export function conditionsHold(set: { all?: { field: string; op: string; value?: unknown }[]; any?: { field: string; op: string; value?: unknown }[] }, ctx: Record<string, unknown>): boolean {
  const all = (set.all ?? []).every((c) => cond(ctx, c));
  const any = !(set.any ?? []).length || (set.any ?? []).some((c) => cond(ctx, c));
  return all && any;
}

/**
 * A listener only watches: its filter is code, never judgment. A match opens a play run (or appends to a list
 * such as a suppression list) under a goal. Dedupe keys work across all listeners, so one email never makes two runs.
 */
export async function ingestEventInto(eng: Engine, tx: Tx, source: string, event: Record<string, unknown>, name?: string) {
  const out: { listener: string; outcome: string; play_run_id?: string }[] = [];
  // Named events wake play runs waiting on them.
  if (name) {
    for (const pr of tx.s.playRuns.values()) {
      if (pr.status !== "running") continue;
      const play = eng.ws.plays.get(pr.play_id);
      for (const step of play?.front.steps ?? []) {
        const st = pr.steps[step.id];
        if (step.kind !== "wait_event" || step.event !== name || st.status !== "waiting") continue;
        const match = ((st.output as any)?.match ?? {}) as Record<string, unknown>;
        if (Object.entries(match).every(([k, v]) => String(getPath(event, k)) === String(v))) {
          eng.emit(tx, "playrun.step", { step: step.id, patch: { status: "done", output: { event } } }, { playRunId: pr.id });
          out.push({ listener: `wait:${pr.id}/${step.id}`, outcome: "resumed", play_run_id: pr.id });
          await advancePlayRun(eng, tx, pr.id);
        }
      }
    }
  }
  for (const l of eng.ws.listeners.values()) {
    if (l.source !== source) continue;
    if (l.status !== "active" || (l.window.from && tx.now < new Date(l.window.from)) || (l.window.to && tx.now > new Date(l.window.to))) {
      out.push({ listener: l.id, outcome: "inactive" });
      continue;
    }
    const matched = conditionsHold(l.filter, event);
    const key = `${String(render(l.dedupe_key, { event }))}`;
    let origin: { goal_id: string; inputs: Record<string, unknown>; id: string } | undefined;
    if (matched && l.action.kind === "start_play" && l.action.follows) {
      const f = l.action.follows;
      const want = render(f.match, { event }) as Record<string, unknown>;
      origin = [...tx.s.playRuns.values()]
        .filter((r) => r.play_id === f.play && Object.entries(want).every(([k, v]) => String(r.inputs[k] ?? "").toLowerCase() === String(v ?? "").toLowerCase()))
        .at(-1) as any;
    }
    const goalFor = l.action.kind === "start_play" ? (origin?.goal_id ?? l.action.goal) : undefined;
    const ids = { actor: `listener:${l.id}`, goalId: goalFor };
    if (!matched) {
      eng.emit(tx, "listener.event", { listener: l.id, source, matched: false }, ids);
      out.push({ listener: l.id, outcome: "no_match" });
      continue;
    }
    if (tx.s.dedupe.has(key)) {
      eng.emit(tx, "listener.event", { listener: l.id, source, matched: true, deduped: true, dedupe_key: key }, ids);
      out.push({ listener: l.id, outcome: "duplicate" });
      continue;
    }
    const starts = tx.s.listenerStarts.get(l.id) ?? [];
    const inLast = (msAgo: number) => starts.filter((a) => tx.now.getTime() - new Date(a).getTime() < msAgo).length;
    if ((l.limits.per_hour && inLast(3600e3) >= l.limits.per_hour) || (l.limits.per_day && inLast(86400e3) >= l.limits.per_day)) {
      eng.emit(tx, "listener.event", { listener: l.id, source, matched: true, limited: true, dedupe_key: key }, ids);
      eng.openInbox(tx, { kind: "alert", ask: `Listener ${l.id} hit its rate limit; events are being held`, priority: 1 }, ids);
      out.push({ listener: l.id, outcome: "rate_limited" });
      continue;
    }
    if (l.action.kind === "append_list") {
      const value = String(render(l.action.value, { event }));
      eng.emit(tx, "listener.event", { listener: l.id, source, matched: true, dedupe_key: key }, ids);
      eng.emit(tx, "list.appended", { list: l.action.list, value }, ids);
      out.push({ listener: l.id, outcome: "appended" });
      continue;
    }
    if (!goalFor) {
      eng.emit(tx, "listener.event", { listener: l.id, source, matched: true, dedupe_key: key, unrouted: "no originating run and no goal" }, ids);
      out.push({ listener: l.id, outcome: "unrouted" });
      continue;
    }
    const inputs = render(l.action.inputs, { event, origin: origin?.inputs ?? {} }) as Record<string, unknown>;
    const pr = startPlayRunIn(eng, tx, {
      play: l.action.play,
      goal: goalFor,
      inputs: { ...inputs, event },
      initiator: { kind: "listener", ref: l.id, trust: l.trust },
      preferred_agent: l.route.preferred_agent,
      response_time: { claim_ms: l.response_time.claim !== undefined ? ms(l.response_time.claim) : undefined, done_ms: l.response_time.done !== undefined ? ms(l.response_time.done) : undefined },
    });
    eng.emit(tx, "listener.event", { listener: l.id, source, matched: true, dedupe_key: key, started: true, play_run_id: pr.id, ...(origin ? { follows: origin.id } : {}) }, ids);
    await advancePlayRun(eng, tx, pr.id);
    out.push({ listener: l.id, outcome: "started", play_run_id: pr.id });
  }
  return out;
}
