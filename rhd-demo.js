/* RedHotDealz checkout demo (Moniepoint continuous-audit demo). Open to every visitor on redhotdealz.com (Stripe TEST mode only: no real charges).
 * Journey capture (schema v1): allowlisted event names + element IDs, normalised routes, product IDs.
 * Never reads form fields, keystrokes, contact details or anything on Stripe's hosted card page. */
(() => {
  if (!['localhost', '127.0.0.1', 'redhotdealz.com', 'www.redhotdealz.com', 'sandbox.redhotdealz.com'].includes(location.hostname)) return;
  const API = 'https://rijtxmpkgyfnnijqcnrw.supabase.co/functions/v1/rhd-demo-checkout';
  // Use the same flame as the site's favicon, including when the drawer reopens.
  const cartTitle = document.querySelector('.cart-header .cart-title');
  const flame = document.querySelector('link[rel="icon"]');
  if (cartTitle && flame && !cartTitle.querySelector('img')) {
    const icon = new Image(36, 36);
    icon.src = flame.href;
    icon.alt = 'RedHotDealz';
    icon.style.cssText = 'margin-left:6px;vertical-align:middle;display:inline-block';
    cartTitle.append(icon);
  }
  const uuid = () => crypto.randomUUID();
  const journey = localStorage.getItem('rhd_journey_id') || (() => { const j = uuid(); localStorage.setItem('rhd_journey_id', j); return j; })();
  const QKEY = 'rhd_event_queue';
  const queue = JSON.parse(localStorage.getItem(QKEY) || '[]');
  const save = () => localStorage.setItem(QKEY, JSON.stringify(queue.slice(-500)));
  const route = () => {
    const h = decodeURIComponent((location.hash || '').replace(/^#\/?/, ''));
    if (h.startsWith('product/')) { const p = allProducts.find(x => toSlug(x.name) === h.slice(8)); return p ? `/product/${p.id}` : '/'; }
    if (h.startsWith('category/')) return '/category/' + (h.split('/')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'other');
    if (h.startsWith('search/')) return '/search';            // the search text itself is never captured
    return '/';
  };
  function track(event_name, extra = {}) {
    queue.push({ event_id: uuid(), event_name, journey_id: journey, event_time: new Date().toISOString(), route: route(), ...extra });
    save();
  }
  let flushing = false;
  async function flush(keepalive = false) {
    if (flushing || !queue.length) return;
    flushing = true;
    const batch = queue.slice(0, 50);
    try {
      const r = await fetch(API + '/events', { method: 'POST', keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: batch }) });
      if (r.ok) { queue.splice(0, batch.length); save(); }          // retried on the next tick otherwise
    } catch { /* offline: kept in localStorage */ } finally { flushing = false; }
  }
  setInterval(flush, 2000);
  addEventListener('pagehide', () => flush(true));
  const call = async (path, body) => {
    const r = await fetch(API + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Request failed'), { status: r.status });
    return j;
  };
  const money = (minor, cur) => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur.toUpperCase() }).format(minor / 100);
  const via = cls => window.event?.target?.closest?.(cls);
  const qtyOf = id => cart.find(x => x.id === id)?.qty || 0;
  const newAttempt = () => sessionStorage.setItem('rhd_attempt', uuid());
  if (!sessionStorage.getItem('rhd_attempt')) newAttempt();

  // ---- wrap storefront functions (inline onclick handlers resolve these globals at click time)
  const wrap = (name, fn) => { const orig = window[name]; if (typeof orig === 'function') window[name] = function (...a) { return fn(orig, this, a); }; };
  wrap('openModal', (orig, self, [id]) => {
    if (window.event?.type === 'click') track('product_click', { product_id: id, element_id: 'product_card' });
    const r = orig.apply(self, [id]);
    track('product_view', { product_id: id, route: `/product/${id}` });
    return r;
  });
  wrap('addToCart', (orig, self, [id]) => {
    const before = qtyOf(id); const r = orig.apply(self, [id]); const after = qtyOf(id);
    if (after > before) { track('cart_add', { product_id: id, quantity: after - before, element_id: via('#modalContent') ? 'modal_add_to_cart' : 'add_to_cart' }); newAttempt(); }
    return r;
  });
  wrap('changeQty', (orig, self, [id, delta]) => {
    const before = qtyOf(id); const r = orig.apply(self, [id, delta]); const after = qtyOf(id);
    if (after !== before && after > 0) { track('cart_qty_change', { product_id: id, quantity: after - before, element_id: delta > 0 ? 'qty_increase' : 'qty_decrease' }); newAttempt(); }
    return r;
  });
  wrap('removeFromCart', (orig, self, [id]) => {
    const before = qtyOf(id); const r = orig.apply(self, [id]);
    if (before && !qtyOf(id)) { track('cart_remove', { product_id: id, quantity: -before, element_id: window.event?.type === 'click' && !via('.qty-btn') ? 'cart_remove' : 'qty_decrease' }); newAttempt(); }
    return r;
  });
  wrap('openCart', (orig, self, a) => { track('page_view', { route: '/cart', element_id: 'cart_open' }); return orig.apply(self, a); });

  // ---- server-calculated total in the cart
  let quoteTimer;
  wrap('updateCartUI', (orig, self, a) => {
    const r = orig.apply(self, a);
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(async () => {
      const el = document.getElementById('cartTotal'); const items = cart.map(({ id, qty }) => ({ id, qty }));
      if (!items.length) { el.textContent = '$0.00'; return; }
      try { const q = await call('/quote', { items }); el.textContent = money(q.amount_total_minor, q.currency) + ' ' + q.currency.toUpperCase(); el.title = 'Calculated by the server from current catalog prices'; }
      catch { el.textContent = 'Unavailable'; }
    }, 250);
    const b = document.getElementById('checkoutBtn'); if (b && !window.checkoutRequest) b.textContent = 'Checkout';
    return r;
  });

  // ---- checkout: server-priced Stripe-hosted Checkout Session (idempotent per journey+attempt+cart)
  let busy = false;
  window.handleCheckout = async function () {
    const items = cart.map(({ id, qty }) => ({ id, qty }));
    if (!items.length || busy) return;
    busy = true;
    const btn = document.getElementById('checkoutBtn'), notice = document.getElementById('cartNotice');
    btn.disabled = true; btn.textContent = 'Starting secure checkout…'; notice.textContent = '';
    track('checkout_click', { element_id: 'checkout_button', route: '/cart' });
    await flush();
    try {
      const s = await call('/session', { journey_id: journey, attempt_id: sessionStorage.getItem('rhd_attempt'), items });
      if (new URL(s.url).origin !== 'https://checkout.stripe.com') throw new Error('Unexpected checkout host');
      location.href = s.url;
    } catch (e) {
      notice.textContent = e.status === 409 && /ended/.test(e.message) ? (newAttempt(), 'That checkout ended. Select Pay again to start a new one.') : e.message;
      btn.disabled = false; btn.textContent = 'Checkout'; busy = false;
    }
  };

  // ---- return page = status display only (the order is created by the verified webhook)
  const css = `#rhdConf{position:fixed;inset:0;background:rgba(17,24,39,.55);display:flex;align-items:center;justify-content:center;z-index:10000;font-family:var(--font-body,system-ui)}
#rhdConf .box{background:#fff;border-radius:18px;max-width:460px;width:92%;padding:32px;box-shadow:0 20px 60px rgba(0,0,0,.25);text-align:center}
#rhdConf .ic{width:64px;height:64px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:30px}
#rhdConf h2{font-family:var(--font-head,system-ui);margin:0 0 6px;font-size:22px}#rhdConf p{color:#4b5563;margin:4px 0;line-height:1.5}
#rhdConf table{width:100%;margin:16px 0;font-size:14px;border-collapse:collapse}#rhdConf td{padding:6px 0;border-bottom:1px solid #f1f1f1;text-align:left}#rhdConf td+td{text-align:right}
#rhdConf .ref{font:12px ui-monospace,monospace;color:#6b7280;background:#f9fafb;border-radius:8px;padding:8px;margin-top:10px;word-break:break-all}
#rhdConf button{margin-top:16px;padding:12px 22px;border:0;border-radius:10px;background:#cc0000;color:#fff;font-weight:700;cursor:pointer}
.rhd-spin{width:40px;height:40px;border:4px solid #fde2e2;border-top-color:#cc0000;border-radius:50%;animation:rhdspin 1s linear infinite;margin:0 auto 14px}@keyframes rhdspin{to{transform:rotate(360deg)}}`;
  const UI = {
    paid: ['✓', '#dcfce7', '#166534', 'Order confirmed', 'Stripe confirmed your test payment and your order is recorded.'],
    pending: [null, '', '', 'Confirming payment…', 'Waiting for Stripe’s signed confirmation. This usually takes a few seconds.'],
    failed_pending: ['!', '#fef3c7', '#92400e', 'Payment not completed', 'Your card was declined. Nothing was charged and no order was placed.'],
    cancelled: ['×', '#f3f4f6', '#374151', 'Checkout cancelled', 'No payment was taken. Your cart is still saved.'],
    expired: ['⌛', '#f3f4f6', '#374151', 'Checkout expired', 'The payment window closed before payment. No order was placed.'],
  };
  function render(s) {
    let el = document.getElementById('rhdConf');
    if (!el) { const st = document.createElement('style'); st.textContent = css; document.head.append(st); el = document.createElement('div'); el.id = 'rhdConf'; document.body.append(el); }
    const [icon, bg, fg, title, text] = UI[s.state] || UI.pending;
    const rows = (s.items || []).map(i => { const p = allProducts.find(x => x.id === i.product_id); return `<tr><td>${(p?.name || 'Item #' + i.product_id).replace(/</g, '&lt;').slice(0, 48)} × ${i.qty}</td><td>${money(i.unit_amount_minor * i.qty, s.currency)}</td></tr>`; }).join('');
    el.innerHTML = `<div class="box" role="dialog" aria-live="polite">${icon ? `<div class="ic" style="background:${bg};color:${fg}">${icon}</div>` : '<div class="rhd-spin"></div>'}
<h2>${title}</h2><p>${text}</p>${rows ? `<table>${rows}<tr><td><b>Total</b></td><td><b>${money(s.amount_total_minor, s.currency)} ${s.currency.toUpperCase()}</b></td></tr></table>` : ''}
<div class="ref">Order ${s.order_id}${s.paid_at ? ' · paid ' + new Date(s.paid_at).toLocaleString() : ''}${s.last_decline_code ? ' · ' + s.last_decline_code : ''}<br>Stripe test mode · journey ${journey.slice(0, 8)}</div>
<button id="rhdClose">${s.state === 'paid' ? 'Continue shopping' : 'Back to cart'}</button></div>`;
    document.getElementById('rhdClose').onclick = () => { el.remove(); if (s.state !== 'paid') window.openCart?.(); };
  }
  async function onReturn() {
    const q = new URLSearchParams(location.search), kind = q.get('rhd_return'), order = q.get('order');
    if (!kind || !order) return;
    history.replaceState(null, '', location.pathname + location.hash);
    newAttempt();
    try { await call('/return', { order_id: order, journey_id: journey, kind }); } catch {}
    const t0 = Date.now();
    for (;;) {
      let s; try { s = await call('/status?order_id=' + encodeURIComponent(order)); } catch { s = { order_id: order, state: 'pending' }; }
      if (kind === 'cancel' && s.state === 'pending') s.state = 'cancelled';
      render(s);
      if (s.state === 'paid') { cart = []; try { localStorage.removeItem(CART_STORAGE_KEY); } catch {} window.updateCartUI?.(); window.renderCartItems?.(); }
      if (s.state !== 'pending' || Date.now() - t0 > 90000) break;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  addEventListener('hashchange', () => { if (!route().startsWith('/product/')) track('page_view'); });
  track('page_view');
  addEventListener('load', () => setTimeout(onReturn, 600));
  window.rhdDemo = { journey, flush, queue };
})();
