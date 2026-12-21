// Only a one-use ticket issued by the signed payment webhook can trigger an email.
const claim = 'https://rijtxmpkgyfnnijqcnrw.supabase.co/functions/v1/rhd-live-checkout/claim-mail';
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/paid-order') return env.ASSETS.fetch(request);
    const reply = status => new Response(null, {status,headers:{'Cache-Control':'no-store'}});
    if (url.origin !== 'https://redhotdealz.com' || !env.MAIL?.send) return reply(503);
    if (request.method === 'GET') return Response.json({service:'rhd-order-mail-v1'},{headers:{'Cache-Control':'no-store'}});
    if (request.method !== 'POST') return reply(405);
    try {
      const {id,ticket} = await request.json();
      if (![id,ticket].every(x=>typeof x==='string' && /^[a-f0-9-]{36}$/.test(x))) return reply(400);
      const r = await fetch(claim,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,ticket})});
      if (!r.ok) return reply(403);
      const {subject,text} = await r.json();
      if (subject !== 'RedHotDealz paid order '+id || !text) return reply(403);
      await env.MAIL.send({from:'sales@orders.redhotdealz.com',to:'info@bluelinkconsults.com',subject,text});
      return reply(204);
    } catch {return reply(502);}
  }
};
