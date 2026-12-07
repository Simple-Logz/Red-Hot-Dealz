"""Database access for the audit-data tools.

Two targets:
  * --dsn postgresql://user:pass@host:port/db   (local Postgres, or a Supabase connection string from a secret store)
  * --linked                                    (the Supabase project linked to this repo, through `supabase db query`;
                                                 uses the CLI's own login, no database password on this machine)
Credentials are read from the environment (AUDIT_PG_DSN) or arguments, never printed.
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlparse, unquote

REPO = Path(__file__).resolve().parents[1]


class PgDirect:
    def __init__(self, dsn: str):
        import pg8000.dbapi
        u = urlparse(dsn)
        self.con = pg8000.dbapi.connect(user=unquote(u.username or "postgres"), password=unquote(u.password or ""),
                                        host=u.hostname, port=u.port or 5432, database=(u.path or "/postgres")[1:],
                                        ssl_context=None if u.hostname in ("localhost", "127.0.0.1") else True)   # TLS for every remote host
        self.con.autocommit = True
        self.label = f"{u.hostname}:{u.port}"

    def run(self, sql: str) -> list[dict]:
        cur = self.con.cursor()
        cur.execute(sql)
        if cur.description is None:
            return []
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]

    def script(self, path: Path) -> None:
        # no parameters -> simple query protocol, which accepts a multi-statement script
        self.con.cursor().execute(path.read_text(encoding="utf-8"))


class PgLinked:
    label = "supabase (linked project, management API)"

    def _cli(self, *args: str) -> str:
        r = subprocess.run(["npx", "--yes", "supabase", "db", "query", "--linked", "--output-format", "json", *args],
                           cwd=REPO, capture_output=True, text=True, shell=os.name == "nt", timeout=900)
        if r.returncode:
            raise RuntimeError(f"supabase db query failed: {(r.stderr or r.stdout)[-800:]}")
        return r.stdout

    def run(self, sql: str) -> list[dict]:
        out = self._cli(sql.replace("\n", " "))
        start = out.find("{")
        doc = json.loads(out[start:]) if start >= 0 else {}
        return doc.get("rows", doc if isinstance(doc, list) else [])

    def script(self, path: Path) -> None:
        self._cli("-f", str(path))


def _dotenv():
    f = Path(__file__).parent / ".env"            # git-ignored; AUDIT_PG_DSN=postgresql://...  (never committed or printed)
    if f.exists():
        for line in f.read_text(encoding="utf-8").splitlines():
            k, sep, v = line.partition("=")
            if sep and not k.strip().startswith("#"):
                os.environ.setdefault(k.strip(), v.strip().strip('"'))


def connect(args) -> PgDirect | PgLinked:
    _dotenv()
    if getattr(args, "linked", False):
        return PgLinked()
    dsn = getattr(args, "dsn", None) or os.environ.get("AUDIT_PG_DSN")
    if not dsn:
        raise SystemExit("give --linked or --dsn (or set AUDIT_PG_DSN)")
    return PgDirect(dsn)
