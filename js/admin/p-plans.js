'use strict';
/* Plans & pricing: the plans table, its prices, devices and features. */
import { $$, api, html, put, icon, num, inr, cap, toast, fail, act, modal, confirmBox } from './core.js';

let D;
export async function render(root) {
  D = await api.get('plans');
  const has = (p, f) => D.links.some(l => l.plan_code === p && l.feature_code === f);
  put(root, html`
  <div class="ph"><div><h1>Plans <em>&amp; pricing</em></h1><p>${D.plans.length} plans · ${D.features.length} features</p></div>
    <div class="btns"><button type="button" class="btn btn-sm btn-gold" data-newplan>${icon('plus')}New plan</button></div></div>
  <div class="nt" style="margin-bottom:16px">${icon('info')}<span>eimc.vercel.app reads these plans directly: the <b>pricing, offer and buy pages and the account page</b> show what you save here within about a minute. Plans <b>on sale</b> appear on the site. Billing is monthly only; <b>Regular</b> is the struck-through price shown next to a launch price (leave it blank for none).</span></div>
  <div class="g g4">${D.plans.map(p => html`<form class="card lit" data-plan="${p.code}">
    <div class="card-h"><h2>${p.name}</h2><div class="r"><span class="st-pill ${p.is_sellable ? 'ok' : 'mute'}">${p.is_sellable ? 'On sale' : 'Hidden'}</span></div></div>
    <div class="kvs" style="grid-template-columns:repeat(3,1fr);margin-bottom:18px"><div><span>Plans</span><b>${num(p.subscribers)}</b></div><div><span>Access</span><b>${num(p.live)}</b></div><div><span>Revenue</span><b>${inr(p.revenue)}</b></div></div>
    <div class="form-g" style="grid-template-columns:1fr 1fr;gap:12px">
      <div class="fld"><label>Name</label><input name="name" value="${p.name}" required></div>
      <div class="fld"><label>Code</label><input value="${p.code}" readonly></div>
      <div class="fld"><label>₹ / month</label><input name="price_monthly" type="number" min="0" step="1" value="${p.price_monthly}"></div>
      <div class="fld"><label>Regular ₹ / month</label><input name="list_price" type="number" min="0" step="1" value="${p.list_price ?? ''}" placeholder="none"></div>
      <div class="fld"><label>PCs</label><input name="max_devices" type="number" min="1" max="50" value="${p.max_devices}"></div>
      <div class="fld"><label>Order</label><input name="sort_order" type="number" value="${p.sort_order}"></div>
      <div class="fld wide"><label>Description</label><input name="description" value="${p.description || ''}"></div>
    </div>
    <div class="form-f"><div class="btns" style="gap:16px">
        <label class="chk" title="Shown on eimc.vercel.app and can be bought"><input type="checkbox" name="is_sellable" ${p.is_sellable ? 'checked' : ''}><span></span>On sale</label>
        <label class="chk" title="Customers on this plan get live market data in the terminal (off = demo data only)"><input type="checkbox" name="live_data" ${p.live_data !== false ? 'checked' : ''}><span></span>Live data</label></div>
      <div class="btns">${p.code === 'free' ? '' : html`<button class="btn btn-sm btn-danger" type="button" data-delplan="${p.code}" title="${p.history ? 'Has subscriptions or orders: can only be hidden' : 'Remove this plan'}">${icon('trash')}Remove</button>`}<button class="btn btn-sm btn-gold" type="submit">Save</button></div></div>
  </form>`)}</div>
  <div class="card flush lit mt20"><div class="card-h" style="padding:20px 22px 0"><h2>Feature matrix</h2><small>what each plan unlocks in the terminal</small></div>
    <div class="dt-w"><table class="tbl"><thead><tr><th>Feature</th>${D.plans.map(p => html`<th style="text-align:center">${p.name}</th>`)}</tr></thead><tbody>
    ${D.features.map(f => html`<tr><td><b style="color:var(--bone)">${f.name}</b><small class="mono">${f.code}</small></td>${D.plans.map(p => html`<td style="text-align:center"><label class="sw" style="display:inline-block;margin:0"><input type="checkbox" data-pf="${p.code}|${f.code}" ${has(p.code, f.code) ? 'checked' : ''}><i></i></label></td>`)}</tr>`)}
    </tbody></table></div></div>`);
}

export function mounted(view, ctx) {
  $$('form[data-plan]', view).forEach(f => f.addEventListener('submit', e => {
    e.preventDefault();
    const o = Object.fromEntries(new FormData(f)); o.is_sellable = f.is_sellable.checked; o.live_data = f.live_data.checked;
    act(f.querySelector('[type=submit]'), () => api.do('planSave', f.dataset.plan, o), `${o.name} saved · the website shows it within a minute`)
      .then(() => window.dispatchEvent(new HashChangeEvent('hashchange'))).catch(() => {});
  }));
  $$('[data-delplan]', view).forEach(b => b.addEventListener('click', async () => {
    const p = D.plans.find(x => x.code === b.dataset.delplan);
    if (p.history) {
      await modal({ title: `${p.name} cannot be removed`, text: `It has subscriptions, orders or checkouts on record, and invoices name it. Untick "On sale" and save to hide it from the website instead.` });
      return;
    }
    if (!(await confirmBox(`Remove ${p.name}?`, `The plan, its feature switches and any notices aimed at it are deleted. Nobody has ever had this plan. This cannot be undone.`, { label: 'Remove plan', danger: true }))) return;
    act(b, () => api.do('planDelete', p.code), `${p.name} removed`).then(() => window.dispatchEvent(new HashChangeEvent('hashchange'))).catch(() => {});
  }));
  $$('[data-pf]', view).forEach(c => c.addEventListener('change', async () => {
    const [p, ft] = c.dataset.pf.split('|');
    try { await api.do('planFeature', p, ft, c.checked); toast(`${cap(ft)} ${c.checked ? 'added to' : 'removed from'} ${cap(p)}`); } catch (e) { c.checked = !c.checked; fail(e); }
  }));
  view.querySelector('[data-newplan]').addEventListener('click', async () => {
    const r = await modal({ title: 'New plan', text: 'It starts hidden (not on sale). Turn it on once it is ready.',
      body: html`<div class="form-g"><div class="fld"><label>Code</label><input name="code" placeholder="e.g. pro_plus" required pattern="[a-z][a-z0-9_]+"></div><div class="fld"><label>Name</label><input name="name" required></div>
        <div class="fld"><label>₹ / month</label><input name="price_monthly" type="number" min="0" value="0"></div><div class="fld"><label>Regular ₹ / month</label><input name="list_price" type="number" min="0" placeholder="none"></div>
        <div class="fld"><label>PCs</label><input name="max_devices" type="number" min="1" value="1"></div><div class="fld"><label>Description</label><input name="description"></div></div>`,
      actions: [{ label: 'Cancel', value: null, cls: 'btn-quiet' }, { label: 'Create plan', submit: true, cls: 'btn-gold' }],
      submit: f => api.do('planCreate', f) });
    if (r) { toast('Plan created'); ctx.nav('#/plans'); location.reload(); }
  });
}
