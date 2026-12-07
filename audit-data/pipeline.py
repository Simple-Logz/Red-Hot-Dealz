"""Supabase (Postgres) -> BigQuery pipeline for the five audit_demo tables.

  python audit-data/pipeline.py create-tables          # BigQuery tables (explicit schema, partitioned/clustered)
  python audit-data/pipeline.py backfill [--table T]   # initial load, keyset-paginated, resumable (sync_state)
  python audit-data/pipeline.py sync                   # incremental: consume the change log
  python audit-data/pipeline.py run                    # backfill anything unfinished, then sync until drained

Source: --dsn / AUDIT_PG_DSN (a direct Postgres connection; in GCP the connection string lives in Secret Manager).
Destination: --bq PROJECT.DATASET (BigQuery), or --duckdb FILE (local stand-in used by the tests).

Why no change can be missed
  * Every insert/update/delete on the five tables writes the row key to audit_demo_ops.change_log in the SAME database
    transaction (trigger). If that transaction rolls back, so does the entry.
  * A sync run only takes entries whose writing transaction has finished (xid < xmin of the current snapshot), re-reads
    the CURRENT row for each key (latest version wins; a missing row means delete), stages and validates them, MERGEs
    them into BigQuery, and only then deletes exactly the consumed entry ids. Entries are never skipped by position, so
    a transaction that commits late (with a lower id) is simply picked up by a later run.
  * A failure anywhere before the final delete leaves the entries in place: the next run re-applies them. MERGE by key
    is idempotent, so re-applying is harmless.
  * Backfill and sync take the same advisory lock, so only one worker writes to the destination at a time, and a
    change made while a backfill chunk is in flight is still queued and applied after it (no stale overwrite).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import tempfile
import time
import uuid
from decimal import Decimal
from pathlib import Path

TABLES = {  # table -> (key column, BigQuery partition column, clustering)
    "fee_list": ("fee_rule_id", None, ["channel", "product_category", "currency"]),
    "special_deals": ("deal_id", None, ["customer_id"]),
    "customer_records": ("record_id", None, ["customer_id", "document_type"]),
    "transactions": ("txn_id", "business_date", ["currency", "channel", "customer_id"]),
    "unmatched_payments": ("unmatched_id", None, ["status", "partner_id"]),
}
LOCK_KEY = 74_201_206  # advisory lock id shared by every writer to the destination
PG_TO_BQ = {"text": "STRING", "character": "STRING", "character varying": "STRING", "bigint": "INT64", "integer": "INT64",
            "boolean": "BOOL", "date": "DATE", "timestamp with time zone": "TIMESTAMP"}


def log(**kv):
    print(json.dumps({"t": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), **kv}, default=str), flush=True)


# ------------------------------------------------------------------------------------------------------------ source
class Source:
    def __init__(self, dsn: str):
        sys.path.insert(0, str(Path(__file__).parent))
        from db import PgDirect
        self.dsn, self._PgDirect = dsn, PgDirect
        self.db = PgDirect(dsn)
        self.cur = self.db.con.cursor()
        self.locked = self.in_tx = False

    def _reconnect(self):
        """A dropped connection (sleep, network, pooler restart) is reopened; the advisory lock is re-taken or the run
        stops. Never inside an explicit transaction (its snapshot would be lost)."""
        log(event="source_reconnect")
        self.db = self._PgDirect(self.dsn)
        self.cur = self.db.con.cursor()
        if self.locked and not self._exec("select pg_try_advisory_lock(%s) ok", [LOCK_KEY])[0]["ok"]:
            self.locked = False
            raise SystemExit("lost the pipeline lock to another worker after a reconnect")

    def _exec(self, sql, params=None):
        self.cur.execute(sql, params) if params is not None else self.cur.execute(sql)
        if self.cur.description is None:
            return []
        cols = [d[0] for d in self.cur.description]
        return [dict(zip(cols, r)) for r in self.cur.fetchall()]

    def q(self, sql, params=None):
        import pg8000
        head = sql.lstrip()[:8].lower()
        try:
            out = self._exec(sql, params)
        except (pg8000.exceptions.InterfaceError, OSError):
            if self.in_tx:
                raise
            self._reconnect()
            out = self._exec(sql, params)
        if head.startswith("begin"):
            self.in_tx = True
        elif head.startswith(("commit", "rollback")):
            self.in_tx = False
        return out

    def columns(self, table) -> list[tuple[str, str]]:
        return [(r["column_name"], r["data_type"]) for r in self.q(
            "select column_name, data_type from information_schema.columns where table_schema = 'audit_demo' and table_name = %s order by ordinal_position", [table])]

    def lock(self) -> bool:
        self.locked = bool(self.q("select pg_try_advisory_lock(%s) ok", [LOCK_KEY])[0]["ok"])
        return self.locked

    def unlock(self):
        self.locked = False
        self.q("select pg_advisory_unlock(%s)", [LOCK_KEY])


# ------------------------------------------------------------------------------------------------------- destinations
def to_json_value(v):
    if isinstance(v, dt.datetime):
        return v.astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f+00:00")
    if isinstance(v, dt.date):
        return v.isoformat()
    if isinstance(v, Decimal):
        return int(v)
    return v


def write_ndjson(rows: list[dict], deletes: list[str], key: str, cols: list[str]) -> tuple[Path, int]:
    fd, path = tempfile.mkstemp(suffix=".ndjson")
    n = 0
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        for i, r in enumerate(rows):
            f.write(json.dumps({**{c: to_json_value(r[c]) for c in cols}, "_op": "U", "_seq": i}) + "\n")
            n += 1
        for j, k in enumerate(deletes):
            f.write(json.dumps({key: k, "_op": "D", "_seq": len(rows) + j}) + "\n")
            n += 1
    return Path(path), n


def merge_sql(target: str, stage: str, key: str, cols: list[str], dialect: str) -> str:
    dedup = (f"(select * from {stage} qualify row_number() over (partition by {key} order by _seq desc) = 1)")
    sets = ", ".join(f"{c} = S.{c}" for c in cols if c != key)
    ins_cols = ", ".join(cols)
    ins_vals = ", ".join(f"S.{c}" for c in cols)
    return (f"merge into {target} T using {dedup} S on T.{key} = S.{key} "
            f"when matched and S._op = 'D' then delete "
            f"when matched and S._op = 'U' then update set {sets} "
            f"when not matched and S._op = 'U' then insert ({ins_cols}) values ({ins_vals})")


class DuckDest:
    kind = "duckdb"

    def __init__(self, path: str):
        import duckdb
        self.con = duckdb.connect(path)
        self.con.execute("set TimeZone = 'UTC'")
        self.fail_next = False  # test hook: simulate a destination failure after staging

    DUCK = {"STRING": "VARCHAR", "INT64": "BIGINT", "BOOL": "BOOLEAN", "DATE": "DATE", "TIMESTAMP": "TIMESTAMPTZ"}

    def create(self, table, schema):
        cols = ", ".join(f"{c} {self.DUCK[t]}" for c, t in schema)
        self.con.execute(f"create table if not exists {table} ({cols}, primary key ({TABLES[table][0]}))")

    def apply(self, table, schema, rows, deletes) -> dict:
        key = TABLES[table][0]
        cols = [c for c, _ in schema]
        path, n = write_ndjson(rows, deletes, key, cols)
        try:
            spec = {c: self.DUCK[t] for c, t in schema} | {"_op": "VARCHAR", "_seq": "BIGINT"}
            self.con.execute(f"create or replace temp table _stg as select * from read_json('{path.as_posix()}', format='newline_delimited', columns={spec})")
            staged = self.con.execute("select count(*) from _stg").fetchone()[0]
            if staged != n:
                raise RuntimeError(f"staging validation failed: {staged} != {n}")
            if self.fail_next:
                self.fail_next = False
                raise RuntimeError("simulated destination failure")
            self.con.execute(merge_sql(table, "_stg", key, cols, "duckdb"))
            return {"staged": staged, "jobs": []}
        finally:
            path.unlink(missing_ok=True)

    def query(self, sql):
        cur = self.con.execute(sql)
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]


class BigQueryDest:
    kind = "bigquery"

    def __init__(self, target: str, location: str = "US"):
        import google.auth
        from google.auth.transport.requests import AuthorizedSession
        self.project, self.dataset = target.split(".", 1)
        self.location = location
        creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/bigquery"])
        self.http = AuthorizedSession(creds)
        self.api = f"https://bigquery.googleapis.com/bigquery/v2/projects/{self.project}"
        self.fail_next = False

    def _wait(self, job: dict) -> dict:
        jid = job["jobReference"]["jobId"]
        while job.get("status", {}).get("state") != "DONE":
            time.sleep(1)
            job = self.http.get(f"{self.api}/jobs/{jid}", params={"location": self.location}).json()
        if job["status"].get("errorResult"):
            raise RuntimeError(f"BigQuery job {jid}: {job['status']['errorResult']}")
        return job

    def query_job(self, sql: str) -> tuple[str, list[dict]]:
        r = self.http.post(f"{self.api}/jobs", json={"configuration": {"query": {"query": sql, "useLegacySql": False}},
                                                     "jobReference": {"projectId": self.project, "location": self.location}})
        r.raise_for_status()
        job = self._wait(r.json())
        jid = job["jobReference"]["jobId"]
        res = self.http.get(f"{self.api}/queries/{jid}", params={"location": self.location, "maxResults": 100000}).json()
        fields = [f["name"] for f in res.get("schema", {}).get("fields", [])]
        rows = [dict(zip(fields, [c["v"] for c in row["f"]])) for row in res.get("rows", [])]
        return jid, rows

    def query(self, sql):
        return self.query_job(sql)[1]

    def create(self, table, schema):
        key, part, clus = TABLES[table]
        cols = ", ".join(f"{c} {t}{' NOT NULL' if c == key else ''}" for c, t in schema)
        opts = (f" partition by {part}" if part else "") + (f" cluster by {', '.join(clus)}" if clus else "")
        self.query_job(f"create table if not exists `{self.project}.{self.dataset}.{table}` ({cols}){opts} "
                       f"options (description = 'audit_demo.{table} replicated from Supabase (synthetic)')")

    def apply(self, table, schema, rows, deletes) -> dict:
        key = TABLES[table][0]
        cols = [c for c, _ in schema]
        path, n = write_ndjson(rows, deletes, key, cols)
        stage = f"_stg_{table}"
        try:
            meta = {"configuration": {"load": {
                "destinationTable": {"projectId": self.project, "datasetId": self.dataset, "tableId": stage},
                "sourceFormat": "NEWLINE_DELIMITED_JSON", "writeDisposition": "WRITE_TRUNCATE", "createDisposition": "CREATE_IF_NEEDED",
                "schema": {"fields": [{"name": c, "type": t} for c, t in schema] + [{"name": "_op", "type": "STRING"}, {"name": "_seq", "type": "INT64"}]}}},
                "jobReference": {"projectId": self.project, "location": self.location}}
            boundary = "audit" + uuid.uuid4().hex
            body = (f"--{boundary}\r\nContent-Type: application/json\r\n\r\n{json.dumps(meta)}\r\n--{boundary}\r\n"
                    f"Content-Type: application/octet-stream\r\n\r\n").encode() + path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
            r = self.http.post(f"https://bigquery.googleapis.com/upload/bigquery/v2/projects/{self.project}/jobs?uploadType=multipart",
                               data=body, headers={"Content-Type": f"multipart/related; boundary={boundary}"})
            r.raise_for_status()
            load = self._wait(r.json())
            staged = int(load["statistics"]["load"]["outputRows"])
            if staged != n:
                raise RuntimeError(f"staging validation failed: {staged} != {n}")
            if self.fail_next:
                self.fail_next = False
                raise RuntimeError("simulated destination failure")
            mj, _ = self.query_job(merge_sql(f"`{self.project}.{self.dataset}.{table}`", f"`{self.project}.{self.dataset}.{stage}`", key, cols, "bigquery"))
            return {"staged": staged, "jobs": [load["jobReference"]["jobId"], mj]}
        finally:
            path.unlink(missing_ok=True)


# ------------------------------------------------------------------------------------------------------------- runs
class Pipeline:
    def __init__(self, src: Source, dst):
        self.src, self.dst = src, dst
        self.schemas = {t: [(c, PG_TO_BQ[d]) for c, d in src.columns(t)] for t in TABLES}

    def create_tables(self):
        for t, s in self.schemas.items():
            self.dst.create(t, s)
            log(event="table_ready", table=t, columns=len(s))

    def _run(self, kind):
        run_id = f"{kind}-{dt.datetime.now(dt.timezone.utc):%Y%m%dT%H%M%S}-{uuid.uuid4().hex[:6]}"
        self.src.q("insert into audit_demo_ops.sync_runs (run_id, kind, started_at, status) values (%s, %s, now(), 'running')", [run_id, kind])
        return run_id

    def _finish(self, run_id, status, detail):
        self.src.q("update audit_demo_ops.sync_runs set finished_at = now(), status = %s, detail = %s::jsonb where run_id = %s",
                   [status, json.dumps(detail, default=str), run_id])

    def backfill(self, tables=None, chunk=100_000) -> dict:
        if not self.src.lock():
            raise SystemExit("another pipeline worker holds the lock")
        run_id = self._run("backfill")
        detail = {"tables": {}}
        try:
            for t in tables or TABLES:
                key = TABLES[t][0]
                self.src.q("insert into audit_demo_ops.sync_state (table_name) values (%s) on conflict do nothing", [t])
                st = self.src.q("select backfill_last_key, backfill_done from audit_demo_ops.sync_state where table_name = %s", [t])[0]
                last, total, jobs = st["backfill_last_key"] or "", 0, []
                while not st["backfill_done"]:
                    t0 = time.time()
                    cols = ", ".join(c for c, _ in self.schemas[t])
                    rows = self.src.q(f"select {cols} from audit_demo.{t} where {key} > %s order by {key} limit %s", [last, chunk])
                    if not rows:
                        self.src.q("update audit_demo_ops.sync_state set backfill_done = true, updated_at = now() where table_name = %s", [t])
                        break
                    res = self.dst.apply(t, self.schemas[t], rows, [])
                    last = rows[-1][key]
                    total += len(rows)
                    jobs += res["jobs"]
                    # checkpoint only after the destination accepted and validated the chunk
                    self.src.q("""update audit_demo_ops.sync_state set backfill_last_key = %s, rows_backfilled = rows_backfilled + %s,
                                  updated_at = now() where table_name = %s""", [last, len(rows), t])
                    log(run_id=run_id, event="backfill_chunk", table=t, rows_read=len(rows), rows_staged=res["staged"],
                        range_end=last, seconds=round(time.time() - t0, 2), jobs=res["jobs"])
                detail["tables"][t] = {"rows": total, "jobs": jobs}
            self._finish(run_id, "succeeded", detail)
            return {"run_id": run_id, **detail}
        except Exception as e:
            self._finish(run_id, "failed", {**detail, "error": str(e)[:500]})
            log(run_id=run_id, event="backfill_failed", error=str(e)[:300])
            raise
        finally:
            self.src.unlock()

    def sync(self, max_changes=50_000) -> dict:
        if not self.src.lock():
            raise SystemExit("another pipeline worker holds the lock")
        run_id = self._run("sync")
        detail = {"tables": {}, "consumed": 0}
        try:
            xmin = self.src.q("select pg_snapshot_xmin(pg_current_snapshot())::text x")[0]["x"]
            changes = self.src.q("""select change_id, table_name, row_key from audit_demo_ops.change_log
                                    where xid < %s::xid8 order by change_id limit %s""", [xmin, max_changes])
            by_table: dict[str, set] = {}
            for c in changes:
                by_table.setdefault(c["table_name"], set()).add(c["row_key"])
            for t, keys in by_table.items():
                t0 = time.time()
                key = TABLES[t][0]
                cols = ", ".join(c for c, _ in self.schemas[t])
                rows = self.src.q(f"select {cols} from audit_demo.{t} where {key} = any(%s)", [sorted(keys)])
                deletes = sorted(keys - {r[key] for r in rows})
                res = self.dst.apply(t, self.schemas[t], rows, deletes)
                detail["tables"][t] = {"upserts": len(rows), "deletes": len(deletes), "jobs": res["jobs"]}
                log(run_id=run_id, event="sync_table", table=t, keys=len(keys), upserts=len(rows), deletes=len(deletes),
                    rows_staged=res["staged"], seconds=round(time.time() - t0, 2), jobs=res["jobs"])
            if changes:  # commit point: consumed entries are removed only after every table was applied
                self.src.q("delete from audit_demo_ops.change_log where change_id = any(%s)", [[c["change_id"] for c in changes]])
            pending = self.src.q("select count(*) n, min(changed_at) oldest from audit_demo_ops.change_log")[0]
            detail.update(consumed=len(changes), xmin=xmin, pending_after=pending["n"],
                          lag_seconds=None if not pending["oldest"] else round((dt.datetime.now(dt.timezone.utc) - pending["oldest"]).total_seconds()))
            self._finish(run_id, "succeeded", detail)
            log(run_id=run_id, event="sync_done", consumed=len(changes), pending_after=pending["n"], lag_seconds=detail["lag_seconds"])
            return {"run_id": run_id, **detail}
        except Exception as e:
            self._finish(run_id, "failed", {**detail, "error": str(e)[:500]})
            log(run_id=run_id, event="sync_failed", error=str(e)[:300])
            raise
        finally:
            self.src.unlock()

    def drain(self) -> list[dict]:
        out = []
        while True:
            r = self.sync()
            out.append(r)
            if not r["consumed"]:
                return out


def build(args) -> Pipeline:
    from db import _dotenv
    _dotenv()
    src = Source(args.dsn or os.environ["AUDIT_PG_DSN"])
    dst = DuckDest(args.duckdb) if args.duckdb else BigQueryDest(args.bq or os.environ["AUDIT_BQ_TARGET"], args.location)
    return Pipeline(src, dst)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["create-tables", "backfill", "sync", "run"])
    ap.add_argument("--dsn")
    ap.add_argument("--bq", help="PROJECT.DATASET")
    ap.add_argument("--location", default="US")
    ap.add_argument("--duckdb")
    ap.add_argument("--table", action="append")
    ap.add_argument("--chunk", type=int, default=100_000)
    a = ap.parse_args()
    p = build(a)
    if a.cmd == "create-tables":
        p.create_tables()
    elif a.cmd == "backfill":
        p.backfill(a.table, a.chunk)
    elif a.cmd == "sync":
        p.sync()
    else:
        p.create_tables()
        p.backfill(None, a.chunk)
        p.drain()


if __name__ == "__main__":
    main()
