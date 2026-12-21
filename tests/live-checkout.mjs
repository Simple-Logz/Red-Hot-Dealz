import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import worker from '../order-mail.mjs';
let handler, row, mails=0, writes=0;
const id=crypto.randomUUID(), origin='https://redhotdealz.com';
const settings={RHD_LIVE_STRIPE_KEY:'rk_'+'live_fixture', RHD_LIVE_WEBHOOK_SECRET:'whsec_fixture',SUPABASE_URL:'https://example.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture'};
globalThis.Deno={env:{get:n=>settings[n]},serve:f=>{handler=f}};
let acct='acct_1PO64G01RWuGB0EC';
const session={id:'cs_live_fixture',livemode:true,amount_subtotal:1121,currency:'usd',url:'https://checkout.stripe.com/example',client_reference_id:id,metadata:{store:'redhotdealz-live',order_id:id},payment_status:'paid',payment_intent:'pi_fixture',amount_total:1200};
globalThis.fetch=async (url,opt)=>{
 if(url.endsWith('/account'))return Response.json({id:acct,charges_enabled:true,payouts_enabled:true,capabilities:{card_payments:'active'}});

 if(url.endsWith('/checkout/sessions')){assert.equal(opt.body.get('line_items[0][price_data][unit_amount]'),'1121');const countries=[...opt.body].filter(([k])=>k.startsWith('shipping_address_collection')).map(([,v])=>v);
 assert.equal(new Set(countries).size,237);
 for(const c of ['US','CA','NG','GB'])assert.ok(countries.includes(c));
 assert.ok(![...opt.body.keys()].some(k=>k.startsWith('shipping_options')));
 return Response.json(session)}

 if(url===origin+'/api/paid-order')return worker.fetch(new Request(url,opt),{MAIL:{send:async m=>{assert.equal(m.to,'info@bluelinkconsults.com');assert.ok(m.text.includes('Paid USD 12.00'));mails++}}});
 if(url.endsWith('/claim-mail')){
   const result=await handler(new Request(url,opt));
   assert.equal((await handler(new Request(url,opt))).status,403);
   return result;
 }
 throw Error('Unexpected call')
};
const sql=(strings,...args)=>{
 if(!strings.raw)return strings;
 const q=strings.join('?').trim();
 if(q.includes('pg_advisory'))return [];
 if(q.startsWith('select id::text as row_id'))return row?[row]:[];
 if(q.includes('from public.products'))return [{id:'1',stock:5,cents:1121,name:'Example'}];
 if(q.startsWith('select notes'))return [];
 if(q.startsWith('insert into')){writes++;row={status:args[2],notes:args[3],row_id:'3'};return []}
 if(q.startsWith('update public.orders')){assert.equal(args[2],row.status);assert.equal(args[3],row.row_id);row.status=args[0];row.notes=args[1];return [{id:3}]}
 throw Error('Unknown query '+q)
};
sql.begin=fn=>fn(sql);
const postgres=()=>sql;
const {readFileSync}=await import('node:fs');
const source=readFileSync(new URL('../supabase/functions/rhd-live-checkout/index.js',import.meta.url),'utf8');
new Function('postgres',source.replace(/^import postgres .*?;/,''))(postgres);
const post=(route,data,headers={origin})=>handler(new Request('https://example.invalid/'+route,{method:'POST',body:JSON.stringify(data),headers}));
assert.equal((await post('claim-mail',{id,ticket:crypto.randomUUID()})).status,403);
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
session.amount_subtotal=1;assert.equal((await signedPost()).status,500);assert.equal(row.status,'rhd_live_pending');session.amount_subtotal=1121;
assert.equal((await signedPost()).status,200);assert.equal((await signedPost()).status,200);
assert.equal(row.status,'rhd_live_paid');assert.equal(mails,1);
assert.equal((await (await post('status',{id,session:'wrong'})).json()).paid,false);
assert.equal((await (await post('status',{id,session:session.id})).json()).paid,true);
console.log('Checkout and webhook assertions passed');