import type { Connector } from "../engine/sources.js";
import type { Actuator } from "../engine/actuators.js";
import type { SecretStore } from "./secrets.js";
import type { Fetch } from "./google.js";

/**
 * Smartlead (warmup and deliverability) as a reference adapter. Any warmup provider fits the same two shapes:
 * a read-only `health` source (one row per mailbox) and a `warmup` resource VALOR acts on.
 * The API key is a secret in VALOR's vault (sent as X-API-Key). Base URL: https://server.smartlead.ai/api/v1.
 * Smartlead's account listing also returns each mailbox's SMTP/IMAP password: this adapter drops those fields,
 * so they never reach the ledger, an agent or a play.
 */
const BASE = "https://server.smartlead.ai/api/v1";

async function key(secrets: SecretStore, ref: string | undefined) {
  if (!ref) throw new Error("smartlead needs credentials: secret://<name> holding the API key");
  return (await secrets.get(ref)).trim();
}

async function accounts(f: Fetch, base: string, apiKey: string): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; offset < 10000; offset += 100) {
    const res = await f(`${base}/email-accounts/?offset=${offset}&limit=100`, { headers: { "X-API-Key": apiKey, accept: "application/json" } });
    if (!res.ok) throw new Error(`smartlead: listing email accounts failed (HTTP ${res.status})`);
    const page = (await res.json()) as any;
    const rows = Array.isArray(page) ? page : (page.data ?? page.email_accounts ?? []);
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

const pct = (v: unknown) => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace("%", ""));
  return Number.isFinite(n) ? n : null;
};

/** One health row per mailbox, the shape the playbook's mailbox-health play reads. Secrets dropped. */
export function smartleadRow(a: any): Record<string, unknown> {
  const w = a.warmup_details ?? {};
  const sent = Number(w.total_sent_count ?? 0);
  const spam = Number(w.total_spam_count ?? 0);
  return {
    mailbox: String(a.from_email ?? "").toLowerCase(),
    provider_account_id: a.id,
    score: pct(w.warmup_reputation),
    warmup: String(w.status ?? "INACTIVE").toLowerCase(), // active | inactive | paused
    warmup_sent: sent,
    warmup_spam: spam,
    spam_rate: sent ? spam / sent : null,
    blocked: Boolean(w.is_warmup_blocked ?? w.blocked_reason),
    blocked_reason: w.blocked_reason ?? null,
    connected: a.is_smtp_success !== false && a.is_imap_success !== false,
    daily_limit: a.message_per_day ?? null,
  };
}

/** connector: { type: smartlead, base_url? }, credentials: secret://smartlead-api-key; query health(mailbox?) */
export function smartleadConnector(f: Fetch = fetch): Connector {
  return {
    async query(source, query, params, { secrets }) {
      if (query !== "health") throw new Error(`smartlead source ${source.id} has no query ${query} (it has: health)`);
      const base = String((source.connector as any).base_url ?? BASE);
      const rows = (await accounts(f, base, await key(secrets, source.credentials))).map(smartleadRow);
      const want = params.mailbox ? String(params.mailbox).toLowerCase() : "";
      return want ? rows.filter((r) => r.mailbox === want) : rows;
    },
  };
}

/**
 * actuator: { type: smartlead, base_url? }, credentials: secret://smartlead-api-key
 * Action `start_warmup`: { mailbox, per_day? (20), rampup? (5), reply_rate? (30) }. Never turns warmup off:
 * warming keeps running while a mailbox sends, which is how reputation holds.
 */
export function smartleadActuator(f: Fetch = fetch): Actuator {
  return {
    async act(resource, action, params, { secrets }) {
      if (action !== "start_warmup") throw new Error(`smartlead resource ${resource.id} has no action ${action}`);
      const base = String((resource.actuator as any).base_url ?? BASE);
      const apiKey = await key(secrets, resource.credentials);
      const mailbox = String(params.mailbox ?? "").toLowerCase();
      const acct = (await accounts(f, base, apiKey)).find((a) => String(a.from_email ?? "").toLowerCase() === mailbox);
      if (!acct) throw new Error(`${mailbox} is not connected in Smartlead yet: add it there first`);
      const res = await f(`${base}/email-accounts/${acct.id}/warmup`, {
        method: "POST",
        headers: { "X-API-Key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({ warmup_enabled: true, total_warmup_per_day: Number(params.per_day ?? 20), daily_rampup: Number(params.rampup ?? 5), reply_rate_percentage: Number(params.reply_rate ?? 30), is_rampup_enabled: true }),
      });
      if (!res.ok) throw new Error(`smartlead: starting warmup for ${mailbox} failed (HTTP ${res.status})`);
      return { evidence: [{ kind: "warmup", value: `${mailbox} warmup enabled (account ${acct.id})` }], pointer: { system: resource.id, id: String(acct.id) } };
    },
  };
}
