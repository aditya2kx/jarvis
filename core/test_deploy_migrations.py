"""The deploy migrates every store's dataset (Issue #652): run each workflow's real step."""

import json
import os
import pathlib
import shutil
import subprocess

import pytest
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROFILES = ROOT / "agents/bhaga/knowledge-base/store-profiles"
WORKFLOWS = ["deploy.yml", "operator-console-deploy.yml"]


def _step(workflow: str) -> str:
    jobs = yaml.safe_load((ROOT / ".github/workflows" / workflow).read_text())["jobs"]
    return next(s["run"] for job in jobs.values() for s in job["steps"] if s.get("name") == "Apply BQ schema migrations")


@pytest.mark.skipif(not shutil.which("jq"), reason="jq not installed")
@pytest.mark.parametrize("workflow", WORKFLOWS)
def test_every_store_dataset_is_migrated(workflow, tmp_path):
    seen = tmp_path / "datasets"
    for name, body in (("pip", ":"), ("python3", f'echo "$BHAGA_BQ_DATASET" >> "{seen}"')):
        stub = tmp_path / name
        stub.write_text(f"#!/bin/sh\n{body}\n")
        stub.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}{os.pathsep}{os.environ['PATH']}"}
    subprocess.run(["bash", "-e", "-c", _step(workflow)], cwd=ROOT, env=env, check=True)
    want = {json.loads(p.read_text()).get("bq_dataset") for p in PROFILES.glob("*.json")} - {None}
    assert set(seen.read_text().split()) == want
    assert {"bhaga", "bhaga_houston"} <= want
