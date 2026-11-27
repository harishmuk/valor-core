import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResourceDef } from "../workspace/schema.js";
import type { SecretStore } from "../adapters/secrets.js";
import type { Evidence } from "../ledger/state.js";
import { GmailMailTransport, adcToken, bodyHash, refreshToken, type Fetch } from "../adapters/google.js";
import { newId } from "../util/ids.js";
import { smtpActuator } from "../adapters/imap.js";
import { smartleadActuator } from "../adapters/smartlead.js";

export interface ActResult {
  /** what VALOR itself saw happen: message ids, event ids, order ids */
  evidence: Evidence[];
  /** thread_id lets a follow-up action continue the same conversation (a reply in the same email thread) */
  pointer?: { system: string; id: string; thread_id?: string };
}

/**
 * Port: how VALOR acts on one kind of company resource with the credential from its vault. Agents never see the
 * credential; they get the action (VALOR performs it after an approval, or for them under an act grant).
 */
export interface Actuator {
  act(resource: ResourceDef, action: string, params: Record<string, unknown>, ctx: { secrets: SecretStore; root: string; key: string; now: Date }): Promise<ActResult>;
}

/**
 * Records each action in a JSON file instead of the world: { "<record_as or action>": [rows] }. Rehearsals and tests
 * point a fixture source at the same file, so read-back proof works exactly as it would live. A row carries the
 * params, the idempotency key, an id and time, and body_sha256 when there is a body.
 */
export const fixtureActuator: Actuator = {
  async act(resource, action, params, { root, key, now }) {
    const c = resource.actuator as any;
    const file = resolve(root, String(c.data));
    const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const list = String(c.record_as?.[action] ?? action);
    const id = newId("ACT");
    const at = now.toISOString();
    const from = c.from ?? c.mailbox;
    const row = { id, message_id: id, key, at, sent_at: at, ...(from ? { from } : {}), ...params, ...(typeof params.body === "string" ? { body_sha256: bodyHash(params.body) } : {}) };
    (data[list] ??= []).push(row);
    writeFileSync(file, JSON.stringify(data, null, 2));
    const thread_id = typeof params.thread_id === "string" && params.thread_id ? params.thread_id : id;
    return { evidence: [{ kind: "message_id", value: id }], pointer: { system: resource.id, id, thread_id } };
  },
};

/**
 * A Gmail mailbox the company connected once (OAuth grant with send scope, kept as a secret). Action `send`:
 * { to, subject, body, thread_id?, in_reply_to? }. From is always the resource's own mailbox.
 */
export function gmailActuator(f: Fetch = fetch): Actuator {
  return {
    async act(resource, action, params, { secrets }) {
      if (action !== "send") throw new Error(`gmail resource ${resource.id} has no action ${action}`);
      const c = resource.actuator as any;
      const token = resource.credentials ? refreshToken(await secrets.get(resource.credentials), f) : adcToken(f);
      let sentId = "";
      let threadId = "";
      const capture: Fetch = (async (url: any, init: any) => {
        const res = await f(url, init);
        if (res.ok) {
          const j = (await res.clone().json()) as any;
          sentId = String(j.id ?? "");
          threadId = String(j.threadId ?? "");
        }
        return res;
      }) as Fetch;
      const t = new GmailMailTransport({ token, user: c.user, fetch: capture });
      await t.send(
        { from: c.mailbox, to: String(params.to), reply_to: c.mailbox, subject: String(params.subject ?? ""), text: String(params.body ?? ""), references: params.in_reply_to ? String(params.in_reply_to) : undefined },
        params.thread_id ? String(params.thread_id) : undefined,
      );
      return { evidence: [{ kind: "message_id", value: sentId }], pointer: { system: resource.id, id: sentId, ...(threadId ? { thread_id: threadId } : {}) } };
    },
  };
}

export const builtinActuators: Record<string, Actuator> = { fixture: fixtureActuator, mailbox: smtpActuator(), smartlead: smartleadActuator(), gmail: gmailActuator() };
