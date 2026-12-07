// rhd-demo-checkout: isolated Stripe TEST-mode checkout + journey capture for the Moniepoint audit demo.
// Routes: POST /quote, POST /session, POST /return, GET /status, POST /events, POST /webhook.
// Never logs request bodies, card data, contact details or secrets. Refuses any non-test Stripe key.
const SUPABASE = Deno.env.get('SUPABASE_URL')!
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const STRIPE_KEY = Deno.env.get('RHD_DEMO_STRIPE_KEY') || ''
const WEBHOOK_SECRET = Deno.env.get('RHD_DEMO_WEBHOOK_SECRET') || ''
const ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173',
  ...(Deno.env.get('RHD_DEMO_ORIGINS') || '').split(',').map(x => x.trim()).filter(x => x.startsWith('https://'))]
// Continuous audit feed: verified test-mode payment, failure and refund events are forwarded, HMAC-signed, to the audit
// app's ingestion endpoint. Only ids, amounts, currency and status are sent (no card, contact or address data).
const AUDIT_URL = Deno.env.get('AUDIT_INGEST_URL') || ''          // https://<audit host>/api/ingest/RHD_CHECKOUT
const AUDIT_SECRET = Deno.env.get('AUDIT_INGEST_SECRET') || ''
const CURRENCY = 'usd'
// Dedicated audit database (separate Supabase project). Only payments started on the DEV storefront (dev.redhotdealz.com
// or the local dev server; tagged rhd_env=dev at checkout) are recorded there, through its idempotent audit_demo_record_stripe_payment().
// The live storefront's database and checkout routing are unchanged; unset secrets = feature off.
const DEV_ORIGINS = ['https://dev.redhotdealz.com', 'http://localhost:5173', 'http://127.0.0.1:5173']   // dev site + local dev storefront
const AUDIT_DB_URL = Deno.env.get('AUDIT_DB_URL') || ''                  // https://<audit project ref>.supabase.co
const AUDIT_DB_KEY = Deno.env.get('AUDIT_DB_SERVICE_KEY') || ''
const db = { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE, 'Content-Type': 'application/json' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ORDER = /^RHD-\d{8}-[A-Z0-9]{6}$/

// Event schema v1 allowlists: names, clickable element/action IDs, normalised routes.
const STOREFRONT_EVENTS = new Set(['page_view', 'product_view', 'product_click', 'cart_add', 'cart_remove',
  'cart_qty_change', 'checkout_click'])
const ELEMENTS = new Set(['product_card', 'add_to_cart', 'modal_add_to_cart', 'qty_increase', 'qty_decrease',
  'cart_remove', 'checkout_button', 'cart_open'])
const ROUTE = /^\/(|product\/\d{1,12}|category\/[a-z0-9-]{1,40}|search|cart|checkout\/(success|cancel))$/

const cors = (req: Request) => {
  const o = req.headers.get('Origin') || ''
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  }
}

async function rpc(fn: string, args: object) {
  const r = await fetch(`${SUPABASE}/rest/v1/rpc/${fn}`, { method: 'POST', headers: db, body: JSON.stringify(args) })
  if (!r.ok) throw new Error(`rpc ${fn} ${r.status}`)
  return r.json()
}
async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SUPABASE}/rest/v1/${path}`, { ...init, headers: { ...db, ...(init.headers || {}) } })
  if (!r.ok) throw new Error(`rest ${path.split('?')[0]} ${r.status}`)
  const t = await r.text()
  return t ? JSON.parse(t) : null
}
async function stripe(path: string, body?: URLSearchParams, idem?: string) {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method: body ? 'POST' : 'GET', body,
    headers: { Authorization: 'Bearer ' + STRIPE_KEY, ...(idem ? { 'Idempotency-Key': idem } : {}),
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`stripe ${path.split('/')[0]} ${r.status} ${j?.error?.code || ''}`)
  if (j.livemode !== undefined && j.livemode !== false) throw new Error('stripe livemode refused')
  return j
}
const sha256 = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('')
const uuidFrom = async (s: string) => { const h = await sha256(s); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}` }
const serverEvent = async (e: Record<string, unknown>, key: string) =>
  rpc('rhd_demo_record_events', { p_events: [{ event_id: await uuidFrom(key), source: 'server', event_time: new Date().toISOString(), ...e }] })

async function recordInAuditDb(pi: string, amount: number, currency: string, status: string, at: string): Promise<boolean> {
  if (!AUDIT_DB_URL.startsWith('https://') || !AUDIT_DB_KEY) return true    // not configured: nothing to do
  try {
    const r = await fetch(`${AUDIT_DB_URL}/rest/v1/rpc/audit_demo_record_stripe_payment`, { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { apikey: AUDIT_DB_KEY, Authorization: 'Bearer ' + AUDIT_DB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_payment_intent: pi, p_amount_minor: amount, p_currency: currency, p_status: status, p_event_at: at }) })
    if (!r.ok) { console.error('audit-db', r.status); return false }
    return ['INSERTED', 'UPDATED', 'DUPLICATE'].includes(await r.json())   // replay = DUPLICATE: no second row
  } catch (_) { console.error('audit-db unavailable'); return false }
}

async function forwardToAudit(e: Record<string, unknown>): Promise<boolean> {
  if (!AUDIT_URL.startsWith('https://') || !AUDIT_SECRET) return true            // feed not configured: nothing to do
  const body = JSON.stringify({ ...e, livemode: false, source_posted_at: new Date().toISOString(), synthetic: true })
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(AUDIT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('')
  try {
    const r = await fetch(AUDIT_URL, { method: 'POST', body, signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig } })
    if (r.status !== 202) { console.error('audit-forward', r.status); return false }
    const j = await r.json()
    return j.status === 'ACCEPTED' || j.status === 'DUPLICATE'
  } catch (_) { console.error('audit-forward unavailable'); return false }
}

// Server-side pricing: validates ids, quantities, availability, currency; returns integer minor units.
async function price(items: unknown) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) throw new Response('Invalid cart.', { status: 400 })
  const qty = new Map<number, number>()
  for (const it of items as { id: unknown; qty: unknown }[]) {
    if (!Number.isSafeInteger(it?.id) || (it.id as number) < 1 || !Number.isSafeInteger(it?.qty) ||
        (it.qty as number) < 1 || (it.qty as number) > 10 || qty.has(it.id as number)) throw new Response('Invalid cart item.', { status: 400 })
    qty.set(it.id as number, it.qty as number)
  }
  const products = await rest(`products?select=id,name,price,stock,sold&published=eq.true&id=in.(${[...qty.keys()].join(',')})`)
  if (products.length !== qty.size) throw new Response('An item is no longer available.', { status: 409 })
  const lines = products.map((p: { id: number; name: string; price: string; stock: number | null; sold: boolean | null }) => {
    const unit = Math.round(Number(p.price) * 100)
    if (p.sold || (p.stock ?? 1) < 1 || !Number.isSafeInteger(unit) || unit <= 0) throw new Response('An item is no longer available.', { status: 409 })
    return { product_id: p.id, name: p.name, qty: qty.get(p.id)!, unit_amount_minor: unit, line_total_minor: unit * qty.get(p.id)! }
  }).sort((a: { product_id: number }, b: { product_id: number }) => a.product_id - b.product_id)
  const total = lines.reduce((s: number, l: { line_total_minor: number }) => s + l.line_total_minor, 0)
  return { lines, currency: CURRENCY, amount_total_minor: total }
}

async function createSession(req: Request, body: { journey_id?: string; attempt_id?: string; items?: unknown }) {
  if (!/^(sk|rk)_test_/.test(STRIPE_KEY)) return [503, { error: 'Stripe test key is not configured.' }] as const
  if (!UUID.test(body.journey_id || '') || !UUID.test(body.attempt_id || '')) return [400, { error: 'Invalid journey.' }] as const
  const quote = await price(body.items)
  const idem = await sha256(`${body.journey_id}|${body.attempt_id}|${JSON.stringify(quote.lines.map(l => [l.product_id, l.qty, l.unit_amount_minor]))}`)
  const existing = await rest(`rhd_demo_checkouts?idempotency_key=eq.${idem}&select=order_id,stripe_session_id,status`)
  let orderId: string
  if (existing.length) {
    orderId = existing[0].order_id
    if (existing[0].stripe_session_id) {
      const s = await stripe(`checkout/sessions/${existing[0].stripe_session_id}`)
      if (s.status === 'open' && s.url) return [200, { url: s.url, order_id: orderId, reused: true, ...quote }] as const
      return [409, { error: 'This checkout has ended. Start a new checkout.' }] as const
    }
  } else {
    const d = new Date().toISOString().slice(0, 10).replaceAll('-', '')
    orderId = `RHD-${d}-${(await sha256(idem)).slice(0, 6).toUpperCase()}`
    await rest('rhd_demo_checkouts', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({
      order_id: orderId, journey_id: body.journey_id, idempotency_key: idem, currency: quote.currency,
      amount_total_minor: quote.amount_total_minor,
      items: quote.lines.map(({ product_id, qty, unit_amount_minor }) => ({ product_id, qty, unit_amount_minor })) }) })
  }
  const origin = ORIGINS.includes(req.headers.get('Origin') || '') ? req.headers.get('Origin')! : ORIGINS[0]
  const p = new URLSearchParams({
    mode: 'payment', client_reference_id: orderId,
    success_url: `${origin}/?rhd_return=success&order=${orderId}`,
    cancel_url: `${origin}/?rhd_return=cancel&order=${orderId}`,
    expires_at: String(Math.floor(Date.now() / 1000) + 31 * 60),     // Stripe minimum; defines the expiry window
    'payment_method_types[0]': 'card',
    'metadata[rhd_demo]': 'true', 'metadata[rhd_order_id]': orderId, 'metadata[rhd_journey_id]': body.journey_id!,
    'payment_intent_data[metadata][rhd_demo]': 'true', 'payment_intent_data[metadata][rhd_order_id]': orderId,
    'payment_intent_data[metadata][rhd_journey_id]': body.journey_id!,
  })
  if (DEV_ORIGINS.includes(origin)) { p.set('metadata[rhd_env]', 'dev'); p.set('payment_intent_data[metadata][rhd_env]', 'dev') }
  quote.lines.forEach((l, i) => {
    p.set(`line_items[${i}][quantity]`, String(l.qty))
    p.set(`line_items[${i}][price_data][currency]`, quote.currency)
    p.set(`line_items[${i}][price_data][unit_amount]`, String(l.unit_amount_minor))
    p.set(`line_items[${i}][price_data][product_data][name]`, l.name)
    p.set(`line_items[${i}][price_data][product_data][metadata][product_id]`, String(l.product_id))
  })
  const s = await stripe('checkout/sessions', p, `rhd-session-${orderId}`)
  if (!s.id?.startsWith('cs_test_') || s.amount_total !== quote.amount_total_minor || s.currency !== quote.currency) {
    return [502, { error: 'Stripe session did not match the server total.' }] as const
  }
  await rest(`rhd_demo_checkouts?order_id=eq.${orderId}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ stripe_session_id: s.id, status: 'open', updated_at: new Date().toISOString() }) })
  await serverEvent({ event_name: 'checkout_session_created', journey_id: body.journey_id, order_id: orderId,
    stripe_session_id: s.id, amount_minor: s.amount_total, currency: s.currency, route: '/cart' }, `created|${s.id}`)
  return [200, { url: s.url, order_id: orderId, reused: false, ...quote }] as const
}

async function markReturn(body: { order_id?: string; journey_id?: string; kind?: string }) {
  if (!ORDER.test(body.order_id || '') || !['success', 'cancel'].includes(body.kind || '')) return [400, { error: 'Invalid return.' }] as const
  const [c] = await rest(`rhd_demo_checkouts?order_id=eq.${body.order_id}&select=order_id,journey_id,stripe_session_id,status`)
  if (!c) return [404, { error: 'Unknown order.' }] as const
  if (body.kind === 'cancel' && ['creating', 'open', 'returned'].includes(c.status)) {
    await rest(`rhd_demo_checkouts?order_id=eq.${c.order_id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'cancelled', updated_at: new Date().toISOString() }) })
    try { await stripe(`checkout/sessions/${c.stripe_session_id}/expire`, new URLSearchParams()) } catch { /* already ended */ }
  } else if (body.kind === 'success' && c.status === 'open') {
    await rest(`rhd_demo_checkouts?order_id=eq.${c.order_id}&status=eq.open`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'returned', updated_at: new Date().toISOString() }) })
  }
  await serverEvent({ event_name: body.kind === 'cancel' ? 'checkout_cancel_return' : 'checkout_success_return',
    journey_id: c.journey_id, order_id: c.order_id, stripe_session_id: c.stripe_session_id,
    route: body.kind === 'cancel' ? '/checkout/cancel' : '/checkout/success', outcome_code: body.kind }, `return|${body.kind}|${c.order_id}`)
  return [200, { ok: true }] as const
}

async function status(orderId: string) {
  if (!ORDER.test(orderId)) return [400, { error: 'Invalid order.' }] as const
  const [c] = await rest(`rhd_demo_checkouts?order_id=eq.${orderId}&select=order_id,status,amount_total_minor,currency,items,created_at`)
  if (!c) return [404, { error: 'Unknown order.' }] as const
  const [o] = await rest(`rhd_demo_orders?order_id=eq.${orderId}&select=status,paid_at,amount_total_minor,currency`)
  const pays = await rest(`rhd_demo_payments?order_id=eq.${orderId}&select=status,attempts_failed,last_decline_code`)
  const failed = pays.reduce((s: number, p: { attempts_failed: number }) => s + p.attempts_failed, 0)
  const state = o ? 'paid' : c.status === 'expired' ? 'expired' : c.status === 'cancelled' ? 'cancelled' : failed ? 'failed_pending' : 'pending'
  return [200, { order_id: orderId, state, checkout_status: c.status, amount_total_minor: c.amount_total_minor, currency: c.currency,
    items: c.items, paid_at: o?.paid_at ?? null, failed_attempts: failed,
    last_decline_code: pays.find((p: { last_decline_code: string }) => p.last_decline_code)?.last_decline_code ?? null }] as const
}

async function recordEvents(body: { events?: unknown }) {
  if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 50) return [400, { error: 'Invalid batch.' }] as const
  const now = Date.now()
  const clean = []
  for (const e of body.events as Record<string, unknown>[]) {
    const t = Date.parse(String(e.event_time))
    if (!UUID.test(String(e.event_id)) || !UUID.test(String(e.journey_id)) || !STOREFRONT_EVENTS.has(String(e.event_name)) ||
        !Number.isFinite(t) || Math.abs(now - t) > 86_400_000 || !ROUTE.test(String(e.route ?? '/')) ||
        (e.element_id != null && !ELEMENTS.has(String(e.element_id))) ||
        (e.product_id != null && !Number.isSafeInteger(e.product_id)) ||
        (e.quantity != null && !(Number.isSafeInteger(e.quantity) && Math.abs(e.quantity as number) <= 10))) continue
    clean.push({ event_id: e.event_id, event_name: e.event_name, source: 'storefront', event_time: new Date(t).toISOString(),
      journey_id: e.journey_id, route: e.route ?? '/', product_id: e.product_id ?? null, element_id: e.element_id ?? null,
      quantity: e.quantity ?? null })
  }
  const stored = clean.length ? await rpc('rhd_demo_record_events', { p_events: clean }) : 0
  return [200, { accepted: clean.length, rejected: body.events.length - clean.length, stored }] as const
}

// Stripe webhook: signature verified over the ORIGINAL raw body before parsing; only extracted fields are stored.
async function webhook(req: Request) {
  if (!WEBHOOK_SECRET.startsWith('whsec_')) return [503, { error: 'Webhook secret not configured.' }] as const
  const raw = await req.text()
  const sig = (req.headers.get('Stripe-Signature') || '').split(',')
  const ts = sig.find(x => x.startsWith('t='))?.slice(2)
  if (!ts || !/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return [400, { error: 'Invalid signature.' }] as const
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  let ok = false
  for (const part of sig) {
    if (!/^v1=[0-9a-f]{64}$/i.test(part)) continue
    const bytes = Uint8Array.from(part.slice(3).match(/../g)!, h => parseInt(h, 16))
    if (await crypto.subtle.verify('HMAC', key, bytes, enc.encode(`${ts}.${raw}`))) { ok = true; break }
  }
  if (!ok) return [400, { error: 'Invalid signature.' }] as const
  const ev = JSON.parse(raw)
  const o = ev.data?.object || {}
  if (ev.livemode !== false) return [200, { received: true, ignored: true }] as const
  if (ev.type === 'charge.refunded' && typeof o.payment_intent === 'string') {
    const pay = await rest(`rhd_demo_payments?payment_intent_id=eq.${encodeURIComponent(o.payment_intent)}&select=order_id,currency`)
    if (!pay?.length) return [200, { received: true, ignored: true }] as const
    const ok = await forwardToAudit({ event_id: `rhd:${ev.id}`, event_type: 'rhd.refund.succeeded', business_key: o.payment_intent,
      payment_intent_id: o.payment_intent, order_id: pay[0].order_id, currency: o.currency, amount_minor: o.amount_captured,
      refunded_minor: o.amount_refunded, event_time: new Date(ev.created * 1000).toISOString() })
    const okDb = o.metadata?.rhd_env !== 'dev' ||
      await recordInAuditDb(o.payment_intent, o.amount_captured, o.currency, 'refunded', new Date(ev.created * 1000).toISOString())
    return ok && okDb ? [200, { received: true, audit: 'forwarded' }] as const : [503, { error: 'Audit feed unavailable; retry.' }] as const
  }
  if (o.metadata?.rhd_demo !== 'true') return [200, { received: true, ignored: true }] as const
  const orderId = o.metadata?.rhd_order_id, journeyId = o.metadata?.rhd_journey_id
  if (!ORDER.test(orderId || '')) return [200, { received: true, ignored: true }] as const
  const isSession = ev.type.startsWith('checkout.session.')
  const err = o.last_payment_error || {}
  const fields = { event_id: ev.id, type: ev.type, created: ev.created, object_id: o.id, order_id: orderId,
    session_id: isSession ? o.id : null, payment_intent_id: isSession ? o.payment_intent : o.id,
    payment_status: o.payment_status ?? null, amount_total: o.amount_total ?? null, amount: o.amount ?? null,
    currency: o.currency, failure_code: err.code ?? null, decline_code: err.decline_code ?? null }
  const res = await rpc('rhd_demo_apply_stripe_event', { p: fields })
  // forward payment outcomes to the audit feed (also on Stripe redelivery: the audit side de-duplicates on event_id);
  // if the audit app does not accept it, answer 503 so Stripe redelivers later - nothing is lost
  if (ev.type === 'payment_intent.succeeded' || ev.type === 'payment_intent.payment_failed') {
    const chk = await rest(`rhd_demo_checkouts?order_id=eq.${encodeURIComponent(orderId)}&select=amount_total_minor`)
    const ok = await forwardToAudit({ event_id: `rhd:${ev.id}`, event_type: ev.type === 'payment_intent.succeeded' ? 'rhd.payment.succeeded' : 'rhd.payment.failed',
      business_key: o.id, payment_intent_id: o.id, order_id: orderId, currency: o.currency,
      amount_minor: ev.type === 'payment_intent.succeeded' ? (o.amount_received ?? o.amount) : o.amount,
      expected_amount_minor: chk?.[0]?.amount_total_minor ?? null, outcome_code: err.decline_code || err.code || null,
      event_time: new Date(ev.created * 1000).toISOString() })
    const okDb = o.metadata?.rhd_env !== 'dev' || await recordInAuditDb(o.id, ev.type === 'payment_intent.succeeded' ? (o.amount_received ?? o.amount) : o.amount,
      o.currency, ev.type === 'payment_intent.succeeded' ? 'succeeded' : 'failed', new Date(ev.created * 1000).toISOString())
    if (!ok || !okDb) return [503, { error: 'Audit feed unavailable; retry.' }] as const
  }
  if (res.duplicate) return [200, { received: true, duplicate: true }] as const
  const name = ({ 'checkout.session.completed': 'stripe_checkout_completed', 'checkout.session.expired': 'stripe_checkout_expired',
    'payment_intent.payment_failed': 'stripe_payment_failed', 'payment_intent.succeeded': 'stripe_payment_succeeded' } as Record<string, string>)[ev.type]
  if (name) {
    await rpc('rhd_demo_record_events', { p_events: [{ event_id: await uuidFrom(`stripe|${ev.id}`), event_name: name, source: 'stripe',
      event_time: new Date(ev.created * 1000).toISOString(), journey_id: UUID.test(journeyId || '') ? journeyId : null,
      order_id: orderId, stripe_session_id: fields.session_id, stripe_payment_intent_id: fields.payment_intent_id,
      stripe_event_id: ev.id, amount_minor: fields.amount_total ?? fields.amount, currency: o.currency,
      outcome_code: err.decline_code || err.code || (ev.type.endsWith('expired') ? 'expired' : null) }] })
  }
  return [200, { received: true, outcome: res.outcome }] as const
}

Deno.serve(async req => {
  const h = cors(req)
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h })
  const path = new URL(req.url).pathname.replace(/^.*\/rhd-demo-checkout/, '') || '/'
  try {
    let r: readonly [number, object]
    if (req.method === 'POST' && path === '/webhook') r = await webhook(req)
    else if (req.method === 'GET' && path === '/status') r = await status(new URL(req.url).searchParams.get('order_id') || '')
    else if (req.method === 'POST' && path === '/quote') r = [200, await price((await req.json()).items)]
    else if (req.method === 'POST' && path === '/session') r = await createSession(req, await req.json())
    else if (req.method === 'POST' && path === '/return') r = await markReturn(await req.json())
    else if (req.method === 'POST' && path === '/events') r = await recordEvents(await req.json())
    else r = [404, { error: 'Not found.' }]
    return new Response(JSON.stringify(r[1]), { status: r[0], headers: h })
  } catch (e) {
    if (e instanceof Response) return new Response(JSON.stringify({ error: await e.text() }), { status: e.status, headers: h })
    console.error('rhd-demo-checkout', path, e instanceof Error ? e.message : 'error')   // message only; no bodies
    return new Response(JSON.stringify({ error: 'Request failed.', detail: e instanceof Error ? e.message.slice(0, 120) : null }), { status: 500, headers: h })
  }
})
