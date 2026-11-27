import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import YAML from "yaml";
import type { SecretStore } from "../adapters/secrets.js";
import { MAIL_PROVIDERS, testMailbox } from "../adapters/imap.js";
import type { ResourceDef } from "../workspace/schema.js";

/**
 * Reads a secret without echoing it: from a hidden prompt on a terminal, or from stdin when piped
 * (`printf %s "$PW" | valor mailbox add ...`). It goes straight into the secret store and is never written elsewhere.
 */
export async function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  let muted = false;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  return new Promise((done) => {
    rl.question(prompt, (v) => {
      rl.close();
      process.stdout.write("\n");
      done(v);
    });
    muted = true;
  });
}

export const mailboxResourceId = (key: string) => `mailbox-${key.toLowerCase().replace(/@/g, "-at-").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

export interface AddMailbox {
  address: string;
  provider?: string;
  lane?: string;
  name?: string;
  user?: string;
  imapHost?: string;
  smtpHost?: string;
}

/**
 * Connects one mailbox to VALOR, the same way for every provider: the password goes into the vault, the mailbox
 * becomes a resource VALOR sends from (resources/<id>.yaml), and the read-only mailbox source reads it too.
 * Returns what it did; the caller tests the login.
 */
export async function addMailbox(root: string, secrets: SecretStore, m: AddMailbox, password: string): Promise<{ resource: ResourceDef; file: string; secret: string; source?: string; notes: string[] }> {
  const address = m.address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(address)) throw new Error(`not an email address: ${m.address}`);
  if (m.provider && !MAIL_PROVIDERS[m.provider] && m.provider !== "custom") throw new Error(`unknown provider ${m.provider}; use one of ${Object.keys(MAIL_PROVIDERS).join(", ")}, or custom with --imap-host and --smtp-host`);
  if ((!m.provider || m.provider === "custom") && !(m.imapHost && m.smtpHost)) throw new Error("give --provider, or --imap-host and --smtp-host");
  if (!password) throw new Error("no password given");
  if (!secrets.set) throw new Error("this workspace's secret store cannot be written by VALOR (env). Use adapters.secrets kind file (one machine) or gcp-secret-manager, or set the secret yourself.");
  const id = mailboxResourceId(m.lane ?? address);
  const secret = `secret://${id}`;
  await secrets.set(secret, m.user && m.user !== address ? JSON.stringify({ user: m.user, password }) : password);

  const preset = m.provider && m.provider !== "custom" ? { provider: m.provider } : { imap: { host: m.imapHost, port: 993 }, smtp: { host: m.smtpHost, port: 465 } };
  const resource = {
    id,
    name: `${m.name ? `${m.name}, ` : ""}${address}`,
    kind: "mailbox",
    actuator: { type: "mailbox", ...preset, mailbox: address, ...(m.name ? { from_name: m.name } : {}) },
    credentials: secret,
    actions: { send: { description: "Send one approved email from this mailbox: to, subject, body; thread_id and in_reply_to keep the thread.", params: ["to", "subject", "body", "thread_id", "in_reply_to"], requires: "owner_approval" } },
  };
  mkdirSync(join(root, "resources"), { recursive: true });
  const file = join(root, "resources", `${id}.yaml`);
  const head = `# ${address}, connected with \`valor mailbox add\`. VALOR sends approved email from it; agents never get the password.\n`;
  writeFileSync(file, head + YAML.stringify(resource));

  const notes: string[] = [];
  let source: string | undefined;
  const srcFile = join(root, "sources", "mailbox.yaml");
  if (existsSync(srcFile)) {
    const doc = YAML.parseDocument(readFileSync(srcFile, "utf8"));
    const type = doc.getIn(["connector", "type"]);
    if (type === "mailbox") {
      const boxes = ((doc.getIn(["connector", "mailboxes"]) as any)?.toJSON?.() ?? []) as any[];
      const entry = { mailbox: address, credentials: secret, ...preset };
      const next = [...boxes.filter((b) => String(b.mailbox).toLowerCase() !== address), entry];
      doc.setIn(["connector", "mailboxes"], doc.createNode(next, { flow: true }));
      writeFileSync(srcFile, doc.toString());
      source = srcFile;
    } else notes.push(`sources/mailbox.yaml reads ${String(type)} data, so it was left as is; when it goes live, set connector.type: mailbox and list this mailbox there.`);
  } else notes.push("no sources/mailbox.yaml: add a mailbox source (connector type mailbox) so VALOR can read replies and prove sends.");
  if (m.lane) notes.push(`set resource: ${id} on lane ${m.lane} in the senders source.`);
  if (m.provider && MAIL_PROVIDERS[m.provider]) notes.push(`${m.provider}: the vault holds ${MAIL_PROVIDERS[m.provider].password_hint}.`);
  return { resource: resource as unknown as ResourceDef, file, secret, source, notes };
}

export { testMailbox };
