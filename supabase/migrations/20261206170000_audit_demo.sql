-- Moniepoint continuous-audit demo: five synthetic business tables (schema audit_demo) + replication/seed internals
-- (schema audit_demo_ops). SYNTHETIC DATA ONLY. Not exposed to the storefront API: no grants to anon/authenticated.
--
-- Conventions
--   * All timestamps are timestamptz stored and compared in UTC. business_date = (txn_at AT TIME ZONE 'UTC')::date.
--   * Money is integer minor units (cents, pence, kobo, ...) in *_minor bigint columns with an ISO-4217 currency code.
--     Amounts are never summed across currencies.
--   * Fee = clamp( round_half_up(amount_minor * percent_bps / 10000) + flat_fee_minor , min_fee_minor, max_fee_minor ).
--     percent_bps is basis points (150 = 1.50%). Rounding is to the nearest minor unit, halves away from zero
--     (Postgres round(numeric)); computed in numeric, never floating point.
--   * Fee applies only to status 'succeeded' and 'refunded' (fees are not returned on refund). 'failed' and 'pending'
--     carry fee 0 by rule (fee_exempt_reason explains every zero-fee row).
--   * Effective windows are half-open in UTC: valid_from <= business_date < valid_to (valid_to NULL = open).
-- Constraints are structural only (types, keys, enumerations). Business-rule consistency (fee correctness, date/status
-- agreement, documentation) is checked by the reconciliation and audit queries, so deliberate exceptions can exist.
-- Idempotent: safe to run more than once.

create schema if not exists audit_demo;
create schema if not exists audit_demo_ops;
revoke all on schema audit_demo, audit_demo_ops from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------- business tables
create table if not exists audit_demo.fee_list (
  fee_rule_id      text primary key,
  channel          text not null check (channel in ('card','ussd','web_payment','mobile_payment')),
  product_category text not null,
  currency         char(3) not null,
  valid_from       date not null,
  valid_to         date,
  percent_bps      integer not null check (percent_bps between 0 and 10000),
  flat_fee_minor   bigint  not null check (flat_fee_minor >= 0),
  min_fee_minor    bigint  not null default 0 check (min_fee_minor >= 0),
  max_fee_minor    bigint  check (max_fee_minor is null or max_fee_minor >= min_fee_minor),
  updated_at       timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from)
);
create index if not exists fee_list_lookup on audit_demo.fee_list (channel, product_category, currency, valid_from);
comment on table audit_demo.fee_list is 'Standard fee per channel x product category x currency, with history. Grain: one row per rule version. Key: fee_rule_id.';

create table if not exists audit_demo.special_deals (
  deal_id            text primary key,
  customer_id        text not null,
  channel            text not null,
  product_category   text not null,
  currency           char(3) not null,
  start_date         date not null,
  end_date           date not null,
  percent_bps        integer not null check (percent_bps between 0 and 10000),
  flat_fee_minor     bigint  not null check (flat_fee_minor >= 0),
  min_fee_minor      bigint  not null default 0,
  max_fee_minor      bigint,
  approval_status    text not null check (approval_status in ('approved','pending','rejected','revoked')),
  approver_id        text,
  approver_name      text,
  approved_at        timestamptz,
  approval_reference text,
  updated_at         timestamptz not null default now(),
  check (end_date >= start_date)
);
comment on table audit_demo.special_deals is 'Customer-specific lower fees. Applies when approval_status=approved, approved_at <= txn_at, start_date <= business_date <= end_date and customer/channel/category/currency match. Several applicable deals: the latest approved_at wins, then deal_id. Key: deal_id.';
create index if not exists special_deals_lookup on audit_demo.special_deals (customer_id, channel, product_category, currency);

create table if not exists audit_demo.customer_records (
  record_id         text primary key,
  customer_id       text not null,
  customer_type     text not null check (customer_type in ('individual','business')),
  document_type     text not null,
  is_required       boolean not null,
  document_status   text not null check (document_status in ('valid','missing','expired','pending_review')),
  received_date     date,
  expiry_date       date,
  responsible_team  text not null,
  review_status     text not null,
  status_updated_at timestamptz not null,
  updated_at        timestamptz not null default now(),
  unique (customer_id, document_type)
);
comment on table audit_demo.customer_records is 'One row per customer per document type (grain). Join to transactions through a per-customer summary, never row-to-row, so totals are not multiplied. Key: record_id.';

create table if not exists audit_demo.transactions (
  txn_id            text primary key,
  txn_at            timestamptz not null,
  business_date     date not null,
  customer_id       text not null,
  customer_type     text not null check (customer_type in ('individual','business')),
  channel           text not null check (channel in ('card','ussd','web_payment','mobile_payment')),
  payment_method    text not null,
  promo_code        text,
  gift_card_used    boolean not null default false,
  product_code      text not null,
  product_category  text not null,
  partner_id        text,
  partner_reference text,
  amount_minor      bigint not null,
  currency          char(3) not null,
  fee_minor         bigint not null,
  fee_exempt_reason text,
  status            text not null check (status in ('succeeded','failed','refunded','pending')),
  created_at        timestamptz not null,
  updated_at        timestamptz not null,
  source            text not null
);
comment on table audit_demo.transactions is 'Payments. Grain: one row per payment attempt. Key: txn_id. channel = how the payment reached us (card = card-present/POS, ussd = USSD bank code, web_payment = online checkout, mobile_payment = in-app/wallet/mobile money). promo_code and gift_card_used are separate attributes, not channels.';
create index if not exists transactions_business_date on audit_demo.transactions (business_date);
create index if not exists transactions_customer on audit_demo.transactions (customer_id);
create index if not exists transactions_partner_ref on audit_demo.transactions (partner_id, partner_reference);

create table if not exists audit_demo.unmatched_payments (
  unmatched_id       text primary key,
  txn_id             text,
  partner_id         text not null,
  external_reference text not null,
  first_seen_date    date not null,
  amount_minor       bigint not null check (amount_minor > 0),
  currency           char(3) not null,
  channel            text not null,
  status             text not null check (status in ('open','investigating','resolved')),
  responsible_team   text not null,
  cause_documented   boolean not null,
  cause              text,
  case_reference     text,
  resolved_at        timestamptz,
  updated_at         timestamptz not null default now()
);
comment on table audit_demo.unmatched_payments is 'Payments not yet matched to a partner/settlement record. Grain: one row per unmatched item. txn_id is NULL for partner-only records. Ageing = as-of date - first_seen_date for open/investigating items. Key: unmatched_id.';
create index if not exists unmatched_txn on audit_demo.unmatched_payments (txn_id);

-- ---------------------------------------------------------------------------------------------- change capture
-- Queue of changed keys. The pipeline re-reads the current row for each key (latest version wins; a missing row is a
-- delete), applies it to BigQuery and only then deletes the consumed entries. It only consumes entries whose writing
-- transaction is finished (xid < snapshot xmin), so a change committed late can never be skipped: it simply stays in
-- the queue until a later run.
create table if not exists audit_demo_ops.change_log (
  change_id  bigint generated always as identity primary key,
  table_name text not null,
  row_key    text not null,
  op         char(1) not null,
  xid        xid8 not null default pg_current_xact_id(),
  changed_at timestamptz not null default clock_timestamp()
);
create or replace function audit_demo_ops.capture() returns trigger language plpgsql security definer
set search_path = '' as $$
begin
  if current_setting('audit_demo.capture', true) = 'off' then return null; end if;   -- bulk seed; covered by backfill
  if tg_op in ('UPDATE','DELETE') then
    insert into audit_demo_ops.change_log(table_name, row_key, op) values (tg_table_name, to_jsonb(old) ->> tg_argv[0], left(tg_op, 1));
  end if;
  if tg_op in ('INSERT','UPDATE') and (tg_op = 'INSERT' or (to_jsonb(new) ->> tg_argv[0]) is distinct from (to_jsonb(old) ->> tg_argv[0])) then
    insert into audit_demo_ops.change_log(table_name, row_key, op) values (tg_table_name, to_jsonb(new) ->> tg_argv[0], left(tg_op, 1));
  end if;
  return null;
end $$;
do $$ declare t record; begin
  for t in select * from (values ('transactions','txn_id'),('fee_list','fee_rule_id'),('special_deals','deal_id'),
                                 ('unmatched_payments','unmatched_id'),('customer_records','record_id')) v(tbl, k) loop
    execute format('drop trigger if exists cdc on audit_demo.%I', t.tbl);
    execute format('create trigger cdc after insert or update or delete on audit_demo.%I for each row execute function audit_demo_ops.capture(%L)', t.tbl, t.k);
  end loop;
end $$;

create table if not exists audit_demo_ops.sync_state (
  table_name text primary key, backfill_last_key text, backfill_done boolean not null default false,
  rows_backfilled bigint not null default 0, updated_at timestamptz not null default now());
create table if not exists audit_demo_ops.sync_runs (
  run_id text primary key, kind text not null, started_at timestamptz not null, finished_at timestamptz,
  status text not null, detail jsonb not null default '{}'::jsonb);
create table if not exists audit_demo_ops.exception_manifest (
  scenario text not null, table_name text not null, row_key text not null, expected_outcome text not null,
  before_row jsonb, applied_at timestamptz not null default now(), primary key (scenario, table_name, row_key));
create unique index if not exists exception_manifest_no_overlap on audit_demo_ops.exception_manifest (table_name, row_key);

-- ---------------------------------------------------------------------------------------------- deterministic generator
-- Pseudo-random uniform [0,1) from (seed, n, k): md5-based, so any batch can be regenerated identically.
create or replace function audit_demo_ops.u(seed int, n bigint, k int) returns double precision
language sql immutable parallel safe as
$$ select ('x' || substr(md5(seed || ':' || n || ':' || k), 1, 13))::bit(52)::bigint / 4503599627370496.0 $$;

create table if not exists audit_demo_ops.seed_config (
  id int primary key default 1 check (id = 1), seed int not null, total_txn bigint not null, customers int not null,
  start_date date not null, end_date date not null, batch_size int not null);
create table if not exists audit_demo_ops.seed_batches (batch_no int primary key, rows_inserted bigint not null, finished_at timestamptz not null default now());

-- Reference dimensions used by the generator (internal, not business tables)
create table if not exists audit_demo_ops.g_currency (currency char(3) primary key, share numeric not null, cum_lo numeric, cum_hi numeric,
  usd_rate numeric not null, minor_per_major int not null, region text not null, cust_lo int, cust_hi int);
create table if not exists audit_demo_ops.g_product (product_code text primary key, product_category text not null,
  usd_min_minor bigint not null, usd_max_minor bigint not null, weight numeric not null, cum_lo numeric, cum_hi numeric);
create table if not exists audit_demo_ops.g_calendar (day date primary key, weight numeric not null, cum_lo numeric, cum_hi numeric, promo_code text);
create table if not exists audit_demo_ops.g_hour (hr int primary key, weight numeric not null, cum_lo numeric, cum_hi numeric);
