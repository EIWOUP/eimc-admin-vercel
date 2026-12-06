'use strict';
/* Coupons: every coupon code, how each one does, and making new ones.
   A coupon takes a percent or a rupee amount off the FIRST month only; renewals are the full
   price, and every purchase keeps at least ₹1 to pay. The rules live in the database
   (16_coupons.sql); the website checks codes with them and records every use. */
import { $$, api, html, put, icon, num, inr, pct, date, dshort, dtime, isoLocal, daysLeft, ago, avatar, cap, countUp, toast, modal, copy } from './core.js';
import { dataTable } from './table.js';
import { lineChart, barList, donut } from './charts.js';

let D, table;

export const STATE = {
  active: ['ok', 'Active'], scheduled: ['info', 'Scheduled'], expired: ['mute', 'Expired'], used_up: ['warn', 'Used up'],
  disabled: ['mute', 'Switched off'], archived: ['mute', 'Archived'],
};
export const statePill = s => html`<span class="st-pill ${(STATE[s] || ['mute'])[0]}">${(STATE[s] || [0, cap(s)])[1]}</span>`;
export const RESULT = {
  OK: 'Worked', NOT_FOUND: 'No such code', DISABLED: 'Switched off', NOT_STARTED: 'Not started', EXPIRED: 'Expired', USED_UP: 'Used up',
  USER_LIMIT: 'Already used by them', NEW_CUSTOMERS_ONLY: 'Not a new customer', NOT_ELIGIBLE: 'Not on the list', PLAN_NOT_ELIGIBLE: 'Wrong plan',
  BELOW_MINIMUM: 'Below ₹1', RATE_LIMIT: 'Too many tries',
};
export const RESULT_C = { OK: 'var(--c1)', NOT_FOUND: 'var(--c3)', EXPIRED: 'var(--c4)', RATE_LIMIT: 'var(--red-t)' };
export const offText = c => (c.kind === 'percent' ? `${num(c.value)}% off${c.max_discount ? ` (max ${inr(c.max_discount)})` : ''}` : `${inr(c.value)} off`);
const discountOn = (c, price) => {
  let d = c.kind === 'percent' ? Math.round(price * c.value) / 100 : Number(c.value);
  if (c.max_discount) d = Math.min(d, Number(c.max_discount));
  return Math.min(d, price);
};
const gst = n => Math.round(Math.round(n * 100) * 118 / 100) / 100;

/* ── the create / edit form (also used by the coupon page) ─────────── */
function form(c, plans) {
  const ends = c?.ends_at || new Date(Date.now() + 30 * 864e5).setHours(23, 59, 0, 0);
  return html`<div class="form-g">
    <div class="fld"><label>Code</label><div style="display:flex;gap:8px"><input name="code" value="${c?.code || ''}" required maxlength="32" style="text-transform:uppercase;flex:1" placeholder="DIWALI20" ${c?.uses ? 'readonly' : ''}>${c?.uses ? '' : html`<button type="button" class="btn btn-sm" data-rnd title="Random code">${icon('zap')}</button>`}</div></div>
    <div class="fld"><label>Name customers read</label><input name="name" value="${c?.name || ''}" required maxlength="60" placeholder="Diwali offer"></div>
    <div class="fld"><label>Discount type</label><select name="kind" ${c?.uses ? 'disabled' : ''}><option value="percent" ${c?.kind !== 'amount' ? 'selected' : ''}>Percent off</option><option value="amount" ${c?.kind === 'amount' ? 'selected' : ''}>Rupees off</option></select></div>
    <div class="fld"><label data-vlabel>${c?.kind === 'amount' ? 'Rupees off (before GST)' : 'Percent off'}</label><input name="value" type="number" min="0.01" step="0.01" value="${c?.value ?? 20}" required ${c?.uses ? 'readonly' : ''}></div>
    <div class="fld" data-capf><label>Most it can take off (₹, optional)</label><input name="max_discount" type="number" min="1" step="0.01" value="${c?.max_discount ?? ''}" placeholder="no cap" ${c?.uses ? 'readonly' : ''}></div>
    <div class="fld"><label>Campaign tag (optional)</label><input name="campaign" value="${c?.campaign || ''}" maxlength="40" placeholder="diwali-2026"></div>
    <div class="fld"><label>Starts</label><input name="starts_at" type="datetime-local" value="${isoLocal(c?.starts_at || new Date())}" required></div>
    <div class="fld"><label>Ends</label><input name="ends_at" type="datetime-local" value="${isoLocal(ends)}" required></div>
    <div class="fld"><label>Total uses (blank = no limit)</label><input name="max_redemptions" type="number" min="1" step="1" value="${c?.max_redemptions ?? ''}" placeholder="no limit"></div>
    <div class="fld"><label>Uses per customer</label><input name="max_per_user" type="number" min="1" max="100" step="1" value="${c?.max_per_user ?? 1}" required></div>
    <div class="fld wide"><label>Plans</label><div class="btns" style="gap:16px;flex-wrap:wrap">${plans.map(p => html`<label class="chk"><input type="checkbox" name="plan_${p.code}" ${!c?.plan_codes || c.plan_codes.includes(p.code) ? 'checked' : ''} ${c?.uses ? 'disabled' : ''}><span></span>${p.name} (${inr(p.price_monthly)})</label>`)}</div></div>
    <div class="fld wide"><label>Only these customers (client IDs or emails; blank = everyone)</label><textarea name="allowed" rows="2" placeholder="EIMC12345678, someone@example.com">${(c?.allowedList || []).join(', ')}</textarea></div>
    <div class="fld wide"><label>Internal note (optional)</label><input name="note" value="${c?.note || ''}" maxlength="500" placeholder="Why it exists, where it was shared"></div>
    <div class="fld wide"><div class="btns" style="gap:20px">
      <label class="chk"><input type="checkbox" name="new_customers_only" ${c?.new_customers_only ? 'checked' : ''}><span></span>New customers only (never paid before)</label>
      <label class="chk"><input type="checkbox" name="active" ${c?.active === false ? '' : 'checked'}><span></span>Switched on</label></div></div>
    <div class="fld wide"><div class="nt" data-preview>${icon('info')}<span></span></div></div>
  </div>`;
}

/* reads the form the way the server wants it (times in UTC, plans as a list) */
function collect(f, fm, plans) {
  const o = { ...f };
  o.plan_codes = plans.filter(p => fm[`plan_${p.code}`]?.checked).map(p => p.code);
  if (o.plan_codes.length === plans.length) o.plan_codes = [];
  for (const p of plans) delete o[`plan_${p.code}`];
  for (const k of ['starts_at', 'ends_at']) if (o[k]) o[k] = new Date(o[k]).toISOString();
  o.new_customers_only = !!fm.new_customers_only.checked;
  o.active = !!fm.active.checked;
  if (fm.kind.disabled) o.kind = fm.kind.value;
  return o;
}

function wireForm(fm, plans) {
  const kind = fm.kind, cap = fm.querySelector('[data-capf]'), lab = fm.querySelector('[data-vlabel]'), prev = fm.querySelector('[data-preview] span');
  const show = () => {
    cap.style.display = kind.value === 'percent' ? '' : 'none';
    lab.textContent = kind.value === 'percent' ? 'Percent off' : 'Rupees off (before GST)';
    const c = { kind: kind.value, value: Number(fm.value.value || 0), max_discount: kind.value === 'percent' && fm.max_discount.value ? Number(fm.max_discount.value) : null };
    const on = plans.filter(p => fm[`plan_${p.code}`]?.checked);
    put(prev, html`${on.length ? on.map((p, i) => {
      const left = Math.round((p.price_monthly - discountOn(c, p.price_monthly)) * 100) / 100;
      return html`${i ? ' · ' : ''}<b>${p.name}</b>: ${inr(p.price_monthly)} → ${left < 1 ? html`<b style="color:var(--red-t)">${inr(left)} (too low: at least ₹1)</b>` : html`<b>${inr(left)}</b> + GST = ${inr(gst(left), true)} for the first month`}, then ${inr(gst(p.price_monthly), true)} a month`;
    }) : 'Pick at least one plan.'}`);
  };
  fm.addEventListener('input', show);
  fm.addEventListener('change', show);
  fm.querySelector('[data-rnd]')?.addEventListener('click', () => {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    fm.code.value = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => A[b % A.length]).join('');
  });
  show();
}

export async function editCoupon(c, plans) {
  return modal({ title: c ? `Edit ${c.code}` : 'New coupon', xl: true,
    text: c?.uses ? `${num(c.uses)} customer${c.uses === 1 ? ' has' : 's have'} used it, so its code, discount and plans are fixed (duplicate it to offer something else). Dates, limits and who can use it can still change.`
      : 'The discount is on the first month only; every month after that is the full price. Codes ignore capital letters and spaces when customers type them.',
    body: form(c, plans),
    onOpen: fm => wireForm(fm, plans),
    actions: [{ label: 'Cancel', value: null, cls: 'btn-quiet' }, { label: c ? 'Save coupon' : 'Create coupon', submit: true, cls: 'btn-gold' }],
    submit: (f, fm) => (c ? api.do('couponSave', c.id, collect(f, fm, plans)) : api.do('couponCreate', collect(f, fm, plans))) });
}

async function generate(plans) {
  return modal({ title: 'Make single-use codes', xl: true,
    text: 'Each code works once, for one customer: hand them out one by one (a giveaway, a partner, a support goodwill gesture). They share one campaign tag, so they can be compared as a batch.',
    body: html`<div class="form-g">
      <div class="fld"><label>How many</label><input name="count" type="number" min="1" max="500" value="20" required></div>
      <div class="fld"><label>Prefix</label><input name="prefix" value="EIMC" maxlength="12" required style="text-transform:uppercase"></div>
      <div class="fld"><label>Campaign tag</label><input name="campaign" required maxlength="40" placeholder="giveaway-dec"></div>
      <div class="fld"><label>Name customers read</label><input name="name" required maxlength="60" value="Welcome offer"></div>
      <div class="fld"><label>Discount type</label><select name="kind"><option value="percent">Percent off</option><option value="amount">Rupees off</option></select></div>
      <div class="fld"><label data-vlabel>Percent off</label><input name="value" type="number" min="0.01" step="0.01" value="20" required></div>
      <div class="fld" data-capf><label>Most it can take off (₹, optional)</label><input name="max_discount" type="number" min="1" step="0.01" placeholder="no cap"></div>
      <div class="fld"><label>Ends</label><input name="ends_at" type="datetime-local" value="${isoLocal(new Date(Date.now() + 30 * 864e5).setHours(23, 59, 0, 0))}" required></div>
      <div class="fld wide"><label>Plans</label><div class="btns" style="gap:16px">${plans.map(p => html`<label class="chk"><input type="checkbox" name="plan_${p.code}" checked><span></span>${p.name}</label>`)}</div></div>
      <div class="fld wide"><div class="btns" style="gap:20px"><label class="chk"><input type="checkbox" name="new_customers_only"><span></span>New customers only</label>
        <label class="chk"><input type="checkbox" name="active" checked><span></span>Switched on</label></div></div>
      <div class="fld wide"><div class="nt" data-preview>${icon('info')}<span></span></div></div></div>`,
    onOpen: fm => wireForm(fm, plans),
    actions: [{ label: 'Cancel', value: null, cls: 'btn-quiet' }, { label: 'Make codes', submit: true, cls: 'btn-gold' }],
    submit: (f, fm) => api.do('couponGenerate', { ...collect(f, fm, plans), starts_at: new Date().toISOString() }) });
}

/* ── page ───────────────────────────────────────────────────────── */
export async function render(root) {
  D = await api.get('coupons');
  const T = D.totals;
  const conv = T.attempts_ok_30 ? Math.round((D.recent.filter(r => Date.now() - new Date(r.at) < 30 * 864e5).length / T.attempts_ok_30) * 100) : 0;
  const best = [...D.coupons].sort((a, b) => b.uses - a.uses)[0];
  put(root, html`
  <div class="ph"><div><h1>Coupons</h1><p>${num(D.coupons.length)} coupon${D.coupons.length === 1 ? '' : 's'} · ${num(T.active)} active · ${num(T.customers)} customer${T.customers === 1 ? '' : 's'} used one · ${inr(T.discount_all)} given in discounts</p></div>
    <div class="btns"><button type="button" class="btn btn-sm" data-gen>${icon('layers')}Single-use codes</button><button type="button" class="btn btn-sm btn-gold" data-new>${icon('plus')}New coupon</button></div></div>
  <div class="nt" style="margin-bottom:16px">${icon('info')}<span>A coupon takes money off the <b>first month only</b>; every renewal is the full price. Customers type the code on the checkout page, or open a link like <b class="mono">eimc.vercel.app/buy.html?coupon=CODE</b>. For WhatsApp sales, type the code on the manual order and its use is recorded here too.</span></div>
  <div class="g g4">
    <div class="card kpi lit"><div class="kpi-l">${icon('tag')}Active now</div><div class="kpi-v"><span data-count="${T.active}">0</span></div><div class="kpi-d"><span>${T.ending ? `${num(T.ending)} end within 3 days` : 'none ending soon'}</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon('check')}Used, last 30 days</div><div class="kpi-v"><span data-count="${T.uses_30}">0</span></div><div class="kpi-d"><span>${num(T.attempts_30)} codes typed · ${num(T.attempts_ok_30)} worked · ${conv}% of those paid</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon('cash')}Discount given, 30 days</div><div class="kpi-v"><span data-count="${T.discount_30}" data-fmt="inr">0</span></div><div class="kpi-d"><span>${inr(T.discount_all)} all time (before GST)</span></div></div>
    <div class="card kpi lit"><div class="kpi-l">${icon('trend')}First-month revenue</div><div class="kpi-v"><span data-count="${T.revenue_first}" data-fmt="inr">0</span></div><div class="kpi-d"><span>${best?.uses ? `best: ${best.code} (${num(best.uses)} use${best.uses === 1 ? '' : 's'})` : 'no uses yet'}</span></div></div>
  </div>
  <div class="g g21">
    <div class="card lit"><div class="card-h"><h2>Uses and tries per day</h2><small>last 90 days</small></div><div id="cp-days"></div></div>
    <div class="card lit"><div class="card-h"><h2>What happened to typed codes</h2><small>90 days</small></div><div id="cp-res"></div></div>
  </div>
  <div class="g g2">
    <div class="card lit"><div class="card-h"><h2>Uses by coupon</h2><small>paid uses, all time</small></div><div id="cp-by"></div></div>
    <div class="card flush lit"><div class="card-h" style="padding:20px 22px 0"><h2>Codes that do not exist</h2><small>most typed, 90 days: a typo to add, or someone guessing</small></div>
      <div class="dt-w"><table class="tbl"><thead><tr><th>Typed</th><th class="r">Times</th><th class="r">Customers</th><th>Last</th></tr></thead><tbody>
      ${D.unknown.length ? D.unknown.map(u => html`<tr><td class="mono">${u.code}</td><td class="r mono">${num(u.n)}</td><td class="r mono">${num(u.users)}</td><td class="nw">${ago(u.last_at)}</td></tr>`)
        : html`<tr><td colspan="4"><div class="empty-s">Nobody typed a wrong code</div></td></tr>`}</tbody></table></div></div>
  </div>
  <div class="mt20" id="cp-t"></div>
  <div class="card flush lit mt20"><div class="card-h" style="padding:20px 22px 0"><h2>Latest uses</h2><small>every coupon</small></div>
    <div class="dt-w"><table class="tbl"><thead><tr><th>When</th><th>Customer</th><th>Coupon</th><th class="r">Saved</th><th>Order</th><th>Status</th></tr></thead><tbody>
    ${D.recent.length ? D.recent.map(r => html`<tr class="go" data-href="#/users/${r.user_id}?tab=billing" style="cursor:pointer"><td class="nw">${dtime(r.at)}</td>
      <td><div class="who">${avatar(r.full_name, 'sm')}<div><b>${r.full_name}</b><small>${r.client_id}</small></div></div></td>
      <td class="mono">${r.code}<small>${r.source}${r.mode === 'test' ? ' · test' : ''}</small></td><td class="r mono">${inr(r.discount, true)}</td><td class="mono">${r.order_no || '—'}</td>
      <td>${r.status === 'refunded' ? html`<span class="st-pill warn">Refunded</span>` : html`<span class="st-pill ok">Paid</span>`}</td></tr>`)
      : html`<tr><td colspan="6"><div class="empty-s">No coupon has been used yet</div></td></tr>`}</tbody></table></div></div>`);
}

export function mounted(view, ctx) {
  countUp(view);
  lineChart(view.querySelector('#cp-days'), { labels: D.series.map(d => d.day), height: 230, xfmt: d => dshort(d), minMax: 4, ticks: 5,
    series: [{ name: 'Tries', values: D.series.map(d => d.attempts), color: 'var(--c2)' }, { name: 'Paid uses', values: D.series.map(d => d.uses), color: 'var(--c1)' }] });
  donut(view.querySelector('#cp-res'), { parts: D.results.map(r => ({ label: RESULT[r.result] || r.result, value: r.n, color: RESULT_C[r.result] || 'var(--ash)' })),
    center: num(D.results.reduce((a, r) => a + r.n, 0)), sub: 'tries' });
  barList(view.querySelector('#cp-by'), D.coupons.filter(c => c.uses).sort((a, b) => b.uses - a.uses).slice(0, 10)
    .map(c => ({ label: c.code, value: c.uses, id: c.id })), { onClick: r => ctx.nav(`#/coupons/${r.id}`) });
  $$('tr[data-href]', view).forEach(tr => tr.addEventListener('click', () => ctx.nav(tr.dataset.href)));

  const states = ['active', 'scheduled', 'expired', 'used_up', 'disabled', 'archived'];
  table = dataTable(view.querySelector('#cp-t'), {
    rows: D.coupons,
    placeholder: 'Search code, name, campaign…',
    search: c => [c.code, c.name, c.campaign, c.note].join(' '),
    chips: [{ key: 'all', label: 'All', test: c => c.state !== 'archived' }, ...states.map(s => ({ key: s, label: STATE[s][1], test: c => c.state === s }))],
    sort: { col: 3, dir: 'desc' },
    columns: [
      { label: 'Code', sort: c => c.code, cls: 'mono', render: c => html`<b style="color:var(--bone);white-space:nowrap">${c.code}</b><small>${c.campaign || c.name}</small>` },
      { label: 'Discount', sort: c => Number(c.value), render: c => html`${offText(c)}<small>${c.plan_codes ? c.plan_codes.map(cap).join(', ') : 'all plans'}${c.new_customers_only ? ' · new only' : ''}${c.allowed_users ? ` · ${c.allowed_users} listed` : ''}</small>` },
      { label: 'State', sort: c => c.state, render: c => statePill(c.state) },
      { label: 'Valid', sort: c => +new Date(c.ends_at), cls: 'nw', render: c => html`${dshort(c.starts_at)} – ${date(c.ends_at)}<small>${c.state === 'active' ? `${daysLeft(c.ends_at)} day${daysLeft(c.ends_at) === 1 ? '' : 's'} left` : c.state === 'scheduled' ? `starts ${dtime(c.starts_at)}` : ''}</small>` },
      { label: 'Uses', r: true, cls: 'mono', sort: c => c.uses, render: c => html`${num(c.uses)}${c.max_redemptions ? ` / ${num(c.max_redemptions)}` : ''}<small>${c.holding ? `${c.holding} at checkout · ` : ''}${c.refunded ? `${c.refunded} refunded · ` : ''}${c.uses_live !== c.uses ? `${c.uses - c.uses_live} test` : `${num(c.attempts)} tries`}</small>` },
      { label: 'Discount given', r: true, cls: 'mono', sort: c => c.discount_given, render: c => inr(c.discount_given, true) },
      { label: 'Revenue', r: true, cls: 'mono', sort: c => c.revenue + c.after_revenue, render: c => html`${inr(c.revenue + c.after_revenue, true)}<small>${inr(c.after_revenue)} at full price after</small>` },
      { label: 'Try → pay', r: true, cls: 'mono', sort: c => (c.tried_users ? c.uses / c.tried_users : 0), render: c => (c.tried_users ? `${Math.min(100, pct(c.uses, c.tried_users))}%` : '—') },
    ],
    onRow: c => ctx.nav(`#/coupons/${c.id}`),
    csv: 'eimc-coupons',
    csvCols: ['code', 'name', 'campaign', 'kind', 'value', 'max_discount', 'plan_codes', 'state', 'starts_at', 'ends_at', 'max_redemptions', 'max_per_user',
      'new_customers_only', 'uses', 'uses_live', 'refunded', 'holding', 'attempts', 'tried_users', 'discount_given', 'revenue', 'after_revenue', 'renewals', 'created_at', 'created_by_name'],
  });

  const plans = D.plans;
  view.querySelector('[data-new]').addEventListener('click', async () => {
    const r = await editCoupon(null, plans);
    if (r) { toast(`Coupon ${r.code} created`); ctx.nav(`#/coupons/${r.id}`); }
  });
  view.querySelector('[data-gen]').addEventListener('click', async () => {
    const r = await generate(plans);
    if (!r) return;
    await modal({ title: `${num(r.count)} codes made`, text: `Campaign "${r.campaign}". Each works once. Copy them now, or find them later by searching the campaign tag.`,
      body: html`<textarea readonly rows="12" style="width:100%;font-family:var(--mono, monospace)">${r.codes.join('\n')}</textarea>`,
      actions: [{ label: 'Copy all', value: 'copy', cls: 'btn-gold' }, { label: 'Close', value: null, cls: 'btn-quiet' }] })
      .then(v => { if (v === 'copy') copy(r.codes.join('\n')); });
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}
