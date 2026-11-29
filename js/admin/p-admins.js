'use strict';
/* Admin activity: the EIMC-Admin operators, every sign-in and session, and everything each one
   did: changes (with before and after), SQL statements, pages opened, failed sign-ins.
   Reads /api/q?v=adminActivity (tables admin_accounts, admin_sessions, admin_activity). */
import { $, $$, api, html, put, icon, num, ago, dtime, avatar, cap, act, modal, confirmBox, copy, countUp, toast } from './core.js';
import { dataTable } from './table.js';
import { barChart } from './charts.js';

let D, CTX, tab = 'all';
const TABS = [['all', 'Everything'], ['changes', 'Changes'], ['sessions', 'Sign-ins & sessions'], ['sql', 'SQL console'], ['views', 'Pages opened'], ['failed', 'Failed sign-ins']];

const ua = s => {
  s = s || '';
  const b = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : /node/i.test(s) ? 'Script' : s ? 'Browser' : '—';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iPhone' : /Mac OS/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${b} on ${os}` : b;
};
const place = r => [r.city, r.region, r.country].filter(Boolean).join(', ');
const from = r => [r.ip, place(r)].filter(Boolean).join(' · ') || '—';
const exact = d => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }) + ' IST' : '—');
const dur = ms => { if (ms == null || ms < 0) return '—'; const m = Math.round(ms / 60000); if (m < 1) return 'under a minute'; if (m < 60) return `${m} min`; const h = Math.floor(m / 60); return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`; };

/* plain words for every recorded action */
const ACT = {
  signed_in: 'Signed in', signed_out: 'Signed out', login_bad_password: 'Wrong password', login_unknown_id: 'Unknown admin ID',
  login_locked: 'Blocked: too many attempts', login_disabled: 'Disabled account tried to sign in', login_empty: 'Empty sign-in',
  sql_read: 'Ran a read-only query', sql_write: 'Ran a query that changes data',
  updateUser: 'Edited a customer account', updateProfile: 'Edited a customer profile', updatePrefs: 'Changed notification settings',
  setPassword: 'Set a customer password', signOutEverywhere: 'Signed a customer out everywhere', revokeSession: 'Ended a customer session',
  unlock: 'Unlocked a customer sign-in', setTwoFactor: 'Changed two-factor sign-in', deleteUser: 'Deleted a customer', createUser: 'Created a customer',
  saveSubscription: 'Changed a subscription', extend: 'Extended access', subQuick: 'Quick subscription change', removePlan: 'Removed a plan',
  abuseReview: 'Marked abuse flags reviewed', licence: 'Changed a licence', device: 'Changed a PC', deviceEdit: 'Edited a PC',
  policySave: 'Changed the version policy', relaySwitch: 'Switched live data', relayKick: 'Disconnected relay users', relayRestart: 'Restarted the relay data link',
  relayDeep: 'Changed the 200-level list', relayAlertAck: 'Acknowledged a relay alert', serviceSave: 'Changed service status',
  releaseSave: 'Saved a release', releaseDelete: 'Deleted a release', noticeSave: 'Saved a notice', noticeEnd: 'Ended a notice', noticeDelete: 'Deleted a notice',
  houseToken: 'Saved the house data token', houseTokenClear: 'Cleared the house data token', paymentMethodSave: 'Saved a payment method',
  paymentMethod: 'Changed a payment method', orderStatus: 'Changed an order status', orderEdit: 'Edited an order', createOrder: 'Created an order',
  ticketReply: 'Replied to a ticket', ticketSet: 'Changed a ticket', ticketDelete: 'Deleted a ticket', ideaSave: 'Saved an idea', ideaDelete: 'Deleted an idea',
  planSave: 'Changed a plan', planCreate: 'Created a plan', planFeature: 'Changed plan features', notify: 'Sent email / push', audience: 'Counted an audience',
  previewEmail: 'Previewed an email', noteDelete: 'Deleted a customer message', noteRead: 'Marked a message read', rowSave: 'Edited a database row',
  rowDelete: 'Deleted a database row', adminSessionEnd: 'Ended an admin session', adminSignOutAll: "Ended an admin's sessions",
  adminStatus: 'Changed an admin account', adminPassword: 'Changed own admin password',
};
const PAGE = { overview: 'Overview', activity: 'Activity', users: 'Users', user: 'a customer', subs: 'Subscriptions', orders: 'Orders', tickets: 'Support',
  ticket: 'a ticket', ideas: 'Ideas', plans: 'Plans', messages: 'Email & push', tables: 'Database', table: 'a database table', search: 'Search',
  access: 'Releases & access', cutoff: 'Cut-off preview', market: 'Market data', relay: 'Relay server', relayHistory: 'Relay history', abuse: 'Abuse flags',
  adminActivity: 'Admin activity' };
const label = r => (r.kind === 'view' && PAGE[r.action] ? `Opened ${PAGE[r.action]}` : ACT[r.action] || cap(String(r.action).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()));
const KIND = { login: ['ok', 'Sign-in'], logout: ['mute', 'Sign-out'], login_failed: ['bad', 'Failed sign-in'], change: ['vio', 'Change'], sql: ['warn', 'SQL'], view: ['info', 'View'] };
const kindPill = k => html`<span class="st-pill ${KIND[k]?.[0] || 'mute'}">${KIND[k]?.[1] || k}</span>`;
const short = v => { const s = typeof v === 'object' ? JSON.stringify(v) : String(v ?? '—'); return s.length > 40 ? `${s.slice(0, 40)}…` : s; };

function summary(r) {
  const d = r.details || {};
  if (r.kind === 'sql') return d.sql ? d.sql.replace(/\s+/g, ' ').slice(0, 110) : '';
  if (r.kind === 'login_failed') return `typed ${r.admin_id || '—'}`;
  if (r.kind === 'login') return d.remember ? 'kept signed in for 7 days' : 'session of 12 hours';
  if (r.kind === 'view') return d && Object.keys(d).length ? Object.entries(d).map(([k, v]) => `${k}: ${short(v)}`).join(' · ') : '';
  if (d.changes) return Object.entries(d.changes).slice(0, 3).map(([k, [a, b]]) => `${k}: ${short(a)} → ${short(b)}`).join(' · ') + (Object.keys(d.changes).length > 3 ? ` · +${Object.keys(d.changes).length - 3} more` : '');
  if (d.removed) return 'row removed';
  return '';
}
const who = r => (r.admin_account_id || r.full_name
  ? html`<div class="who">${avatar(r.full_name || r.admin_id || '?', 'sm')}<div><b>${r.full_name || 'Unknown'}</b><small>${r.admin_id || ''}</small></div></div>`
  : html`<div class="who">${avatar('?', 'sm')}<div><b class="muted">No such admin</b><small>${r.admin_id || 'nothing typed'}</small></div></div>`);
const target = r => (r.target_user_id
  ? html`<a href="#/users/${r.target_user_id}">${r.target_name || `user ${r.target_user_id}`}</a><small class="mono">${r.target_client_id || ''}</small>`
  : r.target ? html`<span>${r.target}</span>` : html`<span class="muted">—</span>`);
const SESSION = { active: ['ok', 'Signed in now'], signed_out: ['mute', 'Signed out'], expired: ['mute', 'Expired'], revoked: ['warn', 'Ended by an admin'], disabled: ['bad', 'Account disabled'] };
const sessState = s => (s.ended_at ? s.end_reason || 'expired' : 'active');

export async function render(root, ctx) {
  CTX = ctx;
  D = await api.get('adminActivity');
  const me = D.me || {};
  const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const changesToday = D.activity.filter(r => (r.kind === 'change' || r.kind === 'sql') && new Date(r.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) === todayIst).length;
  const open = D.sessions.filter(s => !s.ended_at);
  const fails24 = D.activity.filter(r => r.kind === 'login_failed' && Date.now() - new Date(r.at) < 864e5).length;
  const active = D.admins.filter(a => a.status === 'active').length;

  put(root, html`
  <div class="ph"><div><h1>Admin <em>activity</em></h1><p>Every sign-in, change, SQL statement and page opened by an EIMC-Admin operator, with who, when, from where and what changed. Passwords and tokens are never recorded.</p></div></div>
  <div class="g g4">
    <div class="card kpi lit"><div class="kpi-l">${icon('users')}Admin accounts</div><div class="kpi-v"><span data-count="${active}">0</span><small>/ ${D.admins.length}</small></div><div class="kpi-d"><span>active / all</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon('monitor')}Signed in now</div><div class="kpi-v"><span data-count="${open.length}">0</span></div><div class="kpi-d"><span>${num(new Set(open.map(s => s.admin_account_id)).size)} operator${new Set(open.map(s => s.admin_account_id)).size === 1 ? '' : 's'}</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon('edit')}Changes today</div><div class="kpi-v"><span data-count="${changesToday}">0</span></div><div class="kpi-d"><span>${num(D.admins.reduce((n, a) => n + a.changes_7d, 0))} in 7 days</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon(fails24 ? 'alert' : 'shield')}Failed sign-ins</div><div class="kpi-v"><span data-count="${fails24}">0</span></div><div class="kpi-d"><span>last 24 hours</span></div></div>
  </div>

  <div class="g g2 mt20 aa-admins">${D.admins.map(a => {
    const self = String(a.id) === String(me.accountId);
    return html`<div class="card lit aa-admin ${a.status !== 'active' ? 'off' : ''}">
      <div class="aa-top">${avatar(a.full_name)}<div class="aa-name"><b>${a.full_name}</b>
        <button type="button" class="mono aa-id" data-copy="${a.admin_id}" title="Copy admin ID">${a.admin_id}</button></div>
        <span class="st-pill ${a.status === 'active' ? (a.open_sessions ? 'ok' : 'mute') : 'bad'}">${a.status !== 'active' ? 'Disabled' : a.open_sessions ? 'Signed in' : 'Signed out'}</span>${self ? html`<span class="st-pill vio">You</span>` : ''}</div>
      <div class="kvs aa-kvs">
        <div><span>Last sign-in</span><b title="${exact(a.last_login_at)}">${a.last_login_at ? `${dtime(a.last_login_at)} · ${ago(a.last_login_at)}` : 'Never'}</b></div>
        <div><span>From</span><b>${[a.last_login_ip, [a.last_city, a.last_region, a.last_country].filter(Boolean).join(', ')].filter(Boolean).join(' · ') || '—'}</b></div>
        <div><span>Device</span><b>${a.last_ua ? ua(a.last_ua) : '—'}</b></div>
        <div><span>Last action</span><b>${a.last_action_at ? ago(a.last_action_at) : '—'}</b></div>
        <div><span>Open sessions</span><b>${num(a.open_sessions)} <small class="muted">of ${num(a.sessions_all)} sign-ins</small></b></div>
        <div><span>Changes</span><b>${num(a.changes_7d)} <small class="muted">in 7 days · ${num(a.changes_all)} all time</small></b></div>
        <div><span>Failed sign-ins, 24 h</span><b ${a.fails_24h ? 'style="color:var(--red-t)"' : ''}>${num(a.fails_24h)}</b></div>
        <div><span>Password changed</span><b>${dtime(a.password_changed_at)}</b></div>
      </div>
      <div class="btns aa-btns">
        <button type="button" class="btn btn-sm" data-filter="${a.id}">${icon('search')}Show activity</button>
        ${a.open_sessions ? html`<button type="button" class="btn btn-sm" data-endall="${a.id}">${icon('out')}End ${a.open_sessions === 1 ? 'session' : 'sessions'}</button>` : ''}
        ${self ? html`<button type="button" class="btn btn-sm" data-mypw>${icon('key')}Change my password</button>`
          : html`<button type="button" class="btn btn-sm ${a.status === 'active' ? 'btn-quiet' : ''}" data-status="${a.id}" data-to="${a.status === 'active' ? 'disabled' : 'active'}">${icon(a.status === 'active' ? 'ban' : 'unlock')}${a.status === 'active' ? 'Disable' : 'Enable'}</button>`}
      </div></div>`;
  })}</div>

  <div class="card lit mt20"><div class="card-h"><h2>Admin activity per day</h2><small>last 30 days · changes, sign-ins and failed sign-ins</small></div><div id="aa-days"></div></div>

  <div class="tabs mt20" id="aa-tabs"><span class="ink"></span>${TABS.map(([k, l]) => html`<button type="button" data-t="${k}" class="${k === tab ? 'on' : ''}">${l} <em>${count(k)}</em></button>`)}</div>
  <div id="aa-pane"></div>`);
}

function rowsFor(k) {
  if (k === 'changes') return D.activity.filter(r => r.kind === 'change');
  if (k === 'sql') return D.activity.filter(r => r.kind === 'sql');
  if (k === 'views') return D.activity.filter(r => r.kind === 'view');
  if (k === 'failed') return D.activity.filter(r => r.kind === 'login_failed');
  return D.activity;
}
const count = k => (k === 'sessions' ? D.sessions.length : rowsFor(k).length);

let table = null;
export function mounted(view, ctx) {
  countUp(view);
  const days = [];
  for (let i = 29; i >= 0; i--) days.push(new Date(Date.now() - i * 864e5).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
  const byDay = new Map(D.daily.map(d => [d.day, d]));
  barChart($('#aa-days', view), { labels: days, height: 170, xfmt: s => new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }),
    series: [{ name: 'Changes', values: days.map(d => byDay.get(d)?.changes || 0), color: 'var(--c1)' },
      { name: 'Sign-ins', values: days.map(d => byDay.get(d)?.logins || 0), color: 'var(--c2)' },
      { name: 'Failed sign-ins', values: days.map(d => byDay.get(d)?.fails || 0), color: 'var(--red)' }] });

  const ink = () => { const on = $('#aa-tabs .on', view), ik = $('#aa-tabs .ink', view); ik.style.left = on.offsetLeft + 'px'; ik.style.width = on.offsetWidth + 'px'; };
  requestAnimationFrame(ink);
  $$('#aa-tabs [data-t]', view).forEach(b => b.addEventListener('click', () => { tab = b.dataset.t; $$('#aa-tabs [data-t]', view).forEach(x => x.classList.toggle('on', x === b)); ink(); show(view); }));
  show(view);

  $$('[data-copy]', view).forEach(b => b.addEventListener('click', () => copy(b.dataset.copy, 'Admin ID copied')));
  $$('[data-filter]', view).forEach(b => b.addEventListener('click', () => {
    const a = D.admins.find(x => String(x.id) === b.dataset.filter);
    if (tab === 'sessions') { tab = 'all'; $$('#aa-tabs [data-t]', view).forEach(x => x.classList.toggle('on', x.dataset.t === 'all')); ink(); show(view); }
    table?.setChip(`a${a.id}`);
    $('#aa-tabs', view).scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  $$('[data-endall]', view).forEach(b => b.addEventListener('click', async () => {
    const a = D.admins.find(x => String(x.id) === b.dataset.endall);
    const self = String(a.id) === String(D.me?.accountId);
    if (!await confirmBox(`End ${a.full_name}'s sessions?`, self ? 'This signs you out here too.' : 'They are signed out of EIMC-Admin on every device at once.', { label: 'End sessions', danger: true })) return;
    const r = await act(b, () => api.do('adminSignOutAll', a.id), x => `${x.ended} session${x.ended === 1 ? '' : 's'} ended`).catch(() => null);
    if (r?.self) return location.replace('index.html');
    if (r) again();
  }));
  $$('[data-status]', view).forEach(b => b.addEventListener('click', async () => {
    const a = D.admins.find(x => String(x.id) === b.dataset.status), to = b.dataset.to;
    if (!await confirmBox(to === 'disabled' ? `Disable ${a.full_name}?` : `Enable ${a.full_name}?`,
      to === 'disabled' ? 'They are signed out at once and cannot sign in until enabled again. Their history stays.' : 'They can sign in again with their admin ID and password.',
      { label: to === 'disabled' ? 'Disable' : 'Enable', danger: to === 'disabled' })) return;
    if (await act(b, () => api.do('adminStatus', a.id, to), to === 'disabled' ? 'Account disabled' : 'Account enabled').catch(() => null)) again();
  }));
  $('[data-mypw]', view)?.addEventListener('click', async () => {
    const r = await modal({ title: 'Change my password', text: 'Your other signed-in devices are signed out. This device stays signed in.',
      body: html`<div class="fld wide"><label>Current password</label><input name="cur" type="password" autocomplete="current-password" required></div>
        <div class="fld wide"><label>New password</label><input name="next" type="password" autocomplete="new-password" minlength="10" required></div>
        <div class="fld wide"><label>New password again</label><input name="again" type="password" autocomplete="new-password" required></div>
        <div class="mini">At least 10 characters, with letters and numbers.</div>`,
      actions: [{ label: 'Cancel', value: null, cls: 'btn-quiet' }, { label: 'Change password', submit: true, cls: 'btn-gold' }],
      submit: async f => { if (f.next !== f.again) throw new Error('The two new passwords are not the same.'); await api.do('adminPassword', f.cur, f.next); } });
    if (r) { toast('Password changed'); again(); }
  });
}

function show(view) {
  const host = $('#aa-pane', view);
  host.className = 'pane';
  const adminChips = D.admins.map(a => ({ key: `a${a.id}`, label: a.full_name.split(' ')[0], test: r => String(r.admin_account_id) === String(a.id) }));
  if (tab === 'sessions') {
    table = dataTable(host, {
      rows: D.sessions, placeholder: 'Search admin, IP, place, device…',
      search: s => [s.full_name, s.admin_id, s.ip, place(s), s.user_agent].join(' '),
      chips: [{ key: 'all', label: 'All' }, { key: 'open', label: 'Signed in now', test: s => !s.ended_at }, ...adminChips],
      sort: { col: 1, dir: 'desc' }, pageSize: 30,
      columns: [
        { label: 'Admin', sort: s => s.full_name, render: s => who({ ...s, admin_account_id: s.admin_account_id }) },
        { label: 'Signed in', sort: s => +new Date(s.created_at), cls: 'nw', render: s => html`<span title="${exact(s.created_at)}">${dtime(s.created_at)}</span><small>${ago(s.created_at)}</small>` },
        { label: 'Status', sort: s => sessState(s), render: s => { const st = SESSION[sessState(s)] || ['mute', sessState(s)]; return html`<span class="st-pill ${st[0]}">${st[1]}</span>${s.ended_at ? html`<small>${dtime(s.ended_at)}</small>` : html`<small>until ${dtime(s.expires_at)}</small>`}`; } },
        { label: 'Length', sort: s => (s.ended_at ? new Date(s.ended_at) : Date.now()) - new Date(s.created_at), cls: 'nw', render: s => dur((s.ended_at ? new Date(s.ended_at) : Date.now()) - new Date(s.created_at)) },
        { label: 'Last seen', sort: s => +new Date(s.last_seen_at), cls: 'nw', render: s => html`<span title="${exact(s.last_seen_at)}">${ago(s.last_seen_at)}</span>` },
        { label: 'From', render: s => html`<span class="mono">${s.ip || '—'}</span><small>${place(s) || '—'}</small>` },
        { label: 'Device', render: s => html`${ua(s.user_agent)}<small>${s.remember ? 'kept signed in' : '12-hour session'}</small>` },
        { label: 'Did', r: true, sort: s => s.changes, render: s => html`${num(s.changes)} change${s.changes === 1 ? '' : 's'}<small>${num(s.views)} page${s.views === 1 ? '' : 's'}</small>` },
        { label: '', render: s => (s.ended_at ? '' : html`<button type="button" class="btn btn-sm" data-end="${s.id}">End</button>`) },
      ],
      onRow: s => { table?.setChip?.(`a${s.admin_account_id}`); },
      csv: 'eimc-admin-sessions', csvCols: ['id', 'admin_id', 'full_name', 'created_at', 'ended_at', 'end_reason', 'last_seen_at', 'expires_at', 'ip', 'city', 'region', 'country', 'user_agent', 'remember', 'changes', 'views'],
      afterRender(tb) {
        tb.querySelectorAll('[data-end]').forEach(b => b.addEventListener('click', async e => {
          e.stopPropagation();
          if (!await confirmBox('End this admin session?', 'That browser is signed out of EIMC-Admin at once.', { label: 'End session', danger: true })) return;
          const r = await act(b, () => api.do('adminSessionEnd', b.dataset.end), 'Session ended').catch(() => null);
          if (r?.self) return location.replace('index.html');
          if (r) again();
        }));
      },
    });
    return;
  }
  const rows = rowsFor(tab);
  table = dataTable(host, {
    rows, placeholder: 'Search action, admin, customer, SQL, IP, place…',
    search: r => [label(r), r.action, r.full_name, r.admin_id, r.target_name, r.target_client_id, r.target, r.ip, place(r), r.error, JSON.stringify(r.details || '')].join(' '),
    chips: [{ key: 'all', label: 'All' }, ...adminChips, { key: 'err', label: 'Errors', test: r => r.result === 'error' }],
    sort: { col: 0, dir: 'desc' }, pageSize: 40,
    columns: [
      { label: 'When', sort: r => +new Date(r.at) * 1e3 + (+r.id % 1e3), cls: 'nw', render: r => html`<span title="${exact(r.at)}">${dtime(r.at)}</span><small>${ago(r.at)}</small>` },
      { label: 'Admin', sort: r => r.full_name || r.admin_id || '', render: who },
      { label: 'What', sort: r => label(r), render: r => html`${kindPill(r.kind)} <b class="aa-what">${label(r)}</b>${summary(r) ? html`<small class="aa-sum">${summary(r)}</small>` : ''}` },
      { label: 'Affected', render: target },
      { label: 'Result', sort: r => r.result, render: r => (r.result === 'error' ? html`<span class="st-pill bad" title="${r.error || ''}">Error</span>` : html`<span class="st-pill ok">OK</span>`) },
      { label: 'Took', r: true, cls: 'mono nw', sort: r => r.duration_ms ?? -1, render: r => (r.duration_ms == null ? '—' : `${num(r.duration_ms)} ms`) },
      { label: 'From', render: r => html`<span class="mono">${r.ip || '—'}</span><small>${place(r) || ua(r.user_agent)}</small>` },
    ],
    onRow: r => detail(r),
    csv: `eimc-admin-${tab}`, csvCols: ['at', 'admin_id', 'full_name', 'session_id', 'kind', 'action', 'target_user_id', 'target_client_id', 'target_name', 'target', 'result', 'error', 'duration_ms', 'ip', 'city', 'region', 'country', 'user_agent', 'details'],
    empty: tab === 'failed' ? 'No failed admin sign-ins' : 'Nothing recorded yet',
  });
}

/* everything recorded about one line */
function detail(r) {
  const d = r.details || {};
  const ch = d.changes ? Object.entries(d.changes) : [];
  const pre = v => html`<pre class="aa-json">${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre>`;
  const rest = Object.fromEntries(Object.entries(d).filter(([k]) => !['changes', 'sql', 'removed'].includes(k)));
  modal({ title: label(r), xl: true,
    body: html`<div class="kvs aa-kvs">
        <div><span>When</span><b>${exact(r.at)}</b></div>
        <div><span>Admin</span><b>${r.full_name || 'Unknown'} <small class="mono muted">${r.admin_id || ''}</small></b></div>
        <div><span>Kind</span><b>${kindPill(r.kind)}</b></div>
        <div><span>Action code</span><b class="mono">${r.action}</b></div>
        <div><span>Affected</span><b>${r.target_user_id ? html`<a href="#/users/${r.target_user_id}" data-close>${r.target_name || `user ${r.target_user_id}`}</a> <small class="mono muted">${r.target_client_id || ''}</small>` : r.target || '—'}</b></div>
        <div><span>Result</span><b>${r.result === 'error' ? html`<span style="color:var(--red-t)">Error</span>` : 'OK'}${r.duration_ms != null ? html` <small class="muted">in ${num(r.duration_ms)} ms</small>` : ''}</b></div>
        <div><span>IP address</span><b class="mono">${r.ip || '—'}</b></div>
        <div><span>Place</span><b>${place(r) || '—'}</b></div>
        <div><span>Device</span><b>${ua(r.user_agent)}</b></div>
        <div><span>Session</span><b class="mono">${r.session_id ? `#${r.session_id}` : '—'}</b></div>
        <div><span>Record</span><b class="mono">#${r.id}</b></div>
      </div>
      ${r.error ? html`<h4 class="aa-h">Error</h4><div class="sql-err">${r.error}</div>` : ''}
      ${ch.length ? html`<h4 class="aa-h">What changed</h4><div class="dt-w"><table class="tbl"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>
        ${ch.map(([k, [a, b]]) => html`<tr><td class="mono">${k}</td><td class="aa-cell">${a == null ? html`<span class="muted">empty</span>` : short(a).length < 40 ? short(a) : pre(a)}</td><td class="aa-cell">${b == null ? html`<span class="muted">empty</span>` : short(b).length < 40 ? short(b) : pre(b)}</td></tr>`)}
      </tbody></table></div>` : ''}
      ${d.sql ? html`<h4 class="aa-h">SQL</h4>${pre(d.sql)}` : ''}
      ${d.removed ? html`<h4 class="aa-h">The row that was removed</h4>${pre(d.removed)}` : ''}
      ${Object.keys(rest).length ? html`<h4 class="aa-h">Details</h4>${pre(rest)}` : ''}
      <h4 class="aa-h">Browser</h4><div class="mini mono">${r.user_agent || '—'}</div>`,
    onOpen: (form, close) => $$('[data-close]', form).forEach(a => a.addEventListener('click', () => close(null))) });
}

async function again() {
  const v = document.querySelector('#view'), h = document.createElement('div');
  await render(h, CTX);
  v.replaceChildren(...h.childNodes);
  mounted(v, CTX);
}
