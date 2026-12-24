import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { resolveParentProxy } from '../src/sandbox/parent-proxy.js'
import { execFileSync } from 'node:child_process'
import { whichSync } from '../src/utils/which.js'
import { spawnAsync } from './helpers/spawn.js'
import {
  appendFileSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, join, dirname, relative, isAbsolute } from 'node:path'

// Only the runner's private copy is a sibling of its temporary HOME.
// Direct tests in a checkout never read a local exemptions file.
const root = dirname(dirname(import.meta.dir))
const copied =
  basename(dirname(import.meta.dir)) === 'package' &&
  basename(root).startsWith('srt-local-') &&
  process.env.HOME === join(root, 'home')
const file = join(import.meta.dir, '.local-checks.json')
const local: { missing: Record<string, string>; report: string } | undefined =
  copied ? JSON.parse(readFileSync(file, 'utf8')) : undefined
if (
  copied &&
  (local?.report !== join(root, 'gaps.jsonl') ||
    !local.missing ||
    typeof local.missing !== 'object' ||
    Array.isArray(local.missing) ||
    Object.values(local.missing).some(v => typeof v !== 'string' || !v))
)
  throw new Error('invalid local test configuration')
export const localMode = local !== undefined
export const filesystem = process.platform === 'linux' ? ['bwrap', 'proc'] : []
export const manager =
  process.platform === 'linux' ? [...filesystem, 'socat'] : []

// Bun may defer nested describe callbacks until their parent has returned.
// Capture the suite path now and carry that same identity into async step gaps.
let suites: string[] = []
const currentCase = new AsyncLocalStorage<string>()
let disabled = false
type Suite = (name: string, body: () => void) => unknown
type Suites = Suite & { if?: (enabled: boolean) => Suite; skip: Suite }
export function namedSuites<T extends Suites>(native: T) {
  if (!localMode) return native
  const bind =
    (register: Suite, skip = false) =>
    (name: string, body: () => void) => {
      const path = [...suites, name]
      const inactive = skip || disabled
      return register(name, () => {
        const previous = suites
        const wasDisabled = disabled
        suites = path
        disabled = inactive
        try {
          return body()
        } finally {
          suites = previous
          disabled = wasDisabled
        }
      })
    }
  return Object.assign(bind(native), {
    if: (enabled: boolean) => bind(enabled ? native : native.skip, !enabled),
    skip: bind(native.skip, true),
  })
}

export function maskedOutput(result: {
  status: number | null
  stdout: string
}) {
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error(`masked command failed: ${result.status}`)
  return result.stdout
}

export function stepGap(...keys: string[]) {
  if (!localMode || !keys.some(k => local?.missing[k])) return false
  const id = currentCase.getStore()
  if (!id) throw new Error('missing step case identity')
  return gap(id, ...keys)
}

export function gap(id: string, ...keys: string[]) {
  const reason = keys
    .filter(key => local?.missing[key])
    .map(key => `${key}: ${local!.missing[key]}`)
    .join('; ')
  if (!reason) return false
  appendFileSync(
    local!.report,
    JSON.stringify({
      kind: 'environment',
      id,
      part: keys.filter(k => local?.missing[k]).join(', '),
      reason,
    }) + '\n',
  )
  return true
}

// Only replace registrations with known missing prerequisites. Keep each file's
// native Bun bindings (including its platform guards) for every other test.
export type Register = (
  name: string,
  body: () => void,
  timeout?: number,
) => unknown
export function cases<T extends Register & { skip: Register }>(
  file: string,
  native: T,
  ...keys: string[]
) {
  const unavailable = keys.some(key => local?.missing[key])
  function bind(part?: string, whole = false, step = false) {
    if (!localMode || (!part && !unavailable && !step)) return native
    const register: Register = (name, body, timeout) => {
      if (disabled) return native.skip(name, () => {})
      const path = isAbsolute(file)
        ? relative(dirname(import.meta.dir), file)
        : file
      const id = `${path}: ${[...suites, name].join(' > ')}`
      if (part)
        appendFileSync(
          local!.report,
          JSON.stringify({
            kind: 'policy',
            id,
            part,
            reason: '本地分层不访问公网',
          }) + '\n',
        )
      if (whole || gap(id, ...keys)) return native.skip(name, () => {})
      return native(
        name,
        step ? () => currentCase.run(id, body) : body,
        timeout,
      )
    }
    return Object.assign(register, {
      if: (enabled: boolean) => (enabled ? register : native.skip),
    })
  }
  return {
    check: bind(),
    steps: bind(undefined, false, true),
    mixed: (part: string) => bind(part),
    publicOnly: () => bind('整例：公网访问', true),
    hook: <H>(register: H) => (unavailable ? ((() => {}) as H) : register),
  }
}

export function rootFixture() {
  const defaults = {
    deps: [] as string[],
    cat: 'cat',
    shell: undefined as string | undefined,
  }
  if (!localMode || process.platform !== 'linux') return defaults
  const shell = realpathSync(whichSync('bash')!)
  const cat = realpathSync(whichSync('cat')!)
  const nix = [shell, cat].filter(p => p.startsWith('/nix/store/'))
  if (!nix.length) return defaults
  const deps = execFileSync('nix-store', ['-qR', ...nix], {
    encoding: 'utf8',
    timeout: 5000,
  })
    .trim()
    .split('\n')
  if (deps.some(p => !/^\/nix\/store\/[a-z0-9]+-[^/]+$/.test(p)))
    throw new Error('invalid Nix closure')
  // A Nix profile can link cat to a multicall executable (coreutils).
  // Resolve its closure, but preserve the applet name used for argv[0].
  const applet = join(dirname(cat), 'cat')
  if (realpathSync(applet) !== cat)
    throw new Error('unexpected cat applet target')
  return { shell, cat: applet, deps }
}

export async function hasZsh() {
  // Local registration already checked PATH; which is not required.
  if (localMode) return true
  const result = await spawnAsync('which zsh', {
    shell: true,
    encoding: 'utf8',
  })
  if (result.status !== 0) console.log('zsh not available, skipping test')
  return result.status === 0
}

export async function skipSSH(
  config: string,
  wrap: (command: string) => Promise<string>,
) {
  if (!localMode) return false
  // Inspect the actual wrapper's SSH options without opening a connection.
  const cmd = await wrap(
    `sh -c "$GIT_SSH_COMMAND -G -F '${config}' github.com"`,
  )
  const options = execFileSync('sh', ['-c', cmd], {
    encoding: 'utf8',
    timeout: 5000,
  })
  if (
    !/^controlmaster (false|no)$/m.test(options) ||
    /^controlpath (?!none$)/m.test(options) ||
    !/^proxycommand .*socat .*PROXY:localhost:/m.test(options)
  )
    throw new Error('unexpected sandbox SSH configuration')
  return true
}

export function checkDenied(result: { status: number | null; stdout: string }) {
  if (
    result.status !== 0 ||
    !result.stdout.endsWith('\nSRT_STATUS=403') ||
    !result.stdout.includes('Connection blocked by network allowlist')
  )
    throw new Error(`expected HTTP policy denial, curl status ${result.status}`)
}

const httpBridgePort = 3128 // buildSandboxCommand's in-namespace listener
// socat is started in the background in the new network namespace. Wait for
// LISTEN before the *first* request, not by retrying a failed assertion.
export function proxyCommand(command: string) {
  if (!localMode || process.platform !== 'linux') return command
  return `for i in {1..50}; do
    if grep -Eq '^[[:space:]]*[0-9]+: [[:xdigit:]]+:${httpBridgePort.toString(16).padStart(4, '0').toUpperCase()} [^ ]+ 0A ' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
      ${command}
      exit $?
    fi
    sleep 0.02
  done
  echo 'local proxy listener not ready' >&2; exit 7`
}

export async function checkAllowedHttp(
  wrap: (command: string) => Promise<string>,
) {
  const cmd = await wrap(
    allowedCommand('curl -s --max-time 5 http://example.com 2>&1'),
  )
  const result = await spawnAsync(cmd, {
    shell: true,
    encoding: 'utf8',
    timeout: 10000,
  })
  checkSuccess(result)
  if (result.status !== 0 || !result.stdout.includes('Example Domain'))
    throw new Error(
      `expected example.com response, curl status ${result.status}`,
    )
}

// Keep strict-mode commands byte-for-byte; local negatives must distinguish
// the proxy's policy response from transport failure, including in pipelines.
export function denialCommand(
  original: string,
  url: string,
  tool: 'curl' | 'wget' = 'curl',
) {
  if (!localMode) return original
  if (tool === 'wget')
    return proxyCommand(
      `wget -S --content-on-error --timeout=2 --tries=1 -O - ${url} 2>&1`,
    )
  const field = url.startsWith('https:') ? 'http_connect' : 'http_code'
  return proxyCommand(
    `curl -q -sS --max-time 2 -w '\\nSRT_STATUS=%{${field}}' ${url}`,
  )
}

export function assertRejection(
  result: { status: number | null; stdout: string },
  kind: 'http' | 'connect' | 'wget',
) {
  if (!localMode) return
  if (kind === 'http') return checkDenied(result)
  if (kind === 'connect') {
    // curl versions report a refused tunnel as 7 or 56. The actual CONNECT
    // status, not the exit code, distinguishes it from a dead listener.
    if (
      (result.status !== 56 && result.status !== 7) ||
      !result.stdout.endsWith('\nSRT_STATUS=403')
    )
      throw new Error(`expected CONNECT 403, curl status ${result.status}`)
  } else if (
    result.status !== 8 ||
    !/HTTP\/1\.\d 403\b/.test(result.stdout) ||
    !result.stdout.includes('Connection blocked by network allowlist')
  ) {
    throw new Error(`expected proxy denial, wget status ${result.status}`)
  }
}

// Only isolate synchronous config resolution; never hold process-wide changes
// across an await or alter the proxy used by actual network tests.
export function fixtureProxy(config: Parameters<typeof resolveParentProxy>[0]) {
  if (!localMode) return resolveParentProxy(config)
  const saved = new Map<string, string>()
  try {
    for (const key of [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
    ]) {
      const value = process.env[key]
      if (value !== undefined) {
        saved.set(key, value)
        delete process.env[key]
      }
    }
    return resolveParentProxy(config)
  } finally {
    for (const [key, value] of saved) process.env[key] = value
  }
}

export async function loopbackOrigin() {
  const server = createServer((_req, res) => res.end('local proxy fixture'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: (server.address() as AddressInfo).port,
    close: () => server.close(),
  }
}

// No generic forwarding: only the fixture targets can succeed.
export function localParent(...tools: string[]) {
  const server = createServer((req, res) => {
    // Do not pool an HTTP connection across manager resets and CONNECT tests.
    res.setHeader('Connection', 'close')
    // Bun 1.3.11 includes :80 in absolute-form request targets.
    const target = URL.canParse(req.url ?? '') ? new URL(req.url!).href : ''
    if (target === 'http://example.com/') res.end('Example Domain')
    else if (target === 'http://api.github.com/') res.end('wildcard fixture')
    else res.writeHead(502).end()
  })
  server.on('connect', (req, socket) => {
    socket.on('error', () => {})
    if (req.url !== 'example.com:443') {
      socket.destroy()
      return
    }
    socket.write('HTTP/1.1 201 Created\r\n\r\n')
    socket.once('data', () =>
      socket.end(
        'HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\nExample Domain',
      ),
    )
  })
  return {
    async start() {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    },
    close() {
      server.close()
    },
    config() {
      if (!localMode || tools.some(tool => local?.missing[tool])) return {}
      const http = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      return { parentProxy: { http, https: http, noProxy: '' } }
    },
  }
}

export function allowedCommand(strict: string, host = 'example.com') {
  return localMode
    ? `curl -q -sS --max-time 5 -w '%{http_code}' http://${host}/`
    : strict
}

export function checkSuccess(
  result: { status: number | null; stdout: string },
  body = 'Example Domain',
) {
  if (!localMode || (result.status === 0 && result.stdout === body + '200'))
    return
  // curl -w appends exactly three digits; never log the payload or request.
  const suffix = result.stdout.slice(-3)
  const code = /^\d{3}$/.test(suffix) ? suffix : undefined
  const actual = code ? result.stdout.slice(0, -3) : result.stdout
  throw new Error(
    `expected HTTP 200 and fixture body; curl exit=${result.status}, HTTP=${code ?? 'unknown'}, body bytes=${Buffer.byteLength(actual)}, body matched=${actual === body}`,
  )
}

// Explicit proxy and literal target: never consult Windows DNS or system proxy settings.
export const windowsDenial = [
  'powershell -NoProfile -Command "',
  '$p=[uri]$env:HTTP_PROXY; if (!$p.IsLoopback) { exit 2 }; ',
  "$proxy='http://127.0.0.1:'+$p.Port; ",
  "$pass=ConvertTo-SecureString ([uri]::UnescapeDataString($p.UserInfo.Split(':')[1])) -AsPlainText -Force; ",
  "$cred=[System.Management.Automation.PSCredential]::new('srt',$pass); ",
  'try { (Invoke-WebRequest http://192.0.2.1/ -Proxy $proxy -ProxyCredential $cred -UseBasicParsing -TimeoutSec 5).StatusCode } ',
  'catch { [int]$_.Exception.Response.StatusCode }"',
].join('')

// One DNS A query for offline.invalid, answered only on host loopback.
export async function checkDnsIsolation(
  wrap: (cmd: string) => Promise<string>,
) {
  const server = createSocket('udp4')
  const query = Buffer.from(
    '123401000001000000000000076f66666c696e6507696e76616c69640000010001',
    'hex',
  )
  const answer = Buffer.concat([
    Buffer.from('123481800001000100000000', 'hex'),
    query.subarray(12),
    Buffer.from('c00c000100010000000000047f000001', 'hex'),
  ])
  let received = 0
  server.on('message', (packet, from) => {
    if (!packet.equals(query)) return
    received++
    server.send(answer, from.port, from.address)
  })
  server.bind(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const cmd = `python3 -c 'import socket
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
s.settimeout(1)
s.connect(("127.0.0.1",${server.address().port}))
s.send(bytes.fromhex("${query.toString('hex')}"))
try:
 print(s.recv(512).hex())
except (socket.timeout,ConnectionRefusedError):
 print("isolated")'`
    const run = async (command: string, expected: string) => {
      const r = await spawnAsync(command, { timeout: 3000 })
      if (r.status !== 0 || r.stdout.trim() !== expected)
        throw new Error(`DNS fixture failed (${r.status}): ${r.stderr}`)
    }
    await run(cmd, answer.toString('hex'))
    await run(await wrap(cmd), 'isolated')
    await run(cmd, answer.toString('hex'))
    if (received !== 2) throw new Error('sandbox DNS query reached host')
    // The trace checks destinations; only the successful control sequence proves isolation.
    if (localMode) writeFileSync(join(root, 'dns-verified'), 'ok')
  } finally {
    server.close()
  }
}
