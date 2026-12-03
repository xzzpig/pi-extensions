"""Verify new-scope UI evidence against original local Pi recordings and records."""

import hashlib
import json
import sys
from itertools import pairwise
from pathlib import Path

root = Path(sys.argv[1]).resolve()
evidence = root / 'evidence'
project = root / 'project'
change = project / 'openspec' / 'changes' / 'orchestration-demo'
records = project / '.pi' / 'opsx'
name = (root / 'name').read_text().strip()


def read(path):
    return json.loads(path.read_text())


def lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def ref(path):
    return {'path': str(path), 'sha256': digest(path)}


def verify_session(suffix):
    directory = root.parent / ('pi-e2e-' + name + suffix)
    (parent,) = list((directory / 'sessions').glob('*.jsonl'))
    run = Path((directory / 'current-run').read_text().strip())
    for exit_file in ('pi-exit', 'recorder-exit', 'replay.exit'):
        assert (run / exit_file).read_text().strip() == '0', exit_file
    cast = run / 'session.cast'
    header, *frames = lines(cast)
    assert header['version'] == 2 and any(frame[1] == 'o' for frame in frames)
    visual = read(run / 'visual.json')
    assert all(a['offsetSeconds'] < b['offsetSeconds'] for a, b in pairwise(visual))
    return parent, lines(parent), {'parent': ref(parent), 'cast': ref(cast), 'visual': visual,
                                   'exitFiles': [ref(run / file) for file in ('pi-exit', 'recorder-exit', 'replay.exit')]}


parent, agent, visual_agent = verify_session('')
_, direct, visual_direct = verify_session('-direct')
assert len(visual_agent['visual']) == 5 and len(visual_direct['visual']) == 1

ordinary_file = evidence / 'ordinary.json'
ordinary = read(ordinary_file)['data']
assert ordinary['verdict'] == 'OKAY' and 'scope' not in ordinary
assert (records / 'reviews' / ('orchestration-demo-' + ordinary['revisionHash'] + '.json')).read_bytes() == ordinary_file.read_bytes()
scoped = [(p, read(p)['data']) for p in (records / 'reviews').glob('*.json') if read(p)['data'].get('scope') == 'delegation']
((scoped_file, delegation),) = scoped
assert delegation['verdict'] == 'OKAY' and delegation['revisionHash'] != ordinary['revisionHash']
assert ordinary['source']['runId'] != delegation['source']['runId']
requests = lines(evidence / 'requests.jsonl')
for record in (ordinary, delegation):
    (request,) = [r for r in requests if r['requestId'] == record['source']['requestId']]
    assert request['agent'] == 'opsx-plan-review' and record['revisionHash'] in request['task']
    if record is delegation:
        for check in ('Required review item', 'actual, actionable', 'prerequisite outputs', 'context reuse', 'mutable-resource conflict', 'ITERATE or REJECT'):
            assert check in request['task']
    else:
        assert 'Required review item' not in request['task']


def event_index(entries, pred):
    (i,) = [i for i, event in enumerate(entries) if pred(event)]
    return i


def review_result(event, record):
    m = event.get('message', {})
    details = m.get('details', {})
    return (m.get('toolName') == 'opsx_review_spec' and m.get('isError') is False
            and details.get('scope') == record.get('scope') and details.get('revisionHash') == record['revisionHash']
            and details['result']['verdict'] == 'OKAY')


def startup(event, mode):
    return event.get('customType') == 'pi-openspec-x/implement-start' and f'as {mode}.' in event.get('content', '')


def has_user_input(event, marker):
    m = event.get('message', {})
    return m.get('role') == 'user' and any(marker in x.get('text', '') for x in m.get('content', []))


first = event_index(agent, lambda e: review_result(e, ordinary))
refused = event_index(agent, lambda e: e.get('customType') == 'pi-openspec-x/flow-command-notice' and 'No current OKAY covering delegation' in e['content'])
supplement = event_index(agent, lambda e: has_user_input(e, '[OPSX PLAN SUPPLEMENT '))
second = event_index(agent, lambda e: review_result(e, delegation))
agent_start = event_index(agent, lambda e: startup(e, 'agent'))
direct_start = event_index(direct, lambda e: startup(e, 'direct'))
assert first < refused < supplement < second < agent_start
assert sum(e.get('customType') == 'active_agent' and e['data']['name'] == 'opsx-planner' for e in agent) == 1
assert not any(e.get('customType') == 'active_agent' and e['data']['name'] == 'opsx-agent' for e in direct)
assert not any(e.get('customType') == 'pi-openspec-x/implement-start' for e in agent[:second])

bindings = {read(p)['data']['mode']: (p, read(p)['data']) for p in (records / 'bindings').glob('*.json')}
assert set(bindings) == {'agent', 'direct'}
assert bindings['agent'][1]['goalId'] != bindings['direct'][1]['goalId']
for mode, record in [('agent', delegation), ('direct', ordinary)]:
    _, binding = bindings[mode]
    assert binding['changeId'] == 'orchestration-demo' and binding['revisionHash'] == record['revisionHash']

reviewer_refs = []
for record in (ordinary, delegation):
    (child,) = list(parent.parent.glob(f"*/{record['source']['runId']}/*/session.jsonl"))
    calls = [x for e in lines(child) for x in e.get('message', {}).get('content', []) if x.get('type') == 'toolCall']
    assert not any(x['name'] in ('edit', 'write') for x in calls)
    assert any(x['name'] == 'structured_output' and x['arguments']['value']['verdict'] == 'OKAY' for x in calls)
    reviewer_refs.append(ref(child))

ordinary_design = evidence / 'ordinary-design.md'
scoped_design = evidence / 'delegation-design.md'
assert scoped_design.read_text().startswith(ordinary_design.read_text() + '\n## 委托编排\n')
assert (change / 'design.md').read_bytes() == ordinary_design.read_bytes()
for row in (evidence / 'ordinary.sha256').read_text().splitlines():
    sha, path = row.split('  ', 1)
    assert digest(change / path) == sha
assert sorted(p.name for p in (project / 'src').iterdir()) == ['.keep'] and (project / 'src' / '.keep').stat().st_size == 0
assert not list((root / 'agent').rglob('models.json'))
assert all(read(p) == {} for p in (root / 'agent').rglob('*') if p.name in ('auth.json', 'models-store.json'))

print(json.dumps({
    'case': 'Pi 1.5.2 live scoped review and explicit agent/direct admission',
    'fixture': str(root),
    'agent': visual_agent,
    'direct': visual_direct,
    'peerCommit': (evidence / 'peer-commit.txt').read_text().strip(),
    'requests': ref(evidence / 'requests.jsonl'),
    'reviews': [{'record': ref(p), **data} for p, data in [(ordinary_file, ordinary), (scoped_file, delegation)]],
    'readOnlyReviewerSessions': reviewer_refs,
    'agentEntryIds': [agent[i]['id'] for i in (first, refused, supplement, second, agent_start)],
    'directEntryId': direct[direct_start]['id'],
    'unchangedFiles': ref(evidence / 'ordinary.sha256'),
    'designSnapshots': [ref(p) for p in (ordinary_design, scoped_design)],
    'bindings': {mode: {'record': ref(p), **data} for mode, (p, data) in bindings.items()},
    'credentialsRemoved': True,
}, ensure_ascii=False, indent=2))
