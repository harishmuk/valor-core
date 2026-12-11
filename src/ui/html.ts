export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function json(v: unknown): string {
  return `<pre class="json">${esc(JSON.stringify(v, null, 2))}</pre>`;
}

export function badge(status: string): string {
  const tone =
    { done: 'good', passed: 'good', approve: 'good', met: 'good', running: 'info', open: 'info', submitted: 'info', awaiting_approval: 'warn', escalated: 'warn', started: 'info', failed: 'bad', breach: 'bad', timed_out: 'bad', cancelled: 'muted', skipped: 'muted', rejected: 'bad', reject: 'bad', missed: 'bad' }[status] ?? 'muted';
  return `<span class="badge ${tone}">${esc(status.replace(/_/g, ' '))}</span>`;
}

export function time(iso: string): string {
  return `<time title="${esc(iso)}">${esc(iso.replace('T', ' ').slice(0, 19))}</time>`;
}

const CSS = `
:root { --fg:#1d1d1f; --muted:#6b6b70; --line:#e4e4e7; --bg:#fafafa; --card:#fff; --accent:#3b5bdb;
  --good:#2b8a3e; --goodbg:#ebfbee; --warn:#b35c00; --warnbg:#fff4e6; --bad:#c92a2a; --badbg:#fff5f5; --info:#1c4f9c; --infobg:#e7f0ff; }
* { box-sizing:border-box } body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif; color:var(--fg); background:var(--bg) }
header { display:flex; gap:20px; align-items:center; padding:12px 24px; border-bottom:1px solid var(--line); background:var(--card); position:sticky; top:0; z-index:2 }
header b { font-size:15px; letter-spacing:.02em } header nav a { color:var(--muted); text-decoration:none; margin-right:14px } header nav a.on { color:var(--fg); font-weight:600 }
header form { margin-left:auto; color:var(--muted) } main { padding:20px 24px; max-width:1180px }
h1 { font-size:20px; margin:4px 0 14px } h2 { font-size:15px; margin:22px 0 8px } a { color:var(--accent) }
.card { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:14px 16px; margin-bottom:12px }
table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:8px; overflow:hidden }
th, td { text-align:left; padding:7px 10px; border-bottom:1px solid var(--line); vertical-align:top } th { font-weight:600; color:var(--muted); font-size:12px; background:#f4f4f5 }
.badge { display:inline-block; padding:1px 8px; border-radius:10px; font-size:12px; font-weight:600 }
.good { color:var(--good); background:var(--goodbg) } .warn { color:var(--warn); background:var(--warnbg) } .bad { color:var(--bad); background:var(--badbg) }
.info { color:var(--info); background:var(--infobg) } .muted { color:var(--muted); background:#f1f1f3 }
pre.json { margin:6px 0 0; padding:8px 10px; background:#f6f6f7; border-radius:6px; font-size:12px; max-height:260px; overflow:auto; white-space:pre-wrap }
button { font:inherit; padding:5px 12px; border-radius:6px; border:1px solid var(--line); background:var(--card); cursor:pointer } button.primary { background:var(--accent); color:#fff; border-color:var(--accent) }
input, select, textarea { font:inherit; padding:5px 8px; border:1px solid var(--line); border-radius:6px } .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
.muted-text { color:var(--muted) } .check-pass::before { content:"✓ "; color:var(--good) } .check-fail::before { content:"✗ "; color:var(--bad) } .check-fail { color:var(--bad) }
.mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px } .new { animation: flash 1.6s ease-out } @keyframes flash { from { background:#fff3bf } to { background:transparent } }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:12px }
`;

export function page(title: string, active: string, body: string, ctx: { person: string; people: { id: string; name: string; roles: string[] }[]; workspace: string }): string {
  const nav = [
    ['/', 'Inbox'],
    ['/runs', 'Runs'],
    ['/ledger', 'Ledger'],
    ['/plays', 'Plays'],
    ['/updates', 'Updates'],
    ['/agents', 'Agents'],
  ]
    .map(([href, label]) => `<a href="${href}" class="${active === label ? 'on' : ''}">${label}</a>`)
    .join('');
  const who = ctx.people.map((p) => `<option value="${esc(p.id)}" ${p.id === ctx.person ? 'selected' : ''}>${esc(p.name)} (${esc(p.roles.join(', '))})</option>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · VALOR</title><style>${CSS}</style></head>
<body><header><b>VALOR</b><span class="muted-text">${esc(ctx.workspace)}</span><nav>${nav}</nav>
<form method="post" action="/as">Acting as <select name="person" onchange="this.form.submit()">${who}</select></form></header>
<main>${body}</main></body></html>`;
}
