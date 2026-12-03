"""Validate one isolated real-Pi successor run. Prints only the evidence index."""

import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

fixture = Path(sys.argv[1]).resolve()
case = sys.argv[2]
assert case in {"audit", "rollback"}
project = fixture / "project"
record = fixture / "record"


def one(values):
    rows = list(values)
    assert len(rows) == 1, rows
    return rows[0]


def object_at(path):
    return json.loads(path.read_bytes())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def rows(path):
    return [json.loads(line) for line in path.read_bytes().splitlines() if line]


def goal(path):
    return json.JSONDecoder().raw_decode(path.read_text())[0]


def git(*args):
    return subprocess.check_output(["git", "-C", str(project), *args])


original_binding_path = record / "original-binding.json"
paused_binding_path = record / "paused-binding.json"
original_goal_path = record / "original-goal.md"
original_baseline_path = record / "original-baseline.json"
inherited_baseline_path = record / "inherited-baseline.json"
old = object_at(original_binding_path)["data"]
paused = object_at(paused_binding_path)["data"]
source, handoff = old["goalId"], paused["replan"]["id"]
assert {k: v for k, v in paused.items() if k != "replan"} == old
assert old["mode"] == "direct"
bindings = project / ".pi/opsx/bindings"
assert len(list(bindings.glob("*.json"))) == 2
binding_path = one(p for p in bindings.glob("*.json") if object_at(p)["data"].get("successor"))
next_binding = object_at(binding_path)["data"]
successor = next_binding["goalId"]
assert successor != source and next_binding["mode"] == old["mode"]
assert next_binding["changeId"] == old["changeId"]
assert next_binding["revisionHash"] != old["revisionHash"]
assert next_binding["successor"] == {"sourceId": source, "handoffId": handoff, "ready": True}
review_path = project / ".pi/opsx/reviews" / f"{next_binding['changeId']}-{next_binding['revisionHash']}.json"
review = object_at(review_path)["data"]
assert (review["verdict"], review["replanId"]) == ("OKAY", handoff)

old_baseline = object_at(original_baseline_path)
assert old_baseline["goalId"] == source
assert object_at(inherited_baseline_path) == dict(old_baseline, goalId=successor)
assert not (fixture / "goals" / f"{source}.baseline.json").exists()
base_repo = one(old_baseline["repos"])
assert base_repo["head"].encode() + b"\n" == (record / "head.before").read_bytes()
assert base_repo["stash"] and base_repo["statusComplete"]
assert {r["path"]: r["code"].strip() for r in base_repo["status"]} == {
    "preexisting.txt": "M", "prior-untracked.txt": "??",
}
assert git("rev-parse", "HEAD") == (record / "head.before").read_bytes()
assert git("ls-files", "--stage") == (record / "index.before").read_bytes()
for line in (record / "prior.sha256").read_text().splitlines():
    sha256, name = line.split("  ")
    assert digest(project / name) == sha256
ready_hash = hashlib.sha256(b"ready\n").hexdigest()
assert f"{ready_hash}  app.txt" in (record / "handoff.before").read_text().splitlines()
assert (record / "handoff-check.txt").read_text().splitlines() == [
    "app.txt: OK", "preexisting.txt: OK", "prior-untracked.txt: OK",
]

session_path = one((fixture / "sessions").glob("*.jsonl"))
session = rows(session_path)
review_entry = one(row for row in session if
    row.get("message", {}).get("toolName") == "opsx_review_spec" and
    (row["message"].get("details") or {}).get("revisionHash") == review["revisionHash"] and
    not row["message"].get("isError"))
assert review_entry["message"]["details"]["result"]["runId"] == review["source"]["runId"]
assert review_entry["message"]["details"]["result"]["verdict"] == "OKAY"

ledger_path = fixture / "goals/goal_events.jsonl"
ledger = rows(ledger_path)
recorded_before = rows(record / "before-replan-goal-events.jsonl")
assert ledger[:len(recorded_before)] == recorded_before
assert {entry["goalId"] for entry in ledger if entry["type"] == "goal_created"} == {source, successor}
source_archive = one(entry for entry in ledger if entry["type"] == "goal_archived" and entry["goalId"] == source)
archived_from = fixture / "goals/archived" / Path(source_archive["archivePath"]).name
old_goal, archived = goal(original_goal_path), goal(archived_from)
assert archived["id"] == old_goal["id"] == source and archived["status"] == "paused"
assert archived["taskList"] == old_goal["taskList"]
assert not any(entry["type"] == "goal_completed" and entry["goalId"] == source for entry in ledger)
created = one(entry for entry in ledger if entry["type"] == "goal_created" and entry["goalId"] == successor)
resumed = one(entry for entry in ledger if entry["type"] == "goal_resumed" and entry["goalId"] == successor)
assert not created["autoContinue"] and review["revisionHash"] in created["objective"]
assert ledger.index(source_archive) < ledger.index(created) < ledger.index(resumed)
assert review_entry["timestamp"] <= source_archive["at"]
assert not list((fixture / "goals").glob("active_goal*.md"))

extra = {}
extras = []
if case == "audit":
    assert old_goal["taskList"]["tasks"][0]["status"] == "complete"
    completed_tasks = [entry for entry in ledger if entry["type"] == "task_complete" and entry["goalId"] == successor]
    assert completed_tasks and all(ledger.index(entry) > ledger.index(resumed) for entry in completed_tasks)
    approved = one(entry for entry in ledger if entry["type"] == "audit_result" and entry["verdict"] == "approved")
    assert approved["goalId"] == successor
    complete = one(entry for entry in ledger if entry["type"] == "goal_completed")
    assert complete["goalId"] == successor
    assert ledger.index(resumed) < ledger.index(approved) < ledger.index(complete)
    successor_archive = fixture / "goals/archived" / Path(complete["archivePath"]).name
    assert (project / "app.txt").read_bytes() == b"ready\n"
    assert (project / "followup.txt").read_bytes() == b"phase-two\n"
    artifact_dir = fixture / "sessions/subagent-artifacts"
    reviewer = one(artifact_dir.glob("*_opsx-reviewer_0_transcript.jsonl"))
    run_id = reviewer.name.split("_opsx-reviewer_")[0]
    audit_session = session_path.with_suffix("") / run_id / "run-0/session.jsonl"
    initial_request = one(row["message"] for row in rows(audit_session) if
        row.get("message", {}).get("role") == "user" and
        any("<change_manifest>" in item.get("text", "") for item in row["message"]["content"]))
    request = "\n".join(item.get("text", "") for item in initial_request["content"])
    manifest = request.split("<change_manifest>", 1)[1].split("</change_manifest>", 1)[0]
    assert review["revisionHash"] in request
    assert re.search(r"^\s+M\s+app\.txt\b", manifest, re.M)
    assert re.search(r"^\s+\?\?\s+followup\.txt\b", manifest, re.M)
    assert "preexisting.txt" not in manifest and "prior-untracked.txt" not in manifest
    extra = {"auditId": approved["auditId"], "auditRunId": run_id, "manifest": manifest.strip(), "completedAt": complete["at"]}
    extras.extend([audit_session, successor_archive])
else:
    assert not any(row["type"] == "goal_completed" for row in ledger)
    manifests = list((fixture / "goals/archived").glob("rollback_*/manifest.json"))
    backup = one(manifests)
    backup_manifest = object_at(backup)
    assert backup_manifest["goalId"] == successor and not backup_manifest["unrecoverable"]
    backup_repo = one(backup_manifest["repos"])
    assert backup_repo["base"] == base_repo["stash"] and not backup_repo["unrecoverable"]
    patch = backup.parent / backup_repo["patch"]
    assert "-start\n+ready\n" in patch.read_text() and "preexisting.txt" not in patch.read_text()
    backup_copy = backup.parent / "files" / one(backup_manifest["files"])
    assert backup_copy.name == "followup.txt" and backup_copy.read_bytes() == b"phase-two\n"
    phase_two_hash = hashlib.sha256(b"phase-two\n").hexdigest()
    assert f"{phase_two_hash}  followup.txt" in (record / "rollback.before").read_text().splitlines()
    assert (project / "app.txt").read_bytes() == b"start\n" and not (project / "followup.txt").exists()
    assert "both before and after replanning" in (record / "rollback-confirm.txt").read_text()
    successor_archive = one(row for row in (fixture / "goals/archived").glob(f"*{successor}.md") if row != archived_from)
    assert goal(successor_archive)["id"] == successor
    assert backup.stat().st_mtime_ns <= successor_archive.stat().st_mtime_ns
    focus = [row["data"] for row in session if row.get("customType") == "pi-goal-focus"]
    assert focus[-1]["reason"] == "cleared" and focus[-1]["focusedGoalId"] is None
    extra = {"backupManifest": str(backup.relative_to(fixture)), "restored": ["app.txt", "followup.txt"], "headAndIndexPreserved": True}
    extras.extend([backup, patch, backup_copy, successor_archive, record / "rollback-confirm.txt", record / "rollback.before"])

cast_path = record / "session.cast"
cast = rows(cast_path)
assert cast[0]["version"] == 2
assert any(row[1] == "o" for row in cast[1:])
visual_path = record / "visual-markers.json"
markers = object_at(visual_path)
assert len(markers) == 4
assert sorted({t for t, _ in markers}) == [t for t, _ in markers]
for i, (_, needle) in enumerate(markers, 1):
    actual = "Task list confirmation" if i == 1 else needle
    assert actual in (record / f"replay-{i}.txt").read_text()
assert all((record / name).read_text().strip() == "0" for name in ["pi-exit", "recorder-exit", "replay-exit"])
assert all(not (fixture / "agent" / name).exists() for name in ["auth.json", "models.json"])
secret = os.environ.get("PI_AXONHUB_API_KEY")
if secret:
    assert secret.encode() not in cast_path.read_bytes()
paths = [original_binding_path, paused_binding_path, original_goal_path, original_baseline_path,
         inherited_baseline_path, binding_path, review_path, ledger_path, archived_from,
         session_path, cast_path, visual_path, fixture / "launch.sh", *extras,
         *(record / f"replay-{i}.txt" for i in range(1, 5)),
         *(record / name for name in ["pi-exit", "recorder-exit", "replay-exit", "handoff.before",
                                      "handoff-check.txt", "before-replan-goal-events.jsonl",
                                      "prior.sha256", "head.before", "index.before"])]
print(json.dumps({
    "case": case, "fixture": str(fixture), "source": source, "successor": successor,
    "reviewRevision": review["revisionHash"], "reviewEntry": review_entry["id"],
    "handoffId": handoff, "handoffDidNotChangeBusinessFiles": True,
    "sourceArchivedAt": source_archive["at"], "successorResumedAt": resumed["at"],
    "visualMarkers": markers, "result": extra,
    "originals": {str(p.relative_to(fixture)): digest(p) for p in paths},
}, indent=2))
