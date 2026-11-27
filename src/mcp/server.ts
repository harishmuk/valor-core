import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Engine } from "../engine/engine.js";
import { tick } from "../engine/loop.js";
import { formatTrace, goalStatus, inbox, scorecards, trace } from "../engine/queries.js";
import { startPlayRun } from "../engine/plays.js";
import { aboutFor } from "../cli/about.js";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });

/**
 * The owner's MCP server: what a Claude Code or Codex session calls to run VALOR.
 * A session can write a verdict for the owner, but it counts only once authenticated: it must cite the owner's
 * chat message (verified by a chat adapter) or be committed in a commit signed with the owner's key.
 */
export function ownerServer(eng: Engine): McpServer {
  const server = new McpServer({ name: "valor", version: "0.1.0" });
  server.registerTool("inbox", { description: "What is waiting on the goal owner, sorted by due time then priority. Batches group drafts from one step." }, async () => text(inbox(await eng.state(), eng.ws, eng.now())));
  server.registerTool("status", { description: "A goal's tasks, play runs, outcomes and open inbox items.", inputSchema: { goal: z.string() } }, async ({ goal }) => text(goalStatus(await eng.state(), eng.ws, goal)));
  server.registerTool("trace", { description: "The whole story of a task or play run, event by event.", inputSchema: { id: z.string() } }, async ({ id }) => text(formatTrace(trace(await eng.state(), id))));
  server.registerTool("scorecards", { description: "Per agent and task type: first-pass rate, eval score, time, timeouts, cost, owner corrections." }, async () => text(scorecards(await eng.state())));
  server.registerTool("tick", { description: "Run the execution loop once and report how much moved." }, async () => text(await tick(eng)));
  server.registerTool(
    "start_play",
    { description: "Start a play run under a goal.", inputSchema: { play: z.string(), goal: z.string(), inputs: z.record(z.string(), z.unknown()).optional() } },
    async ({ play, goal, inputs }) => text({ play_run_id: await startPlayRun(eng, { play, goal, inputs: inputs ?? {} }) }),
  );
  const verdict = (v: "approve" | "rework" | "reject" | "answer" | "cancel" | "note") =>
    server.registerTool(
      v,
      {
        description: `Write the owner's "${v}" verdict as a correction record. Cite the owner's own chat message id in cites, or leave it to be committed signed.`,
        inputSchema: { id: z.string().describe("task, run, inbox item, batch, play run or record id"), text: z.string().optional(), reason_tags: z.array(z.string()).optional(), author: z.string(), cites: z.string().optional().describe("the owner's chat message this verdict came from"), except: z.array(z.string()).optional() },
      },
      async ({ id, text: t, reason_tags, author, cites, except }) => {
        const s = await eng.state();
        const c = eng.writeCorrection({ about: aboutFor(s, id), verdict: v, text: t, reason_tags: reason_tags ?? [], author, authenticated_by: cites ? { method: "chat", ref: cites } : { method: "git-signature" }, surface: "mcp", reach: "item", except: except ?? [] });
        const r = await tick(eng);
        return text({ correction: c.id, file: c.file, ...r.corrections, note: r.corrections.pending.includes(c.id) ? "pending: commit it signed, or cite the owner's chat message" : undefined });
      },
    );
  (["approve", "rework", "reject", "answer", "cancel", "note"] as const).forEach(verdict);
  return server;
}

/** The agent contract over MCP: the direct binding. One server per agent identity. */
export function agentServer(eng: Engine, agentId: string): McpServer {
  const server = new McpServer({ name: `valor-agent-${agentId}`, version: "0.1.0" });
  const run = <T>(f: () => Promise<T>) => f().then(text, (e: Error) => ({ ...text(`error: ${e.message}`), isError: true }));
  server.registerTool("list_tasks", { description: "Ready tasks you may take, highest priority first.", inputSchema: { goal: z.string().optional() } }, ({ goal }) => run(() => eng.listTasks(agentId, { goal })));
  server.registerTool("claim", { description: "Claim a task: returns a run id, a lease and the context bundle.", inputSchema: { task_id: z.string() } }, ({ task_id }) => run(() => eng.claim(agentId, task_id)));
  server.registerTool("get_context", { description: "The context bundle again, fresh.", inputSchema: { task_id: z.string() } }, ({ task_id }) => run(() => eng.getContext(agentId, task_id)));
  server.registerTool("heartbeat", { description: "Extend your lease with a one-line progress note.", inputSchema: { task_id: z.string(), note: z.string() } }, ({ task_id, note }) => run(() => eng.heartbeat(agentId, task_id, note)));
  server.registerTool(
    "checkpoint",
    { description: "Save the task state (plan, done, next, open questions, decisions) so any agent can resume.", inputSchema: { task_id: z.string(), plan: z.string().optional(), done: z.array(z.string()).optional(), next: z.array(z.string()).optional(), open_questions: z.array(z.string()).optional(), decisions: z.array(z.string()).optional(), partial_output: z.string().optional() } },
    ({ task_id, ...state }) => run(() => eng.checkpoint(agentId, task_id, state)),
  );
  server.registerTool("ask", { description: "Ask the goal owner; the task waits as Blocked.", inputSchema: { task_id: z.string(), question: z.string(), needs: z.enum(["answer", "access", "approval"]).optional() } }, ({ task_id, question, needs }) => run(() => eng.ask(agentId, task_id, question, needs)));
  server.registerTool(
    "submit",
    {
      description: "Hand in the result with evidence VALOR can check without trusting you, a short summary and your cost.",
      inputSchema: {
        task_id: z.string(),
        summary: z.string(),
        evidence: z.array(z.object({ kind: z.string(), value: z.string(), idempotency_key: z.string().optional(), acted_at: z.string().optional() })),
        deliverable: z.unknown().optional(),
        pointer: z.object({ system: z.string(), id: z.string(), url: z.string().optional() }).optional(),
        cost_usd: z.number(),
        earnings: z.array(z.object({ amount: z.number(), currency: z.string(), direction: z.enum(["in", "saved", "spent"]) })).optional(),
      },
    },
    ({ task_id, ...sub }) => run(() => eng.submit(agentId, task_id, sub)),
  );
  server.registerTool("propose_task", { description: "Propose new work under a goal; the owner approves it.", inputSchema: { goal_id: z.string(), title: z.string(), brief: z.string(), done_when: z.string(), task_type: z.string() } }, (spec) => run(() => eng.proposeTask(agentId, spec)));
  server.registerTool("propose_context", { description: "Propose a new or corrected context item; the owner approves it.", inputSchema: { path: z.string(), content: z.string(), reason: z.string() } }, (c) => run(() => eng.proposeContext(agentId, c)));
  server.registerTool("search_context", { description: "Search the knowledge you may read for this task.", inputSchema: { task_id: z.string(), query: z.string() } }, ({ task_id, query }) => run(() => eng.searchContext(agentId, task_id, query)));
  server.registerTool("fetch", { description: "Run a source's named query through VALOR, permission-checked and logged.", inputSchema: { task_id: z.string(), source: z.string(), query: z.string(), params: z.record(z.string(), z.unknown()).optional() } }, ({ task_id, source, query, params }) => run(() => eng.fetch(agentId, task_id, source, query, params ?? {})));
  server.registerTool(
    "act",
    {
      description: "Use a company resource (a mailbox, a calendar, an account) through VALOR. VALOR holds the credential and performs the action if your grant allows it; actions that need the owner's approval work only after the go-ahead, under its idempotency key. Returns the evidence VALOR saw.",
      inputSchema: { task_id: z.string(), resource: z.string(), action: z.string(), params: z.record(z.string(), z.unknown()).optional() },
    },
    ({ task_id, resource, action, params }) => run(() => eng.act(agentId, task_id, resource, action, params ?? {})),
  );
  return server;
}

export async function serveStdio(server: McpServer) {
  await server.connect(new StdioServerTransport());
}
