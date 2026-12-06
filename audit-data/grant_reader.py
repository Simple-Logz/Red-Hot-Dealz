"""Read-only BigQuery access for ONE named developer, limited to the five audit_demo tables.

  python audit-data/grant_reader.py --bq PROJECT.DATASET --member user:dev@example.com            # dry run (default)
  python audit-data/grant_reader.py --bq PROJECT.DATASET --member user:dev@example.com --apply    # grant
  python audit-data/grant_reader.py --bq PROJECT.DATASET --member user:dev@example.com --verify   # show bindings

The dataset also holds earlier demo tables, so the grant is TABLE-level roles/bigquery.dataViewer on exactly the five
tables (no dataset-wide access, no write/admin, no Supabase). Running queries also needs roles/bigquery.jobUser in a
project the developer may bill queries to; that project-level grant is printed, not applied, unless --job-user is given.
Never pass a domain or group.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path

from pipeline import TABLES

SDK = Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Cloud SDK/google-cloud-sdk"


def bq(*args) -> subprocess.CompletedProcess:
    exe = SDK / "platform/bundledpython/python.exe"
    cmd = [str(exe), "-S", str(SDK / "bin/bootstrapping/bq.py"), *args] if exe.exists() else ["bq", *args]
    return subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bq", required=True)
    ap.add_argument("--member", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--verify", action="store_true")
    ap.add_argument("--job-user", action="store_true")
    a = ap.parse_args()
    if not a.member.startswith(("user:", "serviceAccount:")) or "@" not in a.member:
        raise SystemExit("member must be user:<email> or serviceAccount:<email> (no domains or groups)")
    project, dataset = a.bq.split(".", 1)
    for t in TABLES:
        ref = f"{project}:{dataset}.{t}"
        if a.verify:
            r = bq("get-iam-policy", "--format=json", ref)
            bindings = json.loads(r.stdout or "{}").get("bindings", [])
            print(t, [b["role"] for b in bindings if a.member in b.get("members", [])] or "no binding")
        elif a.apply:
            r = bq("add-iam-policy-binding", f"--member={a.member}", "--role=roles/bigquery.dataViewer", ref)
            print(t, "granted" if r.returncode == 0 else (r.stderr or r.stdout)[-300:])
        else:
            print(f"would grant roles/bigquery.dataViewer on {ref} to {a.member}")
    jobuser = f"gcloud projects add-iam-policy-binding {project} --member={a.member} --role=roles/bigquery.jobUser --condition=None"
    print(("run: " if not a.job_user else "") + jobuser)
    if a.job_user and a.apply:
        print("apply the job-user grant only with explicit approval for that project")


if __name__ == "__main__":
    main()
