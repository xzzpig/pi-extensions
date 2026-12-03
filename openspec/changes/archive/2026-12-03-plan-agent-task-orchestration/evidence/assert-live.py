"""Recheck the isolated Pi artifacts: python3 assert-live.py FIXTURE GATE_LOGS."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

fixture, logs = map(Path, sys.argv[1:3])
name = (fixture / 'name').read_text().strip()


def rows(file):
    return list(map(json.loads, file.read_text().splitlines()))


def receipt(file):
    return {'path': str(file), 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()}


def result(rows_, entry_id, tool):
    row = next(r for r in rows_ if r.get('id') == entry_id)
    msg = row['message']
    assert msg['role'] == 'toolResult' and msg['toolName'] == tool and msg['isError'] is False
    return ''.join(c.get('text', '') for c in msg['content'])


def session(suffix=''):
    root = fixture.parent / f'pi-e2e-{name}{suffix}'
    (parent,) = (root / 'sessions').glob('*.jsonl')
    recording = Path((root / 'current-run').read_text().strip())
    for exit_file in ('pi-exit', 'recorder-exit', 'replay.exit'):
        assert (recording / exit_file).read_text().strip() == '0'
    cast = recording / 'session.cast'
    header, *events = rows(cast)
    assert header['version'] == 2 and any(e[1] == 'o' for e in events)
    visual = rows(recording / 'visual.json')[0]
    assert [v['offsetSeconds'] for v in visual] == sorted(v['offsetSeconds'] for v in visual)
    for i, marker in enumerate(visual):
        assert marker['needle'] in ' '.join((recording / f'replay-{i}.txt').read_text().split())
    return rows(parent), {'parent': receipt(parent), 'recording': receipt(cast), 'visual': visual,
                          'steps': receipt(recording / 'steps.tsv'), 'launch': receipt(recording / 'launch.sh'),
                          'piExit': 0, 'recorderExit': 0, 'replayExit': 0}


def tools(rows_) -> list[dict[str, Any]]:
    return [dict(c, row=i) for i, r in enumerate(rows_) if r.get('message', {}).get('role') == 'assistant'
            for c in r['message']['content'] if c['type'] == 'toolCall']


def position(rs, id_):
    return next(i for i, r in enumerate(rs) if r.get('id') == id_)


pre, after = (fixture / 'evidence' / p for p in ('pre', 'after'))
original_files = sorted(p.relative_to(pre) for p in pre.rglob('*') if p.is_file())
assert original_files == sorted(p.relative_to(after) for p in after.rglob('*') if p.is_file())
for p in original_files:
    if p == Path('design.md'):
        added = (after / p).read_bytes().removeprefix((pre / p).read_bytes())
        assert added.startswith('\n## 委托编排\n'.encode())
    else:
        assert (pre / p).read_bytes() == (after / p).read_bytes(), p

agent, agent_evidence = session()
direct, direct_evidence = session('-direct')
refusal = next(r for r in agent if r.get('id') == 'b5117d37')
assert 'No usable delegation plan' in refusal['content']
chain = ['c9eecf48', 'a77784af', 'b5117d37', '15848c91', '2fb862de', 'dc30400d', 'ae6ee7cb', '551fe8b0', 'dc33ba2d']
assert [position(agent, id_) for id_ in chain] == sorted(position(agent, id_) for id_ in chain)
for id_ in ('a77784af', 'dc30400d'):
    assert result(agent, id_, 'opsx_review_spec').startswith('Independent verdict: OKAY.')
for prefix in ('[OPSX PLAN START ', '[OPSX PLAN SUPPLEMENT ', '[OPSX IMPLEMENT START '):
    assert sum(r.get('message', {}).get('role') == 'user' and prefix in json.dumps(r['message']['content'])
               for r in agent) == 1
admissions = [r for r in rows(fixture / 'evidence/observations.jsonl') if r.get('binding')]
assert any(r['policy']['selectedProfile'] == 'opsx-agent' and r['policy']['filesystemEnforced'] for r in admissions)
lifecycle = rows(fixture / 'evidence/observations.jsonl')[-1]['lifecycle']
assert sum(r['type'] == 'plan_started' for r in lifecycle) == 1
old_review = fixture / 'evidence/pre-okay.json'
old = rows(old_review)[0]['data']
bindings = {r['mode']: r for f in (fixture / 'project/.pi/opsx/bindings').glob('*.json') for r in [rows(f)[0]['data']]}
agent_binding, direct_binding = bindings['agent'], bindings['direct']
new_review = fixture / 'evidence/records-agent/reviews' / f"orchestration-demo-{agent_binding['revisionHash']}.json"
new = rows(new_review)[0]['data']
assert old['verdict'] == new['verdict'] == 'OKAY' and old['source']['runId'] != new['source']['runId']
assert old['revisionHash'] == direct_binding['revisionHash'] != new['revisionHash'] == agent_binding['revisionHash']
assert not any(c['name'] == 'subagent' for c in tools(direct))
assert not any(r.get('customType') == 'active_agent' and r.get('data', {}).get('name') == 'opsx-agent' for r in direct)

# The child continues under a new run ID but uses exactly the original transcript.
run_dir = fixture / 'native/async-subagent-runs'
runs = {r['runId'][:8]: (f, r) for f in run_dir.glob('*/status.json') for r in [json.loads(f.read_text())]}
assert all(r['state'] == 'complete' and r['processTerminal']['state'] == 'observed' for _, r in runs.values())
original, continued, beta, gamma = [runs[x][1] for x in ('37d3e4e6', '79e9ed8e', '5f235570', '927e3843')]
resume = next(c for c in tools(agent) if c['name'] == 'subagent' and c['arguments'].get('action') == 'resume')
assert resume['arguments']['id'] == original['runId']
assert all(f'TASK {x}:' in resume['arguments']['message'] for x in ('1.2', '1.3'))
assert position(agent, '71b3e7e0') < position(agent, '17bd6ee3') < resume['row'] < position(agent, 'b1ad2280')
assert continued['runId'] in result(agent, 'b1ad2280', 'subagent')
assert original['cwd'] == continued['cwd'] and original['steps'][0]['sessionFile'] == continued['steps'][0]['sessionFile']
assert original['endedAt'] <= continued['startedAt']
assert all(r['steps'][0]['exitCode'] == 0 for r in (original, continued, beta, gamma))
child = Path(continued['steps'][0]['sessionFile'])
child_rows = rows(child)
assert position(child_rows, '1772f40e') < position(child_rows, 'cac10a00')
assert all('diff_exit=0' in result(child_rows, i, 'bash') for i in ('1772f40e', 'cac10a00'))
overlap = min(beta['endedAt'], gamma['endedAt']) - max(beta['startedAt'], gamma['startedAt'])
assert overlap > 0 and beta['cwd'] != gamma['cwd']
assert sorted(str(next((Path(r['cwd'])/'src').glob('*.txt')).name) for r in (beta, gamma)) == ['beta.txt', 'gamma.txt']
check = result(agent, '1ec27e5a', 'bash')
assert all(x in check for x in ('1.3_diff_exit=0', 'beta_diff_exit=0', 'gamma_diff_exit=0'))
assert position(agent, '1ec27e5a') < position(agent, '1a99cd35') < position(agent, 'bba3bf9b') < position(agent, '48fbfef6')
assert '61 6c 70 68 61' in result(agent, 'bba3bf9b', 'bash')
assert position(direct, 'd43833fd') < position(direct, '20a675cc') < position(direct, 'f5c84602') < position(direct, '36b1f8f0')
for i in ('d43833fd', 'f5c84602'):
    result(direct, i, 'bash')
for folder, binding, ids in [('goals', agent_binding, ['1.1','1.2','1.3','2.1','2.2','3.1','3.2','3.3']),
                             ('direct-goals', direct_binding, ['1.1','1.2'])]:
    goal_log = fixture / folder / 'goal_events.jsonl'
    assert [r['taskId'] for r in rows(goal_log) if r['type'] == 'task_complete' and r['goalId'] == binding['goalId']] == ids
    (agent_evidence if folder == 'goals' else direct_evidence)['nativeGoalEvents'] = receipt(goal_log)
    assert not any(r['type'] == 'goal_completed' for r in rows(goal_log))

peer_commit = (fixture/'evidence/peer-commit.txt').read_text().strip()
args = (fixture.parent / f'pi-e2e-{name}/extensions.args').read_bytes().split(b'\0')
peer = Path(next(s.decode() for s in args if s.endswith(b'/packages/pi-subagents/index.ts'))).parent
peer_files = ['index.ts', 'src/api/delegation.ts']
for f in peer_files:
    assert subprocess.check_output(['git', 'show', f'{peer_commit}:packages/pi-subagents/{f}']) == (peer / f).read_bytes()
for file in fixture.rglob('*.json'):
    if file.name == 'models.json':
        raise AssertionError(f'Fixture provider configuration remains: {file}')
    if file.name in {'auth.json', 'models-store.json'}:
        assert json.loads(file.read_text()) == {}, f'Nonempty fixture credential store: {file}'
gates = {}
for test in ('serial-retry', 'final-types', 'final-host', 'build-types', 'pack'):
    assert (logs / f'{test}.exit').read_text().strip() == '0'
    gates[test] = receipt(logs / (f'{test}.log' if test != 'pack' else 'pack.json'))
print(json.dumps({'pi': '1.5.2', 'model': 'axonhub/hy4-flash', 'fixture': str(fixture),
    'baselinePeer': {'commit': peer_commit, 'byteCompared': [receipt(peer / f) for f in peer_files]},
    'agent': {'recording': agent_evidence, 'orderedSessionEntryIds': chain,
              'binding': agent_binding, 'review': receipt(new_review), 'ordinaryReview': receipt(old_review),
              'beforeAndAfter': {stage: [receipt(root / p) for p in original_files] for stage, root in [('ordinary',pre),('supplemented',after)]},
              'planStarts': 1, 'nativeResume': {'source': original['runId'], 'newRun': continued['runId'], 'child': receipt(child), 'tasks': ['1.2','1.3']},
              'overlapMs': overlap, 'runStatus': [receipt(f) for f, r in runs.values()],
              'checksBeforeTick': ['71b3e7e0','1772f40e','cac10a00','1ec27e5a'],
              'isolatedFilesVerifiedBeforeTaskTick': True, 'integrationBeforeDownstreamChecks': 'bba3bf9b',
              'noFullGoalCompletionClaimed': True},
    'direct': {'recording': direct_evidence,'binding': direct_binding,'serialCheckAndTickIds':['d43833fd','20a675cc','f5c84602','36b1f8f0'],'noWorker':True},
    'fixtureCredentialsRemoved': True, 'gates': gates}, ensure_ascii=False, indent=2))
