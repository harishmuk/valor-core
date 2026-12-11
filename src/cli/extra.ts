import { Engine } from '../runtime/engine.js';
import { UiExtensions } from '../ui/server.js';
import { Changes, Proposal } from '../runtime/changes.js';
import { meanScore, replay, runEvals } from '../runtime/evals.js';
import { badge, esc, json } from '../ui/html.js';
import { makeEngine } from './main.js';
import { Learn } from '../runtime/learn.js';
import { Planner } from '../runtime/planner.js';

type Cmd = (ws: string, pos: string[], flags: Record<string, string | true>, sets: Record<string, string>) => Promise<void>;

/** Commands added by later build steps: evals, replay, copy and own, company updates, Learn, the planner. */
export const extraCommands: Record<string, Cmd> = {
  async eval(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    const play = engine.ws.plays[pos[1]]?.def;
    if (!play) throw new Error(`No play ${pos[1]}`);
    const r = await runEvals(engine, play, { actor: typeof flags.actor === 'string' ? flags.actor : undefined });
    for (const x of r) console.log(`${x.case.padEnd(16)} ${x.actor.padEnd(22)} ${x.score.toFixed(2)}  ${x.detail}`);
    console.log(`mean ${meanScore(r).toFixed(2)}`);
  },
  async replay(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    const changes = new Changes(engine);
    const play = typeof flags.proposal === 'string' ? changes.candidate(flags.proposal) : engine.ws.plays[pos[1]]?.def;
    if (!play) throw new Error('Name a play, or --proposal <id>');
    console.log(JSON.stringify(await replay(engine, play), null, 2));
  },
  async copy(ws, pos) {
    const engine = await makeEngine(ws);
    console.log(new Changes(engine).copyPlay(pos[1]));
  },
  async update(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    const changes = new Changes(engine);
    const up = changes.companyUpdate(pos[1]);
    if (!up) return console.log('No company update.');
    for (const c of up.changes) console.log(`${c.conflict ? 'CLASH' : 'clean'}  ${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}${c.local !== undefined ? ` (yours: ${JSON.stringify(c.local)})` : ''}`);
    if (flags.propose) console.log(`proposal ${changes.proposeCompanyUpdate(pos[1]).id}`);
  },
  async check(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    const p = await new Changes(engine).check(pos[1], { actor: typeof flags.actor === 'string' ? flags.actor : undefined });
    console.log(JSON.stringify(p.checks, null, 2));
  },
  async 'approve-change'(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    const p = await new Changes(engine).approve(String(flags.as), pos[1]);
    console.log(`${p.id} ${p.status}`);
  },
  async learn(ws, _pos, flags) {
    const engine = await makeEngine(ws, flags);
    for (const p of await new Learn(engine).run({ actor: typeof flags.actor === 'string' ? flags.actor : undefined })) console.log(`${p.id} ${p.title}: ${new Changes(engine).blockers(p) ?? 'ready for approval'}`);
  },
  async plan(ws, pos, flags) {
    const engine = await makeEngine(ws, flags);
    console.log(await new Planner(engine).start(pos[1], flags.as ? `person:${flags.as}` : 'runtime:loop'));
  },
};

function proposalCard(p: Proposal, changes: Changes): string {
  const blockers = changes.blockers(p);
  const checks = p.checks
    ? `<div class="grid" style="margin-top:8px">
        <div><b>Compiler</b>${p.checks.compile.length ? p.checks.compile.map((d) => `<div class="${d.severity === 'error' ? 'check-fail' : 'muted-text'}">${esc(d.where)}: ${esc(d.message)}</div>`).join('') : '<div class="check-pass">compiles</div>'}</div>
        <div><b>Evals</b><div>this version ${meanScore(p.checks.evals).toFixed(2)} · current ${meanScore(p.checks.current).toFixed(2)}</div>${p.checks.evals.map((e) => `<div class="${e.score >= 1 ? 'check-pass' : 'check-fail'}">${esc(e.case)}: ${e.score.toFixed(2)} ${esc(e.detail)}</div>`).join('')}</div>
        <div><b>Replay on history</b><div>${p.checks.replay.runs} runs, ${p.checks.replay.attemptsChecked} results re-checked</div><div>${p.checks.replay.sameVerdict} same verdict</div>${p.checks.replay.newlyFailing.map((f) => `<div class="check-fail">would now fail: ${esc(f.step)} (${esc(f.detail)})</div>`).join('')}${p.checks.replay.newlyPassing.map((f) => `<div class="check-pass">would now pass: ${esc(f.step)}</div>`).join('')}<div class="muted-text">${p.checks.replay.approvalsNeeded} approvals it would ask people for</div></div>
      </div>`
    : '';
  const table = p.company
    ? `<table style="margin-top:8px"><tr><th>Bring in</th><th>Change</th><th>Was (v${p.company.fromVersion})</th><th>Company v${p.company.toVersion}</th><th>Yours now</th></tr>${p.company.changes
        .map(
          (c) =>
            `<tr><td><input type="checkbox" name="sel" value="${esc(c.path)}" ${p.company!.selected.includes(c.path) ? 'checked' : ''} ${p.status !== 'open' ? 'disabled' : ''}></td><td class="mono">${esc(c.path)} ${c.conflict ? badge('escalated').replace('escalated', 'clashes with yours') : ''}</td><td>${json(c.from)}</td><td>${json(c.to)}</td><td>${c.local !== undefined ? json(c.local) : '<span class="muted-text">unchanged</span>'}</td></tr>`,
        )
        .join('')}</table>`
    : '';
  const actions =
    p.status === 'open'
      ? `<div class="row" style="margin-top:10px">${p.company ? '<button name="do" value="select">Save selection</button>' : ''}<button name="do" value="check">Check: compile, evals, replay</button><button class="primary" name="do" value="approve" ${blockers ? 'disabled' : ''}>Approve</button><button name="do" value="reject">Reject</button>${blockers ? `<span class="muted-text">${esc(blockers)}</span>` : ''}</div>`
      : '';
  return `<form method="post" action="/updates/${p.id}" class="card"><div class="row">${badge(p.status === 'open' ? 'open' : p.status === 'approved' ? 'approve' : 'reject')}<b>${esc(p.title)}</b><span class="muted-text">${esc(p.source)} change to ${esc(p.play)} v${p.baseVersion}${p.decidedBy ? ` · decided by ${esc(p.decidedBy)}` : ''}</span></div>${p.reason ? `<div class="muted-text">${esc(p.reason)}</div>` : ''}${table}${checks}${actions}</form>`;
}

export function uiExtensions(engine: Engine): UiExtensions {
  const changes = new Changes(engine);
  return {
    async updatesPage() {
      const offers = Object.values(engine.ws.plays)
        .map((p) => ({ p, up: changes.companyUpdate(p.def.id) }))
        .filter((x) => x.up && !changes.list().some((q) => q.status === 'open' && q.play === x.p.def.id && q.source === 'company'))
        .map(({ p, up }) => `<form method="post" action="/updates/new" class="card row"><input type="hidden" name="play" value="${esc(p.def.id)}">${badge('open')}<b>${esc(up!.layer)} shipped ${esc(p.def.id)} v${up!.toVersion}</b><span class="muted-text">your copy came from v${up!.fromVersion}; ${up!.changes.length} change(s), ${up!.changes.filter((c) => c.conflict).length} clash with yours</span><button class="primary">Review</button></form>`)
        .join('');
      const props = changes.list().map((p) => proposalCard(p, changes)).join('');
      return `<h1>Updates</h1><p class="muted-text">Every change, local or from the company, is checked, replayed on history and approved before it goes live. Nothing below your layer is locked: bring in what you want and leave the rest.</p>${offers}${props || (offers ? '' : '<div class="card muted-text">No updates or proposals.</div>')}`;
    },
    async updatesPost(person, path, form) {
      if (path === '/updates/new') {
        changes.proposeCompanyUpdate(String(form.get('play')));
        return '/updates';
      }
      const id = path.split('/')[2];
      const what = form.get('do');
      if (what === 'select') changes.select(id, form.getAll('sel'));
      else if (what === 'check') await changes.check(id);
      else if (what === 'approve') await changes.approve(person, id, form.get('note') ?? undefined);
      else if (what === 'reject') await changes.reject(person, id);
      return '/updates';
    },
    async playExtras(playId) {
      const d = engine.ws.plays[playId];
      const up = changes.companyUpdate(playId);
      const own = d.layer === engine.ws.name;
      return `<div class="card">${own ? `This workspace owns this copy.${up ? ` <a href="/updates">${esc(up.layer)} has v${up.toVersion}: review the update</a>` : ''}` : `Inherited from <b>${esc(d.layer)}</b>. Copy it into this workspace to change it: <span class="mono">valor copy . ${esc(playId)}</span>`}</div>`;
    },
  };
}
