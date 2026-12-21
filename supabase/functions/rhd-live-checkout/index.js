import postgres from "npm:postgres@3.4.7";
// Hosted Checkout. Require a separate live key, a signed webhook and explicit launch settings.
const env = name => Deno.env.get(name) || '';
const key = env('RHD_LIVE_STRIPE_KEY');
const signing = env('RHD_LIVE_WEBHOOK_SECRET');
const shop = 'https://redhotdealz.com';
const merchant = 'acct_1PO64G01RWuGB0EC';
const idOK = v => typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const enc = new TextEncoder();
async function signed(body,header){
  if(!signing.startsWith('whsec_')) return false;
  const parts=header.split(',');
  const t=parts.find(x=>x.startsWith('t='))?.slice(2);
  if(!t || !/^\d+$/.test(t) || Math.abs(Date.now()/1000-Number(t))>300)return false;
  const secret=await crypto.subtle.importKey('raw',enc.encode(signing),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  for(const p of parts.filter(x=>/^v1=[0-9a-f]{64}$/.test(x))){
    const sig=Uint8Array.from(p.slice(3).match(/../g),x=>parseInt(x,16));
    if(await crypto.subtle.verify('HMAC',secret,sig,enc.encode(t+'.'+body)))return true;
  }
  return false;
}
// The existing orders table stores one row per basket. Only live rows use this status prefix.
// Keep personal data in Stripe. All queries are parameterized and scoped to this storefront.
function repository(sql) {
  const parse = r => r ? {...JSON.parse(r.notes),state:r.status.slice(9)} : null;
  async function get(id,conn=sql){
    const [r]=await conn`select id::text as row_id,status,notes from public.orders where status in ('rhd_live_pending','rhd_live_paid','rhd_live_expired') and (case when status in ('rhd_live_pending','rhd_live_paid','rhd_live_expired') then notes::jsonb->>'id' end)=${id} limit 1`;
    return r ? {...parse(r),row_id:r.row_id} : null;
  }
  async function modify(id,decide){
    return sql.begin(async tx=>{
      await tx`select pg_advisory_xact_lock(hashtextextended(${id},0))`;
      const old=await get(id,tx);
      const change=await decide(old,tx);
      if(!change)return old;
      const {state,row_id,...data}={...old,...change};
      const status='rhd_live_'+state;
      if(old){
        const updated=await tx`update public.orders set status=${status},notes=${JSON.stringify(data)}
        where status=${'rhd_live_'+old.state} and id=${old.row_id} returning id`;
        if(updated.length!==1)throw Error("Order changed");
      }else{
        await tx`insert into public.orders (product_id,product_price,status,notes)
        values (${data.items.length===1?data.items[0].id:null},${data.subtotal/100},${status},${JSON.stringify(data)})`;
      }
      return {...data,state};
    });
  }
  async function reserve(id,items){
    return modify(id,async(old,tx)=>{
      if(old){
        if(old.state!=='pending'||Date.now()-Date.parse(old.created_at)>120000||
          JSON.stringify(old.items.map(({id,qty})=>({id,qty})))!==JSON.stringify(items))throw Error('Invalid retry');
        return null;
      }
      const ids=items.map(i=>i.id);
      const products=await tx`select id::text,name,round(price*100)::bigint as cents,stock from public.products
        where id in ${tx(ids)} and published and not sold order by public.products.id for update`;
      if(products.length!==ids.length)throw Error('Unavailable');
      const holds=await tx`select notes from public.orders where status='rhd_live_paid' or
        (status='rhd_live_pending' and (created_at>now()-interval '40 minutes' or notes like '%"session_id":%'))`;
      const held=new Map();
      for(const r of holds)for(const i of JSON.parse(r.notes).items)held.set(i.id,(held.get(i.id)||0)+i.qty);
      let subtotal=0;
      const lines=products.map((p,i)=>{
        const {id,qty}=items[i],unit=Number(p.cents);
        if(Number(p.id)!==id||!Number.isSafeInteger(unit)||unit<=0||!p.name||!(Number(p.stock)>=qty+(held.get(id)||0)))throw Error('Invalid product');
        subtotal+=unit*qty;
        return {id,qty,unit,name:p.name};
      });
      if(subtotal<50||subtotal>99999999)throw Error('Invalid order amount');
      return {id,items:lines,subtotal,currency:'usd',state:'pending',created_at:new Date().toISOString()};
    });
  }
  return {reserve,get,modify};
}
const orders=repository(postgres(env('SUPABASE_DB_URL'),{prepare:false,max:1,idle_timeout:15,connect_timeout:8}));
async function stripe(path,params=undefined,idem=''){
  if(!/^(rk|sk)_live_/.test(key))throw Error('Live key required');
  const r=await fetch('https://api.stripe.com/v1/'+path,{method:params?'POST':'GET',body:params,headers:{Authorization:'Bearer '+key,'Stripe-Version':'2026-11-18.endive',...(idem?{'Idempotency-Key':idem}:{})}});
  if(!r.ok)throw Object.assign(Error('Stripe request failed'),{rejected:[400,401,403,404,422].includes(r.status)});
  return r.json();
}
async function notify(row){
  if(row.notified_at)return;
  const ticket=crypto.randomUUID();
  const ready=await orders.modify(row.id,o=>{
    if(o.notified_at)return null;
    if(o.mail_until>Date.now())throw Error('Mail in progress');
    return {mail_ticket:ticket,mail_until:Date.now()+60000};
  });
  if(ready.notified_at)return;
  const r=await fetch(shop+'/api/paid-order',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:row.id,ticket}),signal:AbortSignal.timeout(25000)});
  if(r.status!==204)throw Error('Notification failed');
  await orders.modify(row.id,()=>({notified_at:new Date().toISOString(),mail_ticket:null,mail_until:null}));
}
async function claimMail(req){
  const {id,ticket}=await req.json();
  const deny=()=>new Response(null,{status:403});
  if(!idOK(id)||!idOK(ticket))return deny();
  let mail;
  await orders.modify(id,o=>{
    if(o?.state!=='paid'||o.notified_at||o.mail_ticket!==ticket||!(o.mail_until>Date.now()))return null;
    mail={subject:'RedHotDealz paid order '+id,
      text:'Paid USD '+(o.paid_total/100).toFixed(2)+'\n'+o.items.map(i=>i.qty+' x '+i.name).join('\n')+'\nShipping details in Stripe: https://dashboard.stripe.com/payments/'+o.payment_id};
    return {mail_ticket:null};
  });
  return mail?Response.json(mail,{headers:{'Cache-Control':'no-store'}}):deny();
}
async function eventHandler(req){
  const body=await req.text();
  if(!await signed(body,req.headers.get('stripe-signature')||''))return new Response('Invalid signature',{status:400});
  const event=JSON.parse(body),s=event.data?.object;
  if(!event.livemode||s?.livemode!==true||s.metadata?.store!=='redhotdealz-live'||!['checkout.session.completed','checkout.session.expired','checkout.session.async_payment_succeeded'].includes(event.type))return new Response('Ignored');
  const id=s.client_reference_id;
  if(!idOK(id)||s.metadata.order_id!==id||!/^cs_live_[A-Za-z0-9]+$/.test(s.id))throw Error('Invalid reference');
  const row=await orders.get(id);
  if(!row||row.session_id!==s.id||s.currency!==row.currency||s.amount_subtotal!==row.subtotal)throw Error('Unmatched order');
  if(event.type==='checkout.session.expired'){
    await orders.modify(id,o=>o.state==='pending'?{state:'expired'}:null);
    return new Response('Expired');
  }
  if(s.payment_status!=='paid')return new Response('Waiting');
  if(!/^pi_[A-Za-z0-9]+$/.test(s.payment_intent)||!Number.isSafeInteger(s.amount_total)||s.amount_total<row.subtotal)throw Error('Invalid payment');
  const paid=await orders.modify(id,o=>o.state==='pending'?{state:'paid',payment_id:s.payment_intent,paid_total:s.amount_total,paid_at:new Date(event.created*1000).toISOString(),stripe_event:event.id}:null);
  if(!paid||paid.payment_id!==s.payment_intent)throw Error('Payment conflict');
  await notify(paid);
  return new Response('Recorded');
}
// Limit new checkout attempts per edge instance without retaining addresses in orders.
const attempts=new Map();
function admit(req){
  const now=Date.now(),ip=req.headers.get('x-forwarded-for')?.split(',').pop()?.trim()||'unknown';
  if(attempts.size>=2000)for(const [k,v] of attempts)if(now>=v.until)attempts.delete(k);
  let entry=attempts.get(ip);
  if(!entry && attempts.size>=2000)return false;
  if(!entry||entry.until<=now){entry={count:0,until:now+60000};attempts.set(ip,entry);}
  return ++entry.count<=15;
}
Deno.serve(async req=>{
  const path=new URL(req.url).pathname.split('/').pop();
  const origin=req.headers.get('origin');
  const headers={'Access-Control-Allow-Origin':origin||shop,'Access-Control-Allow-Headers':'content-type','Access-Control-Allow-Methods':'POST, OPTIONS','Vary':'Origin','Cache-Control':'no-store'};
  const reply=(data,status=200)=>Response.json(data,{status,headers});
  try {
    if(path==='claim-mail'&&req.method==='POST')return await claimMail(req);
    if(path==='webhook'&&req.method==='POST')return await eventHandler(req);
    if(![shop,'https://www.redhotdealz.com'].includes(origin))return new Response('Forbidden',{status:403});
    if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
    if(req.method!=='POST')return reply({},405);
    const {id,items,session}=await req.json();
    if(!idOK(id))return reply({},400);
    if(path==='status'){
      const row=await orders.get(id);
      return reply({paid:!!session && row?.session_id===session && row.state==='paid'});
    }
    if(path!=='session')return reply({},404);
    // Stripe shipping destinations except unknown region. Shipping included in prices.
    const countries='AC AD AE AF AG AI AL AM AO AQ AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CD CF CG CH CI CK CL CM CN CO CR CV CW CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IS IT JE JM JO JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MK ML MM MN MO MQ MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SZ TA TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VN VU WF WS XK YE YT ZA ZM ZW'.split(' ');
    if(env('RHD_LIVE_ENABLED')!=='true'||!signing.startsWith('whsec_'))return reply({},503);
    if(!Array.isArray(items)||new Set(items.map(i=>i?.id)).size!==items.length||!items.length||items.length>30||items.some(i=>!Number.isSafeInteger(i?.id)||i.id<1||!Number.isInteger(i.qty)||i.qty<1||i.qty>99))return reply({},400);
    if(!admit(req))return reply({},429);
    const mail=await fetch(shop+'/api/paid-order',{redirect:'error',signal:AbortSignal.timeout(6000)});
    if(!mail.ok||(await mail.json()).service!=='rhd-order-mail-v1')return reply({},503);
    const account=await stripe('account');
    if(account.id!==merchant||!account.charges_enabled||!account.payouts_enabled||account.capabilities?.card_payments!=='active')return reply({},503);
    const sorted=items.map(({id,qty})=>({id,qty})).sort((a,b)=>a.id-b.id);
    const order=await orders.reserve(id,sorted).catch(()=>null);
    if(!order)return reply({},409);
    const p=new URLSearchParams({mode:'payment',client_reference_id:id,'payment_method_types[0]':'card',
      'metadata[store]':'redhotdealz-live','metadata[order_id]':id,'payment_intent_data[metadata][order_id]':id,
      'automatic_tax[enabled]':'true','adaptive_pricing[enabled]':'false',
      success_url:origin+'/?rhd_live=success&order='+id+'&session_id={CHECKOUT_SESSION_ID}',cancel_url:origin+'/?rhd_live=cancel&order='+id,
      expires_at:String(Math.floor(Date.parse(order.created_at)/1000)+2100)});
    countries.forEach((c,i)=>p.set('shipping_address_collection[allowed_countries]['+i+']',c));
    order.items.forEach((line,i)=>{
      const base='line_items['+i+']';
      p.set(base+'[quantity]',String(line.qty));
      p.set(base+'[price_data][currency]','usd');
      p.set(base+'[price_data][unit_amount]',String(line.unit));
      p.set(base+'[price_data][product_data][name]',line.name);
    });
    const s=await stripe('checkout/sessions',p,'rhd-live-'+id).catch(async err=>{
      if(err.rejected)await orders.modify(id,o=>o.state==='pending'&&!o.session_id?{state:'expired'}:null);
      throw err;
    });
    if(!s.livemode||!s.id.startsWith('cs_live_')||s.amount_subtotal!==order.subtotal||s.currency!=='usd'||new URL(s.url).origin!=='https://checkout.stripe.com')throw Error('Session mismatch');
    const saved=await orders.modify(id,o=>o.state==='pending' && !o.session_id?{session_id:s.id}:null);
    if(saved?.session_id!==s.id||saved.state!=='pending')throw Error('Order not pending');
    return reply({url:s.url});
  }catch{return reply({error:'Request could not be processed'},500);}
});
