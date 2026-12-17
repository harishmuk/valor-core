import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { Engine } from '../runtime/engine.js';
import { inbox, TaskView } from '../ledger/views.js';
import { compileWorkspace, compilePlay } from '../compiler/compile.js';
import { RefusedError } from '../ledger/gatekeeper.js';
import { badge, esc, json, page, time } from './html.js';
import { Entry } from '../ledger/types.js';
import { playFunnel } from '../runtime/funnel.js';
import { Play } from '../defs/schemas.js';

/** A decision table as a person reads it: one row per line, conditions then result. */
function tableHtml(step: Play['steps'][number]): string {
  if (step.kind !== 'compute' || step.fn !== 'decide' || !step.table) return '';
  const facts = Object.keys(step.facts ?? {});
  const show = (v: unknown) => (v && typeof v === 'object' ? Object.entries(v).map(([k, x]) => `${k} ${Array.isArray(x) ? x.join('/') : x}`).join(', ') : String(v));
  const resultKeys = [...new Set(step.table.flatMap((r) => Object.keys(r.result)))].filter((k) => !/^(due_within|reason)$/.test(k)).slice(0, 3);
  const rows = step.table.map((r, i) => `<tr><td>${i + 1}</td>${facts.map((f) => `<td>${r.default ? '<i>otherwise</i>' : r.when?.[f] !== undefined ? esc(show(r.when[f])) : '<span class="muted-text">any</span>'}</td>`).join('')}${resultKeys.map((k) => `<td>${esc(show(r.result[k] ?? ''))}</td>`).join('')}</tr>`).join('');
  return `<h2>Decision table: ${esc(step.id)}</h2><table><tr><th>#</th>${facts.map((f) => `<th>${esc(f)}</th>`).join('')}${resultKeys.map((k) => `<th>→ ${esc(k)}</th>`).join('')}</tr>${rows}</table>`;
}

/** Optional parts that later build steps plug in (company updates, evals). */
export interface UiExtensions {
  updatesPage?: (person: string) => Promise<string>;
  updatesPost?: (person: string, path: string, form: URLSearchParams) => Promise<string>;
  playExtras?: (playId: string) => Promise<string>;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  return req.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { location: to, ...headers }).end();
}

function entryRow(e: Entry, isNew = false): string {
  return `<tr class="${isNew ? 'new' : ''}"><td class="mono">${e.seq}</td><td>${time(e.at.toISOString?.() ?? String(e.at))}</td><td class="mono">${esc(e.type)}${e.test ? ' <span class="badge muted">test</span>' : ''}</td><td class="mono"><a href="${e.subject.startsWith('task_') ? `/tasks/${esc(e.subject)}` : e.subject.startsWith('run_') ? `/runs/${esc(e.subject)}` : '#'}">${esc(e.subject)}</a></td><td class="mono">${esc(e.writer)}</td><td><details><summary class="muted-text">${esc(JSON.stringify(e.body).slice(0, 90))}</summary>${json(e.body)}</details></td></tr>`;
}

export function startUi(engine: Engine, port: number, ext: UiExtensions = {}): Promise<Server> {
  const people = () => engine.ws.access.people;

  const render = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const person = cookie(req, 'valor_as') ?? people()[0]?.id ?? '';
    const ctx = { person, people: people(), workspace: engine.workspace };
    const send = (title: string, active: string, body: string) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(title, active, body, ctx));
    await engine.refresh();
    const s = engine.state;

    if (req.method === 'POST') {
      const form = await readForm(req);
      if (path === '/as') return redirect(res, req.headers.referer ?? '/', { 'set-cookie': `valor_as=${encodeURIComponent(form.get('person') ?? '')}; Path=/; SameSite=Lax` });
      let m;
      try {
        if ((m = /^\/goals\/([\w-]+)\/start$/.exec(path))) {
          const input = Object.fromEntries([...form.entries()].filter(([k]) => k.startsWith('in.')).map(([k, v]) => [k.slice(3), /^\d+$/.test(v) ? Number(v) : v]));
          const run = await engine.startGoal(m[1], `person:${person}`, { input });
          return redirect(res, `/runs/${run}`);
        }
        if ((m = /^\/tasks\/([\w-]+)\/decide$/.exec(path))) {
          await engine.approve(person, m[1], form.get('decision') === 'reject' ? 'reject' : 'approve', form.get('note') || undefined);
          return redirect(res, form.get('back') ?? `/tasks/${m[1]}`);
        }
        if ((m = /^\/tasks\/([\w-]+)\/correct$/.exec(path))) {
          await engine.correct(person, {
            task: m[1],
            verdict: (form.get('verdict') as 'rework') ?? 'note',
            reasonTags: (form.get('tags') ?? '').split(',').map((t) => t.trim()).filter(Boolean),
            note: form.get('note') ?? undefined,
            reach: (form.get('reach') as 'play') ?? 'item',
          });
          return redirect(res, `/tasks/${m[1]}`);
        }
        if (path.startsWith('/updates') && ext.updatesPost) return redirect(res, await ext.updatesPost(person, path, form));
      } catch (e) {
        const msg = e instanceof RefusedError ? `Refused by the gatekeeper: ${e.reason}` : (e as Error).message;
        return send('Not allowed', '', `<h1>Not done</h1><div class="card bad">${esc(msg)}</div><p><a href="javascript:history.back()">Back</a></p>`);
      }
      res.writeHead(404).end();
      return;
    }

    if (path === '/') {
      const items = inbox(s);
      const rows = items
        .map((t) => {
          const a = t.pendingAction?.action;
          const what =
            t.status === 'awaiting_approval' && a
              ? `<div class="muted-text">Guard: ${esc(t.pendingAction?.note)}</div>${a.kind === 'message.send' ? `<div><b>To:</b> ${esc(a.params.to)}<br><b>Subject:</b> ${esc(a.params.subject)}</div><pre class="json">${esc(a.params.body)}</pre>` : json(a.params)}`
              : `<div>${esc(t.notes.at(-1)?.note ?? '')}</div>`;
          const buttons =
            t.status === 'awaiting_approval'
              ? `<button class="primary" name="decision" value="approve">Approve and send</button><button name="decision" value="reject">Reject</button>`
              : t.status === 'escalated'
                ? `<button class="primary" name="decision" value="approve">Retry</button><button name="decision" value="reject">Drop</button>`
                : `<button class="primary" name="decision" value="approve">Done</button><button name="decision" value="reject">Dismiss</button>`;
          return `<div class="card"><div class="row">${badge(t.status)}<b>${esc(t.title)}</b><a href="/tasks/${t.id}" class="muted-text mono">${t.id}</a></div>${what}
          <form method="post" action="/tasks/${t.id}/decide" class="row" style="margin-top:8px"><input type="hidden" name="back" value="/"><input name="note" placeholder="Note (optional)" size="40">${buttons}</form></div>`;
        })
        .join('');
      return send('Inbox', 'Inbox', `<h1>Inbox</h1><p class="muted-text">Waiting on a person: approvals, escalations and follow-ups. Approving writes an <span class="mono">approval.given</span> entry as you; the gatekeeper checks your role.</p>${rows || '<div class="card muted-text">Nothing waiting.</div>'}`);
    }

    if (path === '/runs') {
      const goals = Object.values(engine.ws.goals).filter((g) => !g.def.template);
      const starters = goals
        .map((g) => {
          const play = g.def.play ? engine.ws.plays[g.def.play]?.def : undefined;
          const fields = Object.entries(play?.inputs ?? {})
            .map(([k, spec]) => `<label class="muted-text">${esc(k)} <input name="in.${esc(k)}" value="${esc(g.def.input[k] ?? spec.default ?? '')}" size="14"></label>`)
            .join(' ');
          return `<form method="post" action="/goals/${g.def.id}/start" class="card"><div class="row"><b>${esc(g.def.title)}</b><span class="muted-text">play ${esc(g.def.play ?? 'none')}</span></div><div class="row" style="margin:6px 0">${fields}</div><button class="primary">Start a run</button></form>`;
        })
        .join('');
      const runs = Object.values(s.playruns)
        .filter((r) => !r.test)
        .reverse()
        .map((r) => `<tr><td class="mono"><a href="/runs/${r.id}">${r.id}</a></td><td>${esc(r.goal)}</td><td>${esc(r.play)} v${r.playVersion}</td><td>${badge(r.status)}</td><td>${Object.entries(r.steps).map(([k, v]) => `${esc(k)} ${badge(v.status)}`).join(' ')}</td><td>${time(r.startedAt)}</td></tr>`)
        .join('');
      return send('Runs', 'Runs', `<h1>Runs</h1>${starters}<h2>Play runs</h2><table><tr><th>Run</th><th>Goal</th><th>Play</th><th>Status</th><th>Steps</th><th>Started</th></tr>${runs || '<tr><td colspan=6 class="muted-text">No runs yet.</td></tr>'}</table>`);
    }

    let m;
    if ((m = /^\/runs\/([\w-]+)$/.exec(path))) {
      const r = s.playruns[m[1]];
      if (!r) return send('Not found', 'Runs', '<h1>No such run</h1>');
      const tasks = Object.values(s.tasks).filter((t) => t.playrun === r.id);
      const byStep = (step: string) =>
        tasks
          .filter((t) => t.step === step)
          .map((t) => `<tr><td class="mono"><a href="/tasks/${t.id}">${t.id}</a></td><td>${esc(t.title)}</td><td>${badge(t.status)}</td><td>${t.attempts.map((a) => `${esc(s.attempts[a].actor)} ${badge(s.attempts[a].status)}`).join('<br>')}</td></tr>`)
          .join('');
      // A goal run with no play: its turns and what each asked for, in order.
      const goalSteps = () => [...new Set(tasks.map((t) => t.step))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((st) => `<h2>${esc(st)}</h2><table><tr><th>Task</th><th>Title</th><th>Status</th><th>Attempts</th></tr>${byStep(st)}</table>`).join('');
      const steps = !r.play ? goalSteps() : engine.playOf(r).steps.map((st) => `<h2>${esc(st.id)} <span class="muted-text">${esc(st.kind)}</span> ${r.steps[st.id] ? badge(r.steps[st.id].status) : badge('waiting')}</h2>${byStep(st.id) ? `<table><tr><th>Task</th><th>Title</th><th>Status</th><th>Attempts</th></tr>${byStep(st.id)}</table>` : ''}`).join('');
      const outcomes = Object.entries(r.outcomes).map(([k, o]) => `<tr><td>${esc(k)}</td><td>${badge(o.met ? 'met' : 'missed')}</td><td>${esc(o.detail)}</td><td>${time(o.at)}</td></tr>`).join('');
      const extra = tasks.filter((t) => t.step.startsWith('outcome:')).map((t) => `<li><a href="/tasks/${t.id}">${esc(t.title)}</a> ${badge(t.status)}</li>`).join('');
      return send(r.id, 'Runs', `<h1>Run <span class="mono">${r.id}</span> ${badge(r.status)}</h1><div class="card">Goal <b>${esc(r.goal)}</b> · ${r.play ? `play <a href="/plays/${esc(r.play)}">${esc(r.play)}</a> v${r.playVersion} (${esc(r.layer)})` : 'no play: goal-led work, in turns'} · started by ${esc(r.startedBy)}${r.trigger ? ` (listener <b>${esc(r.trigger.listener)}</b>, item ${esc(r.trigger.key)})` : ''} ${json(r.input)}</div>${steps}<h2>Outcomes</h2><table><tr><th>Outcome</th><th>Result</th><th>Detail</th><th>At</th></tr>${outcomes || '<tr><td colspan=4 class="muted-text">Not checked yet.</td></tr>'}</table>${extra ? `<ul>${extra}</ul>` : ''}`);
    }

    if ((m = /^\/tasks\/([\w-]+)$/.exec(path))) {
      const t: TaskView | undefined = s.tasks[m[1]];
      if (!t) return send('Not found', '', '<h1>No such task</h1>');
      const entries = await engine.ledger.read(engine.workspace, { subject: t.id, includeTest: true });
      const attempts = t.attempts
        .map((id) => s.attempts[id])
        .map((a) => {
          const checks = a.verdicts.at(-1)?.checks.map((c) => `<div class="${c.pass ? 'check-pass' : 'check-fail'}">${esc(c.name)}${c.detail ? `: ${esc(c.detail)}` : ''}</div>`).join('') ?? '';
          return `<div class="card"><div class="row"><b class="mono">${esc(a.actor)}</b>${badge(a.status)}<span class="muted-text mono">${a.id}</span>${a.chases ? `<span class="muted-text">chased ${a.chases}×</span>` : ''}</div>${a.handoff ? `<div class="muted-text">Handoff: ${esc(a.handoff)}</div>` : ''}${a.submissions.map((x) => `<div class="muted-text">Handed in (${esc(x.phase)})${x.notes ? `: “${esc(x.notes)}”` : ''}</div>${x.output !== undefined ? json(x.output) : ''}`).join('')}${checks ? `<div style="margin-top:6px"><b>Verifier</b>${checks}</div>` : ''}</div>`;
        })
        .join('');
      const correction = t.status === 'done' ? `<h2>Correct this work</h2><form method="post" action="/tasks/${t.id}/correct" class="card row"><select name="verdict"><option value="rework">Rework</option><option value="note">Note</option><option value="reject">Reject</option><option value="approve">Approve</option></select><input name="tags" placeholder="reason tags, comma separated" size="30"><input name="note" placeholder="what was wrong" size="36"><select name="reach"><option value="item">This item only</option><option value="play">The play</option><option value="person">My preference</option></select><button>Record correction</button></form>` : '';
      return send(t.title, '', `<h1>${esc(t.title)} ${badge(t.status)}</h1><div class="card"><span class="mono">${t.id}</span> · step <b>${esc(t.step)}</b> · ${t.playrun ? `run <a class="mono" href="/runs/${t.playrun}">${t.playrun}</a>` : ''}${t.closeReason ? ` · ${esc(t.closeReason)}` : ''}${json(t.input)}</div><h2>Attempts</h2>${attempts || '<div class="card muted-text">None yet.</div>'}${correction}<h2>Trace</h2><table><tr><th>#</th><th>At</th><th>Type</th><th>Subject</th><th>Writer</th><th>Body</th></tr>${entries.map((e) => entryRow(e)).join('')}</table>`);
    }

    if (path === '/ledger') {
      const all = await engine.ledger.read(engine.workspace, { includeTest: url.searchParams.has('test') });
      const shown = all.slice(-300).reverse();
      const last = all.at(-1)?.seq ?? 0;
      const script = `<script>
const es = new EventSource('/ledger/stream?after=${last}${url.searchParams.has('test') ? '&test=1' : ''}');
es.onmessage = (ev) => { const tb = document.getElementById('rows'); tb.insertAdjacentHTML('afterbegin', ev.data); document.getElementById('count').textContent = Number(document.getElementById('count').textContent) + 1; };
</script>`;
      return send('Ledger', 'Ledger', `<h1>Ledger</h1><p class="muted-text">Every entry, newest first, as it is written. The database refuses any UPDATE or DELETE on this table: history is only ever appended. <span id="count">${all.length}</span> entries. <a href="${url.searchParams.has('test') ? '/ledger' : '/ledger?test'}">${url.searchParams.has('test') ? 'Hide' : 'Show'} test entries</a></p><table><thead><tr><th>#</th><th>At</th><th>Type</th><th>Subject</th><th>Writer</th><th>Body</th></tr></thead><tbody id="rows">${shown.map((e) => entryRow(e)).join('')}</tbody></table>${script}`);
    }

    if (path === '/ledger/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      let after = Number(url.searchParams.get('after') ?? 0);
      const includeTest = url.searchParams.has('test');
      let busy = false;
      const push = async () => {
        if (busy) return;
        busy = true;
        try {
          for (const e of await engine.ledger.read(engine.workspace, { sinceSeq: after, includeTest })) {
            res.write(`data: ${entryRow(e, true).replace(/\n/g, ' ')}\n\n`);
            after = e.seq;
          }
        } finally {
          busy = false;
        }
      };
      const stop = await engine.ledger.listen((ws) => {
        if (ws === engine.workspace) void push();
      });
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ping);
        void stop();
      });
      await push();
      return;
    }

    if (path === '/ledger.json') {
      const since = Number(url.searchParams.get('since') ?? 0);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await engine.ledger.read(engine.workspace, { sinceSeq: since, includeTest: true })));
      return;
    }

    if (path === '/plays') {
      const r = compileWorkspace(engine.ws);
      const rows = Object.values(engine.ws.plays)
        .map((p) => `<tr><td><a href="/plays/${p.def.id}">${esc(p.def.title)}</a></td><td>v${p.def.version}</td><td>${esc(p.layer)}${p.def.origin ? ` <span class="muted-text">copy of ${esc(p.def.origin.layer)} v${p.def.origin.version}</span>` : ''}</td><td>${r.errors.some((e) => e.where.startsWith(p.def.id)) ? badge('failed') : badge('passed')}</td></tr>`)
        .join('');
      const diags = [...r.errors, ...r.warnings].map((d) => `<tr><td>${badge(d.severity === 'error' ? 'failed' : 'escalated')}</td><td class="mono">${esc(d.where)}</td><td>${esc(d.message)}</td></tr>`).join('');
      return send('Plays', 'Plays', `<h1>Plays</h1><table><tr><th>Play</th><th>Version</th><th>Layer</th><th>Compiles</th></tr>${rows}</table><h2>Compiler</h2><table><tr><th></th><th>Where</th><th>Message</th></tr>${diags || '<tr><td colspan=3 class="muted-text">No errors or warnings.</td></tr>'}</table>`);
    }

    if ((m = /^\/plays\/([\w-]+)$/.exec(path))) {
      const p = engine.ws.plays[m[1]];
      if (!p) return send('Not found', 'Plays', '<h1>No such play</h1>');
      const diags = compilePlay(engine.ws, p.def).map((d) => `<div class="${d.severity === 'error' ? 'check-fail' : 'muted-text'}">${esc(d.where)}: ${esc(d.message)}</div>`).join('');
      const steps = p.def.steps.map((st) => `<tr><td class="mono">${esc(st.id)}</td><td>${esc(st.kind)}</td><td>${esc(st.title)}</td><td>${st.foreach ? `for each <span class="mono">${esc(st.foreach)}</span>` : ''}${st.when ? `<div class="muted-text">only when ${esc((Array.isArray(st.when) ? st.when : [st.when]).map((c) => `${String(c.value).replace(/[{}]/g, '')} is ${JSON.stringify(c.is)}`).join(' and '))}</div>` : ''}</td><td>${st.kind === 'agent_task' ? st.done_checks.map((c) => `<div class="mono">${esc(c.check)}</div>`).join('') : st.kind === 'action' ? `<div class="mono">${esc(st.action)} → ${esc(st.verify.check)}</div>` : ''}</td></tr>`).join('');
      const evals = engine.state.evals.filter((e) => e.play === p.def.id).slice(-30).reverse().map((e) => `<tr><td>${esc(e.version)}</td><td>${esc(e.case)}</td><td class="mono">${esc(e.actor)}</td><td>${e.score.toFixed(2)}</td><td>${esc(e.detail)}</td><td>${time(e.at)}</td></tr>`).join('');
      const extras = ext.playExtras ? await ext.playExtras(p.def.id) : '';
      const f = playFunnel(s, p.def, engine.now());
      const funnel = `<h2>Funnel</h2><div class="card"><table><tr><th>Runs started</th><th>Finished</th>${f.steps.map((x) => `<th class="mono">${esc(x.id)}</th>`).join('')}${f.outcomes.map((o) => `<th>Outcome ${esc(o.id)}</th><th>Met this week</th>`).join('')}</tr><tr><td><b>${f.started}</b></td><td>${f.finished}</td>${f.steps.map((x) => `<td>${x.done}${x.skipped ? ` <span class="muted-text">(${x.skipped} skipped)</span>` : ''}${x.failed ? ` <span class="check-fail">${x.failed} failed</span>` : ''}</td>`).join('')}${f.outcomes.map((o) => `<td>${o.met} met${o.missed ? `, <span class="check-fail">${o.missed} missed</span>` : ''}</td><td><b>${o.metThisWeek}</b></td>`).join('')}</tr></table></div>`;
      const tables = p.def.steps.map(tableHtml).join('');
      return send(p.def.title, 'Plays', `<h1>${esc(p.def.title)} <span class="muted-text">v${p.def.version}</span></h1><div class="card">Layer <b>${esc(p.layer)}</b>${p.def.origin ? ` · copy of <b>${esc(p.def.origin.layer)}</b> v${p.def.origin.version}` : ''} · <span class="mono">${esc(p.path)}</span>${diags ? `<div style="margin-top:6px">${diags}</div>` : '<div class="check-pass">compiles</div>'}</div>${funnel}<h2>Steps</h2><table><tr><th>Step</th><th>Kind</th><th>Title</th><th></th><th>Done checks</th></tr>${steps}</table>${tables}${extras}<h2>Eval scores</h2><table><tr><th>Version</th><th>Case</th><th>Actor</th><th>Score</th><th>Detail</th><th>At</th></tr>${evals || '<tr><td colspan=6 class="muted-text">No eval runs yet.</td></tr>'}</table>`);
    }

    if (path.startsWith('/updates')) {
      return send('Updates', 'Updates', ext.updatesPage ? await ext.updatesPage(person) : '<h1>Updates</h1><div class="card muted-text">No update review configured.</div>');
    }

    if (path === '/agents') {
      const rows = Object.values(engine.ws.agents)
        .map((a) => {
          const sc = s.scorecards[`${a.def.kind}:${a.def.id}`];
          return `<tr><td class="mono">${esc(a.def.kind)}:${esc(a.def.id)}</td><td>${esc(a.def.adapter.type)}</td><td>${esc(a.def.handles.join(', '))}</td><td>${a.def.rank}</td><td>${sc?.attempts ?? 0}</td><td>${sc?.passed ?? 0}</td><td>${sc?.failed ?? 0}</td><td>${sc?.timedOut ?? 0}</td><td>${sc?.breaches ? badge(`${sc.breaches} breach`) : 0}</td><td>${sc?.refusals ?? 0}</td></tr>`;
        })
        .join('');
      return send('Agents', 'Agents', `<h1>Actors and scorecards</h1><table><tr><th>Actor</th><th>Adapter</th><th>Handles</th><th>Rank</th><th>Attempts</th><th>Passed</th><th>Failed</th><th>Timed out</th><th>Breaches</th><th>Refused writes</th></tr>${rows}</table>`);
    }

    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  };

  const server = createServer((req, res) => {
    render(req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`Error: ${(e as Error).message}`);
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
