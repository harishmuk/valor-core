import type { AgentDef } from "../workspace/schema.js";
import type { InboxItem, Run, Task } from "../ledger/state.js";
import type { ContextPack } from "./context.js";

export interface WakeContext {
  task: Task;
  run: Run;
  agent: AgentDef;
  pack: ContextPack;
  /** review reasons when this wake is a rework round */
  reasons?: string[];
  /** reply address for email agents, carrying the run's token */
  reply_to?: string;
}

/**
 * Port: how VALOR reaches one kind of agent. The adapter is the only agent-specific part of the loop.
 * Every binding is an implementation of the same agent contract; results come back through the
 * contract calls (directly over MCP, or parsed from email replies).
 */
export interface AgentBinding {
  wake(ctx: WakeContext): Promise<void>;
  nudge(ctx: WakeContext): Promise<void>;
  answer(ctx: WakeContext, item: InboxItem, answer: string): Promise<void>;
  goAhead(ctx: WakeContext, goahead: { token: string; key: string; valid_to: string; action: string }): Promise<void>;
  /** the task moved to another agent; stop work on it */
  moved(ctx: WakeContext, reason: string): Promise<void>;
}

/** For agents that pull over MCP: the ledger is primary and wakes are only notes. */
export class PullBinding implements AgentBinding {
  readonly notes: { agent: string; task_id: string; kind: string }[] = [];
  async wake(c: WakeContext) {
    this.notes.push({ agent: c.agent.id, task_id: c.task.id, kind: "wake" });
  }
  async nudge(c: WakeContext) {
    this.notes.push({ agent: c.agent.id, task_id: c.task.id, kind: "nudge" });
  }
  async answer(c: WakeContext) {
    this.notes.push({ agent: c.agent.id, task_id: c.task.id, kind: "answer" });
  }
  async goAhead(c: WakeContext) {
    this.notes.push({ agent: c.agent.id, task_id: c.task.id, kind: "go" });
  }
  async moved(c: WakeContext) {
    this.notes.push({ agent: c.agent.id, task_id: c.task.id, kind: "moved" });
  }
}
