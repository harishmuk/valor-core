import Anthropic from '@anthropic-ai/sdk';
import { ActorClient, Brief } from '../runtime/actors.js';
import { secret } from '../util/vault.js';

/**
 * Claude Managed Agents as a VALOR actor. Anthropic hosts the agent loop and
 * its sandbox; VALOR drives the work. For each attempt VALOR starts a session
 * with the brief as the first message. The agent hands in by calling one
 * custom tool, submit_result; the adapter turns that call into the agent's
 * submission, and VALOR's verifier checks it like any other.
 *
 * A chase is a message into the same session. Giving up is VALOR's call: the
 * loop ends the attempt and the adapter interrupts the session.
 */
export interface ManagedEvent {
  id: string;
  type: string;
  name?: string; // agent.custom_tool_use
  input?: Record<string, unknown>;
  content?: { type: string; text?: string }[]; // agent.message
  stop_reason?: { type: string } | null; // session.status_idle
}

export interface ManagedApi {
  ensureAgent(cfg: ManagedConfig, actorId: string): Promise<string>;
  ensureEnvironment(cfg: ManagedConfig): Promise<string>;
  createSession(p: { agent: string; environment: string; title: string; text: string; metadata: Record<string, string> }): Promise<string>;
  events(session: string): Promise<ManagedEvent[]>;
  sendMessage(session: string, text: string): Promise<void>;
  sendToolResult(session: string, toolUseId: string, text: string, isError?: boolean): Promise<void>;
  interrupt(session: string): Promise<void>;
}

export interface ManagedConfig {
  model: string;
  agent_id?: string;
  environment_id?: string;
  toolset: boolean;
  networking?: 'unrestricted' | { allowed_hosts: string[]; allow_package_managers: boolean; allow_mcp_servers: boolean };
}

export const SUBMIT_TOOL = {
  type: 'custom' as const,
  name: 'submit_result',
  description:
    'Hand in your result for this task, once, when you are done. Put each output field named in the brief as a key of `output`. VALOR checks the result against the real sources; do not call this before the work is done.',
  input_schema: {
    type: 'object' as const,
    properties: {
      output: { type: 'object', description: 'The result: one key per output field the brief names.' },
      notes: { type: 'string', description: 'Anything a person should know about how you did it.' },
    },
    required: ['output'],
  },
};

export const SYSTEM_PROMPT = `You do work for VALOR, which assigns you one task per session.
- Do the task in the brief, using the material in the brief and your own tools.
- When you are done, call submit_result once with the output fields the brief names. Do not claim the work is done in a message instead.
- "Done when" lists the checks VALOR will run against the real sources. Aim at them; VALOR does not take your word for it.
- Never send messages, pay, publish or delete anything unless the brief has a go-ahead naming that exact action.
- If you cannot finish, call submit_result anyway with what you have and say why in notes.`;

/** The brief as the agent's first message. */
export function briefText(b: Brief): string {
  const parts = [
    `# ${b.title}`,
    b.instructions && `## Instructions\n${b.instructions}`,
    `## Input\n${JSON.stringify(b.input, null, 2)}`,
    b.item !== undefined && `## Item\n${JSON.stringify(b.item, null, 2)}`,
    b.output && `## Output\nType: ${b.output.type}. Fields: ${(b.output.fields ?? []).join(', ')}`,
    b.doneWhen.length && `## Done when (VALOR checks these)\n${b.doneWhen.map((c) => `- ${JSON.stringify(c)}`).join('\n')}`,
    b.handoff && `## Earlier attempts\n${b.handoff}`,
    b.goAhead && `## Go-ahead\nA person approved exactly this action: ${JSON.stringify(b.goAhead.action)}`,
    [...b.context.workspace, b.context.goal, b.context.person].filter(Boolean).length && `## Context\n${[...b.context.workspace, b.context.goal, b.context.person].filter(Boolean).join('\n\n')}`,
    b.material && Object.keys(b.material).length && `## Material (read by VALOR from the workspace's sources)\n${Object.entries(b.material).map(([k, v]) => `### ${k}\n${JSON.stringify(v, null, 1)}`).join('\n\n')}`,
  ];
  return parts.filter(Boolean).join('\n\n');
}

/** The real API, through the Anthropic SDK. */
export class AnthropicManagedApi implements ManagedApi {
  private readonly client: Anthropic;
  private agents = new Map<string, string>();
  private readonly envs = new Map<string, string>();

  constructor(apiKey = secret('ANTHROPIC_API_KEY')) {
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not in the vault');
    this.client = new Anthropic({ apiKey, baseURL: secret('ANTHROPIC_API_BASE') ?? 'https://api.anthropic.com' });
  }

  async ensureAgent(cfg: ManagedConfig, actorId: string): Promise<string> {
    if (cfg.agent_id) return cfg.agent_id;
    const key = `${actorId}:${cfg.model}:${cfg.toolset}`;
    if (!this.agents.has(key)) {
      const tools: unknown[] = [SUBMIT_TOOL];
      if (cfg.toolset) tools.unshift({ type: 'agent_toolset_20260401' });
      const a = await this.client.beta.agents.create({ name: `valor ${actorId}`, model: cfg.model, system: SYSTEM_PROMPT, tools } as never);
      this.agents.set(key, a.id);
    }
    return this.agents.get(key)!;
  }

  async ensureEnvironment(cfg: ManagedConfig): Promise<string> {
    if (cfg.environment_id) return cfg.environment_id;
    // One environment per network setting. Without one, the sandbox reaches nothing:
    // an agent's network access is its own setup, said in its agent file.
    const n = cfg.networking;
    const networking = n === 'unrestricted' ? { type: 'unrestricted' } : { type: 'limited', allowed_hosts: n?.allowed_hosts ?? [], allow_package_managers: n?.allow_package_managers ?? false, allow_mcp_servers: n?.allow_mcp_servers ?? false };
    const key = JSON.stringify(networking);
    if (!this.envs.has(key)) {
      const e = await this.client.beta.environments.create({ name: n === 'unrestricted' ? 'valor-open' : n ? 'valor-limited' : 'valor', config: { type: 'cloud', networking } } as never);
      this.envs.set(key, e.id);
    }
    return this.envs.get(key)!;
  }

  async createSession(p: { agent: string; environment: string; title: string; text: string; metadata: Record<string, string> }): Promise<string> {
    const s = await this.client.beta.sessions.create({
      agent: p.agent,
      environment_id: p.environment,
      title: p.title.slice(0, 200),
      metadata: p.metadata,
      initial_events: [{ type: 'user.message', content: [{ type: 'text', text: p.text }] }],
    } as never);
    return s.id;
  }

  async events(session: string): Promise<ManagedEvent[]> {
    const out: ManagedEvent[] = [];
    for await (const e of this.client.beta.sessions.events.list(session)) out.push(e as unknown as ManagedEvent);
    return out;
  }

  async sendMessage(session: string, text: string): Promise<void> {
    await this.client.beta.sessions.events.send(session, { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] } as never);
  }

  async sendToolResult(session: string, toolUseId: string, text: string, isError = false): Promise<void> {
    await this.client.beta.sessions.events.send(session, { events: [{ type: 'user.custom_tool_result', custom_tool_use_id: toolUseId, content: [{ type: 'text', text }], is_error: isError }] } as never);
  }

  async interrupt(session: string): Promise<void> {
    await this.client.beta.sessions.events.send(session, { events: [{ type: 'user.interrupt' }] } as never).catch(() => {});
  }
}

/** Attempts in flight, so a chase nudges the same session instead of starting another. */
const sessions = new Map<string, string>();

export interface ManagedOptions {
  pollMs?: number;
  /** How long the adapter watches one session before leaving the rest to VALOR's chase and give-up timers. */
  watchMs?: number;
}

export async function invokeManaged(api: ManagedApi, cfg: ManagedConfig, brief: Brief, client: ActorClient, opts: ManagedOptions = {}): Promise<void> {
  const existing = sessions.get(brief.attempt);
  if (existing) {
    await api.sendMessage(existing, 'VALOR here: no result yet. Finish the task and call submit_result, or submit what you have and say why in notes.');
    return;
  }
  const actorId = client.actor.split(':')[1];
  const [agent, environment] = await Promise.all([api.ensureAgent(cfg, actorId), api.ensureEnvironment(cfg)]);
  const session = await api.createSession({ agent, environment, title: brief.title, text: briefText(brief), metadata: { valor_task: brief.task, valor_attempt: brief.attempt } });
  sessions.set(brief.attempt, session);
  await client.note(brief, `Claude Managed Agents session ${session}`);

  const seen = new Set<string>();
  const end = Date.now() + (opts.watchMs ?? 20 * 60_000);
  let lastText = '';
  try {
    while (Date.now() < end) {
      for (const e of await api.events(session)) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        if (e.type === 'agent.message') lastText = (e.content ?? []).map((c) => c.text ?? '').join('').trim() || lastText;
        if (e.type === 'agent.custom_tool_use' && e.name === 'submit_result') {
          const input = e.input ?? {};
          await client.submit(brief, { output: input.output, notes: typeof input.notes === 'string' ? input.notes : undefined });
          await api.sendToolResult(session, e.id, 'Submitted. VALOR will check it against the real sources. You are done; do not continue.');
          return;
        }
        if (e.type === 'session.status_idle' && e.stop_reason?.type !== 'requires_action') {
          await client.note(brief, `The session ended without submit_result${lastText ? `. Its last message: ${lastText.slice(0, 400)}` : ''}`, 'need');
          return;
        }
        if (e.type === 'session.status_terminated' || e.type === 'session.error') {
          await client.note(brief, `The session stopped (${e.type})`, 'need');
          return;
        }
      }
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 3000));
    }
  } finally {
    sessions.delete(brief.attempt);
  }
}
