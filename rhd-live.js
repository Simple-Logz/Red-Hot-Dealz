// Only deployed on the live storefront. No payment credentials go to the browser.
(() => {
  const allowed = ['https://redhotdealz.com','https://www.redhotdealz.com'];
  const api = SUPABASE_URL + '/functions/v1/rhd-live-checkout';
  const note = document.getElementById('cartNotice');
  let busy = false;
  const snapshot = () => cart.map(({id,qty})=>({id:Number(id),qty:Number(qty)})).sort((a,b)=>a.id-b.id);
  window.handleCheckout = async () => {
    if (busy || !cart.length) return;
    if (!allowed.includes(location.origin)) {note.textContent='Live checkout is disabled on preview sites.';return;}
    busy=true;
    const request=new AbortController();
    checkoutRequest=request;
    updateCartUI();
    note.textContent='Opening secure checkout…';
    try {
      const items=snapshot();
      const key='rhd-live-attempt';
      const last=JSON.parse(sessionStorage.getItem(key)||'null');
      const attempt=last && Date.now()-last.at<90000 && JSON.stringify(last.items)===JSON.stringify(items)
        ? last : {id:crypto.randomUUID(),items,at:Date.now()};
      sessionStorage.setItem(key,JSON.stringify(attempt));
      const r=await fetch(api+'/session',{method:'POST',signal:request.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({id:attempt.id,items})});
      const data=await r.json();
      if (!r.ok || !data.url || new URL(data.url).origin!=='https://checkout.stripe.com') {
        note.textContent=r.status===409?'Check available quantities and try again.':'Checkout is unavailable. Please try again later.';
        return;
      }
      if (!request.signal.aborted && JSON.stringify(items)===JSON.stringify(snapshot())) location.assign(data.url);
    } catch { if (!request.signal.aborted) note.textContent='Unable to open checkout. Please try again.'; }
    finally {busy=false;if(checkoutRequest===request) checkoutRequest=null;updateCartUI();}
  };
  window.addEventListener('load',async()=>{
    const p=new URLSearchParams(location.search);
    if (!p.has('rhd_live')) return;
    history.replaceState(null,'',location.pathname+location.hash);
    const last=JSON.parse(sessionStorage.getItem('rhd-live-attempt')||'null');
    if (!last || last.id!==p.get('order')) return;
    if (p.get('rhd_live')==='cancel') {openCart();note.textContent='Checkout closed. Your cart is saved.';return;}
    const sid=p.get('session_id');
    if(!/^cs_live_[a-zA-Z0-9]+$/.test(sid||''))return;
    openCart();
    note.textContent='Confirming payment…';
    for(let i=0;i<8;i++){
      try{
        const r=await fetch(api+'/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:last.id,session:sid})});
        if(r.ok && (await r.json()).paid===true){
          if(JSON.stringify(last.items)===JSON.stringify(snapshot())){cart=[];updateCartUI();renderCartItems();}
          sessionStorage.removeItem('rhd-live-attempt');
          note.textContent='Payment confirmed. Your order reference is '+last.id;
          return;
        }
      }catch{}
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    note.textContent='Payment confirmation pending. Please do not pay again. Contact info@bluelinkconsults.com with order '+last.id;
  });
})();
