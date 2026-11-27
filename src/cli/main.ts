#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addMailbox, readHidden, testMailbox } from "./mailbox.js";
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
import { readiness } from "../engine/readiness.js";
import { pollSource } from "../engine/poll.js";
import type { CorrectionDef } from "../workspace/schema.js";
import { PostgresEventStore } from "../adapters/eventstore-postgres.js";

const HELP = `valor: run VALOR from a terminal, Claude Code or Codex

  valor init [dir] [--name N] [--owner O] [--email E] [--playbooks a,b] [--mode rehearsal|live] [--deploy gcp]
                                            scaffold a workspace (rehearsal by default: nothing acts until it goes live)
  valor validate                            schema-check every file; corrections must be append-only
  valor doctor [--json]                     what stands between this workspace and going live (exit 1 if live and not ready)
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
  valor poll <source> <query> [--params JSON]     pull new rows from a source and deliver each once to its listeners
  valor mailbox add <address> --provider P [--lane L] [--name "Sender"] [--user U] [--imap-host H --smtp-host H] [--skip-test]
                                            connect a mailbox: asks for its password (hidden, or piped on stdin) and puts it
                                            straight into the vault; P = google (app password), namecheap-private-email, zoho,
                                            fastmail, or custom with hosts. Then logs in to check it; sends nothing
  valor mailbox test <resource>             log in to a connected mailbox over IMAP and SMTP; sends nothing
  valor secret set <name>                   store a secret from a hidden prompt (or stdin) in the workspace's secret store
  valor email-in <mail.json>                deliver an inbound agent email
  valor email-in <query> --source S         read agent replies from VALOR's mailbox source, each once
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
      params: { type: "string" },
      source: { type: "string" },
      deploy: { type: "string" },
      email: { type: "string" },
      playbooks: { type: "string" },
      mode: { type: "string" },
      provider: { type: "string" },
      lane: { type: "string" },
      user: { type: "string" },
      "imap-host": { type: "string" },
      "smtp-host": { type: "string" },
      "skip-test": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const cmd = p[0];
  if (!cmd || o.help) return void process.stdout.write(HELP);
  const root = resolve(o.root!);
  const out = (v: unknown) => process.stdout.write((typeof v === "string" ? v : JSON.stringify(v, null, 2)) + "\n");

  if (cmd === "init") return init(resolve(p[1] ?? root), { name: o.name, owner: o.owner, email: o.email, playbooks: o.playbooks?.split(",").filter(Boolean), mode: o.mode, deploy: o.deploy });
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
      case "doctor": {
        const r = await readiness(eng.ws, issues, eng.secrets, await eng.state());
        if (o.json) out(r);
        else for (const i of r) out(`${i.status === "ok" ? "ok  " : i.status === "todo" ? "TODO" : "info"}  ${i.area.padEnd(8)} ${i.message}`);
        const todo = r.filter((i) => i.status === "todo").length;
        if (!o.json) out(todo ? `\n${todo} to do before this workspace can go live.` : "\nReady to go live.");
        if (todo && eng.ws.config.mode === "live") process.exitCode = 1;
        return;
      }
      case "mailbox": {
        if (p[1] === "add") {
          if (!p[2]) throw new Error("usage: valor mailbox add <address> --provider P [--lane L] [--name N]");
          const pw = await readHidden(`Password for ${p[2]} (${o.provider === "google" ? "a Google app password" : "hidden"}): `);
          const r = await addMailbox(root, eng.secrets, { address: p[2], provider: o.provider, lane: o.lane, name: o.name, user: o.user, imapHost: o["imap-host"], smtpHost: o["smtp-host"] }, pw);
          out(`stored ${r.secret} in ${(eng.ws.config.adapters.secrets as any).kind}; wrote ${r.file}${r.source ? `; added to ${r.source}` : ""}`);
          for (const n of r.notes) out(`- ${n}`);
          if (!o["skip-test"]) {
            const t = await testMailbox(r.resource, eng.secrets);
            out(`login ok: IMAP ${t.imap}; SMTP ${t.smtp}. Nothing was sent.`);
          }
          return;
        }
        if (p[1] === "test") {
          const res = eng.ws.resources.get(p[2] ?? "");
          if (!res) throw new Error(`no resource ${p[2]}; see resources/`);
          const t = await testMailbox(res, eng.secrets);
          return out(`login ok: IMAP ${t.imap}; SMTP ${t.smtp}. Nothing was sent.`);
        }
        throw new Error("usage: valor mailbox add|test");
      }
      case "secret": {
        if (p[1] !== "set" || !p[2]) throw new Error("usage: valor secret set <name>");
        if (!eng.secrets.set) throw new Error("this workspace's secret store (env) cannot be written; set the environment variable yourself");
        await eng.secrets.set(`secret://${p[2].replace(/^secret:\/\//, "")}`, await readHidden(`Value for ${p[2]} (hidden): `));
        return out(`stored secret://${p[2].replace(/^secret:\/\//, "")}`);
      }
      case "poll": {
        if (!p[1] || !p[2]) throw new Error("usage: valor poll <source> <query> [--params JSON]");
        const r = await pollSource(eng, p[1], p[2], o.params ? JSON.parse(o.params) : {});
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
        if (o.source) {
          // agent replies read from VALOR's own mailbox through a read-only source (e.g. gmail), each once
          const r = await pollSource(eng, o.source, p[1] ?? "inbox", o.params ? JSON.parse(o.params) : {}, (row) =>
            handleInboundEmail(eng, { message_id: String(row.rfc822_id ?? row.message_id), from: String(row.from), to: String(row.to ?? "").split(","), subject: String(row.subject ?? ""), text: String(row.text ?? ""), authentication_results: row.authentication_results as string | undefined }, transport),
          );
          await tick(eng);
          return out(r);
        }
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
    const out = execFileSync("git", ["log", "--format=", "--name-status", "--diff-filter=MDR", "--", "corrections/"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const changed = execFileSync("git", ["status", "--porcelain", "--", "corrections/"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const bad = [...out.split("\n"), ...changed.split("\n").filter((l) => /^\s?[MDR]/.test(l))].filter(Boolean);
    return bad.map((l) => ({ file: l.trim().split(/\s+/).pop()!, message: "corrections are append-only: this file was modified, renamed or deleted" }));
  } catch {
    return [];
  }
}

function init(dir: string, o: { name?: string; owner?: string; email?: string; playbooks?: string[]; mode?: string; deploy?: string } = {}) {
  if (existsSync(join(dir, "valor.yaml"))) throw new Error(`${dir} is already a workspace`);
  const mode = o.mode ?? "rehearsal";
  if (!["rehearsal", "live"].includes(mode)) throw new Error("--mode is rehearsal or live");
  const owner = o.owner ?? "owner";
  mkdirSync(dir, { recursive: true });
  const name = o.name ?? (dir.split(/[\\/]/).pop() || "my-workspace");
  writeFileSync(
    join(dir, "valor.yaml"),
    `# VALOR workspace: the last layer on top of the core and its playbooks. Overrides, never forks.\n` +
      YAML.stringify({
        name,
        mode,
        owners: { [owner]: { ...(o.email ? { email: o.email } : {}), signing_keys: [] } },
        auth: { methods: ["git-signature", "local-cli"], local_cli_principal: owner },
        playbooks: o.playbooks ?? [],
        collections: { work: { paths: ["context/work"], sensitivity: "private" } },
        adapters: { events: { kind: "file", path: ".valor/ledger/events.jsonl" }, secrets: { kind: "env" }, objects: { kind: "local", path: ".valor/objects" }, mail: { kind: "outbox" } },
      }),
  );
  for (const d of ["goals", "plays", "skills", "guards", "agents", "sources", "listeners", "corrections", "records", "context/work"]) {
    mkdirSync(join(dir, d), { recursive: true });
    if (!["goals", "context/work"].includes(d)) writeFileSync(join(dir, d, ".gitkeep"), "");
  }
  writeFileSync(join(dir, "CONTEXT.md"), "# Global context\n\nPreferences and rules for all work.\n");
  writeFileSync(join(dir, "context/work/README.md"), "Shared knowledge agents may read, by grant.\n");
  writeFileSync(join(dir, "grants.yaml"), "# Default deny: nothing is readable until a grant says so.\ngrants: []\n");
  writeFileSync(join(dir, ".gitignore"), ".valor/\nnode_modules/\n.env\n");
  if (o.deploy) {
    // deploy/<target> ships next to src/ and dist/ in the core package
    const tpl = fileURLToPath(new URL(`../../deploy/${o.deploy}`, import.meta.url));
    if (!existsSync(tpl)) throw new Error(`no deployment template "${o.deploy}"`);
    mkdirSync(join(dir, "deploy"), { recursive: true });
    for (const f of readdirSync(tpl)) {
      if (f === `valor.${o.deploy}.yaml`) copyFileSync(join(tpl, f), join(dir, f));
      else copyFileSync(join(tpl, f), join(dir, "deploy", f === "polls.example" ? "polls" : f));
    }
    appendFileSync(join(dir, ".gitignore"), "deploy/deploy.env\n");
  }
  process.stdout.write(`initialised ${dir} (${mode})\nnext: add goals, agents and sources, then \`valor validate\` and \`valor doctor\`\n`);
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`valor: ${e.message}\n`);
  process.exitCode = 1;
});
