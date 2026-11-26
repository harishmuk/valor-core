import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspace, type Issue } from "./workspace/load.js";
import { Engine, type EngineOptions } from "./engine/engine.js";
import { installLoop } from "./engine/loop.js";
import { FileEventStore } from "./adapters/eventstore-file.js";
import { PostgresEventStore } from "./adapters/eventstore-postgres.js";
import { MemoryEventStore } from "./adapters/eventstore-memory.js";
import { EnvSecretStore } from "./adapters/secrets.js";
import { LocalObjectStore } from "./adapters/objects.js";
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
      throw new Error(`no event store adapter "${cfg.kind}" in core`);
  }
}

/** Opens a workspace with the adapters its valor.yaml names. Anything passed in overrides them (tests, deployments). */
export async function openValor(root: string, overrides: Partial<EngineOptions> = {}): Promise<{ eng: Engine; issues: Issue[]; transport?: MailTransport }> {
  const { ws, issues } = loadWorkspace(root);
  const a = ws.config.adapters;
  const store = overrides.store ?? (await eventStoreFor(ws.root, a.events as any, overrides.now));
  let transport: MailTransport | undefined;
  const bindings = { ...(overrides.bindings ?? {}) };
  if (ws.config.mailbox && !bindings.email) {
    transport = new OutboxMailTransport(join(ws.root, ".valor", "outbox"));
    bindings.email = new EmailBinding(transport, ws.config.mailbox.address);
  }
  const eng = new Engine({
    ws,
    store,
    secrets: a.secrets.kind === "env" ? new EnvSecretStore(String((a.secrets as any).prefix ?? "VALOR_SECRET_")) : undefined,
    objects: a.objects.kind === "local" ? new LocalObjectStore(join(ws.root, String((a.objects as any).path ?? ".valor/objects"))) : undefined,
    git: existsSync(join(ws.root, ".git")) ? new CliGit(ws.root) : new NoGit(),
    ...overrides,
    bindings,
  });
  return { eng: installLoop(eng), issues, transport };
}
