#!/usr/bin/env python3
"""Prod operations for agents without GCP identity; no operator approval step.

A `/prod-ops …` PR comment runs `.github/workflows/prod-ops.yml` at once in Environment
`prod-auto` (no reviewer; its deployment list and the PR replies are the audit log). The
operator's only gate is PR approval. `tier()` labels each op in the reply:
- safe — cannot change data the operator relies on (read-only, additive migrations,
  an ADP read sync, an ADP schedule dry run after its no-write tests pass on the PR head).
- changes-prod — everything else; called out so the operator can see what touched prod.

    /prod-ops whoami                                  # no mutation — proves the approval flow
    /prod-ops console-env set CONSOLE_FOO=1 BAR=x     # operator-console runtime flags
    /prod-ops console-env unset CONSOLE_FOO
    /prod-ops run-job bhaga-daily-refresh [REFRESH_DATE=2026-10-10 …]
                                                      # waits until the job image tag == main HEAD
                                                      # (PROD_OPS_SKIP_DEPLOY_WAIT=1 to skip).
                                                      # safe when it is one ADP read sync, e.g.
                                                      # BHAGA_ADP_HIRE_DATES=1 (also on run-job-pr)
    /prod-ops apply-migrations                        # core.datastore.ensure_schema() from the PR head
                                                      # (PROD_OPS_CODE_ROOT); safe when every migration
                                                      # new vs main is additive
    /prod-ops experienced-staff Ana Ben …             # new scheduling-rules version with these as the
                                                      # new-hire training experienced staff (first names)
    /prod-ops training-trainer Wing closers-only      # add Wing as experienced, unmark trained, set
                                                      # trainsOnly (openers-only | closers-only | both)
    /prod-ops shift-windows Ana 09:00-17:00 16:00-20:30 [days=Mon,Tue]
                                                      # new scheduling-rules version: Ana's shifts must
                                                      # fit inside one window (first name; all days default)
    /prod-ops clear-weeks 2026-11-09 2026-11-29 [limit=1] [dry-run]
                                                      # delete every ADP shift (published, draft, open) in the
                                                      # dates: queue one Apply batch + start the ADP job;
                                                      # limit=N = first N assigned only (canary); dry-run is safe
    /prod-ops solo-premium-end 2027-01-04 [store=houston]  # solo-shift premium stops on that date (exclusive),
                                                      # both stores unless store= ; `clear` = open-ended
    /prod-ops premium-pay add 2026-12-24 2026-12-25 18.25 "Holiday 2026" store=palmetto
    /prod-ops premium-pay delete <rule_id> store=houston  # premium pay rule (#642): everyone earns at least
                                                      # the rate on those dates; history kept
    /prod-ops run-job-pr bhaga-daily-refresh [KEY=v …] # PR comments only: build the PR head's image,
                                                      # copy the job as <job>-pr<N> on it, run once, delete the copy.
                                                      # Cloud Agent comments post as cursor[bot]; the guard accepts that login.

`plan` prints exactly what will run (posted on the PR first); `run` executes it.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

PROJECT = "jarvis-bhaga-prod"
REGION = "us-central1"
CONSOLE_SERVICE = "operator-console"
REPO_ROOT = Path(__file__).resolve().parent.parent
REGISTRY = f"{REGION}-docker.pkg.dev/{PROJECT}/jarvis-images"
# Jobs whose PR image `docker build .` at the repo root produces.
_PR_IMAGES = {"bhaga-daily-refresh": "bhaga-orchestrator"}
# Set by Cloud Run on the source job; a new job must not inherit them.
_SYSTEM_ANNOTATIONS = {
    "run.googleapis.com/creator", "run.googleapis.com/lastModifier", "run.googleapis.com/operation-id",
    "run.googleapis.com/client-name", "run.googleapis.com/client-version",
}

_KEY = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
_JOB = re.compile(r"^[a-z][a-z0-9-]{0,62}$")
_FIRST_NAME = re.compile(r"^[A-Za-z][A-Za-z'-]{0,30}$")
_WINDOW = re.compile(r"^\d{2}:\d{2}-\d{2}:\d{2}$")
_DAYS = re.compile(r"^[A-Za-z]{3}(,[A-Za-z]{3}){0,6}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_RATE = re.compile(r"^\d{1,3}(\.\d{1,2})?$")
_RULE_ID = re.compile(r"^[0-9a-f-]{8,64}$")
_LABEL = re.compile(r"^[\w .,'&()#/-]{1,60}$")
# Set by the deploy workflow; changing them here would desync prod from git.
_DEPLOY_OWNED = {"BQ_PROJECT", "BQ_DATASET", "PLAID_ENV", "PLAID_WEBHOOK_URL", "CONSOLE_PREVIEW"}
# A safe run-job-pr may set only these, and must be an `apply` dry run: any other key
# could steer the job off the dry-run path.
_DRY_RUN_ENV = {"BHAGA_ADP_SCHEDULE_WRITE", "BHAGA_SCHEDULE_DRY_RUN", "BHAGA_SCHEDULE_CHANGES", "BHAGA_STORE"}
# Each makes daily_refresh log in, read ADP and upsert BQ from it, then exit — what the nightly
# and the console's Sync ADP button already run. Payroll drafts, schedule writes,
# punch fixes and unavailability approvals are separate keys and are labelled changes-prod.
_ADP_READ_SYNCS = {"BHAGA_ADP_HIRE_DATES", "BHAGA_ADP_SYNC_ALL", "BHAGA_ADP_SCHEDULE_ONLY", "BHAGA_ADP_TIMECARD_ONLY"}
# Run on the PR head first: they pin that --dry-run walks the ADP wizards and saves nothing.
_DRY_RUN_TESTS = [sys.executable, "-m", "unittest", "agents.bhaga.scripts.test_adp_schedule_write",
                  "skills.adp_run_automation.test_unavailability_write_backend"]
# Anything that can lose or rewrite rows. Over-matching only costs an approval.
_DESTRUCTIVE_SQL = re.compile(
    r"\b(DROP|DELETE|UPDATE|MERGE|TRUNCATE)\b|OR\s+REPLACE\s+TABLE|EXPIRATION|EXECUTE\s+IMMEDIATE", re.I)


class RequestError(ValueError):
    pass


def _is_date(text: str) -> bool:
    try:
        dt.date.fromisoformat(text)
    except ValueError:
        return False
    return True


def _pairs(tokens: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for t in tokens:
        k, sep, v = t.partition("=")
        if not sep or not _KEY.match(k):
            raise RequestError(f"expected KEY=value, got {t!r}")
        if "," in v:
            raise RequestError(f"{k}: commas are not allowed in values")
        out[k] = v
    return out


def parse_comment(body: str) -> dict:
    first = (body or "").strip().splitlines()[0] if (body or "").strip() else ""
    if not first.startswith("/prod-ops"):
        raise RequestError("comment must start with /prod-ops")
    argv = shlex.split(first)[1:]
    if not argv:
        raise RequestError("missing operation: whoami | console-env | run-job | apply-migrations | experienced-staff | training-trainer | shift-windows | clear-weeks | solo-premium-end | premium-pay")
    op, rest = argv[0], argv[1:]
    if op in ("whoami", "apply-migrations"):
        if rest:
            raise RequestError(f"{op} takes no arguments")
        return {"op": op}
    if op == "console-env":
        if not rest or rest[0] not in ("set", "unset") or len(rest) < 2:
            raise RequestError("console-env set KEY=value … | console-env unset KEY …")
        if rest[0] == "set":
            env = _pairs(rest[1:])
            keys = list(env)
        else:
            keys = rest[1:]
            env = {}
            for k in keys:
                if not _KEY.match(k):
                    raise RequestError(f"invalid key {k!r}")
        owned = sorted(set(keys) & _DEPLOY_OWNED)
        if owned:
            raise RequestError(f"{owned} are owned by operator-console-deploy.yml — change them in git")
        return {"op": op, "action": rest[0], "env": env, "keys": keys}
    if op == "run-job":
        if not rest or not _JOB.match(rest[0]):
            raise RequestError("run-job <job-name> [KEY=value …]")
        return {"op": op, "job": rest[0], "env": _pairs(rest[1:])}
    if op == "run-job-pr":
        if not rest or rest[0] not in _PR_IMAGES:
            raise RequestError(f"run-job-pr <job> [KEY=value …]; job is one of {sorted(_PR_IMAGES)}")
        return {"op": op, "job": rest[0], "env": _pairs(rest[1:])}
    if op == "experienced-staff":
        if not rest or not all(_FIRST_NAME.match(n) for n in rest):
            raise RequestError("experienced-staff <FirstName> … (first names only, resolved against the ADP Directory)")
        return {"op": op, "names": rest}
    if op == "training-trainer":
        kinds = {"openers-only", "closers-only", "both"}
        if len(rest) != 2 or not _FIRST_NAME.match(rest[0]) or rest[1] not in kinds:
            raise RequestError("training-trainer <FirstName> openers-only|closers-only|both")
        return {"op": op, "name": rest[0], "kind": rest[1]}
    if op == "shift-windows":
        days = [t for t in rest[1:] if t.startswith("days=")]
        windows = [t for t in rest[1:] if not t.startswith("days=")]
        if (not rest or not _FIRST_NAME.match(rest[0]) or not 1 <= len(windows) <= 4
                or not all(_WINDOW.match(w) for w in windows) or len(days) > 1
                or (days and not _DAYS.match(days[0][5:]))):
            raise RequestError("shift-windows <FirstName> HH:MM-HH:MM … (1–4 windows) [days=Mon,Tue,…]")
        return {"op": op, "name": rest[0], "windows": windows, "days": days[0][5:] if days else None}
    if op == "solo-premium-end":
        stores = [t[6:] for t in rest[1:] if t.startswith("store=")]
        if (not rest or not (rest[0] == "clear" or (_DATE.match(rest[0]) and _is_date(rest[0])))
                or len(stores) > 1 or len(rest) - 1 != len(stores)
                or (stores and stores[0] not in ("palmetto", "houston"))):
            raise RequestError("solo-premium-end <YYYY-MM-DD|clear> [store=palmetto|houston]")
        return {"op": op, "value": rest[0], "store": stores[0] if stores else None}
    if op == "premium-pay":
        stores = [t[6:] for t in rest if t.startswith("store=")]
        args = [t for t in rest if not t.startswith("store=")]
        usage = ('premium-pay add <YYYY-MM-DD> <YYYY-MM-DD> <rate> "<label>" store=palmetto|houston'
                 " | premium-pay delete <rule_id> store=palmetto|houston")
        if len(stores) != 1 or stores[0] not in ("palmetto", "houston"):
            raise RequestError(usage)
        if args[:1] == ["add"] and len(args) == 5:
            first, last, rate, label = args[1:]
            if (all(_DATE.match(d) and _is_date(d) for d in (first, last)) and first <= last
                    and _RATE.match(rate) and _LABEL.match(label)):
                return {"op": op, "action": "add", "store": stores[0], "first": first, "last": last,
                        "rate": rate, "label": label}
        if args[:1] == ["delete"] and len(args) == 2 and _RULE_ID.match(args[1]):
            return {"op": op, "action": "delete", "store": stores[0], "rule_id": args[1]}
        raise RequestError(usage)
    if op == "clear-weeks":
        dates, opts = rest[:2], rest[2:]
        limit = [t[6:] for t in opts if t.startswith("limit=")]
        if (len(dates) != 2 or not all(_DATE.match(d) and _is_date(d) for d in dates)
                or any(t != "dry-run" and not t.startswith("limit=") for t in opts)
                or len(limit) > 1 or (limit and not limit[0].isdigit()) or opts.count("dry-run") > 1):
            raise RequestError("clear-weeks <from YYYY-MM-DD> <through YYYY-MM-DD> [limit=N] [dry-run]")
        return {"op": op, "from": dates[0], "through": dates[1], "limit": int(limit[0]) if limit else 0,
                "dry_run": "dry-run" in opts}
    raise RequestError(f"unknown operation {op!r}")


def _env_flag(env: dict[str, str]) -> list[str]:
    return ["--update-env-vars=" + ",".join(f"{k}={v}" for k, v in env.items())] if env else []


def pr_job(req: dict, pr: str) -> tuple[str, str]:
    """(copy job name, PR image) for a run-job-pr request."""
    return f"{req['job']}-pr{pr}", f"{REGISTRY}/{_PR_IMAGES[req['job']]}:pr{pr}-verify"


def clone_job_spec(spec: dict, name: str, image: str) -> dict:
    """The exported job spec renamed to `name` and running `image`; settings, SA and secrets unchanged."""
    meta = spec["metadata"]
    meta["name"] = name
    for key in ("uid", "resourceVersion", "generation", "creationTimestamp", "selfLink"):
        meta.pop(key, None)
    for m in (meta, spec["spec"]["template"].get("metadata") or {}):
        notes = m.get("annotations") or {}
        for key in _SYSTEM_ANNOTATIONS & set(notes):
            del notes[key]
    spec.pop("status", None)
    containers = spec["spec"]["template"]["spec"]["template"]["spec"]["containers"]
    containers[0]["image"] = image
    return spec


def clone_job(source: str, name: str, image: str) -> int:
    # Imported here: the workflow's guard job plans with a bare python3 (no requirements installed).
    import yaml  # noqa: PLC0415

    loc = [f"--region={REGION}", f"--project={PROJECT}"]
    out = subprocess.run(["gcloud", "run", "jobs", "describe", source, *loc, "--format=export"],
                         capture_output=True, text=True, check=True).stdout
    path = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / f"{name}.yaml"
    path.write_text(yaml.safe_dump(clone_job_spec(yaml.safe_load(out), name, image)))
    return subprocess.run(["gcloud", "run", "jobs", "replace", str(path), *loc, "--quiet"]).returncode


def expected_deploy_sha(*, repo_root: Path | None = None) -> str:
    """SHA the Cloud Run job image tag must match (main tip after merge).

    Prefer ``PROD_OPS_EXPECT_SHA`` (tests / explicit pin). Otherwise the Actions
    checkout of ``main`` (``GITHUB_SHA``). Last resort: ``git rev-parse HEAD``.
    """
    pinned = (os.environ.get("PROD_OPS_EXPECT_SHA") or "").strip()
    if pinned:
        return pinned
    sha = (os.environ.get("GITHUB_SHA") or "").strip()
    if sha:
        return sha
    root = repo_root or REPO_ROOT
    out = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "HEAD"],
        capture_output=True, text=True, check=True,
    )
    return out.stdout.strip()


# Cloud Run Jobs nest the container under template.spec.template.spec (task template).
# Same path as deploy.yml "Verify deployed units". The shallower
# spec.template.spec.containers[0].image returns empty and broke every /prod-ops run-job
# after #468 (#471).
_JOB_IMAGE_FORMAT = "value(spec.template.spec.template.spec.containers[0].image)"


def job_image_tag(job: str) -> str:
    """Image tag currently configured on a Cloud Run Job (after the final ':')."""
    loc = [f"--region={REGION}", f"--project={PROJECT}"]
    out = subprocess.run(
        ["gcloud", "run", "jobs", "describe", job, *loc, f"--format={_JOB_IMAGE_FORMAT}"],
        capture_output=True, text=True, check=True,
    )
    image = (out.stdout or "").strip()
    if not image or ":" not in image:
        err = (out.stderr or "").strip()
        raise RequestError(
            f"could not read image for job {job!r}: {image!r}"
            + (f" stderr={err[:300]!r}" if err else "")
        )
    return image.rsplit(":", 1)[-1]


def wait_for_deployed_job(
    job: str,
    expect_sha: str,
    *,
    timeout_s: int | None = None,
    poll_s: int | None = None,
) -> None:
    """Block until ``job``'s image tag equals ``expect_sha`` (post-merge deploy catch-up).

    Prevents `/prod-ops run-job` from racing ``deploy.yml`` and executing yesterday's
    container. Escape hatch: ``PROD_OPS_SKIP_DEPLOY_WAIT=1`` (ops only).
    """
    timeout_s = int(os.environ.get("PROD_OPS_DEPLOY_WAIT_S", "1200")) if timeout_s is None else timeout_s
    poll_s = int(os.environ.get("PROD_OPS_DEPLOY_POLL_S", "15")) if poll_s is None else poll_s
    deadline = time.monotonic() + timeout_s
    while True:
        tag = job_image_tag(job)
        if tag == expect_sha:
            print(f"prod-ops: deployed {job} image tag={tag} matches expect={expect_sha}", flush=True)
            return
        remaining = int(deadline - time.monotonic())
        if remaining <= 0:
            raise RequestError(
                f"{job} still on image tag={tag}, want {expect_sha} "
                f"(deploy.yml not finished? waited {timeout_s}s)"
            )
        print(
            f"prod-ops: waiting for deploy — {job} tag={tag}, want {expect_sha} "
            f"({remaining}s left)",
            flush=True,
        )
        time.sleep(poll_s)


def commands(req: dict, pr: str | None = None) -> list[list[str]]:
    loc = [f"--region={REGION}", f"--project={PROJECT}"]
    op = req["op"]
    if op == "run-job-pr":
        if not pr:
            raise RequestError("run-job-pr only runs from a PR comment (it builds that PR's head)")
        name, image = pr_job(req, pr)
        return [
            ["gcloud", "auth", "configure-docker", f"{REGION}-docker.pkg.dev", "--quiet"],
            ["docker", "build", "-t", image, "."],
            ["docker", "push", image],
            [sys.executable, str(Path(__file__).resolve()), "clone-job", req["job"], name, image],
            ["gcloud", "run", "jobs", "execute", name, *loc, "--wait", *_env_flag(req["env"])],
        ]
    if op == "whoami":
        return [["gcloud", "auth", "list", "--filter=status:ACTIVE", "--format=value(account)"]]
    if op == "console-env":
        if req["action"] == "set":
            flag = "--update-env-vars=" + ",".join(f"{k}={v}" for k, v in req["env"].items())
        else:
            flag = "--remove-env-vars=" + ",".join(req["keys"])
        return [["gcloud", "run", "services", "update", CONSOLE_SERVICE, *loc, flag, "--quiet"]]
    if op == "run-job":
        # Wait for deploy.yml to pin the job image to main HEAD before execute —
        # otherwise a post-merge /prod-ops races and runs the previous container.
        cmds: list[list[str]] = []
        if os.environ.get("PROD_OPS_SKIP_DEPLOY_WAIT") != "1":
            cmds.append([sys.executable, str(Path(__file__).resolve()), "wait-deploy", req["job"]])
        cmds.append(
            ["gcloud", "run", "jobs", "execute", req["job"], *loc, "--async", *_env_flag(req["env"])]
        )
        return cmds
    if op == "apply-migrations":
        return [[sys.executable, "-c",
                 "from core.datastore import ensure_schema; print('applied:', ensure_schema() or 'none')"]]
    if op == "experienced-staff":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        return [[sys.executable, "-m", "agents.bhaga.scripts.set_experienced_staff", "--by", by, *req["names"]]]
    if op == "training-trainer":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        return [[sys.executable, "-m", "agents.bhaga.scripts.set_training_trainer", "--by", by,
                 req["name"], req["kind"]]]
    if op == "shift-windows":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        days = ["--days", req["days"]] if req["days"] else []
        return [[sys.executable, "-m", "agents.bhaga.scripts.set_shift_windows", "--by", by, *days,
                 req["name"], *req["windows"]]]
    if op == "solo-premium-end":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        store = ["--store", req["store"]] if req["store"] else []
        return [[sys.executable, "-m", "agents.bhaga.scripts.set_solo_premium_end", "--by", by, *store,
                 req["value"]]]
    if op == "premium-pay":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        head = [sys.executable, "-m", "agents.bhaga.scripts.set_premium_pay_rule", "--store", req["store"],
                "--by", by]
        if req["action"] == "add":
            return [[*head, "add", req["first"], req["last"], req["rate"], req["label"]]]
        return [[*head, "delete", req["rule_id"]]]
    if op == "clear-weeks":
        by = f"prod-ops PR #{pr}" if pr else "prod-ops"
        extra = (["--limit", str(req["limit"])] if req["limit"] else []) + (["--dry-run"] if req["dry_run"] else [])
        return [[sys.executable, "-m", "agents.bhaga.scripts.clear_adp_weeks", "--by", by, *extra,
                 req["from"], req["through"]]]
    raise RequestError(f"unknown operation {op!r}")


def cleanup(req: dict, pr: str | None) -> list[list[str]]:
    """Run once the copy step has started, even when a later command failed: the copy never outlives its run."""
    if req["op"] != "run-job-pr" or not pr:
        return []
    name, _ = pr_job(req, pr)
    return [["gcloud", "run", "jobs", "delete", name, f"--region={REGION}", f"--project={PROJECT}", "--quiet"]]


def dump_failed_job(name: str) -> None:
    """Print the copy's last execution status before cleanup deletes it.

    Never the job's log lines: this output is a public Actions log and job logs carry
    employee names and wages. Read them encrypted with `/prod-read logs --job <name>`.
    """
    loc = [f"--region={REGION}", f"--project={PROJECT}"]
    listed = subprocess.run(
        ["gcloud", "run", "jobs", "executions", "list", f"--job={name}", *loc,
         "--limit=1", "--format=json(name,status)"],
        capture_output=True, text=True,
    )
    print(f"prod-ops: last execution: {(listed.stdout or listed.stderr).strip()}", flush=True)
    print(f"prod-ops: job logs → `/prod-read logs --job {name} --since 2h`", flush=True)


def _changed_vs_main(code_root: Path, pattern: str) -> list[Path]:
    """Files under code_root matching pattern that main (REPO_ROOT) lacks or has with different bytes."""
    out = []
    for p in sorted(code_root.glob(pattern)):
        base = REPO_ROOT / p.relative_to(code_root)
        if not base.is_file() or base.read_bytes() != p.read_bytes():
            out.append(p)
    return out


def new_migrations(code_root: Path) -> list[Path]:
    return _changed_vs_main(code_root, "core/migrations/*.sql")


def _sql_body(path: Path) -> str:
    """The SQL without whole-line `--` comments (headers routinely say "never UPDATE/DELETE")."""
    return "\n".join(line for line in path.read_text().splitlines() if not line.lstrip().startswith("--"))


def tier(req: dict, code_root: Path) -> tuple[str, str]:
    """("safe", why) when the op cannot change data the operator relies on, else ("changes-prod", why)."""
    op, env = req["op"], req.get("env", {})
    if op == "whoami" or (op == "clear-weeks" and req["dry_run"]):
        return "safe", "read-only"
    if op == "apply-migrations":
        # ensure_schema() is PR-head Python: only main's runner is known to apply just the SQL.
        # A migration's own test_*.py ships with it; ensure_schema() never imports tests.
        runner = [str(p.relative_to(code_root)) for p in _changed_vs_main(code_root, "core/*.py")
                  if not p.name.startswith("test_")]
        if runner:
            return "changes-prod", f"migration runner differs from main: {', '.join(runner)}"
        risky = [p.name for p in new_migrations(code_root) if _DESTRUCTIVE_SQL.search(_sql_body(p))]
        if risky:
            return "changes-prod", f"migrations that can drop or rewrite rows: {', '.join(risky)}"
        return "safe", "additive migrations only"
    if (op == "run-job-pr" and env.get("BHAGA_ADP_SCHEDULE_WRITE") == "apply"
            and env.get("BHAGA_SCHEDULE_DRY_RUN") == "1" and set(env) <= _DRY_RUN_ENV):
        return "safe", "ADP schedule dry run — saves nothing; its no-write tests run first"
    syncs = set(env) & _ADP_READ_SYNCS
    if (op in ("run-job", "run-job-pr") and req["job"] == "bhaga-daily-refresh" and len(syncs) == 1
            and env[next(iter(syncs))] == "1" and set(env) <= syncs | {"BHAGA_STORE"}):
        return "safe", "ADP read sync — reads ADP, upserts BQ from it like the nightly"
    return "changes-prod", "changes prod"


def _pr_number() -> str | None:
    """The PR this comment is on: IS_PR in the guard, the PR head SHA in the run job."""
    on_pr = os.environ.get("IS_PR") == "true" or bool(os.environ.get("HEAD_SHA"))
    return (os.environ.get("ISSUE") or None) if on_pr else None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("mode", choices=["plan", "run", "clone-job", "wait-deploy"])
    ap.add_argument(
        "args", nargs="*",
        help="clone-job: <source job> <new name> <image>; wait-deploy: <job>",
    )
    a = ap.parse_args(argv)
    if a.mode == "clone-job":
        return clone_job(*a.args)
    if a.mode == "wait-deploy":
        if len(a.args) != 1 or not _JOB.match(a.args[0]):
            print("prod-ops: rejected — wait-deploy <job-name>")
            return 2
        try:
            wait_for_deployed_job(a.args[0], expected_deploy_sha())
        except RequestError as e:
            print(f"prod-ops: rejected — {e}")
            return 2
        return 0
    pr = _pr_number()
    cwd = Path(os.environ.get("PROD_OPS_CODE_ROOT") or REPO_ROOT)
    try:
        req = parse_comment(os.environ.get("COMMENT_BODY", ""))
        cmds = commands(req, pr)
    except RequestError as e:
        print(f"prod-ops: rejected — {e}")
        return 2
    level, why = tier(req, cwd)
    if level == "safe" and req["op"] == "run-job-pr" and "BHAGA_ADP_SCHEDULE_WRITE" in req["env"]:
        cmds = [_DRY_RUN_TESTS, *cmds]
    after = cleanup(req, pr)
    if a.mode == "plan":
        print(json.dumps({"request": req, "tier": level, "why": why,
                          "commands": [shlex.join(c) for c in cmds + after]}))
        return 0
    if req["op"] == "run-job-pr" and not os.environ.get("PROD_OPS_CODE_ROOT"):
        print("prod-ops: rejected — run-job-pr needs the PR head checkout (PROD_OPS_CODE_ROOT)")
        return 2
    env = {**os.environ, "BHAGA_DATASTORE": "bigquery"}
    rc, copy_started = 0, False
    for c in cmds:
        print(f"prod-ops: $ {shlex.join(c)}  (cwd={cwd})", flush=True)
        copy_started = copy_started or "clone-job" in c
        rc = subprocess.run(c, cwd=cwd, env=env).returncode
        if rc != 0:
            break
    if rc != 0 and copy_started and req["op"] == "run-job-pr" and pr:
        dump_failed_job(pr_job(req, pr)[0])
    for c in after if copy_started else []:
        print(f"prod-ops: $ {shlex.join(c)}  (cleanup)", flush=True)
        if subprocess.run(c, cwd=cwd, env=env).returncode != 0:
            print(f"BREADCRUMB prod_ops cleanup failed: {shlex.join(c)} — delete it by hand")
    if rc != 0:
        print(f"prod-ops: failed op={req['op']} rc={rc}")
        return rc
    print(f"prod-ops: ok op={req['op']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
