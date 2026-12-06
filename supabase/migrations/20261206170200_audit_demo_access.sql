-- Access for the audit demo + the storefront hook. Idempotent.
--  * audit_demo_pipeline (NOLOGIN group role): what the BigQuery sync needs and nothing else - read the five tables,
--    consume the change log, keep its own checkpoints/run log. A login user for the job is created separately
--    (dashboard), made a member of this role, and its password kept only in Secret Manager.
--  * The shop's anon/authenticated roles get nothing in audit_demo / audit_demo_ops.
--  * public.audit_demo_record_stripe_payment(): called by the rhd-demo-checkout edge function (service_role only)
--    when a verified Stripe TEST-mode payment event arrives. Keyed by the PaymentIntent id, so a replayed webhook
--    cannot create a second audit transaction.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'audit_demo_pipeline') then create role audit_demo_pipeline nologin; end if;
end $$;
grant usage on schema audit_demo, audit_demo_ops to audit_demo_pipeline;
grant select on all tables in schema audit_demo to audit_demo_pipeline;
grant select, delete on audit_demo_ops.change_log to audit_demo_pipeline;
grant select, insert, update on audit_demo_ops.sync_state, audit_demo_ops.sync_runs to audit_demo_pipeline;
grant select on audit_demo_ops.seed_config, audit_demo_ops.seed_batches, audit_demo_ops.exception_manifest to audit_demo_pipeline;

-- storefront orders: one standard fee rule (same terms as web fashion) so real test checkouts are priced like the rest
insert into audit_demo.fee_list (fee_rule_id, channel, product_category, currency, valid_from, valid_to, percent_bps, flat_fee_minor, min_fee_minor, max_fee_minor)
values ('FEE-USD-web_payment-retail_order-V1', 'web_payment', 'retail_order', 'USD', '2024-01-01', '2025-07-01', 190, 25, 25, 2500),
       ('FEE-USD-web_payment-retail_order-V2', 'web_payment', 'retail_order', 'USD', '2025-07-01', null, 200, 25, 25, 2500)
on conflict (fee_rule_id) do nothing;
-- the storefront's test shopper (synthetic) has complete documents
insert into audit_demo.customer_records (record_id, customer_id, customer_type, document_type, is_required, document_status, received_date,
       expiry_date, responsible_team, review_status, status_updated_at)
values ('DOC-RHD-WEB-GID', 'CUS-RHD-WEB', 'individual', 'government_id', true, 'valid', '2024-01-02', '2032-01-02', 'KYC Operations', 'approved', '2024-01-03 10:00+00'),
       ('DOC-RHD-WEB-POA', 'CUS-RHD-WEB', 'individual', 'proof_of_address', true, 'valid', '2024-01-02', null, 'KYC Operations', 'approved', '2024-01-03 10:00+00')
on conflict (record_id) do nothing;

create or replace function public.audit_demo_record_stripe_payment(p_payment_intent text, p_amount_minor bigint, p_currency text,
  p_status text, p_event_at timestamptz) returns text
language plpgsql security definer set search_path = '' as $$
declare v_fee bigint; v_rank int; v_result text;
begin
  if p_payment_intent !~ '^pi_[A-Za-z0-9]+$' or p_amount_minor <= 0 or p_status not in ('succeeded','failed','refunded') then
    raise exception 'invalid stripe test payment';
  end if;
  select case when p_status in ('succeeded','refunded') then audit_demo_ops.fee_of(p_amount_minor, f.percent_bps, f.flat_fee_minor, f.min_fee_minor, f.max_fee_minor) else 0 end
    into v_fee from audit_demo.fee_list f
   where f.channel = 'web_payment' and f.product_category = 'retail_order' and f.currency = upper(p_currency)
     and f.valid_from <= (p_event_at at time zone 'UTC')::date and (f.valid_to is null or (p_event_at at time zone 'UTC')::date < f.valid_to);
  insert into audit_demo.transactions as t (txn_id, txn_at, business_date, customer_id, customer_type, channel, payment_method, promo_code,
         gift_card_used, product_code, product_category, partner_id, partner_reference, amount_minor, currency, fee_minor, fee_exempt_reason,
         status, created_at, updated_at, source)
  values ('STRIPE-' || p_payment_intent, p_event_at, (p_event_at at time zone 'UTC')::date, 'CUS-RHD-WEB', 'individual', 'web_payment',
          'card_not_present', null, false, 'RHD-ORDER', 'retail_order', 'P-STRIPE-TEST', p_payment_intent, p_amount_minor, upper(p_currency),
          coalesce(v_fee, 0), case when coalesce(v_fee, 0) = 0 then 'no fee on ' || p_status || ' payments' end, p_status, p_event_at, now(), 'STRIPE-TEST')
  on conflict (txn_id) do update set status = excluded.status, fee_minor = excluded.fee_minor, fee_exempt_reason = excluded.fee_exempt_reason,
         updated_at = now()
   where (case t.status when 'refunded' then 3 when 'succeeded' then 2 else 1 end) < (case excluded.status when 'refunded' then 3 when 'succeeded' then 2 else 1 end)
  returning case when xmax = 0 then 'INSERTED' else 'UPDATED' end into v_result;
  return coalesce(v_result, 'DUPLICATE');
end $$;
revoke all on function public.audit_demo_record_stripe_payment(text, bigint, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.audit_demo_record_stripe_payment(text, bigint, text, text, timestamptz) to service_role;
