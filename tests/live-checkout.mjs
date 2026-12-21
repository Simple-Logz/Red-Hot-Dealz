import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
let handler, row, mails=0, writes=0;
const id=crypto.randomUUID(), origin='https://redhotdealz.com';
const settings={RHD_LIVE_STRIPE_KEY:'rk_'+'live_fixture', RHD_LIVE_WEBHOOK_SECRET:'whsec_fixture',SUPABASE_URL:'https://example.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture',RHD_SHIP_TO:'US,CA',RHD_SHIPPING_RATES:'shr_fixture',RHD_ORDER_FROM:'fixture@example.invalid',RHD_RESEND_KEY:'fixture'};
globalThis.Deno={env:{get:n=>settings[n]},serve:f=>{handler=f}};
let acct='acct_1PO64G01RWuGB0EC';
const session={id:'cs_live_fixture',livemode:true,amount_subtotal:1121,currency:'usd',url:'https://checkout.stripe.com/example',client_reference_id:id,metadata:{store:'redhotdealz-live',order_id:id},payment_status:'paid',payment_intent:'pi_fixture',amount_total:1200};
globalThis.fetch=async (url,opt)=>{
 if(url.endsWith('/account'))return Response.json({id:acct,charges_enabled:true,payouts_enabled:true,capabilities:{card_payments:'active'}});
 if(url.endsWith('/rpc/rhd_reserve_live')){writes++;row={id,created_at:new Date().toISOString(),currency:'usd',subtotal:1121,state:'pending',items:[{qty:1,unit:1121,name:'Test'}]};return Response.json(row)}
 if(url.endsWith('/checkout/sessions')){assert.equal(opt.body.get('line_items[0][price_data][unit_amount]'),'1121');return Response.json(session)}
 if(url.includes('/rest/v1/rhd_live_orders?')){if(opt.method==='PATCH')Object.assign(row,JSON.parse(opt.body));return Response.json([row])}
 if(url==='https://api.resend.com/emails'){mails++;assert.deepEqual(JSON.parse(opt.body).to,['info@bluelinkconsults.com']);return Response.json({})}
 throw Error('Unexpected call')
};
await import('../supabase/functions/rhd-live-checkout/index.js');
const post=(route,data,headers={origin})=>handler(new Request('https://example.invalid/'+route,{method:'POST',body:JSON.stringify(data),headers}));
const cart={id,items:[{id:1,qty:1,price:0}]};
assert.equal((await post('session',cart)).status,503);
settings.RHD_LIVE_ENABLED='true';
assert.equal((await post('session',cart,{origin:'https://red-hot-dealz-test.pages.dev'})).status,403);
assert.equal((await post('session',{id,items:[{id:1,qty:-1}]})).status,400);
acct='wrong';assert.equal((await post('session',cart)).status,503);assert.equal(writes,0);
acct='acct_1PO64G01RWuGB0EC';assert.equal((await post('session',cart)).status,200);
const event={livemode:true,id:'evt_fixture',type:'checkout.session.completed',created:Math.floor(Date.now()/1000),data:{object:session}};
const signedPost=(t=event.created)=>post('webhook',event,{'stripe-signature':'t='+t+',v1='+createHmac('sha256',settings.RHD_LIVE_WEBHOOK_SECRET).update(t+'.'+JSON.stringify(event)).digest('hex')});
assert.equal((await post('webhook',event)).status,400);
assert.equal((await signedPost(1)).status,400);
session.amount_subtotal=1;assert.equal((await signedPost()).status,500);assert.equal(row.state,'pending');session.amount_subtotal=1121;
assert.equal((await signedPost()).status,200);assert.equal((await signedPost()).status,200);
assert.equal(row.state,'paid');assert.equal(mails,1);
assert.equal((await (await post('status',{id,session:'wrong'})).json()).paid,false);
assert.equal((await (await post('status',{id,session:session.id})).json()).paid,true);
console.log('Checkout and webhook assertions passed');