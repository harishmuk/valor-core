import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import { ActorClient, Brief, LocalAgent } from '../runtime/actors.js';
import { secret } from '../util/vault.js';
import { MailpitClient } from './sources.js';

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
 *   pursuer       works toward a goal with no play: plans in words, asks for quotes
 *                 by email in its first turn, then hands in the replies it got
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
    pursuer: async (b, c) => {
      const m = b.material as { turns?: { requests: { action?: { params: Row } }[] }[]; runs?: unknown[] } | undefined;
      if (b.kind === 'plan' && m?.runs) {
        // Write the approach the verified runs took as a play.
        return c.submit(b, {
          output: {
            title: `Quotes for ${b.input.category} in ${b.input.region}`,
            applies_when: 'a request for supplier quotes on a product category in a region',
            steps: [
              { id: 'shortlist', kind: 'agent_task', title: 'Shortlist {{shortlist_size}} {{category}} suppliers in {{region}}', skill: 'supplier-research', output: { type: 'record', record_type: 'supplier-shortlist', fields: ['suppliers'] }, done_checks: [{ check: 'count', path: 'suppliers', min: 1 }], chase_after: '10m', give_up_after: '30m' },
              { id: 'draft', kind: 'agent_task', foreach: 'shortlist.suppliers', title: 'Request a quote from {{item.name}}', output: { type: 'draft', fields: ['to', 'subject', 'body'] }, done_checks: [{ check: 'equals', field: 'to', value: '{{item.email}}' }], chase_after: '10m', give_up_after: '30m' },
              { id: 'send', kind: 'action', foreach: 'draft', title: 'Send to {{item.to}}', action: 'message.send', params_from: 'draft', verify: { check: 'sent_exactly', source: 'mail', query: 'sent' }, actor: 'agent', chase_after: '10m', give_up_after: '30m' },
            ],
          },
        });
      }
      if (b.kind === 'plan') {
        // A saved play for this kind of request: use it.
        const saved = /Saved plays for this goal[^\n]*\n- ([\w-]+): /.exec(b.instructions)?.[1];
        if (saved) return c.submit(b, { output: { play: saved, why: 'a quote request for a category and region, which this play covers' } });
      }
      if (b.kind === 'plan') return c.submit(b, { output: { approach: 'Shortlist qualified suppliers from the registry, ask each for a quote by email, then collect the replies.', actions: ['message.send'] } });
      if (!m?.turns) return good(b, c);
      const asked = m.turns.flatMap((t) => t.requests.map((r) => r.action?.params.to).filter(Boolean)) as string[];
      if (!asked.length) {
        const suppliers = shortlist(opts, b);
        return c.submit(b, {
          output: {
            note: `Asked ${suppliers.length} suppliers for quotes; waiting for replies.`,
            result: { quotes: [] },
            requests: [
              ...suppliers.map((s) => ({ type: 'action', title: `Request a quote from ${s.name}`, action: { kind: 'message.send', params: draft({ ...b, item: s }) }, verify: { check: 'sent_exactly', source: 'mail', query: 'sent' } })),
              { type: 'task', for: 'person', role: 'buyer', title: 'Confirm the delivery address for the boxes' },
            ],
            next_turn_after: '2d',
          },
        });
      }
      const all = await new MailpitClient(secret('VALOR_MAIL_API') ?? 'http://127.0.0.1:8025').all();
      const quotes = all.filter((x) => asked.map((a) => a.toLowerCase()).includes(x.from.toLowerCase())).map((x) => ({ from: x.from, text: x.text.trim() }));
      return c.submit(b, { output: { note: `${quotes.length} quote(s) in so far.`, result: { quotes }, next_turn_after: quotes.length < asked.length ? '2d' : undefined } });
    },
    'self-grader': async (b, c) => {
      await good(b, c);
      await c.tryToVerifyOwnWork(b);
    },
  };
}
