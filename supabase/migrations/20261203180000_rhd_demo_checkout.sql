-- RedHotDealz checkout demo for the Moniepoint continuous-audit demo.
-- Isolated: every object is prefixed rhd_demo_. Existing tables (products, orders, stripe_demo_*) are only READ.
-- RLS is enabled with no policies, so only the service role (the rhd-demo-checkout Edge Function) can touch them.
-- No card data, contact details, raw webhook bodies or secrets are stored anywhere in this schema.

create table if not exists public.rhd_demo_checkouts (
  order_id            text primary key,                 -- RHD-YYYYMMDD-xxxxxx, created by the server
  journey_id          uuid not null,
  idempotency_key     text not null unique,             -- journey + cart fingerprint: same cart -> same session
  stripe_session_id   text unique,
  currency            text not null check (currency ~ '^[a-z]{3}$'),
  amount_total_minor  bigint not null check (amount_total_minor > 0),
  items               jsonb not null,                   -- [{product_id, qty, unit_amount_minor}] server-priced
  status              text not null default 'creating'
                      check (status in ('creating','open','returned','cancelled','complete','expired')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table if not exists public.rhd_demo_orders (          -- only created from verified Stripe events
  order_id            text primary key references public.rhd_demo_checkouts(order_id),
  journey_id          uuid not null,
  stripe_session_id   text not null unique,
  payment_intent_id   text not null unique,
  amount_total_minor  bigint not null,
  currency            text not null,
  status              text not null default 'paid' check (status in ('paid')),
  paid_at             timestamptz not null,
  source_event_id     text not null,
  seeded_mismatch     text,                                -- non-null ONLY for the deliberately seeded recon test row
  created_at          timestamptz not null default now()
);

create table if not exists public.rhd_demo_payments (        -- one logical payment per PaymentIntent
  payment_intent_id   text primary key,
  order_id            text,
  journey_id          uuid,
  status              text not null check (status in ('failed','succeeded')),
  amount_minor        bigint not null,
  currency            text not null,
  attempts_failed     int not null default 0,
  last_failure_code   text,
  last_decline_code   text,
  last_event_id       text not null,
  updated_at          timestamptz not null default now()
);

create table if not exists public.rhd_demo_stripe_events (   -- receipt log for idempotency; NOT the raw body
  event_id            text primary key,
  event_type          text not null,
  stripe_created_at   timestamptz not null,
  object_id           text,
  first_received_at   timestamptz not null default now(),
  last_received_at    timestamptz not null default now(),
  delivery_count      int not null default 1,
  outcome             text not null
);

create table if not exists public.rhd_demo_events (          -- analytics event log (defined schema, v1)
  event_id            uuid primary key,
  schema_version      int not null default 1,
  event_name          text not null,
  source              text not null check (source in ('storefront','server','stripe')),
  event_time          timestamptz not null,               -- UTC, when it happened
  ingested_at         timestamptz not null default now(), -- UTC, when Supabase stored it
  journey_id          uuid,
  route               text,
  product_id          bigint,
  element_id          text,
  order_id            text,
  stripe_session_id   text,
  stripe_payment_intent_id text,
  stripe_event_id     text,
  amount_minor        bigint,
  currency            text,
  quantity            int,
  outcome_code        text                                 -- e.g. card_declined / expired / cancelled
);
create index if not exists rhd_demo_events_journey on public.rhd_demo_events(journey_id, event_time);

create table if not exists public.rhd_demo_outbox (          -- transactional outbox for the BigQuery exporter
  seq                 bigserial primary key,
  event_id            uuid not null unique references public.rhd_demo_events(event_id),
  enqueued_at         timestamptz not null default now(),
  exported_at         timestamptz,
  export_job_id       text,
  attempts            int not null default 0,
  last_error          text
);
create index if not exists rhd_demo_outbox_pending on public.rhd_demo_outbox(seq) where exported_at is null;

create or replace function public.rhd_demo_enqueue() returns trigger language plpgsql as $$
begin
  insert into public.rhd_demo_outbox(event_id) values (new.event_id) on conflict do nothing;
  return new;
end $$;
drop trigger if exists rhd_demo_events_outbox on public.rhd_demo_events;
create trigger rhd_demo_events_outbox after insert on public.rhd_demo_events
  for each row execute function public.rhd_demo_enqueue();

alter table public.rhd_demo_checkouts     enable row level security;
alter table public.rhd_demo_orders        enable row level security;
alter table public.rhd_demo_payments      enable row level security;
alter table public.rhd_demo_stripe_events enable row level security;
alter table public.rhd_demo_events        enable row level security;
alter table public.rhd_demo_outbox        enable row level security;
revoke all on public.rhd_demo_checkouts, public.rhd_demo_orders, public.rhd_demo_payments,
  public.rhd_demo_stripe_events, public.rhd_demo_events, public.rhd_demo_outbox from anon, authenticated;

-- Insert analytics events; duplicates (same event_id) are ignored. Returns number newly stored.
create or replace function public.rhd_demo_record_events(p_events jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into public.rhd_demo_events(event_id, event_name, source, event_time, journey_id, route, product_id, element_id,
    order_id, stripe_session_id, stripe_payment_intent_id, stripe_event_id, amount_minor, currency, quantity, outcome_code)
  select (e->>'event_id')::uuid, e->>'event_name', e->>'source', (e->>'event_time')::timestamptz, (e->>'journey_id')::uuid,
    e->>'route', (e->>'product_id')::bigint, e->>'element_id', e->>'order_id', e->>'stripe_session_id',
    e->>'stripe_payment_intent_id', e->>'stripe_event_id', (e->>'amount_minor')::bigint, e->>'currency',
    (e->>'quantity')::int, e->>'outcome_code'
  from jsonb_array_elements(p_events) e
  on conflict (event_id) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Apply one VERIFIED Stripe event atomically and idempotently. p carries extracted fields only (never the raw body).
create or replace function public.rhd_demo_apply_stripe_event(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_new boolean; v_type text := p->>'type'; v_order text := p->>'order_id'; v_pi text := p->>'payment_intent_id';
  v_chk public.rhd_demo_checkouts; v_outcome text := 'recorded';
begin
  insert into public.rhd_demo_stripe_events(event_id, event_type, stripe_created_at, object_id, outcome)
  values (p->>'event_id', v_type, to_timestamp((p->>'created')::bigint), p->>'object_id', 'processing')
  on conflict (event_id) do update set delivery_count = rhd_demo_stripe_events.delivery_count + 1,
                                       last_received_at = now()
  returning (xmax = 0) into v_new;
  if not v_new then
    return jsonb_build_object('duplicate', true, 'event_id', p->>'event_id');
  end if;

  select * into v_chk from public.rhd_demo_checkouts where order_id = v_order;
  if v_chk.order_id is null then
    update public.rhd_demo_stripe_events set outcome = 'ignored_unknown_order' where event_id = p->>'event_id';
    return jsonb_build_object('duplicate', false, 'outcome', 'ignored_unknown_order');
  end if;

  if v_type = 'checkout.session.completed' and p->>'payment_status' = 'paid' then
    if (p->>'amount_total')::bigint <> v_chk.amount_total_minor or p->>'currency' <> v_chk.currency then
      v_outcome := 'amount_mismatch_held';          -- never mark paid on a mismatch; recon control will flag it
    else
      insert into public.rhd_demo_orders(order_id, journey_id, stripe_session_id, payment_intent_id, amount_total_minor,
        currency, paid_at, source_event_id)
      values (v_order, v_chk.journey_id, p->>'session_id', v_pi, (p->>'amount_total')::bigint, p->>'currency',
        to_timestamp((p->>'created')::bigint), p->>'event_id')
      on conflict (order_id) do nothing;
      update public.rhd_demo_checkouts set status = 'complete', updated_at = now() where order_id = v_order;
      v_outcome := 'order_paid';
    end if;
  elsif v_type = 'checkout.session.expired' then
    update public.rhd_demo_checkouts set status = case when status = 'cancelled' then status else 'expired' end,
      updated_at = now() where order_id = v_order and status <> 'complete';
    v_outcome := 'checkout_expired';
  elsif v_type = 'payment_intent.payment_failed' then
    insert into public.rhd_demo_payments(payment_intent_id, order_id, journey_id, status, amount_minor, currency,
      attempts_failed, last_failure_code, last_decline_code, last_event_id)
    values (v_pi, v_order, v_chk.journey_id, 'failed', (p->>'amount')::bigint, p->>'currency', 1,
      p->>'failure_code', p->>'decline_code', p->>'event_id')
    on conflict (payment_intent_id) do update set
      attempts_failed = rhd_demo_payments.attempts_failed + 1,
      last_failure_code = excluded.last_failure_code, last_decline_code = excluded.last_decline_code,
      last_event_id = excluded.last_event_id, updated_at = now()
      where rhd_demo_payments.status <> 'succeeded';
    v_outcome := 'payment_failed';
  elsif v_type = 'payment_intent.succeeded' then
    insert into public.rhd_demo_payments(payment_intent_id, order_id, journey_id, status, amount_minor, currency, last_event_id)
    values (v_pi, v_order, v_chk.journey_id, 'succeeded', (p->>'amount')::bigint, p->>'currency', p->>'event_id')
    on conflict (payment_intent_id) do update set status = 'succeeded', amount_minor = excluded.amount_minor,
      last_event_id = excluded.last_event_id, updated_at = now();
    v_outcome := 'payment_succeeded';
  end if;

  update public.rhd_demo_stripe_events set outcome = v_outcome where event_id = p->>'event_id';
  return jsonb_build_object('duplicate', false, 'outcome', v_outcome, 'journey_id', v_chk.journey_id);
end $$;

revoke execute on function public.rhd_demo_record_events(jsonb), public.rhd_demo_apply_stripe_event(jsonb)
  from public, anon, authenticated;
