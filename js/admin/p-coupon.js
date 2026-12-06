'use strict';
/* One coupon: is it working? Who tried it, who paid, who stayed at the full price, what it cost
   in discounts and what it brought in, every use and every try, and every change made to it. */
import { $, $$, api, html, put, icon, num, inr, pct, date, dshort, dtime, daysLeft, avatar, cap, countUp, toast, fail, act, modal, confirmBox, copy, subPill } from './core.js';
import { dataTable } from './table.js';
import { lineChart, barChart, donut, funnel } from './charts.js';
import { statePill, offText, editCoupon, RESULT, RESULT_C } from './p-coupons.js';

let D, CTX;
const reload = () => window.dispatchEvent(new HashChangeEvent('hashchange'));
const kpi = (ic, label, value, sub, fmt) => html`<div class="card kpi lit"><div class="kpi-l">${icon(ic)}${label}</div>
  <div class="kpi-v"><span data-count="${value}" data-fmt="${fmt || ''}">0</span></div><div class="kpi-d"><span>${sub}</span></div></div>`;

export async function render(root, ctx) {
  CTX = ctx;
  const cid = ctx.params[0];
  D = await api.get('coupon', { id: cid });
  const c = D.coupon, F = D.funnel;
  c.allowedList = D.allowed.map(u => u.client_id);
  ctx.crumb({ label: 'Coupons', href: '#/coupons' }, { label: c.code });
  const left = c.max_redemptions ? Math.max(0, c.max_redemptions - c.used) : null;
  const dl = daysLeft(c.ends_at);
  const link = `https://eimc.vercel.app/buy.html?coupon=${encodeURIComponent(c.code)}`;
  const avgDisc = c.uses ? c.discount_given / Math.max(1, c.uses - c.refunded) : 0;
  put(root, html`
  <div class="ph"><div><h1 class="mono">${c.code} ${statePill(c.state)}</h1>
      <p>${c.name} · ${offText(c)} the first month · ${c.plan_codes ? c.plan_codes.map(cap).join(', ') : 'every plan'}${c.new_customers_only ? ' · new customers only' : ''}${c.campaign ? ` · campaign ${c.campaign}` : ''}</p></div>
    <div class="btns">
      <button type="button" class="btn btn-sm" data-copy title="${link}">${icon('copy')}Copy link</button>
      <button type="button" class="btn btn-sm" data-dup>${icon('layers')}Duplicate</button>
      ${c.archived_at ? html`<button type="button" class="btn btn-sm" data-arch="0">Restore</button>`
        : html`<button type="button" class="btn btn-sm" data-toggle="${c.active ? 0 : 1}">${c.active ? 'Switch off' : 'Switch on'}</button><button type="button" class="btn btn-sm btn-quiet" data-arch="1">Archive</button>`}
      ${c.uses ? '' : html`<button type="button" class="btn btn-sm btn-danger" data-del>${icon('trash')}Delete</button>`}
      <button type="button" class="btn btn-sm btn-gold" data-edit>${icon('edit')}Edit</button></div></div>
  <div class="g g4">
    ${kpi('check', 'Paid uses', c.uses, `${left == null ? 'no limit' : `${num(left)} of ${num(c.max_redemptions)} left`}${c.holding ? ` · ${c.holding} at checkout now` : ''}`)}
    ${kpi('clock', 'Days left', Math.max(0, c.state === 'scheduled' ? daysLeft(c.starts_at) : dl), c.state === 'scheduled' ? `starts ${dtime(c.starts_at)}` : `ends ${dtime(c.ends_at)}`)}
    ${kpi('cash', 'Discount given', c.discount_given, `avg ${inr(avgDisc, true)} a customer · before GST`, 'inr')}
    ${kpi('trend', 'Revenue from it', c.revenue + c.after_revenue, `${inr(c.revenue)} first months + ${inr(c.after_revenue)} at full price after`, 'inr')}
  </div>
  <div class="g g21">
    <div class="card lit"><div class="card-h"><h2>Uses and tries per day</h2><small>since it was made (up to 180 days)</small></div><div id="c-days"></div></div>
    <div class="card lit"><div class="card-h"><h2>From typed to staying</h2><small>customers at each step</small></div><div id="c-fn"></div>
      <p class="muted" style="font-size:12px;margin-top:10px">${F.paid ? html`<b>${pct(F.renewed, F.paid)}%</b> of the customers who paid with it went on to pay the full price at least once; <b>${pct(F.active, F.paid)}%</b> have Pro now.` : 'Nobody has paid with it yet.'}</p></div>
  </div>
  <div class="g g21">
    <div class="card lit"><div class="card-h"><h2>Full-price months paid after the coupon</h2><small>customers by how many renewals they paid (6 = 6 or more)</small></div><div id="c-ret"></div></div>
    <div class="card lit"><div class="card-h"><h2>What happened to tries</h2></div><div id="c-res"></div></div>
  </div>
  <div class="g g2">
    <div class="card lit"><div class="card-h"><h2>Details</h2></div><div class="kvs" style="grid-template-columns:1fr 1fr">
      <div><span>Discount</span><b>${offText(c)}</b></div>
      <div><span>On ${D.plans.map(p => p.name).join(' / ')}</span><b>${D.plans.filter(p => !c.plan_codes || c.plan_codes.includes(p.code)).map(p => {
        const d = c.kind === 'percent' ? Math.min(Math.round(p.price_monthly * c.value) / 100, c.max_discount ?? Infinity) : Number(c.value);
        return `${inr(p.price_monthly)} → ${inr(p.price_monthly - d)}`; }).join(' · ') || '—'}</b></div>
      <div><span>Valid</span><b>${dtime(c.starts_at)} – ${dtime(c.ends_at)}</b></div>
      <div><span>Limits</span><b>${c.max_redemptions ? `${num(c.max_redemptions)} uses` : 'no total limit'} · ${c.max_per_user} per customer</b></div>
      <div><span>Who</span><b>${c.allowed_users ? `${c.allowed_users} listed customer${c.allowed_users === 1 ? '' : 's'}` : c.new_customers_only ? 'new customers' : 'everyone signed in'}</b></div>
      <div><span>Refunded</span><b>${num(c.refunded)} · ${inr(c.refunded_amount)}</b></div>
      <div><span>Made</span><b>${dtime(c.created_at)}${c.created_by_name ? ` by ${c.created_by_name}` : ''}</b></div>
      <div><span>Last changed</span><b>${dtime(c.updated_at)}${c.updated_by_name ? ` by ${c.updated_by_name}` : ''}</b></div>
      <div style="grid-column:1/-1"><span>Link</span><b class="mono" style="word-break:break-all">${link}</b></div>
      ${c.note ? html`<div style="grid-column:1/-1"><span>Note</span><b>${c.note}</b></div>` : ''}
      ${D.allowed.length ? html`<div style="grid-column:1/-1"><span>Only for</span><b>${D.allowed.map(u => `${u.full_name} (${u.client_id})`).join(', ')}</b></div>` : ''}
    </div></div>
    <div class="card flush lit"><div class="card-h" style="padding:20px 22px 0"><h2>Changes</h2><small>every edit, by whom</small></div>
      <div class="dt-w"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>
      ${D.history.length ? D.history.map(h => html`<tr><td class="nw">${dtime(h.at)}</td><td>${h.admin || '—'}</td><td>${h.action.replace(/^coupon/, '').toLowerCase() || 'change'}${h.error ? html` <span class="st-pill bad">failed</span>` : ''}
        <small>${h.details?.changes ? Object.entries(h.details.changes).filter(([k]) => !['updated_at', 'updated_by'].includes(k)).map(([k, v]) => `${k}: ${fmtv(v[0])} → ${fmtv(v[1])}`).join(' · ') : h.error || ''}</small></td></tr>`)
        : html`<tr><td colspan="3"><div class="empty-s">No changes recorded</div></td></tr>`}</tbody></table></div></div>
  </div>
  <div class="mt20" id="c-uses"></div>
  <div class="mt20" id="c-tries"></div>`);
}
const fmtv = v => (v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : /^\d{4}-\d\d-\d\dT/.test(String(v)) ? dtime(v) : String(v));

export function mounted(view, ctx) {
  const c = D.coupon, F = D.funnel;
  countUp(view);
  lineChart(view.querySelector('#c-days'), { labels: D.series.map(d => d.day), height: 230, xfmt: d => dshort(d), minMax: 4, ticks: 5,
    series: [{ name: 'Tries', values: D.series.map(d => d.attempts), color: 'var(--c2)' }, { name: 'Paid uses', values: D.series.map(d => d.uses), color: 'var(--c1)' }] });
  funnel(view.querySelector('#c-fn'), [
    { label: 'Typed it', value: F.typed }, { label: 'It worked', value: F.valid }, { label: 'Opened checkout', value: F.checkout },
    { label: 'Paid', value: F.paid }, { label: 'Renewed at full price', value: F.renewed }, { label: 'Have Pro now', value: F.active }]);
  const dist = [0, 1, 2, 3, 4, 5, 6].map(m => D.renewDist.find(r => r.months === m)?.customers || 0);
  barChart(view.querySelector('#c-ret'), { labels: ['0', '1', '2', '3', '4', '5', '6+'], height: 200, xfmt: s => `${s} mo`,
    series: [{ name: 'Customers', values: dist, color: 'var(--c1)' }] });
  donut(view.querySelector('#c-res'), { parts: D.results.map(r => ({ label: RESULT[r.result] || r.result, value: r.n, color: RESULT_C[r.result] || 'var(--ash)' })),
    center: num(D.results.reduce((a, r) => a + r.n, 0)), sub: 'tries' });

  const ST = { reserved: ['info', 'At checkout'], redeemed: ['ok', 'Paid'], released: ['mute', 'Dropped'], refunded: ['warn', 'Refunded'] };
  dataTable(view.querySelector('#c-uses'), {
    rows: D.uses,
    placeholder: 'Search customer, client ID, order…',
    search: r => [r.full_name, r.client_id, r.email, r.order_no].join(' '),
    chips: [{ key: 'paid', label: 'Paid', test: r => ['redeemed', 'refunded'].includes(r.status) }, { key: 'all', label: 'Everything' },
      { key: 'reserved', label: 'At checkout', test: r => r.status === 'reserved' }, { key: 'released', label: 'Dropped', test: r => r.status === 'released' },
      { key: 'refunded', label: 'Refunded', test: r => r.status === 'refunded' }],
    sort: { col: 1, dir: 'desc' },
    columns: [
      { label: 'Customer', sort: r => r.full_name, render: r => html`<div class="who">${avatar(r.full_name, 'sm')}<div><b>${r.full_name}</b><small>${r.client_id} · ${r.email}</small></div></div>` },
      { label: 'When', sort: r => +new Date(r.redeemed_at || r.reserved_at), cls: 'nw', render: r => html`${dtime(r.redeemed_at || r.reserved_at)}<small>${r.source}${r.mode === 'test' ? ' · test payment' : ''}</small>` },
      { label: 'Saved', r: true, cls: 'mono', sort: r => r.discount, render: r => html`${inr(r.discount, true)}<small>${inr(r.list_price)} → ${inr(r.final_price, true)}</small>` },
      { label: 'Paid', r: true, cls: 'mono', sort: r => r.final_paise || 0, render: r => html`${r.final_paise ? inr(r.final_paise / 100, true) : '—'}<small>${r.order_no || ''}</small>` },
      { label: 'Use', sort: r => r.status, render: r => html`<span class="st-pill ${ST[r.status][0]}">${ST[r.status][1]}</span>` },
      { label: 'After', r: true, cls: 'mono', sort: r => r.renewals, render: r => html`${num(r.renewals)} renewal${r.renewals === 1 ? '' : 's'}<small>${inr(r.paid_after)} paid</small>` },
      { label: 'Now', sort: r => r.sub_status || '', render: r => (r.sub_status ? subPill(r.sub_status) : '—') },
    ],
    onRow: r => ctx.nav(`#/users/${r.user_id}?tab=billing`),
    csv: `eimc-coupon-${c.code}-uses`,
    csvCols: ['client_id', 'full_name', 'email', 'source', 'mode', 'status', 'list_price', 'discount', 'final_price', 'final_paise', 'order_no', 'reserved_at', 'redeemed_at', 'released_at', 'refunded_at', 'renewals', 'paid_after', 'sub_status'],
    empty: 'Nobody has used it yet',
  });
  dataTable(view.querySelector('#c-tries'), {
    rows: D.attempts,
    placeholder: 'Search customer, IP, what they typed…',
    search: a => [a.full_name, a.client_id, a.ip, a.code_entered, a.result].join(' '),
    chips: [{ key: 'all', label: 'Every try' }, { key: 'ok', label: 'Worked', test: a => a.result === 'OK' }, { key: 'no', label: 'Refused', test: a => a.result !== 'OK' }],
    sort: { col: 0, dir: 'desc' },
    columns: [
      { label: 'When', sort: a => +new Date(a.at), cls: 'nw', render: a => dtime(a.at) },
      { label: 'Customer', sort: a => a.full_name || '', render: a => (a.user_id ? html`<b>${a.full_name}</b><small>${a.client_id}</small>` : '—') },
      { label: 'Typed', cls: 'mono', render: a => a.code_entered },
      { label: 'Result', sort: a => a.result, render: a => html`<span class="st-pill ${a.result === 'OK' ? 'ok' : a.result === 'RATE_LIMIT' ? 'bad' : 'mute'}">${RESULT[a.result] || a.result}</span>` },
      { label: 'IP', cls: 'mono', render: a => a.ip || '—' },
      { label: 'Browser', render: a => html`<small style="margin:0">${(a.user_agent || '—').slice(0, 70)}</small>` },
    ],
    onRow: a => a.user_id && ctx.nav(`#/users/${a.user_id}`),
    csv: `eimc-coupon-${c.code}-tries`,
    csvCols: ['at', 'client_id', 'full_name', 'code_entered', 'result', 'ip', 'user_agent'],
    empty: 'Nobody has typed it yet',
  });

  // ---- actions
  $('[data-copy]', view).addEventListener('click', () => copy(`https://eimc.vercel.app/buy.html?coupon=${encodeURIComponent(c.code)}`, 'Link copied'));
  $('[data-edit]', view).addEventListener('click', async () => {
    if (await editCoupon(c, D.plans)) { toast(`${c.code} saved`); reload(); }
  });
  const tg = $('[data-toggle]', view), on = tg?.dataset.toggle === '1';
  tg?.addEventListener('click', () => act(tg, () => api.do('couponToggle', c.id, on),
    on ? `${c.code} switched on` : `${c.code} switched off: the website refuses it from now`).then(reload, () => {}));
  $$('[data-arch]', view).forEach(b => b.addEventListener('click', async () => {
    const on = b.dataset.arch === '1';
    if (on && !(await confirmBox(`Archive ${c.code}?`, 'It stops working and moves out of the main list. Its uses and numbers stay on record; you can restore it later.', { label: 'Archive' }))) return;
    act(b, () => api.do('couponArchive', c.id, on), on ? `${c.code} archived` : `${c.code} restored`).then(reload, () => {});
  }));
  $('[data-del]', view)?.addEventListener('click', async () => {
    if (!(await confirmBox(`Delete ${c.code}?`, 'Nobody has paid with it, so it can be removed for good. The tries typed with it stay in the records without a link to it. This cannot be undone.', { label: 'Delete coupon', danger: true }))) return;
    try { await api.do('couponDelete', c.id); toast(`${c.code} deleted`); ctx.nav('#/coupons'); } catch (e) { fail(e); }
  });
  $('[data-dup]', view).addEventListener('click', async () => {
    const r = await modal({ title: `Duplicate ${c.code}`, text: 'Makes a new coupon with the same settings, starting now and switched off, so you can change it before customers can use it.',
      body: html`<div class="form-g"><div class="fld wide"><label>New code</label><input name="code" required maxlength="32" style="text-transform:uppercase" value="${c.code.slice(0, 28)}2"></div></div>`,
      actions: [{ label: 'Cancel', value: null, cls: 'btn-quiet' }, { label: 'Duplicate', submit: true, cls: 'btn-gold' }],
      submit: f => api.do('couponDuplicate', c.id, f.code) });
    if (r) { toast(`${r.code} made (switched off)`); ctx.nav(`#/coupons/${r.id}`); }
  });
}
