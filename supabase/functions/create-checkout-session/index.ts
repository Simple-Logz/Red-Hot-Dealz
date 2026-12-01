const store = 'https://redhotdealz.com'
const supabase = Deno.env.get('SUPABASE_URL')!
const anon = Deno.env.get('SUPABASE_ANON_KEY')!
const serviceRole = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const headers = {
  'Access-Control-Allow-Origin': store,
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
}
const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers })
const databaseHeaders = { apikey: serviceRole, Authorization: 'Bearer ' + serviceRole }

async function recordStripeEvent(request: Request) {
  const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET')
  if (!secret?.startsWith('whsec_')) return reply(503, { error: 'Webhook setup is incomplete.' })
  const signature = (request.headers.get('Stripe-Signature') || '').split(',')
  const timestamp = signature.find(part => part.startsWith('t='))?.slice(2)
  if (!timestamp || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return reply(400, { error: 'Invalid Stripe signature.' })
  }
  const raw = await request.text()
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  let verified = false
  for (const part of signature) {
    if (!/^v1=[0-9a-f]{64}$/i.test(part)) continue
    const bytes = Uint8Array.from(part.slice(3).match(/../g)!, hex => parseInt(hex, 16))
    if (await crypto.subtle.verify('HMAC', key, bytes, encoder.encode(timestamp + '.' + raw))) { verified = true; break }
  }
  if (!verified) return reply(400, { error: 'Invalid Stripe signature.' })

  const event = JSON.parse(raw)
  const session = event.data?.object
  if (event.type !== 'checkout.session.completed' || event.livemode !== false || session?.livemode !== false ||
      session.payment_status !== 'paid' || session.metadata?.redhotdealz_demo !== 'true') {
    return reply(200, { received: true })
  }
  if (!session.id?.startsWith('cs_test_') || !session.payment_intent?.startsWith('pi_') ||
      !Number.isSafeInteger(session.amount_total) || session.currency !== 'usd' || !session.client_reference_id) {
    return reply(400, { error: 'Incomplete demo order.' })
  }
  const result = await fetch(supabase + '/rest/v1/stripe_demo_orders?on_conflict=checkout_session_id', {
    method: 'POST',
    headers: { ...databaseHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({
      checkout_session_id: session.id,
      payment_intent_id: session.payment_intent,
      tester_id: session.client_reference_id,
      amount_total: session.amount_total,
      currency: session.currency,
    }),
  })
  return result.ok ? reply(200, { received: true }) : reply(503, { error: 'Order could not be saved.' })
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' })
  try {
    if (new URL(request.url).pathname.endsWith('/webhook')) return await recordStripeEvent(request)
    const authorization = request.headers.get('Authorization')
    if (!authorization?.startsWith('Bearer ')) return reply(401, { error: 'Sign in to the private demo.' })
    const identity = await fetch(supabase + '/auth/v1/user', { headers: { apikey: anon, Authorization: authorization } })
    if (!identity.ok) return reply(401, { error: 'Sign in to the private demo.' })
    const user = await identity.json()
    if (!user.email_confirmed_at || typeof user.email !== 'string') return reply(403, { error: 'Verified email required.' })
    const testerQuery = new URLSearchParams({ email: 'eq.' + user.email.toLowerCase(), select: 'email', limit: '1' })
    const testers = await fetch(supabase + '/rest/v1/stripe_demo_testers?' + testerQuery, { headers: databaseHeaders })
    if (!testers.ok) return reply(503, { error: 'Tester access could not be checked.' })
    if (!(await testers.json()).length) return reply(403, { error: 'This email is not approved for demo checkout.' })

    const stripeKey = Deno.env.get('STRIPE_SANDBOX_SECRET_KEY')
    if (!/^(sk|rk)_test_/.test(stripeKey || '') || !Deno.env.get('STRIPE_WEBHOOK_SECRET')?.startsWith('whsec_')) {
      return reply(503, { error: 'Sandbox checkout setup is incomplete.' })
    }
    const { items } = await request.json()
    if (!Array.isArray(items) || items.length < 1 || items.length > 30) return reply(400, { error: 'Invalid cart.' })
    const counts = new Map<number, number>()
    for (const item of items) {
      if (!Number.isSafeInteger(item?.id) || item.id < 1 || !Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > 10 || counts.has(item.id)) {
        return reply(400, { error: 'Invalid cart item.' })
      }
      counts.set(item.id, item.qty)
    }
    const productsResponse = await fetch(supabase + '/rest/v1/products?select=id,name,price,stock,sold&published=eq.true&id=in.(' + [...counts.keys()].join(',') + ')', { headers: databaseHeaders })
    if (!productsResponse.ok) return reply(503, { error: 'Catalog unavailable.' })
    const products = await productsResponse.json()
    if (products.length !== counts.size) return reply(409, { error: 'An item is no longer available.' })
    const params = new URLSearchParams({
      mode: 'payment',
      success_url: store + '/?test_checkout=returned',
      cancel_url: store + '/?payment=cancelled',
      client_reference_id: user.id,
      'metadata[redhotdealz_demo]': 'true',
      'payment_method_types[0]': 'card',
    })
    for (const [i, product] of products.entries()) {
      const qty = counts.get(product.id)!
      const cents = Math.round(Number(product.price) * 100)
      if (product.sold || (product.stock ?? 1) < 1 || !Number.isSafeInteger(cents) || cents <= 0) {
        return reply(409, { error: 'An item is no longer available.' })
      }
      params.set(`line_items[${i}][quantity]`, String(qty))
      params.set(`line_items[${i}][price_data][currency]`, 'usd')
      params.set(`line_items[${i}][price_data][unit_amount]`, String(cents))
      params.set(`line_items[${i}][price_data][product_data][name]`, product.name)
    }
    const result = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + stripeKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    })
    const session = await result.json()
    if (!result.ok || session.livemode !== false || !session.id?.startsWith('cs_test_') || !session.url) {
      return reply(502, { error: 'Stripe could not start Sandbox checkout.' })
    }
    return reply(200, { url: session.url })
  } catch {
    return reply(500, { error: 'Demo checkout request failed.' })
  }
})
