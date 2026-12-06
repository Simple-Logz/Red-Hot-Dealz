"""Seed the five synthetic audit_demo tables (deterministic, resumable).

  python audit-data/seed.py --linked migrate
  python audit-data/seed.py --linked configure            # seed 20240101, 3,000,000 txns, 120,000 customers, 2024-01-01..2026-12-05
  python audit-data/seed.py --linked reference            # fee_list, special_deals, customer_records
  python audit-data/seed.py --linked transactions [--max-batches N]   # resumes at the first unfinished batch
  python audit-data/seed.py --linked unmatched            # after every transaction batch is done
  python audit-data/seed.py --linked status
Use --dsn postgresql://... instead of --linked for a local Postgres.
"""
from __future__ import annotations

import argparse
import json
import time

from db import REPO, connect

MIGRATIONS = ["20261206170000_audit_demo.sql", "20261206170100_audit_demo_generator.sql", "20261206170200_audit_demo_access.sql"]
DEFAULT = dict(seed=20240101, total=3_000_000, customers=120_000, start="2024-01-01", end="2026-12-06", batch=100_000)


def status(db) -> dict:
    rows = db.run("""select (select count(*) from audit_demo.transactions) transactions, (select count(*) from audit_demo.fee_list) fee_list,
      (select count(*) from audit_demo.special_deals) special_deals, (select count(*) from audit_demo.unmatched_payments) unmatched_payments,
      (select count(*) from audit_demo.customer_records) customer_records, (select count(*) from audit_demo_ops.seed_batches) batches_done,
      (select count(*) from audit_demo_ops.change_log) change_log_pending,
      (select pg_size_pretty(sum(pg_total_relation_size(c.oid))) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('audit_demo','audit_demo_ops') and c.relkind = 'r') size_total,
      (select row_to_json(s) from audit_demo_ops.seed_config s) config""")
    return rows[0]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--linked", action="store_true")
    ap.add_argument("--dsn")
    ap.add_argument("cmd", choices=["migrate", "configure", "reference", "transactions", "unmatched", "status"])
    ap.add_argument("--max-batches", type=int, default=0)
    for k, v in DEFAULT.items():
        ap.add_argument(f"--{k}", type=type(v), default=v)
    a = ap.parse_args()
    db = connect(a)
    t0 = time.time()
    if a.cmd == "migrate":
        for m in MIGRATIONS:
            db.script(REPO / "supabase/migrations" / m)
            print("applied", m)
    elif a.cmd == "configure":
        db.run(f"select audit_demo_ops.seed_configure({a.seed}, {a.total}, {a.customers}, '{a.start}', '{a.end}', {a.batch})")
    elif a.cmd == "reference":
        print(db.run("select audit_demo_ops.seed_reference() r")[0])
    elif a.cmd == "transactions":
        cfg = db.run("select total_txn, batch_size from audit_demo_ops.seed_config")[0]
        n_batches = -(-int(cfg["total_txn"]) // int(cfg["batch_size"]))
        done = {int(r["batch_no"]) for r in db.run("select batch_no from audit_demo_ops.seed_batches")}
        todo = [b for b in range(n_batches) if b not in done]
        if a.max_batches:
            todo = todo[: a.max_batches]
        print(f"{len(done)}/{n_batches} batches already done; running {len(todo)}")
        for b in todo:
            tb = time.time()
            n = db.run(f"select audit_demo_ops.seed_transactions({b}) n")[0]["n"]
            dt = time.time() - tb
            print(f"batch {b}: {n} rows in {dt:.1f}s ({int(n) / max(dt, 1e-9):,.0f} rows/s)", flush=True)
    elif a.cmd == "unmatched":
        print(db.run("select audit_demo_ops.seed_unmatched() n")[0])
    print(json.dumps(status(db), default=str))
    print(f"elapsed {time.time() - t0:.1f}s")


if __name__ == "__main__":
    main()
