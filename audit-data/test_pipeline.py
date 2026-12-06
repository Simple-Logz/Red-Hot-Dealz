"""Pipeline behaviour tests against a local Postgres (AUDIT_PG_DSN, seeded) and a DuckDB destination.

  AUDIT_PG_DSN=postgresql://postgres:local@localhost:54330/postgres python audit-data/test_pipeline.py
Uses isolated TEST- rows and removes them through the same sync path.
"""
from __future__ import annotations

import os
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pipeline import DuckDest, Pipeline, Source  # noqa: E402

DSN = os.environ["AUDIT_PG_DSN"]
RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), detail))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}", flush=True)


def ins(src, txn_id, amount=1234, status="succeeded"):
    src.q("""insert into audit_demo.transactions values (%s, '2026-12-01 12:00+00', '2026-12-01', 'CUS-0000001', 'individual', 'card', 'visa',
             null, false, 'GRC-ESS', 'groceries', 'P-ORBIT', 'TESTREF', %s, 'USD', 30, null, %s, now(), now(), 'TEST')""", [txn_id, amount, status])


def dest_row(dst, txn_id):
    r = dst.query(f"select amount_minor, status from transactions where txn_id = '{txn_id}'")
    return r[0] if r else None


def pending(src):
    return int(src.q("select count(*) n from audit_demo_ops.change_log")[0]["n"])


def main():
    dpath = Path(tempfile.mkdtemp()) / "t.duckdb"
    src = Source(DSN)
    dst = DuckDest(str(dpath))
    p = Pipeline(src, dst)
    p.create_tables()
    src.q("delete from audit_demo.transactions where txn_id like 'TEST-%'")
    p.drain()

    # 1. insert + update + duplicate events -> one row, latest version
    ins(src, "TEST-1")
    src.q("update audit_demo.transactions set amount_minor = 2000 where txn_id = 'TEST-1'")
    src.q("update audit_demo.transactions set amount_minor = 2500 where txn_id = 'TEST-1'")
    n_events = pending(src)
    r = p.sync()
    check("update: three events for one key apply once with the latest version", dest_row(dst, "TEST-1") == {"amount_minor": 2500, "status": "succeeded"}
          and int(dst.query("select count(*) n from transactions where txn_id = 'TEST-1'")[0]["n"]) == 1, f"events={n_events} consumed={r['consumed']}")

    # 2. delete
    ins(src, "TEST-2")
    p.sync()
    src.q("delete from audit_demo.transactions where txn_id = 'TEST-2'")
    r = p.sync()
    check("delete: removed in the destination", dest_row(dst, "TEST-2") is None, f"deletes={r['tables']['transactions']['deletes']}")

    # 3. failed run then retry: checkpoint (queue) must not advance past unapplied work
    src.q("update audit_demo.transactions set status = 'refunded' where txn_id = 'TEST-1'")
    before = pending(src)
    dst.fail_next = True
    try:
        p.sync()
        failed = False
    except RuntimeError:
        failed = True
    after_fail = pending(src)
    check("failure: run fails and the change stays queued", failed and after_fail == before and dest_row(dst, "TEST-1")["status"] == "succeeded",
          f"queued before={before} after={after_fail}")
    last = src.q("select status from audit_demo_ops.sync_runs order by started_at desc limit 1")[0]["status"]
    p.sync()
    check("retry: next run applies it and empties the queue", dest_row(dst, "TEST-1")["status"] == "refunded" and pending(src) == 0, f"failed run logged as {last}")

    # 4. late commit: a lower change_id committed after a higher one must not be skipped
    late = Source(DSN)
    late.q("begin")
    ins(late, "TEST-LATE")                           # takes a change_id first, stays uncommitted
    ins(src, "TEST-EARLY")                           # later change_id, committed now
    r1 = p.sync()
    mid = (dest_row(dst, "TEST-EARLY") is not None, dest_row(dst, "TEST-LATE") is not None)
    late.q("commit")
    p.sync()
    check("late commit: an older uncommitted change is held back, then applied after it commits",
          mid == (False, False) and dest_row(dst, "TEST-LATE") is not None and dest_row(dst, "TEST-EARLY") is not None,
          f"while open: early_applied={mid[0]} late_applied={mid[1]} consumed={r1['consumed']}")

    # 5. single writer: a second worker cannot take the lock
    other = Source(DSN)
    got = []
    assert src.lock()
    t = threading.Thread(target=lambda: got.append(other.lock()))
    t.start(); t.join()
    src.unlock()
    check("lock: a second worker is refused while one runs", got == [False])

    # 6. Stripe test webhook replay: same PaymentIntent twice -> one audit transaction
    src.q("delete from audit_demo.transactions where txn_id = 'STRIPE-pi_TESTREPLAY1'")
    a = src.q("select public.audit_demo_record_stripe_payment('pi_TESTREPLAY1', 700, 'usd', 'succeeded', now()) r")[0]["r"]
    b = src.q("select public.audit_demo_record_stripe_payment('pi_TESTREPLAY1', 700, 'usd', 'succeeded', now()) r")[0]["r"]
    c = src.q("select public.audit_demo_record_stripe_payment('pi_TESTREPLAY1', 700, 'usd', 'refunded', now()) r")[0]["r"]
    n = int(src.q("select count(*) n from audit_demo.transactions where partner_reference = 'pi_TESTREPLAY1'")[0]["n"])
    p.sync()
    check("webhook replay: second delivery is a no-op, refund updates the same row", (a, b, c, n) == ("INSERTED", "DUPLICATE", "UPDATED", 1)
          and dest_row(dst, "STRIPE-pi_TESTREPLAY1")["status"] == "refunded", f"{a}/{b}/{c} rows={n}")

    # 7. reproducible seed: regenerating batch 0 gives byte-identical rows
    q = "select md5(string_agg(t::text, '' order by txn_id)) d from audit_demo.transactions t where source = 'SYNTH-SEED-v1' and txn_id <= 'TXN-0000025000'"
    d1 = src.q(q)[0]["d"]
    src.q("begin")
    src.q("select set_config('audit_demo.capture', 'off', true)")
    src.q("delete from audit_demo.transactions where source = 'SYNTH-SEED-v1' and txn_id <= 'TXN-0000025000'")
    src.q("delete from audit_demo_ops.seed_batches where batch_no = 0")
    src.q("select audit_demo_ops.seed_transactions(0)")
    d2 = src.q(q)[0]["d"]
    src.q("commit")
    check("reproducible: batch 0 regenerated identically", d1 == d2, d1)

    # cleanup through the same sync path
    src.q("delete from audit_demo.transactions where txn_id like 'TEST-%' or txn_id = 'STRIPE-pi_TESTREPLAY1'")
    p.drain()
    check("cleanup: test rows removed from both systems through the pipeline",
          int(dst.query("select count(*) n from transactions where txn_id like 'TEST-%' or txn_id like 'STRIPE-pi_TEST%'")[0]["n"]) == 0 and pending(src) == 0)
    bad = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(bad)}/{len(RESULTS)} passed")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
