#!/usr/bin/env python3
"""One-time GCP provisioning for an additional BHAGA store (Issue #533).

Each store runs the same ``bhaga-daily-refresh`` job against its own targets,
named in ``store-profiles/<store>.json``: BQ dataset ``bq_dataset``, Firestore
collection ``firestore_collection`` (created on first write) and scrape-cache
bucket ``gcs_cache_bucket``. This creates the dataset (all migrations), the
bucket (same access as Austin's) and the store's nightly Cloud Scheduler job.
Idempotent; run from an ADC surface (``python3 scripts/gcp_access_probe.py``).

    python3 -m agents.bhaga.scripts.provision_store --store houston --dry-run
    python3 -m agents.bhaga.scripts.provision_store --store houston --schedule "30 22 * * *" --paused
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys

PROJECT = "jarvis-bhaga-prod"
REGION = "us-central1"
JOB = "bhaga-daily-refresh"
SCHEDULER_SA = "bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com"
BUCKET_ACCESS = (
    ("serviceAccount:bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com",
     "roles/storage.objectUser"),
    ("serviceAccount:cursor-cloud-agent@jarvis-bhaga-prod.iam.gserviceaccount.com",
     "roles/storage.objectViewer"),
)
PROFILES = pathlib.Path(__file__).resolve().parents[1] / "knowledge-base" / "store-profiles"


def store_env(profile: dict) -> dict[str, str]:
    """Job env overrides that point one execution at ``profile``'s store."""
    return {
        "BHAGA_STORE": profile["store_id"],
        "BHAGA_BQ_DATASET": profile["bq_dataset"],
        "BHAGA_FIRESTORE_COLLECTION": profile["firestore_collection"],
        "BHAGA_GCS_CACHE_BUCKET": profile["gcs_cache_bucket"],
    }


def run_request_body(profile: dict, module: str = "agents.bhaga.scripts.daily_refresh",
                     extra_env: dict[str, str] | None = None) -> dict:
    """``jobs:run`` body for one of the store's jobs: same image, store args + env."""
    env = {**store_env(profile), **(extra_env or {})}
    return {"overrides": {"containerOverrides": [{
        "args": ["-m", module, "--store", profile["store_id"]],
        "env": [{"name": k, "value": v} for k, v in env.items()],
    }]}}


# Hourly ADP-vs-console payroll check (#579), at the profile's
# payroll_reconcile_minute: stores share one ADP login and OTP, so their ticks
# get different minutes and never sign in together. Clear of the :05
# unavailability reminder; 08-20 CT keeps clear of the 21:30 / 22:30 nightlies.
def payroll_reconcile_cron(profile: dict) -> str:
    return f"{int(profile.get('payroll_reconcile_minute', 35))} 8-20 * * *"


# Austin runs these from the webhook against `bhaga`; a Slack store gets its own
# schedulers so each tick runs with the store's dataset. Both gate on the console
# config (days, time, on/off) and post at most once per CT day, so the cron is only a tick.
CHAT_AUTOMATIONS = {
    "team-pulse": ("agents.bhaga.scripts.team_pulse", "0 8 * * *"),
    "unavailability-reminder": ("agents.bhaga.scripts.unavailability_reminder", "5 8-20 * * *"),
}


def _sh(cmd: list[str], *, dry_run: bool, check: bool = True) -> subprocess.CompletedProcess:
    print("+", " ".join(cmd))
    if dry_run:
        return subprocess.CompletedProcess(cmd, 0, "", "")
    return subprocess.run(cmd, check=check, capture_output=True, text=True)


def _exists(cmd: list[str]) -> bool:
    return subprocess.run(cmd, capture_output=True, text=True).returncode == 0


def ensure_dataset(profile: dict, *, dry_run: bool) -> None:
    print(f"[provision] dataset {profile['bq_dataset']}: create + apply migrations")
    if dry_run:
        return
    env = {**os.environ, "BHAGA_DATASTORE": "bigquery", "BHAGA_BQ_DATASET": profile["bq_dataset"]}
    subprocess.run(
        [sys.executable, "-c",
         "from core.datastore import ensure_dataset, ensure_schema; "
         "ensure_dataset(); print('applied', ensure_schema())"],
        check=True, env=env, cwd=str(PROFILES.parents[3]),
    )


def ensure_bucket(profile: dict, *, dry_run: bool) -> None:
    url = f"gs://{profile['gcs_cache_bucket']}"
    if _exists(["gcloud", "storage", "buckets", "describe", url, f"--project={PROJECT}"]):
        print(f"[provision] bucket {url} exists")
    else:
        _sh(["gcloud", "storage", "buckets", "create", url, f"--project={PROJECT}",
             f"--location={REGION}", "--uniform-bucket-level-access"], dry_run=dry_run)
    for member, role in BUCKET_ACCESS:
        _sh(["gcloud", "storage", "buckets", "add-iam-policy-binding", url,
             f"--member={member}", f"--role={role}"], dry_run=dry_run)


def ensure_scheduler(profile: dict, *, schedule: str, paused: bool, dry_run: bool,
                     name: str | None = None,
                     module: str = "agents.bhaga.scripts.daily_refresh",
                     extra_env: dict[str, str] | None = None) -> None:
    name = name or f"bhaga-nightly-{profile['store_id']}"
    uri = (f"https://{REGION}-run.googleapis.com/apis/run.googleapis.com/v1/"
           f"namespaces/{PROJECT}/jobs/{JOB}:run")
    body = json.dumps(run_request_body(profile, module, extra_env))
    verb = ("update" if _exists(["gcloud", "scheduler", "jobs", "describe", name,
                                 f"--project={PROJECT}", f"--location={REGION}"]) else "create")
    _sh(["gcloud", "scheduler", "jobs", verb, "http", name, f"--project={PROJECT}",
         f"--location={REGION}", f"--schedule={schedule}", "--time-zone=America/Chicago",
         f"--uri={uri}", "--http-method=POST", f"--message-body={body}",
         "--headers=Content-Type=application/json",
         f"--oauth-service-account-email={SCHEDULER_SA}",
         "--oauth-token-scope=https://www.googleapis.com/auth/cloud-platform"],
        dry_run=dry_run)
    _sh(["gcloud", "scheduler", "jobs", "pause" if paused else "resume", name,
         f"--project={PROJECT}", f"--location={REGION}"], dry_run=dry_run)
    print(f"[provision] scheduler {name} {verb}d, {'PAUSED' if paused else 'ENABLED'}")


def main(argv: list[str] | None = None) -> int:
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--store", required=True)
    cli.add_argument("--schedule", default="30 22 * * *",
                     help="Cron in America/Chicago. Keep clear of Austin's 21:30 run: "
                          "both stores share one ADP login and one OTP doc.")
    cli.add_argument("--paused", action="store_true", help="Create the scheduler job paused.")
    cli.add_argument("--skip-dataset", action="store_true")
    cli.add_argument("--chat-only", action="store_true",
                     help="Only create the Slack store's team-pulse / unavailability-reminder schedulers.")
    cli.add_argument("--payroll-reconcile", action="store_true",
                     help="Only create the hourly bhaga-payroll-reconcile-<store> scheduler (any store).")
    cli.add_argument("--dry-run", action="store_true")
    args = cli.parse_args(argv)

    profile = json.loads((PROFILES / f"{args.store}.json").read_text())
    if args.payroll_reconcile:
        ensure_scheduler(profile, schedule=payroll_reconcile_cron(profile), paused=args.paused,
                         dry_run=args.dry_run, name=f"bhaga-payroll-reconcile-{profile['store_id']}",
                         extra_env={"BHAGA_PAYROLL_RECONCILE": "1"})
        return 0
    if profile.get("bq_dataset", "bhaga") == "bhaga":
        print(f"[provision] store {args.store} uses the default targets; nothing to provision")
        return 1
    if not args.chat_only:
        if not args.skip_dataset:
            ensure_dataset(profile, dry_run=args.dry_run)
        ensure_bucket(profile, dry_run=args.dry_run)
        ensure_scheduler(profile, schedule=args.schedule, paused=args.paused, dry_run=args.dry_run)
    if profile.get("slack"):
        for automation, (module, cron) in CHAT_AUTOMATIONS.items():
            ensure_scheduler(profile, schedule=cron, paused=args.paused, dry_run=args.dry_run,
                             name=f"bhaga-{automation}-{profile['store_id']}", module=module)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
