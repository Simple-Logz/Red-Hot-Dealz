-- Deterministic synthetic data generator for audit_demo (runs inside Postgres; nothing large crosses the network).
-- Same seed_config => byte-identical rows. Transactions are generated in numbered batches; a batch is one transaction,
-- recorded in audit_demo_ops.seed_batches, so a failed run resumes from the next unfinished batch without duplicates.
-- Bulk seed rows bypass the change log (they are delivered to BigQuery by the backfill).
--
--   select audit_demo_ops.seed_configure(20240101, 3000000, 120000, '2024-01-01', '2026-12-06', 100000);
--   select audit_demo_ops.seed_reference();              -- fee_list, special_deals
--   select audit_demo_ops.seed_customer_docs(b) ...       -- customer_records, 10,000 customers per batch (resumable)
--   select audit_demo_ops.seed_transactions(b) ...        -- b = 0 .. ceil(total/batch)-1 (any order, resumable)
--   select audit_demo_ops.seed_unmatched();               -- after all transaction batches

create or replace function audit_demo_ops.seed_configure(p_seed int, p_total bigint, p_customers int, p_start date, p_end date, p_batch int)
returns void language plpgsql as $$
begin
  if exists (select 1 from audit_demo_ops.seed_config c where (c.seed, c.total_txn, c.customers, c.start_date, c.end_date, c.batch_size)
             is distinct from (p_seed, p_total, p_customers, p_start, p_end, p_batch))
     and exists (select 1 from audit_demo_ops.seed_batches) then
    raise exception 'seed already started with a different configuration';
  end if;
  insert into audit_demo_ops.seed_config values (1, p_seed, p_total, p_customers, p_start, p_end, p_batch)
  on conflict (id) do update set seed = excluded.seed, total_txn = excluded.total_txn, customers = excluded.customers,
    start_date = excluded.start_date, end_date = excluded.end_date, batch_size = excluded.batch_size;

  -- currencies: share of transactions, fixed generation FX (generation only; never used to total across currencies)
  delete from audit_demo_ops.g_currency;
  insert into audit_demo_ops.g_currency (currency, share, usd_rate, minor_per_major, region) values
    ('USD', 0.940, 1, 100, 'NA'), ('GBP', 0.025, 0.79, 100, 'EU'), ('MXN', 0.018, 18.5, 100, 'MX'), ('EUR', 0.010, 0.92, 100, 'EU'),
    ('NGN', 0.003, 1550, 100, 'AF'), ('KES', 0.002, 129, 100, 'AF'), ('GHS', 0.002, 15.5, 100, 'AF');
  with o as (select currency, share, sum(share) over (order by share desc, currency) - share lo,
                    greatest(round(share * p_customers), 600)::int n_cust from audit_demo_ops.g_currency),
       c as (select currency, lo, n_cust, sum(n_cust) over (order by lo, currency) - n_cust c_lo from o)
  update audit_demo_ops.g_currency g set cum_lo = c.lo, cum_hi = c.lo + g.share, cust_lo = c.c_lo, cust_hi = c.c_lo + c.n_cust
  from c where c.currency = g.currency;

  delete from audit_demo_ops.g_product;
  insert into audit_demo_ops.g_product (product_code, product_category, usd_min_minor, usd_max_minor, weight) values
    ('GRC-ESS','groceries',500,6000,14), ('DIG-AIR','digital',100,5000,12), ('FSH-APP','fashion',1500,12000,12),
    ('BTY-SKN','beauty',600,8000,10), ('PHN-ACC','phones',999,6000,9), ('HOM-DEC','home',800,9000,8),
    ('ELC-AUD','electronics',2500,30000,8), ('HOM-KIT','home',1200,25000,7), ('FSH-SHO','fashion',3000,18000,7),
    ('PHN-SMT','phones',15000,120000,5), ('DIG-SUB','digital',499,2999,5), ('ELC-LAP','electronics',40000,180000,3);
  with w as (select product_code, weight / sum(weight) over () p, sum(weight) over (order by product_code) / sum(weight) over () hi
             from audit_demo_ops.g_product)
  update audit_demo_ops.g_product g set cum_lo = w.hi - w.p, cum_hi = w.hi from w where w.product_code = g.product_code;

  -- calendar weight = growth x weekday x month season x promotion / Black Friday uplift
  delete from audit_demo_ops.g_calendar;
  insert into audit_demo_ops.g_calendar (day, weight, promo_code)
  select d::date,
    (1 + 1.6 * (d::date - p_start) / greatest(p_end - p_start, 1))
    * (array[0.80,1.00,1.00,1.02,1.05,1.15,0.92])[extract(dow from d)::int + 1]
    * (array[0.85,0.90,0.97,1.00,1.00,1.02,1.00,1.03,0.98,1.02,1.15,1.30])[extract(month from d)::int]
    * case when bf then 2.4 when promo is not null then 1.45 else 1 end,
    case when bf then 'BFRIDAY30' else promo end
  from generate_series(p_start, p_end - 1, interval '1 day') d,
  lateral (select make_date(extract(year from d)::int, 11, 1) n1) a,
  lateral (select (n1 + ((4 - extract(dow from n1)::int + 7) % 7) + 21) thanksgiving) b,
  lateral (select d::date between thanksgiving + 1 and thanksgiving + 4 bf,
                  case when to_char(d, 'MM-DD') between '03-20' and '03-26' then 'SPRING15'
                       when to_char(d, 'MM-DD') between '07-10' and '07-16' then 'SUMMER20'
                       when to_char(d, 'MM-DD') between '12-10' and '12-20' then 'XMAS10' end promo) c;
  with w as (select day, weight / sum(weight) over () p, sum(weight) over (order by day) / sum(weight) over () hi from audit_demo_ops.g_calendar)
  update audit_demo_ops.g_calendar g set cum_lo = w.hi - w.p, cum_hi = w.hi from w where w.day = g.day;

  delete from audit_demo_ops.g_hour;
  insert into audit_demo_ops.g_hour (hr, weight) select h - 1, (array[2.2,1.6,1.1,0.8,0.7,0.9,1.4,2.2,3.2,4.0,4.6,5.0,5.4,5.6,5.4,5.3,5.5,5.9,6.2,6.0,5.4,4.6,3.8,3.0])[h]
  from generate_series(1, 24) h;
  with w as (select hr, weight / sum(weight) over () p, sum(weight) over (order by hr) / sum(weight) over () hi from audit_demo_ops.g_hour)
  update audit_demo_ops.g_hour g set cum_lo = w.hi - w.p, cum_hi = w.hi from w where w.hr = g.hr;

  -- quantile lookup tables: bucket b -> the value whose cumulative range holds (b + 0.5) / buckets
  drop table if exists audit_demo_ops.g_qcur, audit_demo_ops.g_qday, audit_demo_ops.g_qhour, audit_demo_ops.g_qprod, audit_demo_ops.g_qprod_ussd;
  create table audit_demo_ops.g_qcur as select b bucket, (select currency from audit_demo_ops.g_currency where cum_lo <= (b + 0.5) / 10000 order by cum_lo desc limit 1) currency from generate_series(0, 9999) b;
  create table audit_demo_ops.g_qday as select b bucket, (select day from audit_demo_ops.g_calendar where cum_lo <= (b + 0.5) / 100000 order by cum_lo desc limit 1) as day from generate_series(0, 99999) b;
  create table audit_demo_ops.g_qhour as select b bucket, (select hr from audit_demo_ops.g_hour where cum_lo <= (b + 0.5) / 1000 order by cum_lo desc limit 1) hr from generate_series(0, 999) b;
  create table audit_demo_ops.g_qprod as select b bucket, (select product_code from audit_demo_ops.g_product where cum_lo <= (b + 0.5) / 10000 order by cum_lo desc limit 1) product_code from generate_series(0, 9999) b;
  create table audit_demo_ops.g_qprod_ussd as   -- USSD carries small-ticket goods only: airtime/data, groceries, subscriptions
    with p as (select product_code, weight / sum(weight) over () pw, sum(weight) over (order by product_code) / sum(weight) over () hi
               from audit_demo_ops.g_product where product_code in ('DIG-AIR','GRC-ESS','DIG-SUB'))
    select b bucket, (select product_code from p where hi - pw <= (b + 0.5) / 10000 order by hi desc limit 1) product_code from generate_series(0, 9999) b;
  alter table audit_demo_ops.g_qcur add primary key (bucket); alter table audit_demo_ops.g_qday add primary key (bucket);
  alter table audit_demo_ops.g_qhour add primary key (bucket); alter table audit_demo_ops.g_qprod add primary key (bucket);
  alter table audit_demo_ops.g_qprod_ussd add primary key (bucket);
  analyze audit_demo_ops.g_qcur, audit_demo_ops.g_qday, audit_demo_ops.g_qhour, audit_demo_ops.g_qprod, audit_demo_ops.g_qprod_ussd;
end $$;

-- customer k -> attributes (deterministic; shared by customer_records, special_deals and transactions)
create or replace function audit_demo_ops.customer_type(seed int, k int) returns text language sql immutable parallel safe as
$$ select case when audit_demo_ops.u(seed, k, 900) < 0.15 then 'business' else 'individual' end $$;
create or replace function audit_demo_ops.customer_id(k int) returns text language sql immutable parallel safe as
$$ select 'CUS-' || lpad(k::text, 7, '0') $$;

-- channels allowed per region with weights; USSD only where it is a real rail (NGN/KES/GHS)
create or replace function audit_demo_ops.pick_channel(region text, x double precision) returns text language sql immutable parallel safe as $$
  select case when region = 'AF' then case when x < 0.30 then 'card' when x < 0.55 then 'ussd' when x < 0.85 then 'mobile_payment' else 'web_payment' end
              else case when x < 0.45 then 'card' when x < 0.77 then 'web_payment' else 'mobile_payment' end end $$;

create or replace function audit_demo_ops.fee_of(amount bigint, bps int, flat bigint, mn bigint, mx bigint) returns bigint
language sql immutable parallel safe as $$
  select least(greatest(round(amount::numeric * bps / 10000) + flat, mn), coalesce(mx, 9223372036854775807))::bigint $$;

create or replace function audit_demo_ops.seed_reference() returns jsonb language plpgsql as $$
declare c audit_demo_ops.seed_config;
begin
  select * into c from audit_demo_ops.seed_config;
  perform set_config('audit_demo.capture', 'off', true);

  -- fee_list: every region channel x category x currency, two versions (price change on 2025-07-01)
  insert into audit_demo.fee_list (fee_rule_id, channel, product_category, currency, valid_from, valid_to, percent_bps, flat_fee_minor, min_fee_minor, max_fee_minor)
  select 'FEE-' || g.currency || '-' || ch || '-' || cat || '-V' || v, ch, cat, g.currency,
         case v when 1 then c.start_date else date '2025-07-01' end, case v when 1 then date '2025-07-01' end,
         (case ch when 'card' then 150 when 'web_payment' then 190 when 'mobile_payment' then 170 else 120 end
          + case cat when 'digital' then -30 when 'groceries' then -20 when 'electronics' then 10 when 'phones' then 10 else 0 end
          + case v when 2 then 10 else 0 end),
         round(25 * g.usd_rate)::bigint * case ch when 'ussd' then 2 else 1 end,
         round(25 * g.usd_rate)::bigint * case ch when 'ussd' then 2 else 1 end,
         round(2500 * g.usd_rate)::bigint
  from audit_demo_ops.g_currency g
  cross join (values ('card'),('web_payment'),('mobile_payment'),('ussd')) chs(ch)
  cross join (select distinct product_category cat from audit_demo_ops.g_product) cats
  cross join (values (1),(2)) vs(v)
  where ch <> 'ussd' or g.region = 'AF'
  on conflict (fee_rule_id) do nothing;

  -- special_deals: ~8% of business customers; approved deals always lower than both standard versions
  insert into audit_demo.special_deals (deal_id, customer_id, channel, product_category, currency, start_date, end_date, percent_bps,
         flat_fee_minor, min_fee_minor, max_fee_minor, approval_status, approver_id, approver_name, approved_at, approval_reference)
  select 'DEAL-' || lpad(k::text, 7, '0'), audit_demo_ops.customer_id(k), ch, cat, g.currency, sd, least(sd + len, c.end_date - 1),
         greatest(f.percent_bps - 30 - (audit_demo_ops.u(c.seed, k, 912) * 50)::int, 40), f.flat_fee_minor, f.min_fee_minor,
         (f.max_fee_minor * 0.8)::bigint, st,
         case when st <> 'pending' then ap.id end, case when st <> 'pending' then ap.nm end,
         case when st = 'approved' then (sd - (1 + (audit_demo_ops.u(c.seed, k, 913) * 13)::int))::timestamp + interval '10 hours' end,
         case when st = 'approved' then 'DOA-' || extract(year from sd) || '-' || lpad(k::text, 7, '0') end
  from generate_series(0, (select max(cust_hi) from audit_demo_ops.g_currency) - 1) k   -- every customer of every currency pool
  join audit_demo_ops.g_currency g on k >= g.cust_lo and k < g.cust_hi
  cross join lateral (select audit_demo_ops.pick_channel(g.region, audit_demo_ops.u(c.seed, k, 902)) ch,
                             (select product_category from audit_demo_ops.g_product where audit_demo_ops.u(c.seed, k, 903) >= cum_lo
                              order by cum_lo desc limit 1) cat,
                             c.start_date + (audit_demo_ops.u(c.seed, k, 904) * (c.end_date - c.start_date - 120))::int sd,
                             90 + (audit_demo_ops.u(c.seed, k, 905) * 275)::int len,
                             case when audit_demo_ops.u(c.seed, k, 906) < 0.9 then 'approved' when audit_demo_ops.u(c.seed, k, 906) < 0.95 then 'rejected' else 'pending' end st) x
  cross join lateral (select (array['APR-01','APR-02','APR-03','APR-04'])[1 + (audit_demo_ops.u(c.seed, k, 907) * 4)::int % 4] id,
                             (array['Amara Bello (Head of Pricing)','Daniel Reyes (Commercial Director)','Grace Mensah (CFO)','Tom Whitfield (Pricing Committee)'])[1 + (audit_demo_ops.u(c.seed, k, 907) * 4)::int % 4] nm) ap
  join audit_demo.fee_list f on f.fee_rule_id = 'FEE-' || g.currency || '-' || x.ch || '-' || x.cat || '-V1'
  where audit_demo_ops.customer_type(c.seed, k) = 'business' and audit_demo_ops.u(c.seed, k, 901) < 0.08
  on conflict (deal_id) do nothing;

  return jsonb_build_object('fee_list', (select count(*) from audit_demo.fee_list), 'special_deals', (select count(*) from audit_demo.special_deals),
                            'customer_records', (select count(*) from audit_demo.customer_records));
end $$;

create table if not exists audit_demo_ops.seed_doc_batches (batch_no int primary key, rows_inserted bigint not null, finished_at timestamptz not null default now());

-- customer_records in bounded customer ranges (default 10,000 customers per call); resumable like transactions
create or replace function audit_demo_ops.seed_customer_docs(p_batch int, p_size int default 10000) returns bigint language plpgsql as $$
declare c audit_demo_ops.seed_config; lo int; hi int; n_ins bigint;
begin
  select * into c from audit_demo_ops.seed_config;
  if exists (select 1 from audit_demo_ops.seed_doc_batches where batch_no = p_batch) then return 0; end if;
  lo := p_batch * p_size; hi := least(lo + p_size, (select max(cust_hi) from audit_demo_ops.g_currency));
  if lo >= hi then return 0; end if;
  perform set_config('audit_demo.capture', 'off', true);
  -- customer_records: one row per customer x document type
  insert into audit_demo.customer_records (record_id, customer_id, customer_type, document_type, is_required, document_status,
         received_date, expiry_date, responsible_team, review_status, status_updated_at)
  select 'DOC-' || lpad(k::text, 7, '0') || '-' || d.code, audit_demo_ops.customer_id(k), t, d.doc, d.req, st,
         case when st = 'missing' then null else rcv end,
         case when st = 'missing' then null when d.expires_years is null then null
              when st = 'expired' then c.end_date - 1 - (audit_demo_ops.u(c.seed, k, 950 + d.ord) * 300)::int
              else rcv + make_interval(years => d.expires_years)::interval end::date,
         case t when 'business' then 'KYB Operations' else 'KYC Operations' end,
         case st when 'valid' then 'approved' when 'pending_review' then 'in_review' when 'expired' then 'renewal_requested' else 'not_requested' end,
         (coalesce(case when st = 'missing' then null else rcv end, c.start_date - 30) + (1 + (audit_demo_ops.u(c.seed, k, 960 + d.ord) * 5)::int))::timestamp
           + interval '10 hours'
  from generate_series(lo, hi - 1) k
  cross join lateral (select audit_demo_ops.customer_type(c.seed, k) t,
                             (date '2021-01-01' + (audit_demo_ops.u(c.seed, k, 940) * 1000)::int) rcv) a
  join (values ('individual','government_id','GID',true,8,1), ('individual','proof_of_address','POA',true,null,2),
               ('individual','tax_id','TIN',false,null,3), ('business','business_registration','REG',true,null,1),
               ('business','director_id','DIR',true,8,2), ('business','proof_of_address','POA',true,null,3),
               ('business','tax_certificate','TAX',false,1,4)) d(ctype, doc, code, req, expires_years, ord) on d.ctype = a.t
  cross join lateral (select case when d.req then case when audit_demo_ops.u(c.seed, k, 970 + d.ord) < 0.97 then 'valid' else 'pending_review' end
                                  else case when d.expires_years is not null and audit_demo_ops.u(c.seed, k, 970 + d.ord) < 0.5 then 'expired'
                                            when audit_demo_ops.u(c.seed, k, 970 + d.ord) < 0.5 then 'valid' else 'missing' end end st) s
  on conflict (record_id) do nothing;

  get diagnostics n_ins = row_count;
  insert into audit_demo_ops.seed_doc_batches (batch_no, rows_inserted) values (p_batch, n_ins);
  return n_ins;
end $$;

create or replace function audit_demo_ops.seed_transactions(p_batch int) returns bigint language plpgsql as $$
declare c audit_demo_ops.seed_config; lo bigint; hi bigint; n_ins bigint;
begin
  select * into c from audit_demo_ops.seed_config;
  if exists (select 1 from audit_demo_ops.seed_batches where batch_no = p_batch) then return 0; end if;
  lo := p_batch::bigint * c.batch_size; hi := least(lo + c.batch_size, c.total_txn);
  if lo >= hi then return 0; end if;
  perform set_config('audit_demo.capture', 'off', true);
  -- set-based: one row of uniforms per transaction number, then hash joins to the quantile lookup tables
  insert into audit_demo.transactions
  with b as materialized (
    select n, audit_demo_ops.u(c.seed, n, 1) u1, audit_demo_ops.u(c.seed, n, 2) u2, audit_demo_ops.u(c.seed, n, 3) u3,
           audit_demo_ops.u(c.seed, n, 4) u4, audit_demo_ops.u(c.seed, n, 5) u5, audit_demo_ops.u(c.seed, n, 6) u6,
           audit_demo_ops.u(c.seed, n, 7) u7, audit_demo_ops.u(c.seed, n, 8) u8, audit_demo_ops.u(c.seed, n, 9) u9,
           audit_demo_ops.u(c.seed, n, 10) u10, audit_demo_ops.u(c.seed, n, 11) u11, audit_demo_ops.u(c.seed, n, 12) u12,
           audit_demo_ops.u(c.seed, n, 13) u13, audit_demo_ops.u(c.seed, n, 14) u14, audit_demo_ops.u(c.seed, n, 21) u21
    from generate_series(lo + 1, hi) n),
  x as (
    select b.*, g.currency, g.region, g.usd_rate, g.cust_lo, g.cust_hi, cal.promo_code day_promo,
           (qd.day + make_interval(hours => qh.hr, secs => floor(b.u4 * 3600000) / 1000.0))::timestamp at time zone 'UTC' txn_at,
           audit_demo_ops.pick_channel(g.region, b.u5) ch, qp.product_code p_all, qu.product_code p_ussd
    from b
    join audit_demo_ops.g_qcur qc on qc.bucket = floor(b.u1 * 10000)::int
    join audit_demo_ops.g_currency g on g.currency = qc.currency
    join audit_demo_ops.g_qday qd on qd.bucket = floor(b.u2 * 100000)::int
    join audit_demo_ops.g_calendar cal on cal.day = qd.day
    join audit_demo_ops.g_qhour qh on qh.bucket = floor(b.u3 * 1000)::int
    join audit_demo_ops.g_qprod qp on qp.bucket = floor(b.u7 * 10000)::int
    join audit_demo_ops.g_qprod_ussd qu on qu.bucket = floor(b.u7 * 10000)::int),
  y as (
    select x.*, p.product_code, p.product_category, (x.txn_at at time zone 'UTC')::date bdate,
           greatest(round((p.usd_min_minor + power(x.u8, 2) * (p.usd_max_minor - p.usd_min_minor)) * x.usd_rate), 1)::bigint amount,
           (x.cust_lo + floor(power(x.u6, 1.7) * (x.cust_hi - x.cust_lo)))::int k,
           case when x.txn_at > c.end_date - 2 and x.u9 < 0.02 then 'pending' when x.u9 < 0.03 then 'failed'
                when x.u9 < 0.04 then 'refunded' else 'succeeded' end status
    from x join audit_demo_ops.g_product p on p.product_code = case when x.ch = 'ussd' then x.p_ussd else x.p_all end),
  z as (
    select y.*, audit_demo_ops.customer_id(y.k) cust_id, audit_demo_ops.customer_type(c.seed, y.k) ctype,
      case y.ch when 'card' then case when y.u10 < 0.58 then 'visa' when y.u10 < 0.93 or y.currency <> 'USD' then 'mastercard' else 'amex' end
                when 'ussd' then 'bank_ussd'
                when 'web_payment' then case when y.u10 < 0.70 then 'card_not_present' when y.u10 < 0.85 then 'bank_transfer' else 'digital_wallet' end
                else case when y.region = 'AF' and y.u10 < 0.75 then 'mobile_money' else 'wallet_tap' end end pm,
      case when y.day_promo is not null and y.u11 < 0.25 then y.day_promo
           when y.u11 < 0.04 then (array['WELCOME10','LOYAL5'])[1 + (y.u12 < 0.5)::int] end promo,
      y.ch <> 'ussd' and y.u13 < 0.025 gift,
      case when y.region = 'NA' then case when y.u14 < 0.6 then 'P-ORBIT' else 'P-NOVA' end
           when y.region = 'EU' then case when y.u14 < 0.7 then 'P-HALO' else 'P-ORBIT' end
           when y.region = 'MX' then case when y.u14 < 0.8 then 'P-AZTECA' else 'P-ORBIT' end
           else case when y.ch in ('ussd','mobile_payment') or y.u14 < 0.6 then 'P-SAVANNA' else 'P-NOVA' end end partner,
      upper(substr(md5(c.seed || ':ref:' || y.n), 1, 16)) partner_ref
    from y),
  priced as (
    select distinct on (z.n) z.*,
      case when z.status in ('succeeded','refunded') then
        case when dl.deal_id is not null then audit_demo_ops.fee_of(z.amount, dl.percent_bps, dl.flat_fee_minor, dl.min_fee_minor, dl.max_fee_minor)
             else audit_demo_ops.fee_of(z.amount, f.percent_bps, f.flat_fee_minor, f.min_fee_minor, f.max_fee_minor) end
      else 0 end fee
    from z
    join audit_demo.fee_list f on f.channel = z.ch and f.product_category = z.product_category and f.currency = z.currency
         and f.valid_from <= z.bdate and (f.valid_to is null or z.bdate < f.valid_to)
    left join audit_demo.special_deals dl on dl.customer_id = z.cust_id and dl.channel = z.ch and dl.product_category = z.product_category
         and dl.currency = z.currency and dl.approval_status = 'approved' and dl.approved_at <= z.txn_at and z.bdate between dl.start_date and dl.end_date
    order by z.n, dl.approved_at desc nulls last, dl.deal_id)
  select 'TXN-' || lpad(n::text, 10, '0'), txn_at, bdate, cust_id, ctype, ch, pm, promo, gift, product_code, product_category, partner,
         partner_ref, amount, currency, fee, case when fee = 0 then 'no fee on ' || status || ' payments' end, status, txn_at,
         case when status = 'refunded' then least(txn_at + make_interval(days => 1 + (u21 * 19)::int), c.end_date::timestamptz - interval '1 second')
              else txn_at end, 'SYNTH-SEED-v1'
  from priced
  on conflict (txn_id) do nothing;
  get diagnostics n_ins = row_count;
  if n_ins <> hi - lo then   -- a transaction without a fee rule (or a key clash) aborts the whole batch
    raise exception 'batch %: generated % of % rows (missing fee rule or duplicate key)', p_batch, n_ins, hi - lo;
  end if;
  insert into audit_demo_ops.seed_batches (batch_no, rows_inserted) values (p_batch, n_ins);
  return n_ins;
end $$;

create or replace function audit_demo_ops.seed_unmatched() returns bigint language plpgsql as $$
declare c audit_demo_ops.seed_config; n_ins bigint;
begin
  select * into c from audit_demo_ops.seed_config;
  perform set_config('audit_demo.capture', 'off', true);
  insert into audit_demo.unmatched_payments (unmatched_id, txn_id, partner_id, external_reference, first_seen_date, amount_minor, currency,
         channel, status, responsible_team, cause_documented, cause, case_reference, resolved_at)
  select 'UNM-' || substr(t.txn_id, 5), t.txn_id, t.partner_id, t.partner_reference, fs, t.amount_minor, t.currency, t.channel, st,
         case when t.currency = 'USD' then 'Payments Reconciliation' else 'Settlement Operations' end,
         st <> 'open' or c.end_date - fs > 5 or z < 0.4,
         case when st = 'resolved' then 'late settlement received' when st = 'investigating' then 'amount differs from partner report'
              when c.end_date - fs > 5 or z < 0.4 then 'settlement file not yet received' end,
         case when st <> 'open' or c.end_date - fs > 5 then 'CASE-' || substr(t.txn_id, 5) end,
         case when st = 'resolved' then (least(fs + rdays, c.end_date - 1))::timestamp + interval '15 hours' end
  from audit_demo.transactions t
  cross join lateral (select substr(t.txn_id, 5)::bigint n) nn
  cross join lateral (select t.business_date + 1 fs, audit_demo_ops.u(c.seed, nn.n, 701) z, 2 + (audit_demo_ops.u(c.seed, nn.n, 702) * 23)::int rdays) a
  cross join lateral (select case when c.end_date - a.fs <= 5 then 'open'                       -- settlement may still arrive
                                  when c.end_date - a.fs > 60 or (a.fs + a.rdays < c.end_date and a.z < 0.82) then 'resolved'
                                  when a.z < 0.97 then 'investigating' else 'open' end st) s
  where t.source = 'SYNTH-SEED-v1' and t.status in ('succeeded','refunded') and audit_demo_ops.u(c.seed, nn.n, 700) < 0.004
  on conflict (unmatched_id) do nothing;
  get diagnostics n_ins = row_count;
  -- genuine partner-only records (no internal transaction)
  insert into audit_demo.unmatched_payments (unmatched_id, txn_id, partner_id, external_reference, first_seen_date, amount_minor, currency,
         channel, status, responsible_team, cause_documented, cause, case_reference, resolved_at)
  select 'UNM-P' || lpad(i::text, 6, '0'), null, (array['P-ORBIT','P-NOVA','P-HALO'])[1 + (audit_demo_ops.u(c.seed, i, 711) * 3)::int % 3],
         'EXT-' || upper(substr(md5(c.seed || ':ext:' || i), 1, 14)), fs, 500 + (audit_demo_ops.u(c.seed, i, 712) * 40000)::bigint, 'USD',
         'card', case when fs < c.end_date - 30 then 'resolved' else 'investigating' end, 'Payments Reconciliation', true,
         'partner reported a payment with no internal record', 'CASE-P' || lpad(i::text, 6, '0'),
         case when fs < c.end_date - 30 then (fs + 10)::timestamp + interval '15 hours' end
  from generate_series(1, (c.total_txn / 6000)::int) i
  cross join lateral (select c.start_date + (audit_demo_ops.u(c.seed, i, 710) * (c.end_date - c.start_date - 1))::int fs) a
  on conflict (unmatched_id) do nothing;
  return n_ins + (select count(*) from audit_demo.unmatched_payments where txn_id is null);
end $$;

revoke all on all functions in schema audit_demo_ops from public, anon, authenticated;
revoke all on all tables in schema audit_demo, audit_demo_ops from public, anon, authenticated;
