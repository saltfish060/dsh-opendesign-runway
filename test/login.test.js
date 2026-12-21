import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  cookieHeaderFrom,
  createLoginFlow,
  findBrowser,
  isRemoteAuthority,
  loginAvailability,
  CDP_CONNECT_TIMEOUT_MS,
} from '../login/session-harvest.js'

test('cookie harvest keeps only strict console domains, filters expired cookies, and resolves duplicates', () => {
  const nowSec = 2_000_000_000
  const header = cookieHeaderFrom([
    { domain: '.open-design.ai', path: '/', name: 'od_session', value: 'old', expires: nowSec + 3600 },
    { domain: 'amr-api.open-design.ai', path: '/api', name: 'od_session', value: 'fresh', expires: nowSec + 3600 },
    { domain: 'open-design.ai', name: 'od_attr', value: 'bbb', expires: 0 },
    { domain: 'open-design.ai', name: 'expired_tok', value: 'stale', expires: nowSec - 10 },
    { domain: 'evilopen-design.ai', name: 'spoof', value: 'bad', expires: nowSec + 3600 },
    { domain: '.example.com', name: 'unrelated', value: 'ccc' },
    { domain: '.open-design.ai', name: '', value: 'd' },
  ], nowSec)
  assert.equal(header, 'od_session=fresh; od_attr=bbb')
  assert.equal(header.includes('unrelated'), false)
  assert.equal(header.includes('spoof'), false)
  assert.equal(header.includes('expired_tok'), false)
})

test('cookie harvest returns nothing when no console cookie exists', () => {
  assert.equal(cookieHeaderFrom([{ domain: '.example.com', name: 'x', value: 'y' }]), '')
  assert.equal(cookieHeaderFrom(null), '')
})

test('login is unavailable when the window cannot be seen', () => {
  assert.equal(loginAvailability({ remote: true }).available, false)
  assert.equal(loginAvailability({ lanBind: true }).available, false)
  assert.equal(loginAvailability({}).available, true)
})

test('isRemoteAuthority treats loopback as local and catches forwarded proxies and 0.0.0.0', () => {
  const makeRequest = (headersMap) => ({
    headers: { get: (name) => headersMap[name.toLowerCase()] ?? null },
    url: 'http://127.0.0.1:1/',
  })
  assert.equal(isRemoteAuthority(makeRequest({ host: '127.0.0.1:50187' })), false)
  assert.equal(isRemoteAuthority(makeRequest({ host: 'localhost' })), false)
  assert.equal(isRemoteAuthority(makeRequest({ host: '192.168.1.20:50187' })), true)
  assert.equal(isRemoteAuthority(makeRequest({ host: '0.0.0.0:50187' })), true)
  assert.equal(isRemoteAuthority(makeRequest({ host: '127.0.0.1:50187', 'x-forwarded-host': 'phone.example.com' })), true)
  assert.equal(isRemoteAuthority(makeRequest({ host: '127.0.0.1:50187', 'x-forwarded-for': '203.0.113.5' })), true)
})

test('a missing browser is reported rather than assumed, and LOCALAPPDATA/env paths are checked', () => {
  assert.equal(findBrowser(() => false, {}), null)
  assert.match(String(findBrowser((path) => path.includes('chrome.exe') && path.includes('Program Files'), {})), /chrome\.exe/)
  assert.equal(
    findBrowser((path) => path === 'D:\\Custom\\chrome.exe', { OPENDESIGN_BROWSER_PATH: 'D:\\Custom\\chrome.exe' }),
    'D:\\Custom\\chrome.exe',
  )
  const localHit = findBrowser(
    (path) => path.includes('LocalApp') && path.endsWith('chrome.exe'),
    { LOCALAPPDATA: 'C:\\Users\\test\\LocalApp' },
  )
  assert.match(String(localHit), /LocalApp.*chrome\.exe/)
})

test('the CDP deadline is long enough for a cold browser start', () => {
  assert.ok(CDP_CONNECT_TIMEOUT_MS >= 30_000)
})

test('cancelling a login while verify() is in flight never invokes onSuccess, and Chrome launches without wildcard origins', async () => {
  const verifyGate = Promise.withResolvers()
  let spawnArgs = null
  let persisted = 0

  const fakeChild = Object.assign(new EventEmitter(), {
    exitCode: null,
    killed: false,
    kill() { this.killed = true; this.exitCode = 0; this.emit('exit', 0) },
  })
  const flow = createLoginFlow({
    verify: async () => verifyGate.promise,
    onSuccess: async () => { persisted += 1 },
    io: {
      exists: () => true,
      findFreePort: async () => 54321,
      spawn: (_bin, args) => { spawnArgs = args; return fakeChild },
      waitForPageTarget: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:54321/devtools/page/1' }),
      connectCdp: async () => ({
        async send(method) {
          if (method === 'Storage.getCookies') {
            return { cookies: [{ domain: '.open-design.ai', name: 'od_session', value: 'tok-123' }] }
          }
          return {}
        },
        close() {},
      }),
      harvestIntervalMs: 10,
    },
  })

  await flow.startLogin()
  // Wait briefly until run() reaches verify()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(Array.isArray(spawnArgs))
  assert.equal(spawnArgs.includes('--remote-allow-origins=*'), false)
  assert.equal(spawnArgs.includes('--remote-debugging-address=127.0.0.1'), true)

  // Cancel while verify is still pending, then let verify succeed.
  const cancelPromise = flow.cancelLogin()
  verifyGate.resolve({ ok: true })
  await cancelPromise
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(persisted, 0)
  assert.equal(flow.loginStatus().state, 'idle')
})

test('spawn error aborts login immediately instead of waiting 45s for CDP timeout', async () => {
  const fakeChild = Object.assign(new EventEmitter(), {
    exitCode: null,
    killed: false,
    kill() { this.killed = true },
  })
  const flow = createLoginFlow({
    verify: async () => ({ ok: false }),
    onSuccess: async () => {},
    io: {
      exists: () => true,
      findFreePort: async () => 54322,
      spawn: () => {
        queueMicrotask(() => fakeChild.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })))
        return fakeChild
      },
      harvestIntervalMs: 10,
    },
  })
  const started = Date.now()
  await flow.startLogin()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.ok(Date.now() - started < 2000)
  assert.equal(flow.loginStatus().state, 'failed')
  assert.match(flow.loginStatus().message, /无法启动浏览器/)
})
