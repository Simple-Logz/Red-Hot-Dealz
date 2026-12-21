-- Live orders only. No changes to catalog records or simulation tables.
begin;
create table public.rhd_live_orders (
  id uuid primary key,
  items jsonb not null,
  subtotal bigint not null check(subtotal > 0),
  currency text not null default 'usd' check(currency='usd'),
  state text not null default 'pending' check(state in ('pending','paid','expired')),
  created_at timestamptz not null default now(),
  reserved_until timestamptz not null default now()+interval '40 minutes',
  session_id text unique,
  paid_at timestamptz,
  payment_id text unique,
  paid_total bigint,
  stripe_event text unique,
  notified_at timestamptz
);
alter table public.rhd_live_orders enable row level security;
revoke all on public.rhd_live_orders from anon,authenticated,public;
grant select,insert,update on public.rhd_live_orders to service_role;

-- Orders remain reserved after payment. Customer and shipping details stay in Stripe.
create function public.rhd_reserve_live(p_id uuid, p_items jsonb)
returns public.rhd_live_orders language plpgsql security invoker set search_path='' as $$
declare
  prior public.rhd_live_orders;
  item record;
  prod record;
  outstanding bigint;
  lines jsonb := '[]';
  amount bigint := 0;
  cents bigint;
begin
  if p_id is null or p_items is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items) not between 1 and 30 then raise exception 'Invalid cart'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
  select * into prior from public.rhd_live_orders where id=p_id;
  if found then
    if prior.state<>'pending' or prior.created_at<now()-interval '2 minutes'
      or (select jsonb_agg(jsonb_build_object('id',v->'id','qty',v->'qty') order by (v->>'id')::bigint) from jsonb_array_elements(prior.items) v) <> p_items
    then raise exception 'Start a new checkout'; end if;
    return prior;
  end if;
  if (select count(distinct (v->>'id')::bigint) from jsonb_array_elements(p_items) v)<>jsonb_array_length(p_items) then raise exception 'Duplicate item'; end if;
  for item in select * from jsonb_to_recordset(p_items) as x(id bigint,qty integer) order by id loop
    select id,name,price,stock into prod from public.products where id=item.id and published and not sold for update;
    if not found or prod.price is null or prod.price<=0 or prod.stock is null or item.qty is null or item.qty not between 1 and 99 then raise exception 'Unavailable item'; end if;
    select coalesce(sum((v->>'qty')::int),0) into outstanding
      from public.rhd_live_orders o cross join lateral jsonb_array_elements(o.items) v
      where (v->>'id')::bigint=item.id and (o.state='paid' or (o.state='pending' and (o.session_id is not null or o.reserved_until>now())));
    if prod.stock<item.qty+outstanding then raise exception 'Insufficient stock'; end if;
    cents:=round(prod.price*100);
    if cents<1 then raise exception 'Invalid price'; end if;
    amount:=amount+cents*item.qty;
    lines:=lines||jsonb_build_array(jsonb_build_object('id',prod.id,'qty',item.qty,'name',prod.name,'unit',cents));
  end loop;
  insert into public.rhd_live_orders(id,items,subtotal) values(p_id,lines,amount) returning * into prior;
  return prior;
end $$;
revoke all on function public.rhd_reserve_live(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.rhd_reserve_live(uuid,jsonb) to service_role;
commit;
