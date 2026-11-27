import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Workspace } from "../workspace/load.js";
import type { Issue } from "../workspace/load.js";
import type { SecretStore } from "../adapters/secrets.js";
import type { LedgerState } from "../ledger/state.js";

export interface Readiness {
  area: string;
  status: "ok" | "todo" | "info";
  message: string;
}

/**
 * `valor doctor`: what stands between this workspace and going live. Code only, read-only: it never changes a file,
 * calls an agent or sends anything. Secrets are checked for presence, never printed.
 * A "todo" blocks live mode; "info" is worth knowing.
 */
export async function readiness(ws: Workspace, issues: Issue[], secrets: SecretStore, s?: LedgerState): Promise<Readiness[]> {
  const out: Readiness[] = [];
  const add = (area: string, status: Readiness["status"], message: string) => out.push({ area, status, message });
  const cfg = ws.config;

  if (issues.length) for (const i of issues) add("files", "todo", `${i.file}: ${i.message}`);
  else add("files", "ok", "every file passes its schema");

  if (cfg.mode === "rehearsal") {
    const held = s ? [...s.runs.values()].filter((r) => r.goahead?.held_at && !r.goahead.issued_at).length : 0;
    add("mode", "info", `rehearsal: plays run up to the go-ahead and nothing acts${held ? ` (${held} go-ahead${held > 1 ? "s" : ""} held)` : ""}. Going live is a reviewed change to valor.yaml: mode: live`);
  } else add("mode", "ok", "live: approved go-aheads are released");

  // owners and how their approvals are proven
  for (const [id, o] of Object.entries(cfg.owners)) {
    if (!o.email && !o.github) add("owners", "todo", `owner ${id} has no email or GitHub login`);
    if (cfg.auth.methods.includes("git-signature") && !o.signing_keys.length) add("owners", "todo", `owner ${id} has no signing key, so signed-commit approvals cannot count`);
  }
  if (cfg.auth.local_cli_principal) add("owners", "info", `approvals typed into \`valor\` on a machine count as ${cfg.auth.local_cli_principal}; turn this off on a shared or hosted machine`);
  for (const g of ws.goals.values()) if (!cfg.owners[g.front.owner]) add("goals", "todo", `goal ${g.id} is owned by ${g.front.owner}, who is not in owners`);

  // where state lives
  const ev = cfg.adapters.events as any;
  if (ev.kind === "memory") add("ledger", "todo", "the event store is in memory, so the ledger is lost when the process exits");
  else if (ev.kind === "file") add("ledger", "info", "the ledger is a local file: fine for one machine, use postgres for a hosted loop");
  else if (ev.kind === "postgres" && !process.env[ev.url_env]) add("ledger", "info", `postgres url is read from env ${ev.url_env}, not set here`);
  else add("ledger", "ok", `event store: ${ev.kind}`);

  // agents: reachable, and enough of them for every kind of work the plays route
  const active = [...ws.agents.values()].filter((a) => a.status === "active");
  for (const a of active) {
    if (a.reach.kind === "fixture") add("agents", "todo", `${a.id} is a fixture: set reach to email (an address) or mcp`);
    if (a.reach.kind === "email" && !cfg.mailbox) add("agents", "todo", `${a.id} is reached by email but valor.yaml has no mailbox`);
    if (a.reach.kind === "mcp" && a.reach.token_secret) await secretCheck(secrets, a.reach.token_secret, `agent ${a.id} token`, add);
  }
  const need = new Map<string, { acts: Set<string>; peer: boolean; plays: Set<string> }>();
  for (const p of ws.plays.values())
    for (const st of p.front.steps) {
      if (st.kind !== "agent") continue;
      const n = need.get(st.task_type) ?? { acts: new Set(), peer: false, plays: new Set() };
      st.requires_acts_as.forEach((x) => n.acts.add(x));
      n.peer ||= st.verify.mode === "peer" || st.checks.some((c) => c.kind === "rubric");
      n.plays.add(p.id);
      need.set(st.task_type, n);
    }
  for (const [type, n] of need) {
    const can = active.filter((a) => a.task_types.includes(type));
    if (!can.length) {
      add("agents", "todo", `no active agent takes ${type} tasks (used by ${[...n.plays].join(", ")})`);
      continue;
    }
    if (n.peer && can.length < 2) add("agents", "todo", `${type} work is peer reviewed, so it needs two agents; only ${can[0].id} takes it`);
    for (const x of n.acts) if (!can.some((a) => a.acts_as.includes(x))) add("agents", "todo", `no ${type} agent can act as ${x}`);
  }

  // sources: real connectors, credentials present
  const fixtures: string[] = [];
  for (const src of ws.sources.values()) {
    if (src.connector.type === "fixture") fixtures.push(src.id);
    if (src.credentials) await secretCheck(secrets, src.credentials, `source ${src.id}`, add);
  }
  const resFixtures: string[] = [];
  for (const r of ws.resources.values()) {
    if (r.actuator.type === "fixture") resFixtures.push(r.id);
    if (r.credentials) await secretCheck(secrets, r.credentials, `resource ${r.id}`, add);
  }
  if (resFixtures.length) add("resources", "todo", `rehearsal actuators, not connected company accounts: ${resFixtures.join(", ")}`);
  else if (ws.resources.size) add("resources", "ok", `${ws.resources.size} company resources connected through the vault`);
  if (fixtures.length) add("sources", "todo", `recorded fixture data, not live connectors: ${fixtures.join(", ")}`);
  else add("sources", "ok", `${ws.sources.size} sources on live connectors`);

  if (cfg.mailbox) {
    const m = cfg.adapters.mail as any;
    if (m.kind === "outbox") add("mail", "info", "task mail to agents is written to .valor/outbox for something else to deliver");
    else if (m.credentials) await secretCheck(secrets, m.credentials, "VALOR's mailbox", add);
  }
  // facts only the owner can give, left as TO CONFIRM markers in the workspace's own files
  const marked = placeholderFiles(ws.root);
  if (marked.length) add("values", "todo", `TO CONFIRM markers in ${marked.join(", ")}`);
  if (!out.some((r) => r.area === "secrets")) add("secrets", "ok", `every referenced secret is present in ${(cfg.adapters.secrets as any).kind}`);
  return out;
}

async function secretCheck(secrets: SecretStore, ref: string, what: string, add: (a: string, s: Readiness["status"], m: string) => void) {
  try {
    await secrets.get(ref);
  } catch {
    add("secrets", "todo", `${ref} (${what}) is not set`);
  }
}

function placeholderFiles(root: string): string[] {
  const out: string[] = [];
  const skip = new Set([".git", ".valor", "node_modules", "records", "corrections", "deploy", "test", "guards"]);
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, depth + 1);
      else if (/\.(ya?ml|json|md)$/.test(name) && !/README\.md$/.test(name) && /TO CONFIRM/.test(readFileSync(p, "utf8"))) out.push(relative(root, p));
    }
  };
  walk(root, 0);
  return out.sort();
}
