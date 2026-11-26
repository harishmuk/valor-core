#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { openValor } from "../open.js";
import { loadWorkspace, WorkspaceError } from "../workspace/load.js";
import { tick } from "../engine/loop.js";
import { formatTrace, goalStatus, inbox, scorecards, trace } from "../engine/queries.js";
import { startPlayRun } from "../engine/plays.js";
import { learn } from "../engine/learn.js";
import { reportEval, startEval } from "../engine/evals.js";
import { handleInboundEmail } from "../agents/email.js";
import { agentServer, ownerServer, serveStdio } from "../mcp/server.js";
import { stringifyFrontMatter } from "../util/frontmatter.js";
import { aboutFor } from "./about.js";
import type { CorrectionDef } from "../workspace/schema.js";
import { PostgresEventStore } from "../adapters/eventstore-postgres.js";

const HELP = `valor: run VALOR from a terminal, Claude Code or Codex

  valor init [dir]                          scaffold a workspace
  valor validate                            schema-check every file; corrections must be append-only
  valor tick [--every 60]                   run the execution loop once (or every N seconds)
  valor inbox [--json]                      what is waiting on the owner
  valor approve|rework|reject|answer|cancel|note <id> [text] [--as owner] [--cites <chat msg id>] [--except a,b]
  valor approve <play>:<step> --standing [--per-day N] [--total N] [--until date]   a standing approval
  valor withdraw <correction id>            withdraw a standing approval
  valor goal new <id> --title T --owner O --done-when D
  valor play run <play> --goal G [--inputs JSON]
  valor task new --goal G --type T --title T --brief B --done-when D
  valor status <goal> | valor trace <id> | valor scorecard
  valor eval <play> --agent A [--goal G]    start an eval run;  valor eval report <batch> [--threshold 0.8]
  valor learn                               tune timing, propose eval cases and plays
  valor ingest <source> --event JSON [--name N]   deliver an outside event to listeners
  valor email-in <mail.json>                deliver an inbound agent email
  valor mcp [--agent A]                     MCP server on stdio: owner tools, or the agent contract for A
  valor db migrate                          create the Postgres event table (adapters.events.kind=postgres)
`;

async function main(argv: string[]) {
  const { values: o, positionals: p } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: "string", default: process.env.VALOR_ROOT ?? "." },
      json: { type: "boolean" },
      every: { type: "string" },
      as: { type: "string" },
      cites: { type: "string" },
      except: { type: "string" },
      standing: { type: "boolean" },
      "per-day": { type: "string" },
      total: { type: "string" },
      until: { type: "string" },
      title: { type: "string" },
      owner: { type: "string" },
      "done-when": { type: "string" },
      goal: { type: "string" },
      inputs: { type: "string" },
      type: { type: "string" },
      brief: { type: "string" },
      agent: { type: "string" },
      event: { type: "string" },
      name: { type: "string" },
      threshold: { type: "string" },
      tags: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const cmd = p[0];
  if (!cmd || o.help) return void process.stdout.write(HELP);
  const root = resolve(o.root!);
  const out = (v: unknown) => process.stdout.write((typeof v === "string" ? v : JSON.stringify(v, null, 2)) + "\n");

  if (cmd === "init") return init(resolve(p[1] ?? root));
  if (cmd === "validate") {
    let issues;
    try {
      issues = loadWorkspace(root).issues;
    } catch (e) {
      if (e instanceof WorkspaceError) issues = e.issues;
      else throw e;
    }
    issues.push(...appendOnlyIssues(root));
    if (!issues.length) return out("ok");
    for (const i of issues) out(`${i.file}: ${i.message}`);
    process.exitCode = 1;
    return;
  }
  if (cmd === "db" && p[1] === "migrate") {
    const { ws } = loadWorkspace(root);
    const env = (ws.config.adapters.events as any).url_env;
    const pg = new PostgresEventStore(process.env[env]!);
    await pg.migrate();
    await pg.close();
    return out("migrated");
  }

  const { eng, issues, transport } = await openValor(root);
  if (issues.length) process.stderr.write(`warning: ${issues.length} workspace issue(s); run valor validate\n`);
  try {
    switch (cmd) {
      case "tick": {
        if (!o.every) return out(await tick(eng));
        for (;;) {
          const r = await tick(eng);
          if (r.events) out(`${new Date().toISOString()} ${r.events} events`);
          await new Promise((res) => setTimeout(res, Number(o.every) * 1000));
        }
      }
      case "inbox": {
        const items = inbox(await eng.state(), eng.ws, eng.now());
        if (o.json) return out(items);
        if (!items.length) return out("Inbox is clear: nothing is waiting on you.");
        for (const i of items) out(`${i.digest ? "  (digest) " : ""}${i.id}  [${i.kind}${i.count > 1 ? ` x${i.count}` : ""}]  ${i.ask}${i.due ? `  due ${i.due}` : ""}`);
        return;
      }
      case "approve":
      case "rework":
      case "reject":
      case "answer":
      case "cancel":
      case "note":
      case "withdraw": {
        const s = await eng.state();
        const author = o.as ?? eng.ws.config.auth.local_cli_principal ?? Object.keys(eng.ws.config.owners)[0];
        const method: CorrectionDef["authenticated_by"] = o.cites ? { method: "chat", ref: o.cites } : eng.ws.config.auth.local_cli_principal === author && eng.ws.config.auth.methods.includes("local-cli") ? { method: "local-cli" } : { method: "git-signature" };
        let about: CorrectionDef["about"];
        let covers: CorrectionDef["covers"];
        let verdict = cmd as CorrectionDef["verdict"];
        if (o.standing) {
          const [play, step] = p[1].split(":");
          about = { kind: "play", id: play };
          covers = { play, step, limits: { per_day: o["per-day"] ? Number(o["per-day"]) : undefined, total: o.total ? Number(o.total) : undefined, until: o.until } };
        } else about = cmd === "withdraw" ? { kind: "correction", id: p[1] } : aboutFor(s, p[1]);
        const c = eng.writeCorrection({ about, verdict, text: p.slice(2).join(" ") || undefined, reason_tags: o.tags ? o.tags.split(",") : [], author, authenticated_by: method, surface: "cli", reach: o.standing ? "standing" : "item", covers, except: o.except ? o.except.split(",") : [] });
        const r = await tick(eng);
        out(`wrote ${c.file}`);
        if (r.corrections.pending.includes(c.id)) out(`pending: commit it with a signed commit (git commit -S) to make it count`);
        if (r.corrections.rejected.includes(c.id)) out(`not counted: ${(await eng.state()).corrections.get(c.id)?.reason}`);
        return;
      }
      case "goal": {
        if (p[1] !== "new" || !p[2]) throw new Error("usage: valor goal new <id> --title T --owner O --done-when D");
        const dir = join(root, "goals", p[2]);
        if (existsSync(dir)) throw new Error(`goal ${p[2]} exists`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "GOAL.md"), stringifyFrontMatter({ id: p[2], title: o.title ?? p[2], owner: o.owner ?? Object.keys(eng.ws.config.owners)[0], done_when: o["done-when"] ?? "TODO", status: "active", labels: [], plays: [] }, "Notes on this goal.\n"));
        writeFileSync(join(dir, "CONTEXT.md"), `# ${o.title ?? p[2]}\n\nWhy, rules and preferences that apply to all work under this goal.\n`);
        return out(`created goals/${p[2]}`);
      }
      case "play": {
        if (p[1] !== "run" || !p[2] || !o.goal) throw new Error("usage: valor play run <play> --goal G [--inputs JSON]");
        const id = await startPlayRun(eng, { play: p[2], goal: o.goal, inputs: o.inputs ? JSON.parse(o.inputs) : {} });
        await tick(eng);
        return out({ play_run_id: id });
      }
      case "task": {
        if (p[1] !== "new") throw new Error("usage: valor task new ...");
        const id = await eng.createTask({ goal_id: o.goal!, task_type: o.type!, title: o.title!, brief: o.brief ?? "", done_when: o["done-when"]!, verify_mode: "owner" });
        await tick(eng);
        return out({ task_id: id });
      }
      case "status":
        return out(goalStatus(await eng.state(), eng.ws, p[1]));
      case "trace":
        return out(formatTrace(trace(await eng.state(), p[1])));
      case "scorecard":
        return out(scorecards(await eng.state()));
      case "eval": {
        if (p[1] === "report") {
          const r = await reportEval(eng, p[2], o.threshold ? Number(o.threshold) : undefined);
          out(r);
          if (r.complete && !r.passed) process.exitCode = 1;
          return;
        }
        const r = await startEval(eng, p[1], o.agent!, o.goal);
        await tick(eng);
        return out(r);
      }
      case "learn":
        return out(await learn(eng));
      case "ingest": {
        const r = await eng.ingestEvent(p[1], JSON.parse(o.event ?? "{}"), { name: o.name });
        await tick(eng);
        return out(r);
      }
      case "email-in": {
        const m = JSON.parse(readFileSync(p[1], "utf8"));
        m.attachments = (m.attachments ?? []).map((a: any) => ({ name: a.name, data: Buffer.from(a.base64 ?? "", "base64") }));
        const r = await handleInboundEmail(eng, m, transport);
        await tick(eng);
        return out(r);
      }
      case "mcp":
        await serveStdio(o.agent ? agentServer(eng, o.agent) : ownerServer(eng));
        return;
      default:
        process.stdout.write(HELP);
        process.exitCode = 1;
    }
  } finally {
    if (cmd !== "mcp" && cmd !== "tick") await eng.store.close?.();
  }
}

/** Corrections are append-only: a committed correction file may never be modified or deleted. */
function appendOnlyIssues(root: string) {
  try {
    const out = execFileSync("git", ["log", "--format=", "--name-status", "--diff-filter=MDR", "--", "corrections/"], { cwd: root, encoding: "utf8" });
    const changed = execFileSync("git", ["status", "--porcelain", "--", "corrections/"], { cwd: root, encoding: "utf8" });
    const bad = [...out.split("\n"), ...changed.split("\n").filter((l) => /^\s?[MDR]/.test(l))].filter(Boolean);
    return bad.map((l) => ({ file: l.trim().split(/\s+/).pop()!, message: "corrections are append-only: this file was modified, renamed or deleted" }));
  } catch {
    return [];
  }
}

function init(dir: string) {
  if (existsSync(join(dir, "valor.yaml"))) throw new Error(`${dir} is already a workspace`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "valor.yaml"),
    YAML.stringify({
      name: "my-workspace",
      owners: { owner: { email: "owner@example.com", signing_keys: [] } },
      auth: { methods: ["git-signature", "local-cli"], local_cli_principal: "owner" },
      playbooks: [],
      collections: { work: { paths: ["context/work"], sensitivity: "private" } },
    }),
  );
  for (const d of ["goals", "plays", "skills", "guards", "agents", "sources", "listeners", "corrections", "records", "context/work"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "CONTEXT.md"), "# Global context\n\nPreferences and rules for all work.\n");
  writeFileSync(join(dir, "grants.yaml"), "grants: []\n");
  writeFileSync(join(dir, ".gitignore"), ".valor/\n");
  process.stdout.write(`initialised ${dir}\n`);
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`valor: ${e.message}\n`);
  process.exitCode = 1;
});
