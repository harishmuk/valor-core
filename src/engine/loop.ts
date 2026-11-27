import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CorrectionDef } from "../workspace/schema.js";
import type { Evidence, InboxItem, Initiator, LedgerState, Run, Submission, Task } from "../ledger/state.js";
import { stringifyFrontMatter } from "../util/frontmatter.js";
import { newId, newToken, unitHash } from "../util/ids.js";
import { ms } from "../util/duration.js";
import { render } from "../util/template.js";
import { allPass, anyDeferred, failReasons, runChecks, type CheckResult } from "./checks.js";
import { ContractError, OWNER_INITIATOR, type Engine, type Tx } from "./engine.js";
import { applicableGuards, runGuards } from "./guards.js";
import { nextSlot } from "./pacing.js";
import { decide } from "./permissions.js";
import { mask } from "./sources.js";
import { advancePlayRun, cancelPlayRun, ingestEventInto } from "./plays.js";

export interface TickReport {
  passes: number;
  events: number;
  corrections: { applied: string[]; pending: string[]; rejected: string[] };
}

/** Wires the loop into an engine: corrections and inbound events act through it. */
export function installLoop(eng: Engine): Engine {
  eng.applyCorrection = (tx, def, principal) => applyCorrection(eng, tx, def, principal);
  eng.ingestEvent = (source, event, opts) => eng.tx((tx) => ingestEventInto(eng, tx, source, event, opts?.name));
  return eng;
}

/**
 * One pass of the execution loop over everything open. Run it every minute (cron, Cloud Scheduler,
 * a Temporal schedule) and after any inbound event. It repeats until nothing more moves.
 */
export async function tick(eng: Engine): Promise<TickReport> {
  const start = (await eng.state()).lastSeq;
  const corrections = await eng.ingestCorrections();
  let passes = 0;
  for (; passes < 25; passes++) {
    const before = (await eng.state()).lastSeq;
    const s = await eng.state();
    for (const pr of [...s.playRuns.values()].filter((r) => r.status === "running")) await eng.tx((tx) => advancePlayRun(eng, tx, pr.id));
    for (const t of [...(await eng.state()).tasks.values()].filter((t) => !["done", "failed", "cancelled", "draft"].includes(t.status)))
      await eng.tx((tx) => stepTask(eng, tx, t.id));
    await eng.tx((tx) => processOutcomes(eng, tx));
    await eng.tx((tx) => inboxDefaults(eng, tx));
    if ((await eng.state()).lastSeq === before) break;
  }
  return { passes: passes + 1, events: (await eng.state()).lastSeq - start, corrections };
}

// ------------------------------------------------------------------ routing

export function scorecardRate(s: LedgerState, agent: string, taskType: string): { firstPass: number; n: number } {
  let n = 0,
    first = 0;
  for (const t of s.tasks.values()) {
    if (t.task_type !== taskType || t.eval || !["done", "failed"].includes(t.status)) continue;
    const runs = t.runs.map((r) => s.runs.get(r)!).filter((r) => r.agent === agent);
    if (!runs.length) continue;
    n++;
    if (t.status === "done" && runs.length === 1 && runs[0].outcome === "accepted" && t.runs.length === 1) first++;
  }
  return { firstPass: n ? first / n : 0.5, n };
}

/** Assign: the preferred agent if it fits, otherwise the active agent with the best scorecard for this task type. */
export function route(eng: Engine, s: LedgerState, t: Task): string | null {
  const reviewed = t.review_of ? s.runs.get(t.review_of.run_id)?.agent : undefined;
  const candidates = [...eng.ws.agents.values()].filter((a) => {
    if (a.status !== "active" || !a.task_types.includes(t.task_type)) return false;
    if (!t.requires_acts_as.every((x) => a.acts_as.includes(x))) return false;
    if (t.agents_tried.includes(a.id) || a.id === reviewed) return false;
    if (eng.openRunsFor(s, a.id) >= a.limits.concurrency) return false;
    const ev = s.evalStatus.get(a.id)?.get(t.task_type);
    if (ev && !ev.passed && !t.eval) return false;
    return true;
  });
  if (t.eval && t.preferred_agent) return candidates.some((a) => a.id === t.preferred_agent) ? t.preferred_agent : null;
  if (!candidates.length) return null;
  if (t.preferred_agent && candidates.some((a) => a.id === t.preferred_agent)) return t.preferred_agent;
  candidates.sort((a, b) => {
    const sa = scorecardRate(s, a.id, t.task_type).firstPass + (s.evalStatus.get(a.id)?.get(t.task_type)?.score ?? 0) * 0.1;
    const sb = scorecardRate(s, b.id, t.task_type).firstPass + (s.evalStatus.get(b.id)?.get(t.task_type)?.score ?? 0) * 0.1;
    return sb - sa || a.limits.cost_per_run_usd - b.limits.cost_per_run_usd || a.id.localeCompare(b.id);
  });
  return candidates[0].id;
}

// ------------------------------------------------------------------ one task, one step

async function stepTask(eng: Engine, tx: Tx, id: string) {
  const s = tx.s;
  const t = s.tasks.get(id);
  if (!t || ["done", "failed", "cancelled", "draft"].includes(t.status)) return;
  const now = tx.now;
  const p = eng.policy();
  const run = t.current_run ? s.runs.get(t.current_run) : undefined;

  // Response times promised by a listener: a miss goes to the inbox.
  if (t.response_time && !t.missed_response) {
    const age = now.getTime() - new Date(t.created_at).getTime();
    const unclaimed = ["ready"].includes(t.status) && (!run || run.status === "invoked");
    if ((t.response_time.claim_ms && unclaimed && age > t.response_time.claim_ms) || (t.response_time.done_ms && age > t.response_time.done_ms)) {
      eng.emit(tx, "task.missed_response", { age_ms: age }, { task: t });
      eng.openInbox(tx, { kind: "miss", goal_id: t.goal_id, task_id: t.id, ask: `Missed response time: "${t.title}"`, priority: t.priority + 2 }, { task: t });
    }
  }
  // Lifetime budgets and stalls escalate instead of running on.
  if (t.budget?.cost_usd !== undefined && t.cost_usd >= t.budget.cost_usd && t.status !== "blocked") {
    eng.emit(tx, "task.status", { status: "blocked", reason: "cost budget spent" }, { task: t });
    eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `"${t.title}" spent its budget of $${t.budget.cost_usd}: extend, reassign or cancel`, priority: t.priority + 1 }, { task: t });
    return;
  }
  if (t.wakes_without_progress >= p.noProgressWakes && t.status !== "blocked") {
    eng.emit(tx, "task.status", { status: "blocked", reason: "no progress" }, { task: t });
    eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `"${t.title}" made no progress in ${t.wakes_without_progress} check-ins: rewrite, reassign or cancel`, priority: t.priority + 1 }, { task: t });
    return;
  }

  switch (t.status) {
    case "ready":
    case "rework": {
      if (!t.depends_on.every((d) => s.tasks.get(d)?.status === "done")) return;
      if (run) return chase(eng, tx, t, run);
      let agentId: string | null;
      let reasons: string[] | undefined;
      if (t.status === "rework") {
        agentId = s.runs.get(t.runs[t.runs.length - 1])!.agent;
        reasons = lastReview(s, t)?.reasons;
      } else agentId = route(eng, s, t);
      if (!agentId) {
        if (t.agents_tried.length > 0) return failTask(eng, tx, t, "no other suitable agent is left to try");
        eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `No suitable agent for "${t.title}" (${t.task_type}${t.requires_acts_as.length ? `, acts as ${t.requires_acts_as.join(", ")}` : ""})`, priority: t.priority }, { task: t });
        return;
      }
      const leaseMs = s.timing.get(agentId)?.lease_ms ?? t.expected_ms ?? p.lease;
      const r = eng.startRun(tx, t, agentId, leaseMs);
      const ctx = eng.wakeContext(s, t, r, reasons);
      tx.effects.push(() => eng.binding(agentId!).wake(ctx));
      return;
    }
    case "claimed":
      if (run) return chase(eng, tx, t, run);
      return;
    case "submitted":
      if (run) return verify(eng, tx, t, run);
      return;
    case "in_review":
      return reviewProgress(eng, tx, t);
    case "awaiting_approval":
      if (!run) return;
      if (t.approved_by && !run.goahead) return scheduleGoAhead(eng, tx, t, run);
      if (run.goahead && !run.goahead.issued_at && now >= new Date(run.goahead.valid_from)) return issueGoAhead(eng, tx, t, run);
      return;
    default:
      return;
  }
}

function lastReview(s: LedgerState, t: Task) {
  for (let i = s.events.length - 1; i >= 0; i--) {
    const e = s.events[i];
    if (e.task_id === t.id && e.kind === "review.recorded") return e.data as { verdict: string; reasons: string[] };
  }
  return undefined;
}

/** Watch and chase: nudge a quiet agent, re-invoke it once, then reassign. */
function chase(eng: Engine, tx: Tx, t: Task, run: Run) {
  const now = tx.now.getTime();
  const p = eng.policy();
  const nudgeMs = tx.s.timing.get(run.agent)?.nudge_ms ?? p.nudge;
  if (now > new Date(run.lease_until).getTime()) {
    if (run.reinvokes < p.reinvokes) {
      const leaseMs = tx.s.timing.get(run.agent)?.lease_ms ?? t.expected_ms ?? p.lease;
      eng.emit(tx, "run.reinvoked", { lease_until: new Date(now + leaseMs).toISOString() }, { task: t, run });
      const ctx = eng.wakeContext(tx.s, t, run);
      tx.effects.push(() => eng.binding(run.agent).wake(ctx));
      return;
    }
    const note = handoffNote(tx.s, t, run, "went silent past its lease");
    eng.emit(tx, "run.closed", { outcome: "timed_out", handoff_note: note }, { task: t, run });
    const ctx = eng.wakeContext(tx.s, t, run);
    tx.effects.push(() => eng.binding(run.agent).moved(ctx, "timed out"));
    if (t.agents_tried.length >= p.agentsBeforeEscalate) return failTask(eng, tx, t, `no result after ${t.agents_tried.length} agents`);
    eng.emit(tx, "task.status", { status: "ready", reason: "reassign after timeout" }, { task: t });
    return;
  }
  if (now - new Date(run.last_signal_at).getTime() > nudgeMs && !run.nudged) {
    eng.emit(tx, "run.nudged", {}, { task: t, run });
    const ctx = eng.wakeContext(tx.s, t, run);
    tx.effects.push(() => eng.binding(run.agent).nudge(ctx));
  }
}

function handoffNote(s: LedgerState, t: Task, run: Run, why: string): string {
  const st = t.state_record as any;
  const parts = [`${run.agent} ${why}.`];
  if (st?.done?.length) parts.push(`Done: ${st.done.join("; ")}.`);
  if (st?.next?.length) parts.push(`Next: ${st.next.join("; ")}.`);
  if (st?.partial_output) parts.push(`Partial output: ${String(st.partial_output).slice(0, 500)}`);
  const last = run.submissions[run.submissions.length - 1];
  if (last) parts.push(`Last submission: ${last.summary}`);
  return parts.join(" ");
}

// ------------------------------------------------------------------ verification

async function readBack(eng: Engine, tx: Tx, t: Task, sub: Submission): Promise<Record<string, unknown>[] | undefined> {
  if (t.output.kind !== "pointer") return undefined;
  if (!sub.pointer) return [];
  const rb = t.output.read_back;
  const params = render(rb.params, { pointer: sub.pointer, task: t, inputs: t.inputs }) as Record<string, unknown>;
  if (!Object.keys(params).length) params.id = sub.pointer.id;
  return queryInTx(eng, tx, null, OWNER_INITIATOR, t.goal_id, rb.source, rb.query, params, t);
}

/** A read VALOR makes on its own behalf (read-backs, outcome checks, code steps), logged like an agent's. */
export async function queryInTx(eng: Engine, tx: Tx, agent: string | null, initiator: Initiator, goalId: string | undefined, sourceId: string, query: string, params: Record<string, unknown>, task?: Task) {
  const src = eng.ws.sources.get(sourceId);
  if (!src || !src.queries[query]) throw new ContractError(`unknown source query ${sourceId}.${query}`, "not_found");
  const resource = `source:${sourceId}#${query}`;
  const d = decide(eng.ws.grants, agent, initiator, resource, "query", goalId, tx.now);
  eng.emit(tx, "permission.decided", { agent, initiator, resource, allowed: d.allowed, reason: d.reason }, { task, goalId });
  if (!d.allowed) throw new ContractError(d.reason, "forbidden");
  const conn = eng.connectors[src.connector.type];
  if (!conn) throw new ContractError(`no connector for type ${src.connector.type}`);
  const rows = mask(await conn.query(src, query, params, { secrets: eng.secrets, root: eng.ws.root }), src.masked_fields);
  eng.emit(tx, "source.queried", { source: sourceId, query, params, rows: rows.length, cost_usd: src.queries[query].cost_usd ?? 0 }, { task, goalId });
  return rows;
}

/** When a check runs for a step with draft, approve, then go. */
function checkPhase(c: { kind: string; phase?: "draft" | "act" | "both" }): "draft" | "act" | "both" {
  return c.phase ?? (c.kind === "evidence" || c.kind === "read_back" ? "act" : "draft");
}

function actedBeforeGo(run: Run, sub: Submission): Evidence | undefined {
  const issued = run.goahead?.issued_at;
  return sub.evidence.find((e) => e.acted_at && (!issued || new Date(e.acted_at) < new Date(issued)));
}

async function verify(eng: Engine, tx: Tx, t: Task, run: Run) {
  const sub = run.submissions[run.submissions.length - 1];
  const play = t.play_id ? eng.ws.plays.get(t.play_id) : undefined;

  // An outside action seen before the go-ahead is a contract breach on that agent's scorecard.
  const early = actedBeforeGo(run, sub);
  if (early && (run.phase === "draft" || run.phase === "act")) {
    eng.emit(tx, "contract.breach", { agent: run.agent, reason: `acted at ${early.acted_at} before any go-ahead`, evidence: early }, { task: t, run });
    eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `${run.agent} acted on "${t.title}" before the go-ahead`, priority: t.priority + 3 }, { task: t });
    return attemptFailed(eng, tx, t, run, "reject", ["acted before the go-ahead"], "valor");
  }

  if (run.phase === "act") {
    const key = run.goahead?.key;
    const keyed = sub.evidence.some((e) => e.idempotency_key === key);
    const results: CheckResult[] = [{ id: "idempotency-key", pass: keyed, reasons: keyed ? [] : [`no evidence carries the idempotency key ${key}`] }];
    const rows = await readBack(eng, tx, t, sub);
    const later = (t.checks ?? []).filter((c) => checkPhase(c) !== "draft");
    results.push(...(await runChecks({ ...t, checks: later }, sub, { play, readBack: rows, rubric: eng.rubric, draft: findDraft(tx.s, t), phase: "act" })));
    if (!allPass(results)) return attemptFailed(eng, tx, t, run, "rework", failReasons(results), "check");
    return closeDone(eng, tx, t, run, sub, results);
  }

  // Concurrency on records: a deliverable based on an old version is rejected and redone on fresh state.
  if (t.output.kind === "record" && sub.deliverable && typeof sub.deliverable === "object") {
    const d = sub.deliverable as Record<string, any>;
    const rid = String(d[t.output.id_field ?? "id"] ?? t.id);
    const cur = tx.s.records.get(`${t.output.type}/${rid}`);
    const based = d.based_on?.[`${t.output.type}/${rid}`];
    if (cur && based !== undefined && Number(based) !== cur.version)
      return attemptFailed(eng, tx, t, run, "rework", [`stale: based on version ${based}, current is ${cur.version}; redo on fresh state`], "check");
  }

  const rows = await readBack(eng, tx, t, sub);
  // A draft is checked as a draft: proof that only exists after acting (read-back, act evidence) waits for the act phase.
  const draftChecks = run.phase === "draft" ? (t.checks ?? []).filter((c) => checkPhase(c) !== "act") : t.checks;
  const results = await runChecks({ ...t, checks: draftChecks }, sub, { play, readBack: rows, rubric: eng.rubric });
  if (!allPass(results)) return attemptFailed(eng, tx, t, run, "rework", failReasons(results), "check");

  if (t.eval) return closeDone(eng, tx, t, run, sub, results);

  if (run.phase === "draft") {
    eng.emit(tx, "review.recorded", { reviewer: "check", verdict: "pass", reasons: [], checks: results, phase: "draft" }, { task: t, run });
    eng.emit(tx, "task.status", { status: "awaiting_approval" }, { task: t, run });
    const standing = findStanding(eng, tx.s, t, tx.now);
    if (standing) {
      eng.emit(tx, "approval.granted", { correction_id: standing.correction_id, principal: standing.principal, standing_id: standing.standing_id, standing_key: standing.correction_id }, { task: t, run });
      return;
    }
    const pr = t.play_run_id ? tx.s.playRuns.get(t.play_run_id) : undefined;
    const batchKey = t.play_id && t.step_id ? `B-${t.play_id}-${t.step_id}-${pr?.parent?.run_id ?? "solo"}-${tx.now.toISOString().slice(0, 10)}` : undefined;
    eng.openInbox(tx, { kind: "approval", goal_id: t.goal_id, task_id: t.id, run_id: run.id, ask: `Approve before go: ${t.approval?.action ?? t.title}`, priority: t.priority + 1, batch_key: batchKey, data: { deliverable: sub.deliverable, summary: sub.summary, evidence: sub.evidence } }, { task: t, run });
    return;
  }

  const mode = t.plan_approval ? "owner" : anyDeferred(results) && t.verify_mode === "auto" ? "peer" : t.verify_mode;
  if (mode === "auto" || mode === "outcome") return closeDone(eng, tx, t, run, sub, results);
  eng.emit(tx, "review.recorded", { reviewer: "check", verdict: "pass", reasons: [], checks: results, pending: mode }, { task: t, run });
  eng.emit(tx, "task.status", { status: "in_review" }, { task: t, run });
  if (mode === "peer") {
    const rv = eng.createTaskIn(tx, {
      goal_id: t.goal_id,
      title: `Review: ${t.title}`,
      task_type: t.task_type,
      brief: `Check another agent's result against its definition of done. Return a deliverable {"verdict": "pass" | "rework" | "reject", "reasons": [..]}.\n\nTask brief:\n${t.brief}\n\nResult summary: ${sub.summary}\n\nDeliverable:\n${JSON.stringify(sub.deliverable ?? sub.pointer ?? null, null, 2)}\n\nEvidence:\n${sub.evidence.map((e) => `- ${e.kind}: ${e.value}`).join("\n")}`,
      done_when: "A verdict with reasons against the done-when: " + t.done_when,
      verify_mode: "auto",
      review_of: { task_id: t.id, run_id: run.id },
      initiator: t.initiator,
      play_id: t.play_id,
      play_version: t.play_version,
      trace_id: t.trace_id,
      created_by: "valor",
    });
    eng.emit(tx, "review.requested", { review_task: rv.id }, { task: t, run });
  } else {
    eng.openInbox(tx, { kind: t.plan_approval ? "plan" : "approval", goal_id: t.goal_id, task_id: t.id, run_id: run.id, ask: t.plan_approval ? `Check the result (new kind of task, ${t.task_type}): ${t.title}` : `Approve result: ${t.title}`, priority: t.priority + 1, data: { deliverable: sub.deliverable, pointer: sub.pointer, summary: sub.summary, evidence: sub.evidence, checks: results } }, { task: t, run });
  }
}

function reviewProgress(eng: Engine, tx: Tx, t: Task) {
  const reqs = tx.s.events.filter((e) => e.task_id === t.id && e.kind === "review.requested");
  if (!reqs.length) return; // waiting on the owner
  const rv = tx.s.tasks.get(reqs[reqs.length - 1].data.review_task);
  if (!rv) return;
  const run = t.current_run ? tx.s.runs.get(t.current_run) : undefined;
  if (!run) return;
  if (rv.status === "done") {
    const v = (rv.final?.deliverable ?? {}) as { verdict?: string; reasons?: string[] };
    if (v.verdict === "pass") return closeDone(eng, tx, t, run, run.submissions[run.submissions.length - 1], [], `peer:${tx.s.runs.get(rv.final!.run_id)?.agent}`);
    return attemptFailed(eng, tx, t, run, v.verdict === "reject" ? "reject" : "rework", v.reasons ?? ["peer review did not pass"], "peer");
  }
  if (rv.status === "failed" || rv.status === "cancelled") {
    eng.openInbox(tx, { kind: "approval", goal_id: t.goal_id, task_id: t.id, run_id: run.id, ask: `No peer could review "${t.title}": approve or send back`, priority: t.priority }, { task: t, run });
  }
}

function findStanding(eng: Engine, s: LedgerState, t: Task, now: Date) {
  if (!t.play_id || !t.step_id) return undefined;
  const day = now.toISOString().slice(0, 10);
  for (const st of s.standing.values()) {
    if (st.withdrawn || st.play !== t.play_id || st.step !== t.step_id) continue;
    const goalOwner = eng.ws.goals.get(t.goal_id)?.front.owner;
    if (st.principal !== goalOwner) continue;
    if (st.limits.until && now > new Date(st.limits.until)) continue;
    if (st.limits.total !== undefined && st.used.length >= st.limits.total) continue;
    if (st.limits.per_day !== undefined && (st.used_by_day[day] ?? 0) >= st.limits.per_day) continue;
    return st;
  }
  return undefined;
}

/** Rework goes back to the same agent; repeated failure moves the task to the next agent; no agent left escalates. */
function attemptFailed(eng: Engine, tx: Tx, t: Task, run: Run, verdict: "rework" | "reject", reasons: string[], reviewer: string) {
  const p = eng.policy();
  eng.emit(tx, "review.recorded", { reviewer, verdict, reasons }, { task: t, run });
  if (t.eval) {
    eng.emit(tx, "run.closed", { outcome: "rejected" }, { task: t, run });
    eng.emit(tx, "task.status", { status: "failed", reason: reasons.join("; "), final: { deliverable: run.submissions.at(-1)?.deliverable, evidence: [], run_id: run.id } }, { task: t });
    return;
  }
  if (verdict === "rework" && t.rework_rounds < p.reworkRounds) {
    eng.emit(tx, "run.closed", { outcome: "rework" }, { task: t, run });
    eng.emit(tx, "task.status", { status: "rework", reason: reasons.join("; ") }, { task: t });
    return;
  }
  const note = handoffNote(tx.s, t, run, verdict === "reject" ? "was rejected" : `did not pass after ${t.rework_rounds} rework rounds`);
  eng.emit(tx, "run.closed", { outcome: "rejected", handoff_note: note }, { task: t, run });
  const ctx = eng.wakeContext(tx.s, t, run);
  tx.effects.push(() => eng.binding(run.agent).moved(ctx, reasons.join("; ")));
  if (t.agents_tried.length >= p.agentsBeforeEscalate) return failTask(eng, tx, t, reasons.join("; "));
  eng.emit(tx, "task.status", { status: "ready", reason: "reassign" }, { task: t });
}

function failTask(eng: Engine, tx: Tx, t: Task, why: string) {
  eng.emit(tx, "task.status", { status: "failed", reason: why }, { task: t });
  if (!t.review_of)
    eng.openInbox(tx, { kind: "failure", goal_id: t.goal_id, task_id: t.id, ask: `"${t.title}" failed with ${t.agents_tried.join(", ") || "no agent"}: ${why}. Rewrite, reassign or cancel.`, priority: t.priority + 2 }, { task: t });
}

function closeDone(eng: Engine, tx: Tx, t: Task, run: Run, sub: Submission, checks: CheckResult[], reviewer = "check") {
  eng.emit(tx, "review.recorded", { reviewer, verdict: "pass", reasons: [], checks }, { task: t, run });
  eng.emit(tx, "run.closed", { outcome: "accepted" }, { task: t, run });
  const draft = run.phase === "act" ? findDraft(tx.s, t) : undefined;
  const deliverable = sub.deliverable ?? draft;
  if (t.output.kind === "record" && deliverable && typeof deliverable === "object" && !t.eval) writeRecord(eng, tx, t, deliverable as Record<string, unknown>);
  eng.emit(tx, "task.status", { status: "done", final: { deliverable, pointer: sub.pointer, evidence: sub.evidence, run_id: run.id } }, { task: t, run });
  // A random sample of auto-passed work is re-checked by the owner, so a weak rule is caught.
  if (!t.eval && !t.review_of && t.verify_mode === "auto" && !t.plan_approval && unitHash(t.id) < eng.policy().recheckRate)
    eng.openInbox(tx, { kind: "recheck", goal_id: t.goal_id, task_id: t.id, ask: `Spot check an auto-passed result: ${t.title}`, priority: -1, data: { deliverable, evidence: sub.evidence } }, { task: t });
}

function findDraft(s: LedgerState, t: Task): unknown {
  for (const rid of [...t.runs].reverse()) {
    const r = s.runs.get(rid)!;
    const d = r.submissions.find((x) => x.phase === "draft");
    if (d) return d.deliverable;
  }
  return undefined;
}

/** Records are written only here: validated deliverables become versioned markdown files in records/<type>/. */
function writeRecord(eng: Engine, tx: Tx, t: Task, d: Record<string, unknown>) {
  if (t.output.kind !== "record") return;
  const type = t.output.type;
  const id = String(d[t.output.id_field ?? "id"] ?? t.id);
  const cur = tx.s.records.get(`${type}/${id}`);
  const version = (cur?.version ?? 0) + 1;
  const rel = join("records", type, `${id}.md`);
  const { notes, ...fields } = d as { notes?: string };
  const front = { ...fields, id, type, version, task: t.id, play: t.play_id, play_version: t.play_version };
  eng.emit(tx, "record.written", { type, id, version, path: rel }, { task: t });
  tx.effects.push(async () => {
    const abs = join(eng.ws.root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, stringifyFrontMatter(front, notes ?? ""));
    await eng.git.commit([rel], `record ${type}/${id} v${version} from ${t.id}`);
  });
}

// ------------------------------------------------------------------ draft, approve, then go

function scheduleGoAhead(eng: Engine, tx: Tx, t: Task, run: Run) {
  const play = t.play_id ? eng.ws.plays.get(t.play_id) : undefined;
  const key = String(render(t.approval?.idempotency_key ?? "{{task.id}}", { task: t, inputs: t.inputs, run }));
  const lease = eng.policy().lease;
  let from = tx.now;
  let to = new Date(tx.now.getTime() + lease);
  let pacingKey: string | undefined;
  let day: string | undefined;
  const pacing = play?.front.pacing;
  if (t.approval?.paced && pacing) {
    const k = String(render(pacing.key, { inputs: t.inputs, task: t }));
    pacingKey = pacing.scope === "workspace" ? k : `${play!.id}:${k}`;
    const tz = String(render(pacing.tz, { inputs: t.inputs, task: t }) || "UTC");
    const rawCap = pacing.daily_cap === undefined ? undefined : Number(render(pacing.daily_cap, { inputs: t.inputs, task: t }));
    const cap = rawCap !== undefined && Number.isFinite(rawCap) && rawCap > 0 ? rawCap : undefined;
    const slot = nextSlot({ ...pacing, daily_cap: cap }, tz, tx.now, (d) => tx.s.pacing.get(pacingKey!)?.get(d) ?? 0);
    if (!slot) {
      eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `No pacing slot in the next 120 days for "${t.title}"`, priority: t.priority }, { task: t });
      return;
    }
    from = slot.from;
    to = slot.to;
    day = slot.day;
  }
  eng.emit(tx, "goahead.scheduled", { token: newToken(), key, valid_from: from.toISOString(), valid_to: to.toISOString(), pacing_key: pacingKey, day }, { task: t, run });
}

async function issueGoAhead(eng: Engine, tx: Tx, t: Task, run: Run) {
  const ga = run.goahead!;
  const rehearsal = eng.ws.config.mode === "rehearsal";
  // Rehearsal: held once, after its guards passed; it stays held (no slot churn) until the workspace goes live.
  if (rehearsal && ga.held_at) return;
  if (tx.now > new Date(ga.valid_to)) {
    // slot passed (VALOR was down): take a new one
    eng.emit(tx, "goahead.expired", { key: ga.key }, { task: t, run });
    run.goahead = undefined;
    return scheduleGoAhead(eng, tx, t, run);
  }
  const play = t.play_id ? eng.ws.plays.get(t.play_id) : undefined;
  const goal = eng.ws.goals.get(t.goal_id);
  const guards = applicableGuards(eng.ws, t.play_id, goal?.front.labels ?? [], play?.front.guards ?? []);
  const today = tx.now.toISOString().slice(0, 10);
  const issuedToday = tx.s.events.filter((e) => e.kind === "goahead.issued" && e.at.startsWith(today) && tx.s.tasks.get(e.task_id!)?.play_id === t.play_id).length;
  const res = await runGuards(guards, {
    action: t.approval?.action ?? "",
    idempotency_key: ga.key,
    task: { id: t.id, goal_id: t.goal_id, play_id: t.play_id, inputs: t.inputs },
    goal_labels: goal?.front.labels ?? [],
    deliverable: findDraft(tx.s, t),
    list: (n) => tx.s.lists.get(n) ?? new Set(),
    issued_today: issuedToday,
  });
  if (!res.ok && res.on_trip === "hold") {
    // a condition that will pass on its own (a mailbox warming up): wait without alerting each tick
    if (run.goahead?.waiting_on !== res.guard) eng.emit(tx, "goahead.waiting", { guard: res.guard, reason: res.reason }, { task: t, run });
    return;
  }
  if (!res.ok) {
    eng.emit(tx, "goahead.blocked", { guard: res.guard, reason: res.reason, on_trip: res.on_trip }, { task: t, run });
    eng.openInbox(tx, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `Guard ${res.guard} ${res.on_trip === "alert" ? "flagged" : "blocked"} "${t.title}": ${res.reason}`, priority: t.priority + 2 }, { task: t, run });
    if (res.on_trip !== "alert") {
      eng.emit(tx, "task.status", { status: "blocked", reason: `guard ${res.guard}` }, { task: t, run });
      return;
    }
  }
  if (rehearsal) {
    eng.emit(tx, "goahead.held", { key: ga.key, action: t.approval?.action, reason: "workspace is in rehearsal mode" }, { task: t, run });
    return;
  }
  const leaseMs = tx.s.timing.get(run.agent)?.lease_ms ?? t.expected_ms ?? eng.policy().lease;
  eng.emit(tx, "goahead.issued", { key: ga.key, action: t.approval?.action }, { task: t, run });
  eng.emit(tx, "run.phase", { phase: "act", lease_until: new Date(tx.now.getTime() + leaseMs).toISOString() }, { task: t, run });
  eng.emit(tx, "task.status", { status: "claimed", reason: "go-ahead issued" }, { task: t, run });
  const plan = t.approval?.act;
  if (plan) {
    // VALOR carries out the approved action itself, with the company's credential from its vault. The agent drafted;
    // it never holds the mailbox (or calendar, or account). The act-phase checks then verify it like any submission.
    const rc = { inputs: t.inputs, task: t, draft: findDraft(tx.s, t) };
    const resource = String(render(plan.resource, rc));
    const params = render(plan.params, rc) as Record<string, unknown>;
    tx.effects.push(async () => {
      try {
        const r = await eng.act(null, t.id, resource, plan.action, params, { key: ga.key });
        await eng.submitAsValor(t.id, { summary: `VALOR performed ${resource}.${plan.action} after the owner's approval.`, evidence: r.evidence, pointer: r.pointer, cost_usd: 0 });
      } catch (err: any) {
        await eng.tx((tx2) => {
          const task = tx2.s.tasks.get(t.id)!;
          eng.emit(tx2, "resource.failed", { resource, action: plan.action, key: ga.key, error: String(err?.message ?? err) }, { task });
          eng.openInbox(tx2, { kind: "alert", goal_id: t.goal_id, task_id: t.id, ask: `VALOR could not ${plan.action} through ${resource} for "${t.title}": ${err?.message ?? err}`, priority: t.priority + 2 }, { task });
        });
      }
    });
    return;
  }
  const ctx = eng.wakeContext(tx.s, t, tx.s.runs.get(run.id)!);
  const payload = { token: ga.token, key: ga.key, valid_to: ga.valid_to, action: t.approval?.action ?? "" };
  tx.effects.push(() => eng.binding(run.agent).goAhead(ctx, payload));
}

// ------------------------------------------------------------------ the owner's verdicts

function itemsFor(s: LedgerState, def: CorrectionDef): InboxItem[] {
  if (def.about.kind !== "inbox") return [];
  const one = s.inbox.get(def.about.id);
  if (one) return [one];
  return [...s.inbox.values()].filter((i) => i.batch_key === def.about.id && !i.closed_at && !def.except.includes(i.id) && !def.except.includes(i.task_id ?? ""));
}

async function applyCorrection(eng: Engine, tx: Tx, def: CorrectionDef, principal: string) {
  const s = tx.s;
  const c = def.id;
  if (def.verdict === "note" || def.reach === "rule") {
    eng.emit(tx, "feedback.recorded", { about: def.about, text: def.text, tags: def.reason_tags, before: def.before, after: def.after, author: principal, correction_id: c }, {});
    if (def.reach !== "rule") return;
  }
  if (def.verdict === "withdraw" || (def.reach === "standing" && def.verdict === "approve")) return; // handled by the reducer
  if (def.about.kind === "playrun") {
    if (def.verdict === "cancel" || def.verdict === "reject") return cancelPlayRun(eng, tx, def.about.id, `cancelled by ${principal}`);
    return;
  }
  const targets: { task?: Task; item?: InboxItem }[] = [];
  if (def.about.kind === "inbox") for (const item of itemsFor(s, def)) targets.push({ item, task: item.task_id ? s.tasks.get(item.task_id) : undefined });
  else if (def.about.kind === "task") {
    const task = s.tasks.get(def.about.id);
    const item = [...s.inbox.values()].find((i) => !i.closed_at && i.task_id === def.about.id && ["approval", "plan", "question", "proposal", "failure"].includes(i.kind));
    targets.push({ task, item });
  } else if (def.about.kind === "run") {
    const run = s.runs.get(def.about.id);
    targets.push({ task: run ? s.tasks.get(run.task_id) : undefined });
  }
  for (const { task, item } of targets) {
    const ids = { task, actor: `owner:${principal}` };
    if (item && !task && item.play_run_id && item.step_id) {
      // approval step inside a play run
      const ok = def.verdict === "approve";
      eng.emit(tx, "playrun.step", { step: item.step_id, patch: { status: ok ? "done" : "failed", output: { verdict: def.verdict, text: def.text }, error: ok ? undefined : def.text ?? def.verdict } }, { playRunId: item.play_run_id, actor: ids.actor });
      eng.closeInbox(tx, item.id, def.verdict, ids, c);
      continue;
    }
    if (item && !task) {
      if (item.kind === "proposal" && def.verdict === "approve" && item.data?.eval_case) writeEvalCase(eng, tx, item.data.eval_case as any);
      eng.closeInbox(tx, item.id, def.verdict, ids, c);
      continue;
    }
    if (!task) continue;
    const run = task.current_run ? s.runs.get(task.current_run) : undefined;
    if (item?.kind === "earning") {
      eng.emit(tx, "earning.confirmed", { confirmed: def.verdict === "approve", correction_id: c }, ids);
      eng.closeInbox(tx, item.id, def.verdict, ids, c);
      continue;
    }
    if (item?.kind === "recheck") {
      if (def.verdict !== "approve") {
        eng.emit(tx, "review.recorded", { reviewer: `owner:${principal}`, verdict: "recheck_failed", reasons: [def.text ?? "spot check failed"], recheck: true }, ids);
        eng.emit(tx, "learn.signal", { kind: "missed_by_checks", task_type: task.task_type, text: def.text, correction_id: c }, ids);
      }
      eng.closeInbox(tx, item.id, def.verdict, ids, c);
      continue;
    }
    switch (def.verdict) {
      case "approve":
        if (task.status === "draft") eng.emit(tx, "task.status", { status: "ready", reason: "proposal approved" }, ids);
        else if (task.status === "awaiting_approval" && run) eng.emit(tx, "approval.granted", { correction_id: c, principal }, { ...ids, run });
        else if (task.status === "in_review" && run) closeDone(eng, tx, task, run, run.submissions[run.submissions.length - 1], [], `owner:${principal}`);
        else if (task.status === "blocked" && run) {
          eng.emit(tx, "task.status", { status: "claimed", reason: "approved" }, { ...ids, run });
          const ctx = eng.wakeContext(s, task, run);
          tx.effects.push(() => eng.binding(run.agent).answer(ctx, item!, def.text ?? "Approved."));
        }
        break;
      case "rework":
      case "reject":
        if (run && ["awaiting_approval", "in_review", "submitted"].includes(task.status)) {
          if (def.before !== undefined || def.after !== undefined) eng.emit(tx, "feedback.recorded", { before: def.before, after: def.after, tags: def.reason_tags, correction_id: c }, ids);
          attemptFailed(eng, tx, task, run, def.verdict, [def.text ?? def.reason_tags.join(", ") ?? def.verdict], `owner:${principal}`);
        } else if (task.status === "draft") eng.emit(tx, "task.status", { status: "cancelled", reason: "proposal declined" }, ids);
        break;
      case "answer":
        if (task.status === "blocked" && run) {
          const leaseMs = s.timing.get(run.agent)?.lease_ms ?? task.expected_ms ?? eng.policy().lease;
          eng.emit(tx, "run.heartbeat", { note: "owner answered", lease_until: new Date(tx.now.getTime() + leaseMs).toISOString() }, { ...ids, run });
          eng.emit(tx, "task.status", { status: "claimed", reason: "answered" }, { ...ids, run });
          const ctx = eng.wakeContext(s, task, run);
          tx.effects.push(() => eng.binding(run.agent).answer(ctx, item!, def.text ?? ""));
        } else if (task.status === "failed") {
          // "rewrite" or "reassign": the answer reopens the task for a fresh agent
          eng.emit(tx, "task.status", { status: "ready", reason: def.text ?? "reopened by owner" }, ids);
        }
        break;
      case "cancel":
        if (run) {
          eng.emit(tx, "run.closed", { outcome: "superseded" }, { ...ids, run });
          const ctx = eng.wakeContext(s, task, run);
          tx.effects.push(() => eng.binding(run.agent).moved(ctx, "cancelled by owner"));
        }
        eng.emit(tx, "task.status", { status: "cancelled", reason: def.text ?? "cancelled" }, ids);
        break;
    }
    if (item && !item.closed_at) eng.closeInbox(tx, item.id, def.verdict, ids, c);
  }
}

function writeEvalCase(eng: Engine, tx: Tx, ec: { play: string; id: string; front: Record<string, unknown>; body?: string }) {
  const play = eng.ws.plays.get(ec.play);
  if (!play) return;
  const rel = join("plays", ec.play, "evals", `${ec.id}.md`);
  eng.emit(tx, "eval.case_added", { play: ec.play, id: ec.id, path: rel }, {});
  tx.effects.push(async () => {
    const abs = join(eng.ws.root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, stringifyFrontMatter(ec.front, ec.body ?? ""));
  });
}

// ------------------------------------------------------------------ outcomes and inbox defaults

async function processOutcomes(eng: Engine, tx: Tx) {
  for (const o of tx.s.outcomes.values()) {
    if (o.status !== "pending" || tx.now < new Date(o.next_at)) continue;
    let rows: Record<string, unknown>[] = [];
    try {
      rows = await queryInTx(eng, tx, null, OWNER_INITIATOR, o.goal_id, o.source, o.query, o.params);
    } catch (err: any) {
      eng.emit(tx, "outcome.error", { outcome_id: o.id, error: err.message }, { goalId: o.goal_id, playRunId: o.play_run_id });
    }
    if (rows.length) eng.emit(tx, "outcome.observed", { outcome_id: o.id, result: { kind: o.kind, observed: rows[0] }, final: true }, { goalId: o.goal_id, playRunId: o.play_run_id });
    else if (tx.now >= new Date(o.window_end)) eng.emit(tx, "outcome.observed", { outcome_id: o.id, result: { kind: "none_in_window" }, final: true }, { goalId: o.goal_id, playRunId: o.play_run_id });
    else eng.emit(tx, "outcome.observed", { outcome_id: o.id, result: null, final: false, next_at: new Date(tx.now.getTime() + o.every_ms).toISOString() }, { goalId: o.goal_id, playRunId: o.play_run_id });
  }
}

export function scheduleOutcome(eng: Engine, tx: Tx, prId: string) {
  const pr = tx.s.playRuns.get(prId)!;
  const play = eng.ws.plays.get(pr.play_id);
  const od = play?.front.outcome;
  if (!od) return;
  const ctx = { inputs: pr.inputs, steps: Object.fromEntries(Object.entries(pr.steps).map(([k, v]) => [k, { output: v.output }])), run: { id: pr.id } };
  const every = ms(od.every);
  eng.emit(tx, "outcome.scheduled", {
    outcome: {
      id: newId("O", tx.now.getTime()),
      goal_id: pr.goal_id,
      play_run_id: pr.id,
      kind: od.kind,
      source: od.source,
      query: od.query,
      params: render(od.params, ctx),
      next_at: new Date(tx.now.getTime() + every).toISOString(),
      every_ms: every,
      window_end: new Date(tx.now.getTime() + ms(od.window)).toISOString(),
      status: "pending",
    },
  }, { playRunId: pr.id });
}

function inboxDefaults(eng: Engine, tx: Tx) {
  for (const it of tx.s.inbox.values()) {
    if (it.closed_at || !it.due || !it.default_action || tx.now < new Date(it.due)) continue;
    const task = it.task_id ? tx.s.tasks.get(it.task_id) : undefined;
    eng.closeInbox(tx, it.id, `default:${it.default_action}`, { task });
    if (task && ["cancel", "decline"].includes(it.default_action) && !["done", "failed", "cancelled"].includes(task.status))
      eng.emit(tx, "task.status", { status: "cancelled", reason: `inbox default: ${it.default_action}` }, { task });
  }
}
