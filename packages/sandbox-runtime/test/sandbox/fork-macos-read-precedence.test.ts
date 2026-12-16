import { expect, test } from 'bun:test'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'

function readRules(deny: string, ...allows: string[]) {
  const command = wrapCommandWithSandboxMacOS({
    command: 'true',
    needsNetworkRestriction: false,
    readConfig: { denyOnly: [deny], allowWithinDeny: allows },
    writeConfig: undefined,
    binShell: '/bin/sh',
  })
  return [...command.matchAll(/\((allow|deny) file-read\*\s+\((?:subpath|regex) [^\n]+/g)]
    .map(match => match[1])
}

test('literal allow wins a tie even under another allow', () => {
  expect(readRules('/work', '/', '/work')).toEqual(['deny', 'allow', 'allow'])
})

test('nested denies are reapplied under root and ordinary directories', () => {
  for (const parent of ['/', '/work']) {
    for (const deny of ['/work/private', '/work/*.pem']) {
      expect(readRules(deny, parent)).toEqual(['deny', 'allow', 'deny'])
    }
  }
})
