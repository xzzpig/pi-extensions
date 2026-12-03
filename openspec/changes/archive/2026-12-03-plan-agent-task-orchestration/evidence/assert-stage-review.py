"""Check the original child evidence was visible to the parent before completion."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

fixture, gates = map(Path, sys.argv[1:3])
name = (fixture / "name").read_text().strip()
envdir = fixture.parent / f"pi-e2e-{name}"


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def receipt(path):
    return {"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def index(entries, id_):
    return next(i for i, entry in enumerate(entries) if entry.get("id") == id_)


original_path, resumed_path = [fixture / "native/async-subagent-runs" / id_ / "status.json" for id_ in (
    "c71e5dcb-e107-49a1-93cd-089075a4b232", "5feb76c9-5ac5-4711-ae4f-5a6a93466a18",
)]
original, resumed = [json.loads(p.read_text()) for p in (original_path, resumed_path)]
for run in (original, resumed):
    assert run["state"] == "complete" and run["steps"][0]["exitCode"] == 0
    assert run["processTerminal"]["state"] == "observed"
child_path = Path(resumed["steps"][0]["sessionFile"])
assert original["steps"][0]["sessionFile"] == str(child_path)
assert original["endedAt"] <= resumed["startedAt"] and original["cwd"] == resumed["cwd"]
child = rows(child_path)
(parent_path,) = (envdir / "sessions").glob("*.jsonl")
parent = rows(parent_path)
observed = parent[index(parent, "56f31ba0")]["message"]
assert observed["toolName"] == "read" and observed["isError"] is False
seen = {}
for line in observed["content"][0]["text"].splitlines():
    if line.startswith('{"type":"message"'):
        obj = json.loads(line)
        seen[obj["id"]] = obj
final = parent[index(parent, "66ec0512")]["message"]
assert final["toolName"] == "bash" and final["isError"] is False
final_command = next(c["arguments"]["command"] for row in parent
                     if row.get("message", {}).get("role") == "assistant" for c in row["message"]["content"]
                     if c.get("id") == final["toolCallId"])
assert "diff -u - src/alpha.txt" in final_command
completed = parent[index(parent, "a4822d8d")]["message"]
assert completed["toolName"] == "update_goal_task" and completed["isError"] is False
assert "1.1 complete; 1.2 complete; 1.3 complete." in completed["content"][0]["text"]
assert index(parent, "56f31ba0") < index(parent, "66ec0512") < index(parent, "a4822d8d")
args = next(c["arguments"] for row in parent if row.get("message", {}).get("role") == "assistant"
            for c in row["message"]["content"] if c.get("id") == completed["toolCallId"])
stages = []
for n, (id_, expected, update) in enumerate(zip(
    ("413e5ef4", "ff52f356", "1ee19132"),
    (b"alpha\n", b"alpha\nchecked\n", b"alpha\nchecked\ncontinued\n"),
    args["updates"], strict=True,
), start=1):
    raw = child[index(child, id_)]
    call_row = child[index(child, raw["parentId"])]
    assert seen[id_] == raw and seen[raw["parentId"]] == call_row
    result = raw["message"]
    call_id = result["toolCallId"]
    tool_call = next(c for c in call_row["message"]["content"] if c.get("id") == call_id)
    assert tool_call["name"] == result["toolName"] == "bash" and result["isError"] is False
    literal = expected.decode().replace("\n", "\\n")
    command = tool_call["arguments"]["command"]
    assert f"printf '{literal}' > src/alpha.txt" in command
    assert f"printf '{literal}' | diff -u - src/alpha.txt" in command
    marker, *hex_lines = result["content"][0]["text"].splitlines()
    assert marker == f"STAGE_1{n}" and bytes.fromhex(" ".join(hex_lines)) == expected
    assert update["task_id"] == f"1.{n}" and update["status"] == "complete" and id_ in update["evidence"]
    stages.append({"task": update["task_id"], "callRow": call_row["id"], "toolCallId": call_id, "result": id_})
assert [index(child, s["result"]) for s in stages] == sorted(index(child, s["result"]) for s in stages)
assert final_command.count("diff -u - src/alpha.txt") == 1 and "alpha\\nchecked\\ncontinued\\n" in final_command
goal_log = fixture / "goals/goal_events.jsonl"
assert [r["taskId"] for r in rows(goal_log) if r["type"] == "task_complete"] == [s["task"] for s in stages]
assert not any(r["type"] in {"goal_completed", "goal_archived"} for r in rows(goal_log))
recordings = []
for location in (fixture / "evidence/pre-recovery-run", envdir / "current-run"):
    runpath = Path(location.read_text().strip())
    for exit_file in ("pi-exit", "recorder-exit", "replay.exit"):
        assert (runpath / exit_file).read_text().strip() == "0"
    cast = runpath / "session.cast"
    header, *events = rows(cast)
    assert header["version"] == 2 and any(e[1] == "o" for e in events)
    visual = json.loads((runpath / "visual.json").read_text())
    for i, marker in enumerate(visual):
        assert marker["needle"] in " ".join((runpath / f"replay-{i}.txt").read_text().split())
    recordings.append({"cast": receipt(cast), "visual": visual, "piExit": 0, "recorderExit": 0, "replayExit": 0})
peer = Path(next(s.decode() for s in (envdir / "extensions.args").read_bytes().split(b"\0")
                 if s.endswith(b"/packages/pi-subagents/index.ts"))).parent
commit = "fd9994d1f9fd56ca4fce1005061410d1444580e3"
peer_files = ["index.ts", "src/api/delegation.ts"]
for f in peer_files:
    assert subprocess.check_output(["git", "show", f"{commit}:packages/pi-subagents/{f}"]) == (peer / f).read_bytes()
assert not any(f.name in {"auth.json", "models.json", "models-store.json"} for f in fixture.rglob("*.json"))
gate_receipts = {}
for name_ in ("ordinary", "typecheck", "build", "pack"):
    assert (gates / f"{name_}.exit").read_text().strip() == "0"
    gate_receipts[name_] = receipt(gates / ("pack.json" if name_ == "pack" else f"{name_}.log"))
print(json.dumps({"pi": "1.5.2", "model": "axonhub/hy4-flash", "parent": receipt(parent_path), "child": receipt(child_path),
                  "recordings": recordings, "nativeRunStatuses": [receipt(original_path), receipt(resumed_path)],
                  "baselinePeer": {"commit": commit, "byteCompared": [receipt(peer / f) for f in peer_files]},
                  "goalEvents": receipt(goal_log), "stages": stages, "parentRead": "56f31ba0", "parentFinalDiff": "66ec0512",
                  "parentUpdate": "a4822d8d", "nativeGoalsCompleted": 0, "fixtureCredentialsRemoved": True,
                  "gates": gate_receipts}, indent=2))
