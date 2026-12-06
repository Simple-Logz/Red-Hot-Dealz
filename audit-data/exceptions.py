"""Deliberate audit exceptions: config-driven, deterministic, re-runnable. NO SCENARIOS ARE DEFINED YET.
The scenarios come from the client's list; until then exceptions.json holds an empty list.

Scenario format (audit-data/exceptions.json):
  {"name": "fee_undercharged_card", "table": "transactions", "where": "channel = 'card' and status = 'succeeded'",
   "count": 25, "set": "fee_minor = fee_minor / 2", "expected_outcome": "C-REV-001 flags each row"}

  python audit-data/exceptions.py --dsn ... apply [--name N]   # apply pending scenarios
  python audit-data/exceptions.py --dsn ... status
  python audit-data/exceptions.py --dsn ... compare --found found.csv --name N   # found.csv: one key per line

Selection is deterministic: eligible rows ordered by md5(seed || scenario || key), first `count`. Rows already used by
another scenario are excluded (the manifest's unique (table,row_key) index forbids overlap). Re-running a scenario
that is already applied changes nothing. The manifest lives in audit_demo_ops.exception_manifest - never in the
business tables - so the audit checks have to find the issue from the data. The update goes through the normal
change log, so the pipeline carries it to BigQuery.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

from pipeline import TABLES, Source

CONFIG = Path(__file__).parent / "exceptions.json"


def load() -> list[dict]:
    return json.loads(CONFIG.read_text(encoding="utf-8")) if CONFIG.exists() else []


def apply(src: Source, sc: dict) -> dict:
    t, key = sc["table"], TABLES[sc["table"]][0]
    done = int(src.q("select count(*) n from audit_demo_ops.exception_manifest where scenario = %s", [sc["name"]])[0]["n"])
    if done:
        return {"scenario": sc["name"], "status": "already_applied", "rows": done}
    src.q("begin")
    try:
        seed = src.q("select seed from audit_demo_ops.seed_config")[0]["seed"]
        keys = [r["k"] for r in src.q(f"""
            select {key} k from audit_demo.{t} x where ({sc['where']})
              and not exists (select 1 from audit_demo_ops.exception_manifest m where m.table_name = %s and m.row_key = x.{key})
            order by md5(%s || ':' || %s || ':' || {key}) limit %s""", [t, str(seed), sc["name"], int(sc["count"])])]
        if len(keys) != int(sc["count"]):
            raise SystemExit(f"{sc['name']}: only {len(keys)} eligible rows, {sc['count']} required")
        src.q(f"""insert into audit_demo_ops.exception_manifest (scenario, table_name, row_key, expected_outcome, before_row)
                  select %s, %s, {key}, %s, to_jsonb(x) from audit_demo.{t} x where {key} = any(%s)""", [sc["name"], t, sc["expected_outcome"], keys])
        changed = src.q(f"with u as (update audit_demo.{t} set {sc['set']}, updated_at = now() where {key} = any(%s) returning 1) select count(*) n from u", [keys])[0]["n"]
        if int(changed) != len(keys):
            raise SystemExit(f"{sc['name']}: updated {changed} of {len(keys)}")
        src.q("commit")
        return {"scenario": sc["name"], "status": "applied", "rows": len(keys)}
    except BaseException:
        src.q("rollback")
        raise


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["apply", "status", "compare"])
    ap.add_argument("--dsn")
    ap.add_argument("--name")
    ap.add_argument("--found")
    a = ap.parse_args()
    src = Source(a.dsn or os.environ["AUDIT_PG_DSN"])
    scenarios = [s for s in load() if not a.name or s["name"] == a.name]
    if a.cmd == "apply":
        if not scenarios:
            print("no scenarios configured: deliberate exceptions are pending the client's list")
        for s in scenarios:
            print(apply(src, s))
    elif a.cmd == "status":
        print(src.q("select scenario, table_name, count(*) n, min(applied_at) applied_at from audit_demo_ops.exception_manifest group by 1, 2"))
    else:
        found = {l.strip() for l in Path(a.found).read_text().splitlines() if l.strip()}
        expected = {r["row_key"] for r in src.q("select row_key from audit_demo_ops.exception_manifest where scenario = %s", [a.name])}
        print(json.dumps({"scenario": a.name, "expected": len(expected), "found_expected": len(expected & found),
                          "missed": sorted(expected - found)[:50], "unexpected": sorted(found - expected)[:50]}, indent=1))


if __name__ == "__main__":
    main()
