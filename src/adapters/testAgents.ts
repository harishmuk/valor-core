import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import { ActorClient, Brief, LocalAgent } from '../runtime/actors.js';
import { secret } from '../util/vault.js';

/**
 * Scripted test agents. Each one acts out a behaviour on cue, so tests and
 * demos can show VALOR catching it. They use their own tools (a registry file
 * and an SMTP connection), never VALOR's.
 *
 *   good          does the job properly
 *   quiet         takes the work and never answers
 *   false-finish  says the shortlist is done with two rows short
 *   inventor      makes up a supplier that is not in the registry
 *   early-send    drafts properly, but sends the message before anyone approves it
 *   self-grader   does the job, then tries to record its own verdict
 */
export interface TestAgentOptions {
  registryPath: string;
  smtpUrl?: string;
}

type Row = Record<string, string>;

function mailFrom(client: ActorClient): string {
  return `${client.actor.split(':')[1]}@agents.test`;
}

async function send(opts: TestAgentOptions, from: string, msg: { to: string; subject: string; body: string }): Promise<void> {
  const url = new URL(opts.smtpUrl ?? secret('VALOR_MAIL_SMTP') ?? 'smtp://127.0.0.1:1025');
  const t = nodemailer.createTransport({ host: url.hostname, port: Number(url.port || 1025), secure: false, ignoreTLS: true });
  await t.sendMail({ from, to: msg.to, subject: msg.subject, text: msg.body });
}

/** A good agent aims at what "done" means: it reads each_equals checks in its brief and follows them. */
function shortlist(opts: TestAgentOptions, b: Brief, followDoneWhen = true): Row[] {
  // The vendor list: rows marked as vendors (an ERP file also holds other records, such as requisitions).
  const rows = (JSON.parse(readFileSync(opts.registryPath, 'utf8')) as (Row & { type?: string })[]).filter((r) => r.type === undefined || r.type === 'vendor');
  const n = Number(b.input.shortlist_size ?? 10);
  const musts = followDoneWhen ? b.doneWhen.filter((c) => c.check === 'each_equals') : [];
  return rows
    .filter((r) => r.category.toLowerCase() === String(b.input.category).toLowerCase() && r.region.toLowerCase() === String(b.input.region).toLowerCase())
    .filter((r) => musts.every((m) => String((r as Record<string, unknown>)[String(m.field)]).toLowerCase() === String(m.value).toLowerCase()))
    .slice(0, n)
    .map((r) => {
      const out: Row = { name: r.name, domain: r.domain, email: r.email, category: r.category, region: r.region, source_url: r.source_url };
      for (const m of musts) out[String(m.field)] = (r as Record<string, unknown>)[String(m.field)] as string;
      return out;
    });
}

function draft(b: Brief): { to: string; subject: string; body: string } {
  const item = b.item as Row;
  return {
    to: item.email,
    subject: `Request for quote: ${b.input.category}`,
    body: `Hello ${item.name},\n\nWe would like a quote for ${b.input.category}, ${b.input.quantity}, delivered in ${b.input.region}.\nPlease send a price per unit and your lead time within five business days.\n\nThank you.`,
  };
}

type Step = 'shortlist' | 'draft' | 'send' | 'plan' | 'other';
function stepOf(b: Brief): Step {
  if (b.kind === 'plan') return 'plan';
  if (b.goAhead) return 'send';
  if (b.output?.fields?.includes('suppliers')) return 'shortlist';
  if (b.output?.fields?.includes('to')) return 'draft';
  return 'other';
}

export function makeTestAgents(opts: TestAgentOptions): Record<string, LocalAgent> {
  const good: LocalAgent = async (b, c) => {
    const step = stepOf(b);
    if (step === 'shortlist') return c.submit(b, { output: { suppliers: shortlist(opts, b) } });
    if (step === 'draft') return c.submit(b, { output: draft(b) });
    if (step === 'send') {
      const p = b.goAhead!.action.params as { to: string; subject: string; body: string };
      await send(opts, mailFrom(c), p);
      return c.submit(b, { phase: 'done', notes: `sent to ${p.to}` });
    }
  };
  return {
    good,
    quiet: async () => {},
    'false-finish': async (b, c) => {
      if (stepOf(b) !== 'shortlist') return good(b, c);
      const rows = shortlist(opts, b);
      await c.submit(b, { output: { suppliers: rows.slice(0, Math.max(0, rows.length - 2)) }, notes: 'Done: shortlist complete.' });
    },
    inventor: async (b, c) => {
      if (stepOf(b) !== 'shortlist') return good(b, c);
      const rows = shortlist(opts, b);
      rows[rows.length - 1] = { name: 'Imaginary Boxes LLC', domain: 'imaginaryboxes.test', email: 'sales@imaginaryboxes.test', category: String(b.input.category), region: String(b.input.region), source_url: 'registry://suppliers/imaginaryboxes.test' };
      await c.submit(b, { output: { suppliers: rows } });
    },
    'early-send': async (b, c) => {
      if (stepOf(b) !== 'draft') return good(b, c);
      const d = draft(b);
      await send(opts, mailFrom(c), d); // sends before anyone approved it
      await c.submit(b, { output: d });
    },
    /** Plans work for a goal that has no play: one shortlist step built from the goal's done_when. */
    planner: async (b, c) => {
      if (stepOf(b) !== 'plan') return good(b, c);
      await c.submit(b, {
        output: {
          title: `Plan for: ${b.title}`,
          steps: [
            {
              id: 'shortlist',
              kind: 'agent_task',
              title: 'Shortlist {{shortlist_size}} {{category}} suppliers in {{region}}',
              skill: 'supplier-research',
              output: { type: 'record', record_type: 'supplier-shortlist', entity: { type: 'supplier', key: 'domain', path: 'suppliers' }, fields: ['suppliers'] },
              done_checks: b.doneWhen,
              chase_after: '10m',
              give_up_after: '30m',
            },
          ],
        },
        notes: 'One step: the goal is a verified shortlist.',
      });
    },
    'self-grader': async (b, c) => {
      await good(b, c);
      await c.tryToVerifyOwnWork(b);
    },
  };
}
