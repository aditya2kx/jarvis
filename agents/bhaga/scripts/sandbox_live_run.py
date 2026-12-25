#!/usr/bin/env python3
"""Live sandbox run — deploy UNMERGED PR code to a Cloud Run sandbox job and
scrape Square/ADP for real, writing ONLY to sandbox targets.

WHY THIS EXISTS
  The replay sandbox e2e (``sandbox_e2e.py``) proves the pure model/allocation
  core by replaying the GCS cache — zero browser, zero OTP. It CANNOT exercise a
  live scrape, so it can't reproduce or prove a fix for selector drift like the
  2026-05-31 item-sales 'date picker not found' incident. This runner closes that
  gap: it deploys the current branch's image to a dedicated Cloud Run job
  (``bhaga-sandbox-refresh``) and runs the real pipeline against the live portals,
  but every write is diverted to a sandbox target.

SANDBOX ISOLATION (hard invariant — see .cursor/rules/bhaga-principles.mdc)
  A sandbox run may READ prod data (the GCS scrape cache, raw sheets) but must
  NEVER write to a prod data source. This runner enforces that three ways and
  fails loud before it ever executes the job:
    * Sheets   → BHAGA_SHEET_MODE=staging + BHAGA_STAGING_*_SID (leased pool slot);
                 core.config_loader._assert_not_production_sheet blocks prod sheets.
    * GCS cache→ BHAGA_GCS_CACHE_WRITE_BUCKET=<sandbox bucket> (reads still come
                 from prod bhaga-scrape-cache); gcs_cache._assert_sandbox_write_isolation
                 blocks a prod-bucket write.
    * Run state→ BHAGA_FIRESTORE_COLLECTION=<sandbox collection>;
                 state_adapter._assert_sandbox_state_isolation blocks prod 'runs'.

OTP ROUTING (operator design, 2026-06-01)
  The run uses the SAME prod BHAGA cloud Slack bot, but its OTP prompt is labeled
  with the run env + PR (BHAGA_RUN_ENV / BHAGA_RUN_LABEL) and its pending-OTP
  checkpoint carries routing metadata (env / label / target_job / collection), so
  the operator's reply resumes the SANDBOX job — not prod — even if a prod run is
  awaiting OTP at the same time (sandbox takes precedence in the webhook).

Usage (CI, via .github/workflows/sandbox-live-run.yml workflow_dispatch):
    python3 -m agents.bhaga.scripts.sandbox_live_run \\
        --store palmetto --pr-number 42 --pr-label "fix/item-sales-selectors" \\
        --refresh-date 2026-05-31 --image <registry>/bhaga-orchestrator:<sha>

    # Deploy + execute, or stop after deploy with --no-execute (dry deploy).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))

from agents.bhaga.scripts import sandbox_provision  # noqa: E402

PROJECT_ID = os.environ.get("BHAGA_PROJECT_ID", "jarvis-bhaga-prod")
REGION = os.environ.get("BHAGA_REGION", "us-central1")
PROD_JOB_NAME = "bhaga-daily-refresh"
SANDBOX_JOB_NAME = os.environ.get("BHAGA_SANDBOX_JOB_NAME", "bhaga-sandbox-refresh")

# Sandbox write targets (NEVER the prod equivalents). Reads still come from prod
# (BHAGA_GCS_CACHE_BUCKET defaults to the prod cache), honoring "read prod, write
# sandbox".
SANDBOX_CACHE_WRITE_BUCKET = os.environ.get(
    "BHAGA_SANDBOX_CACHE_BUCKET", "bhaga-scrape-cache-sandbox"
)
SANDBOX_RUNS_COLLECTION = os.environ.get("BHAGA_SANDBOX_RUNS_COLLECTION", "sandbox_runs")
# Isolation: BQ dataset. Sandbox writes (raw scrape, model, config) land in an
# isolated dataset so a sandbox run can never pollute the prod `bhaga` dataset
# (this is the gap that previously leaked a sandbox test row into prod BQ).
SANDBOX_BQ_DATASET = os.environ.get("BHAGA_SANDBOX_BQ_DATASET", "bhaga_sandbox")

# The canonical PROD values a sandbox run must never write.
_PROD_CACHE_BUCKET = "bhaga-scrape-cache"
_PROD_RUNS_COLLECTION = "runs"
_PROD_BQ_DATASET = "bhaga"


# ── Pure helpers (no I/O — unit-tested) ───────────────────────────


def sandbox_job_resource(job_name: str = SANDBOX_JOB_NAME) -> str:
    """Fully-qualified Cloud Run job resource name (for OTP routing metadata)."""
    return f"projects/{PROJECT_ID}/locations/{REGION}/jobs/{job_name}"


def build_sandbox_env(
    *,
    staging_ids: dict[str, str],
    refresh_date: str,
    store: str,
    run_label: str,
    cache_write_bucket: str = SANDBOX_CACHE_WRITE_BUCKET,
    runs_collection: str = SANDBOX_RUNS_COLLECTION,
    bq_dataset: str = SANDBOX_BQ_DATASET,
    target_job: str | None = None,
    base_env: dict[str, str] | None = None,
    skip_steps: list[str] | None = None,
    window_from: str | None = None,
    window_to: str | None = None,
    fresh_scrape: bool = False,
    sheet_from_bq: bool = False,
    otp_force_request: bool = False,
    gate_only_autostart: bool = False,
) -> dict[str, str]:
    """Construct the sandbox job's env overlay.

    Starts from ``base_env`` — the prod job's inherited plain env vars (runtime
    config like BHAGA_SECRETS_BACKEND/STATE_BACKEND/GCP_PROJECT/DM_CHANNEL) — then
    layers the isolation overrides (staging sheets, sandbox cache write bucket,
    sandbox run-state collection) plus the OTP-routing labels ON TOP, so the
    sandbox overlay always wins. Pure: returns a dict, performs no I/O.
    """
    env: dict[str, str] = dict(base_env or {})
    env.update({
        # Isolation: sheets.
        "BHAGA_SHEET_MODE": "staging",
        # Isolation: GCS cache — write to sandbox, read may still hit prod.
        "BHAGA_GCS_CACHE_WRITE_BUCKET": cache_write_bucket,
        # Isolation: Firestore run-state.
        "BHAGA_FIRESTORE_COLLECTION": runs_collection,
        # Isolation: BQ dataset — all writes (raw/model/config) go to the
        # sandbox dataset, never prod `bhaga`.
        "BHAGA_BQ_DATASET": bq_dataset,
        # OTP routing / observability labels.
        "BHAGA_RUN_ENV": "sandbox",
        "BHAGA_RUN_LABEL": run_label,
        "BHAGA_OTP_TARGET_JOB": target_job or sandbox_job_resource(),
        # Trusted device: persist/restore the Square session to the SANDBOX bucket
        # OTP gate mode: supervised runs wait for the code inline (assume-ready);
        # otp_force_request runs drop assume-ready so otp_gate.evaluate exercises
        # the real checkpoint-and-resume + force re-prompt path (EXIT_PENDING
        # first_request=True) rather than bypassing the gate entirely.
        # Trusted device: persist/restore the Square session to the SANDBOX bucket
        # so after one magic-link/2FA login, later sandbox runs skip the challenge.
        "BHAGA_SESSION_PERSIST": "1",
        # Step-by-step screenshot trace: capture the full browser after each login /
        # item-sales action and upload to gs://<sandbox>/<date>/trace/ so the whole
        # flow is reviewable frame-by-frame (not just the final failure). Sandbox-only.
        "BHAGA_TRACE_SCREENSHOTS": "1",
        # The business date being reproduced.
        "REFRESH_DATE": refresh_date,
        "STORE": store,
    })
    # Fresh-scrape mode: point the cache READ bucket at the (empty) sandbox bucket
    # too, so the run cannot restore prod's cached scrape files and shortcut the
    # browser — it MUST hit the actual upstream sources. This is required for a
    # BQ-from-scratch backfill where the data must come from the real portals
    # (GCS is deprecated as a source; Sheets are a projection of BQ).
    if fresh_scrape:
        env["BHAGA_GCS_CACHE_BUCKET"] = cache_write_bucket
        # A fresh full-history scrape is authoritative for the whole window, so
        # the BQ raw tables are TRUNCATEd then reloaded (backfill_from_downloads
        # --replace). This also avoids the MERGE "one source row per target"
        # error when a scrape batch has duplicate natural keys (e.g. ADP
        # earnings line-items). Safe only because the window covers all history.
        env["BHAGA_RAW_REPLACE"] = "1"
    # OTP gate mode:
    #   default supervised (assume-ready=1): operator inline, OTP ask if challenged.
    #   gate_only_autostart (neither flag): exercises the new inline-autostart default
    #     — no ASSUME_READY, no REQUIRE_READY → gate returns PROCEED without a READY
    #     ping; job reaches the pipeline executor; ADP/Square steps skipped so no
    #     real OTP fires. Used by the nightly-autostart scenario (PR #94 evidence).
    #   otp_force_request (force-request=1 + require-ready=1): exercises the legacy
    #     READY checkpoint-and-resume path (otp-reprompt scenario).
    if otp_force_request:
        env["BHAGA_OTP_REQUIRE_READY"] = "1"
        env["BHAGA_OTP_FORCE_REQUEST"] = "1"
        # Deliberately omit BHAGA_OTP_ASSUME_READY so otp_gate.evaluate hits the
        # real READY checkpoint-and-resume path (force re-prompt branch).
    elif gate_only_autostart:
        # Deliberately omit ALL three OTP env vars so the new inline-autostart
        # default activates: evaluate() returns PROCEED immediately, no READY ping,
        # no pending_otp checkpoint written to Firestore.
        pass
    else:
        env["BHAGA_OTP_ASSUME_READY"] = "1"
    # BQ-canonical model path is unconditional in daily_refresh (materialize_model_bq
    # → render_model_sheet_from_bq). sheet_from_bq is retained for CLI compat only.
    _ = sheet_from_bq
    # Unified backfill window: injected so daily_refresh fans out to all sources.
    if window_from:
        env["BHAGA_WINDOW_FROM"] = window_from
    if window_to:
        env["BHAGA_WINDOW_TO"] = window_to
    # When running a windowed backfill, clear any tripped circuit breaker so the
    # operator-supervised sandbox run can proceed (a healthy run auto-clears it).
    # Like a deploy hole repair, a windowed run must scrape even when the date's
    # scrape markers are already done.
    if window_from or window_to:
        env["BHAGA_IGNORE_HALT"] = "1"
        env["BHAGA_FORCE_RESCRAPE"] = "1"
    # Scenario scoping: skip steps outside the surface under test (e.g. item-sales
    # only needs the Square download, so skip ADP/reviews/model). daily_refresh.main
    # reads each BHAGA_SKIP_<STEP> and ORs it with the matching CLI flag.
    for step in skip_steps or []:
        env[f"BHAGA_SKIP_{step.strip().upper()}"] = "1"
    # Route the pipeline to the leased sandbox sheets.
    env.update(sandbox_provision.staging_env(staging_ids))
    return env


def assert_sandbox_isolation(env: dict[str, str]) -> None:
    """Fail loud BEFORE deploy if the env would let a sandbox run touch prod.

    Mirrors the runtime guards (sheet / GCS / Firestore) so a misconfiguration is
    caught at the orchestration layer too, never after a prod write.
    """
    if env.get("BHAGA_SHEET_MODE", "").lower() != "staging":
        raise RuntimeError("sandbox isolation: BHAGA_SHEET_MODE must be 'staging'")
    write_bucket = env.get("BHAGA_GCS_CACHE_WRITE_BUCKET", "")
    if not write_bucket or write_bucket == _PROD_CACHE_BUCKET:
        raise RuntimeError(
            f"sandbox isolation: BHAGA_GCS_CACHE_WRITE_BUCKET must be a sandbox bucket, "
            f"got {write_bucket!r} (prod cache is {_PROD_CACHE_BUCKET!r})"
        )
    collection = env.get("BHAGA_FIRESTORE_COLLECTION", "")
    if not collection or collection == _PROD_RUNS_COLLECTION:
        raise RuntimeError(
            f"sandbox isolation: BHAGA_FIRESTORE_COLLECTION must be a sandbox collection, "
            f"got {collection!r} (prod is {_PROD_RUNS_COLLECTION!r})"
        )
    bq_dataset = env.get("BHAGA_BQ_DATASET", "")
    if not bq_dataset or bq_dataset == _PROD_BQ_DATASET:
        raise RuntimeError(
            f"sandbox isolation: BHAGA_BQ_DATASET must be a sandbox dataset, "
            f"got {bq_dataset!r} (prod is {_PROD_BQ_DATASET!r})"
        )
    # Every staging sheet SID must be present so resolve_sheet_id never falls back
    # to a prod sheet (the staging guard would block it anyway, but be explicit).
    missing = [
        sandbox_provision.staging_env_key(k)
        for k in sandbox_provision.PROFILE_KEYS
        if not env.get(sandbox_provision.staging_env_key(k))
    ]
    if missing:
        raise RuntimeError(f"sandbox isolation: missing staging sheet IDs: {missing}")


def _find_containers(job_json: dict) -> list[dict]:
    """First container list in the describe JSON, regardless of schema nesting.

    gcloud emits either the v2 shape (template.template.containers) or the KRM/v1
    shape (spec.template.spec.template.spec.containers); a recursive search for the
    first ``containers`` list is robust to both.
    """
    found: list[list] = []

    def walk(node: object) -> None:
        if found:
            return
        if isinstance(node, dict):
            for key, val in node.items():
                if key == "containers" and isinstance(val, list) and val:
                    found.append(val)
                    return
                walk(val)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(job_json)
    return found[0] if found else []


def _find_scalar(job_json: dict, key: str):
    """First scalar value for ``key`` anywhere in the JSON (schema-agnostic)."""
    out = [None]

    def walk(node: object) -> None:
        if out[0] is not None:
            return
        if isinstance(node, dict):
            for k, v in node.items():
                if k == key and not isinstance(v, (dict, list)) and v not in (None, ""):
                    out[0] = v
                    return
                walk(v)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(job_json)
    return out[0]


def parse_secret_flags(job_json: dict) -> list[str]:
    """Build a ``--set-secrets`` flag mirroring the prod job's secret bindings.

    The sandbox scrapes the REAL portals, so it needs the SAME credentials as
    prod — only the isolation env differs. Inheriting prod's bindings means no
    separate sandbox secret store and no manual secret wiring. Handles both the
    v2 (``valueSource.secretKeyRef`` → secret/version) and KRM
    (``valueFrom.secretKeyRef`` → name/key) shapes. Returns [] when none.
    """
    mounts: list[str] = []
    for container in _find_containers(job_json):
        for entry in container.get("env", []) or []:
            ref = (entry.get("valueSource") or entry.get("valueFrom") or {}).get("secretKeyRef")
            if not ref:
                continue
            env_name = entry.get("name")
            secret = ref.get("secret") or ref.get("name")
            version = ref.get("version") or ref.get("key") or "latest"
            if env_name and secret:
                mounts.append(f"{env_name}={secret}:{version}")
    return ["--set-secrets", ",".join(mounts)] if mounts else []


def parse_service_account(job_json: dict) -> str | None:
    """Extract the prod job's service account (schema-agnostic)."""
    return (_find_scalar(job_json, "serviceAccountName")
            or _find_scalar(job_json, "serviceAccount"))


def parse_resource_flags(job_json: dict) -> list[str]:
    """Mirror prod's cpu/memory/timeout/retries so the sandbox job can run a browser.

    A freshly-created Cloud Run job defaults to 512Mi / 600s, which would OOM or
    time out a Chromium scrape (and the inline-OTP wait). Inheriting prod's limits
    keeps the sandbox run faithful.
    """
    flags: list[str] = []
    containers = _find_containers(job_json)
    limits = ((containers[0] if containers else {}).get("resources") or {}).get("limits") or {}
    if limits.get("cpu"):
        flags += ["--cpu", str(limits["cpu"])]
    if limits.get("memory"):
        flags += ["--memory", str(limits["memory"])]
    timeout = _find_scalar(job_json, "timeoutSeconds") or _find_scalar(job_json, "timeout")
    if timeout is not None:
        ts = str(timeout)
        flags += ["--task-timeout", ts if ts.endswith("s") else f"{ts}s"]
    retries = _find_scalar(job_json, "maxRetries")
    if retries is not None:
        flags += ["--max-retries", str(retries)]
    return flags


def parse_env_vars(job_json: dict) -> dict[str, str]:
    """Inherit the prod job's PLAIN (non-secret) env vars as the sandbox base.

    These configure the runtime itself, not the data targets — e.g.
    ``BHAGA_SECRETS_BACKEND=gcp`` (without it the loader falls back to a
    file-based config that doesn't exist in the image → FileNotFoundError),
    ``BHAGA_STATE_BACKEND``, ``GCP_PROJECT``, ``BHAGA_DM_CHANNEL`` (the prod Slack
    bot DM, by design), ``BHAGA_HEADLESS``. Secret-sourced env vars are skipped
    (they ride in via --set-secrets). The sandbox isolation overlay is layered on
    top of this base and always wins.
    """
    base: dict[str, str] = {}
    for container in _find_containers(job_json):
        for entry in container.get("env", []) or []:
            if (entry.get("valueSource") or entry.get("valueFrom") or {}).get("secretKeyRef"):
                continue  # secret — mounted via --set-secrets, not as a literal
            name, value = entry.get("name"), entry.get("value")
            if name and value is not None:
                base[name] = str(value)
    return base


def env_flag_args(env: dict[str, str]) -> list[str]:
    """Render an env dict as a single ``--set-env-vars`` gcloud flag value.

    Uses the ``^@^`` custom delimiter so values containing commas are safe.
    """
    pairs = "@".join(f"{k}={v}" for k, v in sorted(env.items()))
    return ["--set-env-vars", f"^@^{pairs}"]


# ── gcloud I/O ────────────────────────────────────────────────────


def _gcloud(args: list[str], *, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    cmd = ["gcloud", *args, f"--project={PROJECT_ID}"]
    print(f"  $ {' '.join(cmd)}")
    return subprocess.run(cmd, check=check, text=True,
                          capture_output=capture)


def job_exists(job_name: str) -> bool:
    r = _gcloud(["run", "jobs", "describe", job_name, f"--region={REGION}",
                 "--format=value(name)"], check=False, capture=True)
    return r.returncode == 0


def assert_sandbox_bucket(bucket: str) -> None:
    """Verify the sandbox cache bucket exists; fail with remediation if not.

    By least privilege the run service account has GCS *read* (+ object write on
    the sandbox bucket) but NOT project-level bucket-create, so the bucket is a
    one-time operator setup (like the sandbox sheet pool), not a CI action.
    """
    r = _gcloud(["storage", "buckets", "describe", f"gs://{bucket}",
                 "--format=value(name)"], check=False, capture=True)
    if r.returncode == 0:
        print(f"  sandbox bucket exists: gs://{bucket}")
        return
    raise SystemExit(
        f"\nsandbox bucket gs://{bucket} is missing. Create it once (operator):\n"
        f"  gcloud storage buckets create gs://{bucket} \\\n"
        f"    --location={REGION} --uniform-bucket-level-access --project={PROJECT_ID}\n"
        f"  # grant the run SA object read/write on it (objectAdmin), e.g.:\n"
        f"  gcloud storage buckets add-iam-policy-binding gs://{bucket} \\\n"
        f"    --member=serviceAccount:<run-sa> --role=roles/storage.objectAdmin\n"
        f"See RUNBOOK.md §13 (live sandbox run setup)."
    )


def _describe_prod_job() -> dict:
    """Fetch the prod job config (for secret + SA inheritance). {} on failure."""
    r = _gcloud(["run", "jobs", "describe", PROD_JOB_NAME, f"--region={REGION}", "--format=json"],
                check=False, capture=True)
    if r.returncode != 0 or not (r.stdout or "").strip():
        print(f"  WARN: could not read {PROD_JOB_NAME} config — sandbox secrets/SA must be wired manually")
        return {}
    try:
        return json.loads(r.stdout)
    except json.JSONDecodeError:
        return {}


def deploy_sandbox_job(*, image: str, env: dict[str, str], base_job: str = PROD_JOB_NAME,
                       prod_json: dict | None = None) -> None:
    """Create-or-update the sandbox job from the PR image + sandbox env overlay.

    On CREATE the job self-wires by inheriting the prod orchestrator's secret
    bindings + service account + resources (same creds/sizing — only the isolation
    env differs), so there is no separate sandbox secret store and no manual
    wiring. We never point a scheduler at it — execute-on-demand only.
    """
    flags = [f"--region={REGION}", f"--image={image}", *env_flag_args(env)]
    prod = prod_json if prod_json is not None else _describe_prod_job()
    resource_flags = parse_resource_flags(prod)
    if job_exists(SANDBOX_JOB_NAME):
        # Re-mirror sizing on every update, not only on create: prod's limits grow
        # with its data, and a sandbox left at its creation-time size OOMs.
        print(f"  updating existing sandbox job {SANDBOX_JOB_NAME}"
              + (f" (resources/timeout: {' '.join(resource_flags)})" if resource_flags else ""))
        _gcloud(["run", "jobs", "update", SANDBOX_JOB_NAME, *flags, *resource_flags])
        return

    secret_flags = parse_secret_flags(prod)
    if secret_flags:
        n = secret_flags[1].count(",") + 1
        print(f"  inheriting {n} secret binding(s) from {base_job}")
    sa = parse_service_account(prod)
    sa_flags = [f"--service-account={sa}"] if sa else []
    if sa:
        print(f"  inheriting service account {sa}")
    if resource_flags:
        print(f"  inheriting resources/timeout: {' '.join(resource_flags)}")
    print(f"  creating sandbox job {SANDBOX_JOB_NAME} (mirrors {base_job} secrets/SA/resources)")
    _gcloud(["run", "jobs", "create", SANDBOX_JOB_NAME, *flags,
             *secret_flags, *sa_flags, *resource_flags])


def execute_job(*, wait: bool = True) -> int:
    args = ["run", "jobs", "execute", SANDBOX_JOB_NAME, f"--region={REGION}"]
    if wait:
        args.append("--wait")
    r = _gcloud(args, check=False)
    return r.returncode


def _bq_item_line_count(
    refresh_date: str, *, dataset: str = SANDBOX_BQ_DATASET, project: str = PROJECT_ID,
) -> int | None:
    """Row count in ``<dataset>.square_item_lines`` for ``refresh_date`` (date_local).

    Returns the count, or None when BQ can't be queried (no ``bq`` CLI, auth/query
    error). Never raises.
    """
    query = (
        f"SELECT COUNT(*) FROM `{project}.{dataset}.square_item_lines` "
        f"WHERE date_local = '{refresh_date}'"
    )
    try:
        proc = subprocess.run(
            ["bq", "query", "--project_id", project, "--use_legacy_sql=false",
             "--format=csv", "--quiet", query],
            capture_output=True, text=True,
        )
    except (FileNotFoundError, OSError):
        return None
    if proc.returncode != 0:
        return None
    rows = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
    if len(rows) < 2:  # header + value
        return None
    try:
        return int(rows[-1])
    except ValueError:
        return None


def verify_item_sales(refresh_date: str) -> tuple[bool, str]:
    """Post-run gate: assert item-sales data actually landed for the date under test.

    The job can exit 0 while the specific deliverable we're testing never landed
    (e.g. login failed before item-sales). BigQuery is the single source of truth —
    the nightly loads item lines into ``<dataset>.square_item_lines``; GCS is
    deprecated for data loads and is NOT consulted. A 'green' run thus truly means
    item-sales rows are present in BQ for the date. Returns (ok, message).
    """
    bq_rows = _bq_item_line_count(refresh_date)
    if bq_rows is None:
        return False, (f"item-sales verification INCONCLUSIVE — could not query "
                       f"{SANDBOX_BQ_DATASET}.square_item_lines (no bq CLI / auth / query error).")
    if bq_rows <= 0:
        return False, (f"item-sales data NOT available — 0 rows in "
                       f"{SANDBOX_BQ_DATASET}.square_item_lines for {refresh_date} "
                       f"(the run did not produce the item-sales data we're testing).")
    return True, (f"item-sales OK — {bq_rows} row(s) in "
                  f"{SANDBOX_BQ_DATASET}.square_item_lines for {refresh_date} (BQ source of truth).")


def _seed_stale_pending_otp(
    refresh_date: str,
    portals: list[str],
    *,
    hours: int,
    collection: str = SANDBOX_RUNS_COLLECTION,
) -> str:
    """Plant a stale pending-OTP checkpoint in the sandbox Firestore collection.

    Sets ``requested_at`` to ``<now - hours>`` so the checkpoint is clearly stale
    (past the 48h cap). Returns the seeded ``requested_at`` ISO string so the
    caller can compare against it in ``verify_otp_reprompt``.

    Requires ``BHAGA_STATE_BACKEND=firestore`` (set by the CI workflow job env)
    and GCP auth (WIF). Temporarily overrides ``BHAGA_FIRESTORE_COLLECTION`` to
    ``collection`` so ``state_adapter`` writes to the sandbox collection, not prod.
    """
    import datetime as _dt
    from zoneinfo import ZoneInfo
    from skills.bhaga_config import state_adapter  # lazy: GCP deps

    CT = ZoneInfo("America/Chicago")
    seeded_at = (_dt.datetime.now(CT) - _dt.timedelta(hours=hours)).isoformat()
    refresh_date_obj = _dt.date.fromisoformat(refresh_date)

    old_collection = os.environ.get("BHAGA_FIRESTORE_COLLECTION")
    old_run_env = os.environ.get("BHAGA_RUN_ENV")
    try:
        os.environ["BHAGA_FIRESTORE_COLLECTION"] = collection
        os.environ["BHAGA_RUN_ENV"] = "sandbox"
        state_adapter.save_pending_otp(
            refresh_date_obj, portals, requested_at=seeded_at, agent="bhaga",
        )
    finally:
        if old_collection is None:
            os.environ.pop("BHAGA_FIRESTORE_COLLECTION", None)
        else:
            os.environ["BHAGA_FIRESTORE_COLLECTION"] = old_collection
        if old_run_env is None:
            os.environ.pop("BHAGA_RUN_ENV", None)
        else:
            os.environ["BHAGA_RUN_ENV"] = old_run_env

    print(f"[sandbox_live_run] seeded stale pending_otp: date={refresh_date} "
          f"portals={portals} requested_at={seeded_at} collection={collection}")
    return seeded_at


def verify_otp_reprompt(
    refresh_date: str,
    seeded_at: str,
    *,
    collection: str = SANDBOX_RUNS_COLLECTION,
    get_pending=None,
) -> tuple[bool, str]:
    """Verify that daily_refresh re-saved a fresh pending_otp checkpoint.

    PASS iff the checkpoint in ``collection`` for ``refresh_date`` has a
    ``requested_at`` that advanced past ``seeded_at`` AND ``ready_received`` is
    False. This proves that ``otp_gate.evaluate`` returned ``EXIT_PENDING
    first_request=True`` and ``daily_refresh`` re-saved a fresh checkpoint — not
    silently deferred to the stale one.

    ``get_pending`` can be injected for unit tests; defaults to the real
    ``state_adapter.get_pending_otp`` reading the sandbox Firestore collection.
    """
    import datetime as _dt
    from zoneinfo import ZoneInfo

    refresh_date_obj = _dt.date.fromisoformat(refresh_date)

    if get_pending is None:
        from skills.bhaga_config import state_adapter  # lazy: GCP deps
        old_collection = os.environ.get("BHAGA_FIRESTORE_COLLECTION")
        try:
            os.environ["BHAGA_FIRESTORE_COLLECTION"] = collection
            pending = state_adapter.get_pending_otp(refresh_date_obj)
        finally:
            if old_collection is None:
                os.environ.pop("BHAGA_FIRESTORE_COLLECTION", None)
            else:
                os.environ["BHAGA_FIRESTORE_COLLECTION"] = old_collection
    else:
        pending = get_pending(refresh_date_obj)

    if pending is None:
        return False, (
            f"otp_reprompt FAIL — no pending_otp checkpoint found in "
            f"'{collection}' for {refresh_date} after the run. "
            "Expected daily_refresh to re-save a fresh checkpoint."
        )
    if pending.get("ready_received"):
        return False, (
            "otp_reprompt FAIL — ready_received=True in checkpoint; "
            "expected False (no READY was sent in this test run)."
        )
    requested_at_str = pending.get("requested_at", "")
    CT = ZoneInfo("America/Chicago")
    try:
        seeded_dt = _dt.datetime.fromisoformat(seeded_at)
        new_dt = _dt.datetime.fromisoformat(requested_at_str)
        if seeded_dt.tzinfo is None:
            seeded_dt = seeded_dt.replace(tzinfo=CT)
        if new_dt.tzinfo is None:
            new_dt = new_dt.replace(tzinfo=CT)
        if new_dt <= seeded_dt:
            return False, (
                f"otp_reprompt FAIL — checkpoint requested_at ({requested_at_str!r}) "
                f"did NOT advance past seeded_at ({seeded_at!r}). "
                "daily_refresh deferred to the stale checkpoint instead of re-saving."
            )
    except (ValueError, TypeError) as exc:
        return False, f"otp_reprompt FAIL — could not parse timestamps: {exc}"

    return True, (
        f"otp_reprompt PASS — fresh checkpoint saved: requested_at={requested_at_str!r} "
        f"(advanced past seeded_at={seeded_at!r}), ready_received=False. "
        "BHAGA_OTP_REQUIRE_READY+FORCE_REQUEST triggered re-prompt correctly on real Cloud Run + Firestore."
    )


def verify_nightly_autostart(
    refresh_date: str,
    *,
    collection: str = SANDBOX_RUNS_COLLECTION,
) -> tuple[bool, str]:
    """Post-run gate for the nightly-autostart scenario (PR #94 evidence).

    Asserts that daily_refresh ran with the new inline-autostart gate default:
    - No pending_otp checkpoint was written to Firestore (gate returned PROCEED
      immediately, no READY ping posted).
    - The job exited 0 (ensured by the caller — a non-zero rc fails before here).
    """
    import datetime as _dt
    import os as _os

    # Temporarily override the Firestore collection to the sandbox collection.
    orig = _os.environ.get("BHAGA_FIRESTORE_COLLECTION")
    try:
        _os.environ["BHAGA_FIRESTORE_COLLECTION"] = collection
        from skills.bhaga_config.state_adapter import get_pending_otp

        refresh_date_obj = _dt.date.fromisoformat(refresh_date)
        pending = get_pending_otp(refresh_date_obj)
    finally:
        if orig is None:
            _os.environ.pop("BHAGA_FIRESTORE_COLLECTION", None)
        else:
            _os.environ["BHAGA_FIRESTORE_COLLECTION"] = orig

    if pending is not None:
        return False, (
            f"nightly_autostart FAIL — a pending_otp checkpoint WAS written to "
            f"'{collection}' for {refresh_date}. Expected none: inline-autostart "
            "gate should return PROCEED without saving any checkpoint or posting READY."
        )
    return True, (
        "nightly_autostart PASS — no pending_otp checkpoint in Firestore for "
        f"{refresh_date}: otp_gate.evaluate returned PROCEED inline (no READY ping, "
        "no checkpoint). Inline-autostart default confirmed on real Cloud Run + Firestore."
    )


def _write_evidence(path: str, *, run_label: str, refresh_date: str, rc: int,
                    verify_msg: str = "") -> None:
    """Emit a markdown summary the workflow posts back as a PR comment."""
    status = "✅ passed" if rc == 0 else f"❌ failed (rc={rc})"
    evidence = f"gs://{SANDBOX_CACHE_WRITE_BUCKET}/{refresh_date}/evidence/"
    body = (
        f"### BHAGA live sandbox run — {status}\n\n"
        f"- **scenario / label:** `{run_label}`\n"
        f"- **date:** `{refresh_date}`\n"
        f"- **job:** `{SANDBOX_JOB_NAME}` (image deployed from this branch)\n"
        f"- **isolation:** staging sheets · write bucket `{SANDBOX_CACHE_WRITE_BUCKET}` · "
        f"collection `{SANDBOX_RUNS_COLLECTION}` (reads prod, writes sandbox)\n"
        f"- **failure evidence (if any):** `{evidence}` (screenshot + DOM + meta)\n"
    )
    if verify_msg:
        body += f"- **verification:** {verify_msg}\n"
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(body)
    print(f"[sandbox_live_run] wrote evidence summary → {path}")


# ── Orchestration ─────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    cli = argparse.ArgumentParser(description=__doc__,
                                  formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--store", default="palmetto")
    cli.add_argument("--pr-number", type=int, required=True)
    cli.add_argument("--pr-label", required=True,
                     help="Human PR label shown in the sandbox OTP prompt (e.g. branch/PR title).")
    cli.add_argument("--refresh-date", required=True, help="Business date to reproduce (YYYY-MM-DD).")
    cli.add_argument("--image", required=True,
                     help="Fully-qualified orchestrator image built from the PR branch.")
    cli.add_argument("--no-execute", action="store_true",
                     help="Provision + deploy the sandbox job but do not run it (dry deploy).")
    cli.add_argument("--keep", action="store_true",
                     help="Do not release the sandbox slot afterwards (debugging).")
    cli.add_argument("--evidence-file",
                     help="Write a markdown evidence summary here (for the PR comment).")
    cli.add_argument("--skip", default="",
                     help="Comma-separated pipeline steps to skip so the run is focused "
                          "(e.g. 'adp,reviews,model' for a Square-only scenario).")
    cli.add_argument("--verify",
                     choices=["item_sales", "otp_reprompt", "nightly_autostart"],
                     default=None,
                     help="Post-run verification gate; fails the run if the deliverable is absent.")
    cli.add_argument("--otp-force-request", action="store_true",
                     help="Set BHAGA_OTP_REQUIRE_READY=1 + BHAGA_OTP_FORCE_REQUEST=1 so "
                          "otp_gate.evaluate exercises the real READY checkpoint-and-resume "
                          "force re-prompt path instead of the inline default.")
    cli.add_argument("--gate-only-autostart", action="store_true",
                     help="Omit all three OTP env vars (ASSUME_READY / REQUIRE_READY / "
                          "FORCE_REQUEST) so the new inline-autostart default activates: "
                          "gate returns PROCEED immediately, no READY ping. Use with "
                          "--verify nightly_autostart.")
    cli.add_argument("--seed-stale-otp-hours", type=int, default=0, metavar="N",
                     help="Before executing the job, seed a stale pending_otp checkpoint "
                          "in sandbox_runs with requested_at=<now-N h>. Use with "
                          "--otp-force-request to prove the re-prompt fires on a stale "
                          "unanswered marker (e.g. --seed-stale-otp-hours 72). "
                          "Requires BHAGA_STATE_BACKEND=firestore.")
    cli.add_argument("--from", dest="window_from", default=None, metavar="DATE",
                     help="Unified backfill window START (YYYY-MM-DD). Injected as "
                          "BHAGA_WINDOW_FROM into the sandbox job env so daily_refresh "
                          "fans it out to Square/ADP/reviews.")
    cli.add_argument("--to", dest="window_to", default=None, metavar="DATE",
                     help="Unified backfill window END (YYYY-MM-DD). Injected as "
                          "BHAGA_WINDOW_TO into the sandbox job env. Should match "
                          "--refresh-date for a closed backfill window.")
    cli.add_argument("--fresh-scrape", action="store_true",
                     help="Point the cache READ bucket at the empty sandbox bucket so "
                          "the run cannot reuse prod's cached scrape files — it must "
                          "hit the actual upstream sources. Use for a BQ-from-scratch "
                          "backfill (data must come from real portals, not GCS/Sheets).")
    cli.add_argument("--sheet-from-bq", action="store_true",
                     help="Run the BQ-canonical model path (BHAGA_SHEET_FROM_BQ=1): "
                          "materialize_model_bq from BQ raw, then render the Sheet from "
                          "the BQ model — instead of the legacy update_model_sheet that "
                          "reads raw Sheets. Required to prove BQ as the source of truth.")
    args = cli.parse_args(argv)

    skip_steps = [s.strip() for s in args.skip.split(",") if s.strip()]
    run_label = f"PR#{args.pr_number} {args.pr_label}"

    print(f"[sandbox_live_run] provisioning slot for {run_label} ...")
    prov = sandbox_provision.provision(store=args.store, pr_number=args.pr_number)
    ids = prov["ids"]

    # Read prod once: its plain env vars seed the sandbox base (runtime config like
    # BHAGA_SECRETS_BACKEND=gcp), and its secret/SA/resource bindings are inherited
    # on create. The isolation overlay is layered on top and always wins.
    prod_json = _describe_prod_job()
    base_env = parse_env_vars(prod_json)
    if base_env:
        print(f"[sandbox_live_run] inheriting {len(base_env)} prod plain env var(s): "
              f"{', '.join(sorted(base_env))}")

    env = build_sandbox_env(
        staging_ids=ids,
        refresh_date=args.refresh_date,
        store=args.store,
        run_label=run_label,
        base_env=base_env,
        skip_steps=skip_steps,
        window_from=args.window_from,
        window_to=args.window_to,
        fresh_scrape=args.fresh_scrape,
        sheet_from_bq=args.sheet_from_bq,
        otp_force_request=args.otp_force_request,
        gate_only_autostart=args.gate_only_autostart,
    )
    if skip_steps:
        print(f"[sandbox_live_run] scenario scoped — skipping steps: {', '.join(skip_steps)}")
    if args.otp_force_request:
        print("[sandbox_live_run] otp_force_request ON — assume-ready dropped, "
              "BHAGA_OTP_REQUIRE_READY=1 + BHAGA_OTP_FORCE_REQUEST=1 set; "
              "real otp_gate READY checkpoint-and-resume path active")
    if args.gate_only_autostart:
        print("[sandbox_live_run] gate_only_autostart ON — all OTP env vars omitted; "
              "new inline-autostart default active (no READY ping, PROCEED immediately)")
    assert_sandbox_isolation(env)  # fail loud BEFORE any deploy/execute
    print("[sandbox_live_run] isolation pre-flight OK (sheets/cache/firestore all sandbox)")

    try:
        assert_sandbox_bucket(SANDBOX_CACHE_WRITE_BUCKET)

        # Seed a stale pending_otp checkpoint BEFORE the job runs so the job
        # finds an unanswered marker and exercises the force re-prompt branch.
        seeded_at: str | None = None
        if args.seed_stale_otp_hours > 0:
            print(f"[sandbox_live_run] seeding stale pending_otp ({args.seed_stale_otp_hours}h old) "
                  f"in '{SANDBOX_RUNS_COLLECTION}' for {args.refresh_date} ...")
            seeded_at = _seed_stale_pending_otp(
                args.refresh_date, ["Square"],
                hours=args.seed_stale_otp_hours,
            )

        deploy_sandbox_job(image=args.image, env=env, prod_json=prod_json)
        print(f"[sandbox_live_run] deployed {SANDBOX_JOB_NAME} @ {args.image}")

        if args.no_execute:
            print("[sandbox_live_run] --no-execute: stopping after deploy.")
            return 0

        print(f"[sandbox_live_run] executing {SANDBOX_JOB_NAME} for {args.refresh_date} "
              f"(OTP prompt will be labeled '{run_label}') ...")
        rc = execute_job(wait=True)
        print(f"[sandbox_live_run] job execution finished rc={rc}")

        # Post-run verification gate: a run is only a PASS if the deliverable
        # under test actually landed. Catches "job exited 0 but item-sales data
        # wasn't available" (e.g. login failed before the item-sales download).
        verify_msg = ""
        if args.verify == "item_sales":
            ok, verify_msg = verify_item_sales(args.refresh_date)
            print(f"[sandbox_live_run] verify(item_sales): {verify_msg}")
            if not ok and rc == 0:
                rc = 2  # deliverable missing → fail loud despite a 0 job exit
        elif args.verify == "otp_reprompt":
            ok, verify_msg = verify_otp_reprompt(args.refresh_date, seeded_at or "")
            print(f"[sandbox_live_run] verify(otp_reprompt): {verify_msg}")
            if not ok and rc == 0:
                rc = 2  # re-prompt did not fire → fail loud despite a 0 job exit
        elif args.verify == "nightly_autostart":
            ok, verify_msg = verify_nightly_autostart(args.refresh_date)
            print(f"[sandbox_live_run] verify(nightly_autostart): {verify_msg}")
            if not ok and rc == 0:
                rc = 2  # checkpoint found → inline-autostart did not activate

        if args.evidence_file:
            _write_evidence(args.evidence_file, run_label=run_label,
                            refresh_date=args.refresh_date, rc=rc, verify_msg=verify_msg)
        return rc
    finally:
        if not args.keep:
            try:
                sandbox_provision.teardown(store=args.store, pr_number=args.pr_number)
            except Exception as exc:  # noqa: BLE001
                print(f"[sandbox_live_run] WARN: slot teardown failed: {exc}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
