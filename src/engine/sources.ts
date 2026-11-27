import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SourceDef } from "../workspace/schema.js";
import type { SecretStore } from "../adapters/secrets.js";
import { gmailConnector } from "../adapters/google.js";
import { imapConnector } from "../adapters/imap.js";
import { dnsConnector } from "../adapters/dns.js";
import { smartleadConnector } from "../adapters/smartlead.js";

/**
 * Port: a connector type reads one kind of source, read-only. Agents call named queries through VALOR,
 * never raw SQL or raw API calls, so every call can be checked, logged, masked and budgeted.
 */
export interface Connector {
  query(source: SourceDef, query: string, params: Record<string, unknown>, ctx: { secrets: SecretStore; root: string }): Promise<Record<string, unknown>[]>;
}

/** Reads recorded data from a JSON file: { "<query>": [rows] }. Rows match when every param equals the row's field. Used by tests and replays. */
export const fixtureConnector: Connector = {
  async query(source, query, params, { root }) {
    const file = resolve(root, String((source.connector as any).data));
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>[]>;
    const rows = data[query] ?? [];
    return rows.filter((r) => Object.entries(params).every(([k, v]) => v === undefined || String(r[k]) === String(v)));
  },
};

/**
 * Generic read-only HTTP JSON connector. Each named query declares `path` (with {param} placeholders)
 * and optionally `rows` (dotted path to the array in the response). Only GET is ever sent.
 */
export const httpJsonConnector: Connector = {
  async query(source, query, params, { secrets }) {
    const c = source.connector as any;
    const q = source.queries[query] as any;
    let path = String(q.path ?? "");
    const rest: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (path.includes(`{${k}}`)) path = path.replace(`{${k}}`, encodeURIComponent(String(v)));
      else if (v !== undefined) rest[k] = String(v);
    }
    const url = new URL(path, c.base_url);
    for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, v);
    const headers: Record<string, string> = { accept: "application/json" };
    if (source.credentials) headers[c.auth_header ?? "authorization"] = (c.auth_prefix ?? "Bearer ") + (await secrets.get(source.credentials));
    const res = await fetch(url, { method: "GET", headers });
    if (!res.ok) throw new Error(`${source.id}.${query}: HTTP ${res.status}`);
    let body: any = await res.json();
    if (q.rows) for (const p of String(q.rows).split(".")) body = body?.[p];
    return Array.isArray(body) ? body : body ? [body] : [];
  },
};

/**
 * Workspace data as a read-only source: the same JSON-file reader, named for real use (campaign settings,
 * do-not-contact exports, anything a person keeps as a file next to the workspace).
 */
export const jsonFileConnector: Connector = fixtureConnector;

/**
 * Time as a source, so recurring work is an ordinary listener (a standing goal): each query returns one row per
 * period, keyed by the period, and `valor poll <source> <query>` delivers it once. queries: { daily: { every: 1d } }.
 */
export function clockConnector(now: () => Date = () => new Date()): Connector {
  const unit: Record<string, number> = { m: 60e3, h: 3600e3, d: 86400e3 };
  return {
    async query(source, query) {
      const every = String((source.queries[query] as any)?.every ?? "1d");
      const m = /^(\d+)(m|h|d)$/.exec(every);
      if (!m) throw new Error(`clock ${source.id}.${query}: bad every ${every}`);
      const step = Number(m[1]) * unit[m[2]];
      const start = new Date(Math.floor(now().getTime() / step) * step).toISOString();
      return [{ key: `${query}:${start}`, period_start: start, every }];
    },
  };
}

export const builtinConnectors: Record<string, Connector> = { fixture: fixtureConnector, "json-file": jsonFileConnector, "http-json": httpJsonConnector, gmail: gmailConnector(), mailbox: imapConnector(), dns: dnsConnector(), smartlead: smartleadConnector(), clock: clockConnector() };

export function mask(rows: Record<string, unknown>[], fields: string[]): Record<string, unknown>[] {
  if (!fields.length) return rows;
  return rows.map((r) => {
    const o = { ...r };
    for (const f of fields) if (f in o) o[f] = "***";
    return o;
  });
}
