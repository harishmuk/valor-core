import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import type { CheckDef } from "../workspace/schema.js";
import { playFile, type Play } from "../workspace/load.js";
import type { Evidence, Submission, Task } from "../ledger/state.js";

export interface CheckResult {
  id: string;
  pass: boolean | "deferred";
  reasons: string[];
}

export interface CheckEnv {
  play?: Play;
  /** rows read back from the owning system for a pointer output */
  readBack?: Record<string, unknown>[];
  /** optional model port for rubric checks; returns fixed fields only */
  /** after acting: the draft the owner approved, so a check can compare what was done with what was approved */
  draft?: unknown;
  /** "act": checking what an agent reports after acting; the record schema was already checked on the approved draft */
  phase?: "act";
  rubric?: (question: string, deliverable: unknown, task: Task) => Promise<{ pass: boolean; reasons: string[] }>;
}

const ajv = new Ajv({ allErrors: true, strict: false });
(addFormats as any).default ? (addFormats as any).default(ajv) : (addFormats as any)(ajv);

export function validateSchema(schemaPath: string, data: unknown): string[] {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const validate = ajv.compile(schema);
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message}`);
}

const sourceKinds = (ev: Evidence[], kinds?: string[]) => ev.filter((e) => (kinds ? kinds.includes(e.kind) : e.kind !== "text"));

/** Runs a task's done checks against one submission. Every check returns reasons, which feed rework and scorecards. */
export async function runChecks(task: Task, sub: Submission, env: CheckEnv): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  // Baseline rule: a submission needs at least one piece of evidence that does not depend on the agent's word.
  if (!task.eval && !task.review_of && sourceKinds(sub.evidence).length === 0)
    out.push({ id: "evidence-required", pass: false, reasons: ["no checkable evidence: a text claim alone cannot pass"] });
  for (const c of task.checks) out.push(await runCheck(c, task, sub, env));
  if (env.phase !== "act" && task.output.kind === "record" && task.output.schema && env.play && !task.checks.some((c) => c.kind === "schema")) {
    out.push(await runCheck({ id: "output-schema", kind: "schema" }, task, sub, env));
  }
  return out;
}

async function runCheck(c: CheckDef, task: Task, sub: Submission, env: CheckEnv): Promise<CheckResult> {
  const deliverable = sub.deliverable;
  switch (c.kind) {
    case "schema": {
      if (task.output.kind !== "record" || !task.output.schema || !env.play)
        return deliverable && typeof deliverable === "object" ? { id: c.id, pass: true, reasons: [] } : { id: c.id, pass: false, reasons: ["deliverable must be an object"] };
      const path = playFile(env.play, task.output.schema);
      if (!existsSync(path)) return { id: c.id, pass: false, reasons: [`schema file missing: ${task.output.schema}`] };
      const errs = validateSchema(path, deliverable);
      return { id: c.id, pass: errs.length === 0, reasons: errs };
    }
    case "evidence": {
      const ok = sourceKinds(sub.evidence, c.kinds).length > 0;
      return { id: c.id, pass: ok, reasons: ok ? [] : [`needs evidence of kind ${c.kinds?.join(" or ") ?? "other than text"}`] };
    }
    case "read_back": {
      const ok = (env.readBack?.length ?? 0) > 0;
      return { id: c.id, pass: ok, reasons: ok ? [] : ["the pointer could not be read back from the owning system"] };
    }
    case "code": {
      if (!c.run || !env.play) return { id: c.id, pass: false, reasons: ["code check has no module"] };
      const mod = await import(pathToFileURL(playFile(env.play, c.run)).href);
      try {
        const r = await mod.default(deliverable, { inputs: task.inputs, evidence: sub.evidence, read_back: env.readBack, draft: env.draft, task: { id: task.id, goal_id: task.goal_id, play_id: task.play_id, step_id: task.step_id } });
        if (typeof r === "boolean") return { id: c.id, pass: r, reasons: r ? [] : [`${c.id} failed`] };
        return { id: c.id, pass: Boolean(r?.pass), reasons: r?.reasons ?? [] };
      } catch (err: any) {
        return { id: c.id, pass: false, reasons: [`check threw: ${err.message}`] };
      }
    }
    case "rubric": {
      if (!env.rubric) return { id: c.id, pass: "deferred", reasons: ["no model configured: judged by a peer agent instead"] };
      const r = await env.rubric(c.rubric ?? task.done_when, deliverable, task);
      return { id: c.id, pass: r.pass, reasons: r.reasons };
    }
  }
}

export const allPass = (rs: CheckResult[]) => rs.every((r) => r.pass === true || r.pass === "deferred");
export const anyDeferred = (rs: CheckResult[]) => rs.some((r) => r.pass === "deferred");
export const failReasons = (rs: CheckResult[]) => rs.filter((r) => r.pass === false).flatMap((r) => r.reasons.map((x) => `${r.id}: ${x}`));
