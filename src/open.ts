import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadWorkspace, type Issue, type Workspace } from "./workspace/load.js";
import { Engine, type EngineOptions } from "./engine/engine.js";
import { installLoop } from "./engine/loop.js";
import { FileEventStore } from "./adapters/eventstore-file.js";
import { PostgresEventStore } from "./adapters/eventstore-postgres.js";
import { MemoryEventStore } from "./adapters/eventstore-memory.js";
import { EnvSecretStore, FileSecretStore, type SecretStore } from "./adapters/secrets.js";
import { LocalObjectStore, type ObjectStore } from "./adapters/objects.js";
import { GcpSecretStore, GcsObjectStore, GmailMailTransport, adcToken, refreshToken } from "./adapters/google.js";
import { CliGit, NoGit } from "./adapters/git.js";
import type { EventStore } from "./ledger/events.js";
import { EmailBinding, type MailTransport, type OutboundMail } from "./agents/email.js";

/**
 * Writes outbound agent mail as files in .valor/outbox, for a sender adapter (Gmail, SMTP) to deliver.
 * Keeps the core free of any mail provider.
 */
export class OutboxMailTransport implements MailTransport {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  async send(m: OutboundMail) {
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
    writeFileSync(join(this.dir, name), JSON.stringify(m, null, 2));
  }
}

export async function eventStoreFor(root: string, cfg: { kind: string; [k: string]: unknown }, now?: () => Date): Promise<EventStore> {
  switch (cfg.kind) {
    case "file":
      return new FileEventStore(join(root, String(cfg.path ?? ".valor/ledger/events.jsonl")), now);
    case "postgres": {
      const url = cfg.url_env ? process.env[String(cfg.url_env)] : undefined;
      if (!url) throw new Error(`postgres event store needs env ${String(cfg.url_env ?? "url_env")}`);
      const pg = new PostgresEventStore(url, now);
      await pg.migrate();
      return pg;
    }
    case "memory":
      return new MemoryEventStore(now);
    default:
      throw new Error(`no event store adapter "${cfg.kind}"`);
  }
}

export function secretStoreFor(cfg: { kind: string; [k: string]: unknown }, root?: string): SecretStore {
  switch (cfg.kind) {
    case "env":
      return new EnvSecretStore(String(cfg.prefix ?? "VALOR_SECRET_"));
    case "file":
      return new FileSecretStore(resolve(root ?? ".", String(cfg.path ?? ".valor/secrets.json")));
    case "gcp-secret-manager":
      return new GcpSecretStore({ project: String(cfg.project ?? process.env.GOOGLE_CLOUD_PROJECT), prefix: cfg.prefix as string | undefined });
    default:
      throw new Error(`no secret store adapter "${cfg.kind}"`);
  }
}

export function objectStoreFor(root: string, cfg: { kind: string; [k: string]: unknown }): ObjectStore {
  switch (cfg.kind) {
    case "local":
      return new LocalObjectStore(join(root, String(cfg.path ?? ".valor/objects")));
    case "gcs":
      return new GcsObjectStore({ bucket: String(cfg.bucket), prefix: cfg.prefix as string | undefined });
    default:
      throw new Error(`no object store adapter "${cfg.kind}"`);
  }
}

/** VALOR's mail to its email agents. Gmail only ever mails addresses registered as agents. */
export function mailTransportFor(ws: Workspace, secrets: SecretStore): MailTransport {
  const cfg = ws.config.adapters.mail as { kind: string; [k: string]: unknown };
  switch (cfg.kind) {
    case "outbox":
      return new OutboxMailTransport(join(ws.root, String(cfg.path ?? ".valor/outbox")));
    case "gmail": {
      const agentAddresses = new Set([...ws.agents.values()].flatMap((a) => (a.reach.kind === "email" ? [a.reach.address.toLowerCase()] : [])));
      let provider: (() => Promise<string>) | undefined;
      const token = async () => {
        provider ??= cfg.credentials ? refreshToken(await secrets.get(String(cfg.credentials))) : adcToken();
        return provider();
      };
      return new GmailMailTransport({ token, user: cfg.user as string | undefined, allow: (to) => agentAddresses.has(to.toLowerCase()) });
    }
    default:
      throw new Error(`no mail transport adapter "${cfg.kind}"`);
  }
}

/** Opens a workspace with the adapters its valor.yaml names. Anything passed in overrides them (tests, deployments). */
export async function openValor(root: string, overrides: Partial<EngineOptions> = {}): Promise<{ eng: Engine; issues: Issue[]; transport?: MailTransport }> {
  const { ws, issues } = loadWorkspace(root);
  const a = ws.config.adapters;
  const store = overrides.store ?? (await eventStoreFor(ws.root, a.events as any, overrides.now));
  const secrets = overrides.secrets ?? secretStoreFor(a.secrets as any, ws.root);
  let transport: MailTransport | undefined;
  const bindings = { ...(overrides.bindings ?? {}) };
  if (ws.config.mailbox && !bindings.email) {
    transport = mailTransportFor(ws, secrets);
    bindings.email = new EmailBinding(transport, ws.config.mailbox.address);
  }
  const eng = new Engine({
    ws,
    store,
    secrets,
    objects: overrides.objects ?? objectStoreFor(ws.root, a.objects as any),
    git: existsSync(join(ws.root, ".git")) ? new CliGit(ws.root) : new NoGit(),
    ...overrides,
    bindings,
  });
  return { eng: installLoop(eng), issues, transport };
}
