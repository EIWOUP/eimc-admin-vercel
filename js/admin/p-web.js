'use strict';
/* Web terminal: is its server well, and who uses the browser instead of the Windows app.
   Reads /api/q?v=web. The server reports about itself once a minute (eimc-web/webhealth.py -> the website's
   /api/app/status -> eimc.web_status); "Answering" is asked live, through the address customers use.
   Who sees the button is set in Releases & access. */
import { $, api, html, put, icon, num, ago, date, dtime, dshort, avatar, countUp } from './core.js';
import { barChart, barList } from './charts.js';

let D, timer;
const LATE = 180;                                  // s without a report: something is wrong
const MODE = { off: ['Off', 'mute', 'no customer sees the button'], testers: ['Testers', 'warn', 'only listed testers see the button'], everyone: ['Everyone', 'ok', 'every customer with a plan sees the button'] };
const FEED = { connected: ['Connected', 'ok'], idle: ['Waiting for a viewer', 'mute'], waiting: ['Waiting for the market', 'mute'], connecting: ['Connecting', 'warn'], reconnecting: ['Reconnecting', 'warn'], error: ['Not connected', 'bad'] };

const span = s => (s >= 172800 ? `${Math.floor(s / 86400)} days` : s >= 7200 ? `${Math.floor(s / 3600)} hours` : `${Math.max(1, Math.round(s / 60))} min`);
const kpi = (ic, label, value, sub, tone = '') => html`<div class="card kpi lit"><div class="kpi-l">${icon(ic)}${label}</div>
  <div class="kpi-v"><span style="${tone ? `color:${tone}` : ''}">${value}</span></div><div class="kpi-d"><span>${sub}</span></div></div>`;
const row = (label, value, note = '') => html`<div><span>${label}</span><b>${value}${note ? html` <small>${note}</small>` : ''}</b></div>`;

/* the one sentence on top: what is wrong, or that nothing is */
function verdict(d) {
  const s = d.status, x = s?.data || {};
  if (d.answers.ok === false) return ['bad', html`<b>The web terminal is not answering.</b> ${d.answers.error} Customers on phones and Macs cannot open it. The Windows app is not affected.`];
  if (!s) return ['', html`<b>No report from the server yet.</b> It sends one every minute.`];
  if (s.age > LATE) return ['warn', html`<b>The server last reported ${ago(s.at)}.</b> It should report every minute. ${d.answers.ok ? 'The address still answers, so the numbers below are old.' : ''}`];
  if (!x.service) return ['warn', html`<b>The server is not signed in to its own EIMC account.</b> Customers can sign in, but live prices do not move for them yet.`];
  if (x.errors1h > 0) return ['warn', html`<b>${num(x.errors1h)} server error${x.errors1h === 1 ? '' : 's'} in the last hour.</b> The details are in the server's log.`];
  if (x.busy1h > 0) return ['warn', html`<b>${num(x.busy1h)} "busy" answer${x.busy1h === 1 ? '' : 's'} in the last hour.</b> The market-data server could not answer in time; the chart tries again by itself.`];
  return ['ok', html`<b>Everything is well.</b> The address answers and the server reports every minute.`];
}

function top(d) {
  const s = d.status, x = s?.data || {}, old = !s || s.age > LATE, v = verdict(d), t = d.totals;
  const mem = x.memTotal ? Math.round(x.memUsed / x.memTotal * 100) : null, load = x.load != null && x.cpus ? Math.round(x.load / x.cpus * 100) : null;
  const feed = FEED[x.feed] || ['—', 'mute'], none = '—';
  return html`
  <div class="nt ${v[0]}">${icon(v[0] === 'ok' ? 'check' : v[0] ? 'alert' : 'info')}<span>${v[1]}</span></div>
  <div class="g g4 mt20">
    ${kpi('pulse', 'Web server', d.answers.ok == null ? none : d.answers.ok ? 'Up' : 'Down', d.answers.ok ? `answered in ${num(d.answers.ms)} ms` : d.answers.error || 'not asked', d.answers.ok === false ? 'var(--red-t)' : '')}
    ${kpi('users', 'Online now', old ? none : num(x.online), old ? 'no fresh report' : `${num(x.browsers)} browser${x.browsers === 1 ? '' : 's'} open`)}
    ${kpi('alert', '"Busy" answers, 24 h', old ? none : num(x.busy24h), old ? 'no fresh report' : x.lastBusyAt ? `last ${ago(x.lastBusyAt)}` : 'none since it started', !old && x.busy1h ? 'var(--heat-t)' : '')}
    ${kpi('globe', 'Customers by browser', num(t.web_users), `${num(t.pc_users)} on Windows`)}
  </div>
  <div class="g g2 mt20">
    <div class="card lit"><div class="card-h"><h2>${icon('monitor')} Server</h2><small>${s ? `reported ${ago(s.at)}` : 'no report yet'}</small></div>
      <div class="kvs">${row('Live prices', html`<i class="st-pill ${old ? 'mute' : feed[1]}" style="font-style:normal">${old ? 'Unknown' : feed[0]}</i>`)}
        ${row('Its own EIMC account', old ? html`<i class="st-pill mute" style="font-style:normal">Unknown</i>` : x.service ? html`<i class="st-pill ok" style="font-style:normal">Signed in</i>` : html`<i class="st-pill warn" style="font-style:normal">Not signed in</i>`)}
        ${row('Running for', x.startedAt && !old ? span((Date.now() - new Date(x.startedAt)) / 1000) : none)}
        ${row('Processor', load == null || old ? none : `${num(load)}%`, x.cpus && !old ? `of ${x.cpus} cores` : '')}
        ${row('Memory', mem == null || old ? none : `${mem}%`, mem == null || old ? '' : `of ${(x.memTotal / 1073741824).toFixed(1)} GB`)}
        ${row('Saved sign-ins', old ? none : num(x.signedIn), old ? '' : 'browsers')}
        ${row('Asked too fast, 1 h', old ? none : num(x.slow1h), old ? '' : 'told to wait')}
        ${row('Version', x.version || none, x.build ? x.build.slice(0, 8) : '')}</div></div>
    <div class="card lit"><div class="card-h"><h2>${icon('eye')} Who sees the button</h2><div class="r"><span class="st-pill ${MODE[d.policy.web_terminal][1]}">${MODE[d.policy.web_terminal][0]}</span></div></div>
      <p class="mini" style="margin:0 0 16px">Now: ${MODE[d.policy.web_terminal][2]}${d.policy.web_terminal === 'testers' ? ` (${num(d.policy.testers)} listed)` : ''}.</p>
      <div class="kvs">${row('Used the browser this week', num(t.web_week), 'customers')}${row('Used Windows this week', num(t.pc_week), 'customers')}
        ${row('Browsers signed in', num(t.browsers))}${row('PCs signed in', num(t.pcs))}</div>
      <div class="qa mt20"><a class="btn btn-sm" href="#/access">${icon('shield')}Change who sees it</a>${d.url ? html`<a class="btn btn-sm btn-quiet" href="${d.url}" target="_blank" rel="noopener">${icon('ext')}Open web terminal</a>` : ''}</div></div>
  </div>`;
}

export async function render(root) {
  D = await api.get('web');
  put(root, html`
  <div class="ph"><div><h1>Web <em>terminal</em></h1><p>The browser version for phones, Macs and any computer: its server, and who uses it</p></div></div>
  <div id="wb-top">${top(D)}</div>
  <div class="g g21 mt20">
    <div class="card lit"><div class="card-h"><h2>Customers per day</h2><small>last 30 days, by what they used</small></div><div id="wb-days"></div>
      <div class="lgd"><span style="--c:var(--c1)"><i></i>Browser</span><span style="--c:var(--c2)"><i></i>Windows app</span></div></div>
    <div class="card lit"><div class="card-h"><h2>Browsers on</h2><small>signed in now</small></div><div id="wb-kinds">${D.kinds.length ? '' : html`<div class="empty-s">No browser is signed in</div>`}</div></div>
  </div>
  <div class="card flush lit mt20"><div class="card-h" style="padding:20px 22px 0"><h2>Browser sign-ins</h2><small>the last 100, newest first</small></div>
    <div class="dt-w"><table class="tbl"><thead><tr><th>Customer</th><th>Browser</th><th>Last IP</th><th>First seen</th><th>Last seen</th><th>State</th></tr></thead><tbody>
    ${D.recent.length ? D.recent.map(r => html`<tr><td><a class="who" href="#/users/${r.user_id}?tab=licence">${avatar(r.full_name)}<div><b>${r.full_name}</b><small class="mono">${r.client_id}</small></div></a></td>
      <td>${r.label || 'Browser'}</td><td class="mono">${r.ip || '—'}</td><td class="nw">${date(r.first_seen)}</td><td class="nw" title="${dtime(r.last_seen)}">${ago(r.last_seen)}</td>
      <td>${r.blocked ? html`<span class="st-pill bad">Blocked</span>` : r.revoked ? html`<span class="st-pill mute">Signed out</span>` : html`<span class="st-pill ok">Active</span>`}</td></tr>`)
      : html`<tr><td colspan="6"><div class="empty-s">Nobody has signed in with a browser yet</div></td></tr>`}</tbody></table></div></div>`);
}

export function mounted(view, ctx) {
  countUp(view);
  barChart($('#wb-days', view), { labels: D.days.map(x => x.day), height: 220, xfmt: (s, long) => (long ? new Date(s).toDateString() : dshort(s)),
    series: [{ name: 'Browser', values: D.days.map(x => x.web), color: 'var(--c1)' }, { name: 'Windows app', values: D.days.map(x => x.windows), color: 'var(--c2)' }] });
  if (D.kinds.length) barList($('#wb-kinds', view), D.kinds.map(k => ({ label: k.k, value: k.n })), { color: 'var(--c1)' });
  clearInterval(timer);
  timer = setInterval(async () => {                  // the server reports once a minute
    if (document.hidden || !ctx.isCurrent()) return;
    try { D = await api.get('web'); const box = $('#wb-top'); if (box && ctx.isCurrent()) put(box, top(D)); } catch { /* the next one tries again */ }
  }, 30000);
  ctx.onLeave(() => clearInterval(timer));
}
