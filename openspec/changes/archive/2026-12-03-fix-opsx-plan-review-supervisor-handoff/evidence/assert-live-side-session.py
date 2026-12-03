import hashlib
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1]).resolve()
run = pathlib.Path((root / 'current-run').read_text().strip())


def rows(file):
    return [json.loads(line) for line in file.read_text().splitlines()]


def message(entry):
    return entry.get('message', {})


def tool_calls(entry):
    body = message(entry).get('content', [])
    return [item for item in body if item.get('type') == 'toolCall'] if isinstance(body, list) else []


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


parent, = (root / 'sessions').glob('*.jsonl')
transcript = rows(parent)
(launch_index, launch, call), = [
    (index, entry, tool)
    for index, entry in enumerate(transcript)
    for tool in tool_calls(entry)
    if tool['name'] == 'opsx_review_spec'
]
assert call['arguments'] == {'kind': 'review'}
assert all(tool['name'] == 'opsx_review_spec' for e in transcript for tool in tool_calls(e))
(out_index, response), = [
    (index, entry) for index, entry in enumerate(transcript)
    if message(entry).get('role') == 'toolResult'
    and message(entry).get('toolCallId') == call['id']
]
assert message(response)['isError'] is False
result = message(response)['details']['result']
assert result['verdict'] in ('OKAY', 'ITERATE', 'REJECT')
waiting = transcript[launch_index + 1:out_index]
assert not any(message(entry).get('role') in ('user', 'assistant') for entry in waiting)
assert not any(e.get('customType') == 'subagent_supervisor_request' for e in transcript)
reply, = [entry for entry in waiting if entry.get('customType') == 'subagent_supervisor_reply']
answer = reply['data']
assert answer['agent'] == 'opsx-plan-review' and answer['reason'] == 'need_decision'
assert re.search(r'\b30[- ]days?\b', answer['message'], re.I)
choice, = [
    entry for entry in transcript[:launch_index] if message(entry).get('role') == 'user'
    and 'My chosen default retention for retain-local-reports is 30 days.' in str(message(entry)['content'])
]
choice_ack = transcript[transcript.index(choice) + 1]
assert message(choice_ack)['role'] == 'assistant' and 'RETENTION CHOICE RECORDED' in str(message(choice_ack)['content'])

review_file, = (root / 'project/.pi/opsx/reviews').glob('*.json')
record = json.loads(review_file.read_text())['data']
assert record['source']['runId'] == result['runId'] == answer['runId']
assert record['verdict'] == result['verdict'] and record['changeId'] == 'retain-local-reports'
assert record['revisionHash'] == message(response)['details']['revisionHash']
history, = (root / 'native/async-subagent-results/foreground-history').glob('*.json')
h = json.loads(history.read_text())
child, = h['children']
assert h['runId'] == answer['runId'] and child['agent'] == answer['agent']
assert child['status'] == 'completed' and child['exitCode'] == 0
child_file = pathlib.Path(child['sessionFile'])
assert child_file.is_relative_to(root)
native = rows(child_file)
ask_index, = [i for i, entry in enumerate(native) if message(entry).get('details', {}).get('requestId') == answer['requestId']]
assert message(native[ask_index])['toolName'] == 'contact_supervisor'
assert message(native[ask_index])['isError'] is False
assert answer['message'] in message(native[ask_index])['content'][0]['text']
structured_index, = [i for i, entry in enumerate(native) if message(entry).get('toolName') == 'structured_output']
assert ask_index < structured_index and message(native[structured_index])['isError'] is False
assert any(message(e).get('details', {}).get('reason') == 'progress_update' for e in native[:ask_index])

manifest = root / 'before.sha256'
for line in manifest.read_text().splitlines():
    digest, filename = line.split('  ', 1)
    assert sha(pathlib.Path(filename)) == digest, filename
assert not any((root / 'agent' / filename).exists() for filename in ('models.json', 'auth.json'))

cast = run / 'session.cast'
replay = run / 'side-session-playback.txt'
escapes = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
markers = ('reply sent to opsx-plan-review', f"Independent verdict: {result['verdict']}.")
playback = escapes.sub('', replay.read_text(errors='replace'))
assert 0 <= playback.find(markers[0]) < playback.find(markers[1])
frames = rows(cast)
assert frames[0]['version'] == 2
visual = [
    min(event[0] for event in frames[1:] if event[1] == 'o' and marker in escapes.sub('', event[2]))
    for marker in markers
]
assert visual[0] < visual[1]
assert 'OpenSpec reviewer (retain-local-reports)' not in playback
exits = {
    key: int((run / filename).read_text()) for key, filename in {
        'pi': 'pi-exit', 'recorder': 'recorder-exit', 'replay': 'side-session-playback.exit',
        'credentialScan': 'credential-scan.exit',
    }.items()
}
assert not any(exits.values())
artifacts = (cast, parent, child_file, history, review_file, replay, manifest, run / 'steps.tsv')
print(json.dumps({
    'caseId': 'pi-1.5.2-tui-side-session-same-run',
    'version': '1.5.2',
    'providerModel': 'axonhub/hy4-flash',
    'fixture': str(root),
    'verdict': record['verdict'],
    'revisionHash': record['revisionHash'],
    'source': record['source'],
    'settledChoice': choice['id'],
    'settledChoiceAcknowledgement': choice_ack['id'],
    'parentCall': launch['id'],
    'toolCallId': call['id'],
    'supervisorReply': reply['id'],
    'questionId': answer['requestId'],
    'nativeAnswer': native[ask_index]['id'],
    'nativeStructuredResult': native[structured_index]['id'],
    'toolResult': response['id'],
    'count': {
        'completeReviewToolCalls': 1,
        'nativeReviewRuns': 1,
        'finalVerdictFiles': 1,
        'parentModelMessagesWhileSuspended': 0,
    },
    'noOpsxAnswerDialog': True,
    'unchangedArtifacts': True,
    'credentialsRemoved': True,
    'visualSeconds': dict(zip(markers, visual, strict=True)),
    'artifacts': {str(file.relative_to(root)): sha(file) for file in artifacts},
    'exits': exits,
}, ensure_ascii=False, indent=2))
