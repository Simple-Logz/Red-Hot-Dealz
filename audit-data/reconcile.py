"""Reconcile Supabase and the destination at one verified cutoff.

  python audit-data/reconcile.py [--bq P.D | --duckdb FILE] [--out audit-data/out/reconcile.json]

Cutoff: take the pipeline lock (no other worker can write the destination), sync until the change log holds no
finished changes, then open a REPEATABLE READ snapshot in Postgres. If the change log is empty inside that snapshot,
the snapshot and the destination describe exactly the same committed state: that is the cutoff. All source metrics are
read from that snapshot; the destination cannot change while the lock is held.

Canonical row digest (identical in Postgres, BigQuery and DuckDB):
  each column rendered as text: NULL -> \\N, integers in decimal, booleans true/false, dates YYYY-MM-DD,
  timestamps UTC YYYY-MM-DDTHH:MM:SS.ffffffZ (microseconds); columns joined with '|' in table column order;
  md5 hex; first 15 hex digits read as an integer; summed per bucket (exact numeric). Buckets: transactions by
  business_date month, other tables by the first hex digit of md5(key).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path

from pipeline import TABLES, BigQueryDest, DuckDest, Source, Pipeline, log

NULL = "\\N"


def render(col, typ, dialect):
    if dialect == "pg":
        e = {"STRING": f"{col}::text", "INT64": f"{col}::text", "BOOL": f"case when {col} then 'true' else 'false' end",
             "DATE": f"to_char({col}, 'YYYY-MM-DD')",
             "TIMESTAMP": f"to_char({col} at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"}[typ]
        return f"coalesce({e}, E'\\\\N')"
    if dialect == "bq":
        e = {"STRING": col, "INT64": f"cast({col} as string)", "BOOL": f"if({col}, 'true', 'false')",
             "DATE": f"format_date('%Y-%m-%d', {col})", "TIMESTAMP": f"format_timestamp('%Y-%m-%dT%H:%M:%E6SZ', {col}, 'UTC')"}[typ]
        return f"ifnull({e}, '\\\\N')"
    e = {"STRING": col, "INT64": f"cast({col} as varchar)", "BOOL": f"case when {col} then 'true' else 'false' end",
         "DATE": f"strftime({col}, '%Y-%m-%d')", "TIMESTAMP": f"strftime({col} at time zone 'UTC', '%Y-%m-%dT%H:%M:%S.%fZ')"}[typ]
    return f"coalesce({e}, '\\N')"


def digest_sql(table, schema, dialect, fq):
    key = TABLES[table][0]
    row = " || '|' || ".join(render(c, t, dialect) for c, t in schema)
    if dialect == "pg":
        h, num = f"md5({row})", "('x' || substr(h, 1, 15))::bit(60)::bigint::numeric"
        bucket = "to_char(business_date, 'YYYY-MM')" if table == "transactions" else f"substr(md5({key}), 1, 1)"
    elif dialect == "bq":
        h, num = f"to_hex(md5({row}))", "cast(cast(concat('0x', substr(h, 1, 15)) as int64) as bignumeric)"
        bucket = "format_date('%Y-%m', business_date)" if table == "transactions" else f"substr(to_hex(md5({key})), 1, 1)"
    else:
        h, num = f"md5({row})", "cast(cast('0x' || substr(h, 1, 15) as bigint) as hugeint)"
        bucket = "strftime(business_date, '%Y-%m')" if table == "transactions" else f"substr(md5({key}), 1, 1)"
    return (f"select bucket, count(*) n, cast(sum({num}) as varchar) digest from (select {bucket} bucket, {h} h from {fq}) x "
            f"group by bucket order by bucket").replace("as varchar", "as string" if dialect == "bq" else "as varchar")


def metrics(run, table, schema, dialect, fq):
    key = TABLES[table][0]
    out = {"count": int(run(f"select count(*) n from {fq}")[0]["n"]),
           "duplicate_keys": int(run(f"select count(*) n from (select {key} from {fq} group by {key} having count(*) > 1) d")[0]["n"]),
           "buckets": {r["bucket"]: [int(r["n"]), str(r["digest"])] for r in run(digest_sql(table, schema, dialect, fq))}}
    if table == "transactions":
        out["range"] = {k: str(v) for k, v in run(f"select min(business_date) first_date, max(business_date) last_date from {fq}")[0].items()}
        out["by_currency"] = {r["currency"]: [int(r["n"]), str(r["amount"]), str(r["fee"])] for r in run(
            f"select currency, count(*) n, sum(amount_minor) amount, sum(fee_minor) fee from {fq} group by currency")}
        out["by_channel"] = {r["channel"]: int(r["n"]) for r in run(f"select channel, count(*) n from {fq} group by channel")}
        out["by_source"] = {r["source"]: int(r["n"]) for r in run(f"select source, count(*) n from {fq} group by source")}
    return out


def ref_checks(run, fq):
    return {r["chk"]: int(r["n"]) for r in run(f"""
      select 'txn_customer_without_records' chk, count(distinct t.customer_id) n from {fq('transactions')} t
        where not exists (select 1 from {fq('customer_records')} r where r.customer_id = t.customer_id)
      union all select 'deal_customer_without_records', count(*) from {fq('special_deals')} d
        where not exists (select 1 from {fq('customer_records')} r where r.customer_id = d.customer_id)
      union all select 'txn_without_fee_rule', count(*) from {fq('transactions')} t
        where not exists (select 1 from {fq('fee_list')} f where f.channel = t.channel and f.product_category = t.product_category
          and f.currency = t.currency and f.valid_from <= t.business_date and (f.valid_to is null or t.business_date < f.valid_to))
      union all select 'unmatched_txn_missing', count(*) from {fq('unmatched_payments')} u
        where u.txn_id is not null and not exists (select 1 from {fq('transactions')} t where t.txn_id = u.txn_id)""")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dsn")
    ap.add_argument("--bq")
    ap.add_argument("--location", default="US")
    ap.add_argument("--duckdb")
    ap.add_argument("--out", default=str(Path(__file__).parent / "out" / "reconcile.json"))
    a = ap.parse_args()
    print(json.dumps(reconcile(a), indent=1, default=str)[:4000])


def reconcile(a) -> dict:
    src = Source(a.dsn or os.environ["AUDIT_PG_DSN"])
    dst = DuckDest(a.duckdb) if a.duckdb else BigQueryDest(a.bq or os.environ["AUDIT_BQ_TARGET"], a.location)
    p = Pipeline(src, dst)
    p.drain()
    if not src.lock():
        raise SystemExit("pipeline busy: try again")
    try:
        src.q("begin isolation level repeatable read")
        cut = src.q("select now() cutoff_at, pg_current_snapshot()::text snapshot, (select count(*) from audit_demo_ops.change_log) pending")[0]
        if cut["pending"]:
            src.q("rollback")
            raise SystemExit(f"{cut['pending']} changes arrived during the cutoff; run again")
        if dst.kind == "bigquery":
            fq_d = lambda t: f"`{dst.project}.{dst.dataset}.{t}`"
            run_d = dst.query
        else:
            fq_d, run_d = (lambda t: t), dst.query
        res = {"cutoff_at": cut["cutoff_at"], "source_snapshot": cut["snapshot"], "destination": dst.kind, "tables": {}}
        for t in TABLES:
            s = metrics(src.q, t, p.schemas[t], "pg", f"audit_demo.{t}")
            d = metrics(run_d, t, p.schemas[t], "bq" if dst.kind == "bigquery" else "duck", fq_d(t))
            diff_buckets = sorted(b for b in set(s["buckets"]) | set(d["buckets"]) if s["buckets"].get(b) != d["buckets"].get(b))
            res["tables"][t] = {"supabase": s["count"], "destination": d["count"], "difference": s["count"] - d["count"],
                                "duplicate_keys": [s["duplicate_keys"], d["duplicate_keys"]], "digest_buckets": len(s["buckets"]),
                                "digest_mismatch_buckets": diff_buckets,
                                **({k: {"supabase": s[k], "destination": d[k], "equal": s[k] == d[k]} for k in ("range", "by_currency", "by_channel", "by_source")}
                                   if t == "transactions" else {})}
        res["referential"] = {"supabase": ref_checks(src.q, lambda t: f"audit_demo.{t}"), "destination": ref_checks(run_d, fq_d)}
        src.q("commit")
        res["all_equal"] = all(v["difference"] == 0 and not v["digest_mismatch_buckets"] and v["duplicate_keys"] == [0, 0]
                               and all(v[k]["equal"] for k in ("range", "by_currency", "by_channel", "by_source") if k in v)
                               for v in res["tables"].values())
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(res, indent=1, default=str), encoding="utf-8")
        log(event="reconciled", all_equal=res["all_equal"], cutoff_at=res["cutoff_at"])
        return res
    finally:
        src.unlock()


if __name__ == "__main__":
    main()
