import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, PATHS } from '../index.js'
import { KEYS, LEGACY_KEYS, openDesignCookie } from '../lib/credentials.js'

/** A DSH credential service double backed by a Map. */
function fakeCredentials(initial = {}, options = {}) {
  const records = new Map(Object.entries(initial))
  return {
    records,
    async readRecord(key) {
      const payload = records.get(key)
      if (payload === undefined) throw new Error('not found')
      return { kind: 'grant', payload }
    },
    async modifyRecord(key, apply) {
      if (options.writeError) throw options.writeError
      records.set(key, (await apply())?.payload ?? null)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
}

/** A minimal Cordis context: captures the tool and the mounted routes. */
function createHost(credentials) {
  const routes = new Map()
  let tool = null
  const cleanups = []
  const effect = (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
  }
  const ctx = {
    tools: { register(instance) { tool = instance; return () => {} } },
    inject(names, callback) {
      if (names.includes('credentials')) callback({ credentials, effect })
      if (names.includes('connection')) {
        callback({
          effect,
          connection: {
            fetch: {
              register({ path, fetch }) { routes.set(path, fetch); return () => {} },
            },
          },
        })
      }
    },
    effect,
  }
  apply(ctx)
  return { routes, tool, dispose() { for (const fn of cleanups.reverse()) fn() } }
}

function snapshotRequest() {
  return {
    url: 'http://127.0.0.1/api/opendesign-runway/snapshot?interval=60',
    headers: { get: () => '127.0.0.1' },
  }
}

/** Mock the control-plane API; keyed by the Bearer controlKey. */
function mockPlane(t, accounts) {
  const requests = []
  const mock = t.mock.method(https, 'request', (options, callback) => {
    requests.push(options.path)
    const key = String(options.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const account = accounts[key]
    let body
    if (account !== undefined) {
      if (options.path === '/api/v1/workspaces') body = { items: [{ workspaceId: account.workspaceId, workspaceType: 'personal' }] }
      else if (options.path === `/api/v1/workspaces/${account.workspaceId}/billing/preflight`) {
        body = { balanceUsd: String(account.wallet), codingPlan: { tier: 'pro', windows: [] } }
      } else if (options.path === '/api/v1/billing/summary') body = { membershipTier: 'pro' }
    }
    const ok = body !== undefined
    const request = new EventEmitter()
    request.setTimeout = () => {}
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter()
      response.statusCode = ok ? 200 : 404
      response.setEncoding = () => {}
      callback(response)
      response.emit('data', ok ? JSON.stringify(body) : '{}')
      response.emit('end')
    })
    return request
  })
  syncBuiltinESMExports()
  return { requests, restore() { mock.mock.restore(); syncBuiltinESMExports() } }
}

function withAmrHome(t, profiles) {
  const dir = mkdtempSync(join(tmpdir(), 'runway-amr-'))
  const previous = { home: process.env.AMR_HOME, profile: process.env.OPEN_DESIGN_AMR_PROFILE, vela: process.env.VELA_PROFILE }
  process.env.AMR_HOME = dir
  delete process.env.OPEN_DESIGN_AMR_PROFILE
  delete process.env.VELA_PROFILE
  const write = (next) => writeFileSync(join(dir, 'config.json'), JSON.stringify({ profiles: next }), 'utf8')
  write(profiles)
  t.after(() => {
    if (previous.home === undefined) delete process.env.AMR_HOME; else process.env.AMR_HOME = previous.home
    if (previous.profile === undefined) delete process.env.OPEN_DESIGN_AMR_PROFILE; else process.env.OPEN_DESIGN_AMR_PROFILE = previous.profile
    if (previous.vela === undefined) delete process.env.VELA_PROFILE; else process.env.VELA_PROFILE = previous.vela
    rmSync(dir, { recursive: true, force: true })
  })
  return { write }
}

const KEY_A = 'vela_ctrl_account_aaaa'
const KEY_B = 'vela_ctrl_account_bbbb'

test('replacing the on-disk controlKey invalidates the store and advances the epoch at the next snapshot', async (t) => {
  const amr = withAmrHome(t, { prod: { controlKey: KEY_A } })
  const plane = mockPlane(t, {
    [KEY_A]: { workspaceId: 'wa', wallet: 10 },
    [KEY_B]: { workspaceId: 'wb', wallet: 20 },
  })
  const host = createHost(fakeCredentials())
  try {
    const first = await (await host.routes.get(PATHS.snapshot)(snapshotRequest())).json()
    assert.equal(first.reading.status, 'ok')
    assert.equal(first.reading.money.amount, 10)
    assert.equal(first.reading.workspaceId, 'wa')
    assert.equal(typeof first.credentialTag, 'string')
    assert.match(first.credentialTag, /^[0-9a-f]{16}$/)
    const firstEpoch = first.epoch
    const firstRequests = plane.requests.length

    // Same credentials, inside the refresh floor: the cached reading is served
    // and no new upstream request is made.
    const again = await (await host.routes.get(PATHS.snapshot)(snapshotRequest())).json()
    assert.equal(again.reading.money.amount, 10)
    assert.equal(again.epoch, firstEpoch)
    assert.equal(again.credentialTag, first.credentialTag)
    assert.equal(plane.requests.length, firstRequests)

    // Another account is logged in through the vendor CLI, which only rewrites
    // the config file; nothing tells the plugin directly.
    amr.write({ prod: { controlKey: KEY_B } })
    const switched = await (await host.routes.get(PATHS.snapshot)(snapshotRequest())).json()
    assert.equal(switched.reading.status, 'ok')
    assert.equal(switched.reading.money.amount, 20)
    assert.equal(switched.reading.workspaceId, 'wb')
    assert.equal(switched.reading.identity.tail, KEY_B.slice(-4))
    assert.equal(switched.epoch, firstEpoch + 1)
    assert.notEqual(switched.credentialTag, first.credentialTag)
  } finally {
    plane.restore()
    host.dispose()
  }
})

test('sign-out writes a revocation marker, keeps working, and blocks the legacy cookie', async (t) => {
  const credentials = fakeCredentials({
    [LEGACY_KEYS['opendesign-session']]: { cookie: 'session=legacy-account' },
  })
  const host = createHost(credentials)
  try {
    const response = await host.routes.get(PATHS.logout)({ url: 'http://127.0.0.1', headers: { get: () => '127.0.0.1' } })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
    const own = credentials.records.get(KEYS['opendesign-session'])
    assert.equal(typeof own.revokedAt, 'number')
    assert.equal(await openDesignCookie(credentials), null)
    // The old plugin's record was not touched; the marker is what blocks it.
    assert.equal(credentials.records.has(LEGACY_KEYS['opendesign-session']), true)
  } finally {
    host.dispose()
  }
})

test('a sign-out whose marker cannot be written reports failure instead of ok', async () => {
  const credentials = fakeCredentials({}, { writeError: new Error('store is read-only') })
  const host = createHost(credentials)
  try {
    const response = await host.routes.get(PATHS.logout)({ url: 'http://127.0.0.1', headers: { get: () => '127.0.0.1' } })
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.match(body.message, /无法清除本机浏览器会话/)
    assert.match(body.message, /store is read-only/)
  } finally {
    host.dispose()
  }
})

test('transient network errors arm short backoff (~15s) instead of locking out for 5 minutes', async (t) => {
  withAmrHome(t, { prod: { controlKey: KEY_A } })
  const mock = t.mock.method(https, 'request', (_options) => {
    const request = new EventEmitter()
    request.setTimeout = () => {}
    request.destroy = () => {}
    request.end = () => queueMicrotask(() => request.emit('error', Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })))
    return request
  })
  syncBuiltinESMExports()
  const host = createHost(fakeCredentials())
  try {
    const before = Date.now()
    const body = await (await host.routes.get(PATHS.snapshot)(snapshotRequest())).json()
    assert.equal(body.reading.status, 'network-error')
    assert.equal(typeof body.cooldownUntil, 'number')
    const waitMs = body.cooldownUntil - before
    assert.ok(waitMs >= 10_000 && waitMs <= 25_000, `expected ~15s backoff, got ${waitMs}ms`)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    host.dispose()
  }
})

test('credential route strips Cookie prefix and returns structured 500 JSON when store write fails', async (t) => {
  const mock = t.mock.method(https, 'request', (options, callback) => {
    assert.equal(options.headers.cookie, 'session=clean-val')
    const req = new EventEmitter()
    req.setTimeout = () => {}
    req.destroy = () => {}
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter()
      res.statusCode = 200
      res.headers = {}
      callback(res)
      if (options.path === '/api/auth/get-session') res.emit('data', JSON.stringify({ session: { id: 's1' } }))
      else if (options.path === '/api/v1/workspaces') res.emit('data', JSON.stringify({ items: [{ workspaceId: 'w1', workspaceType: 'personal' }] }))
      else if (options.path.endsWith('/coding-plan-usage')) res.emit('data', JSON.stringify({ codingPlan: { tier: 'go', windows: [] } }))
      else if (options.path.endsWith('/wallet/balance')) res.emit('data', JSON.stringify({ balanceUsd: '3.00' }))
      else if (options.path.includes('/billing/usage')) res.emit('data', JSON.stringify({ entries: [] }))
      else if (options.path === '/api/v1/billing/summary') res.emit('data', JSON.stringify({ subscriptionStatus: 'active' }))
      res.emit('end')
    })
    return req
  })
  syncBuiltinESMExports()
  const host = createHost(fakeCredentials({}, { writeError: new Error('disk full') }))
  try {
    const res = await host.routes.get(PATHS.credential)({
      url: 'http://127.0.0.1/api/opendesign-runway/credential',
      headers: { get: () => '127.0.0.1' },
      json: async () => ({ cookie: '  Cookie: session=clean-val\r\n' }),
    })
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.match(body.message, /写入本机凭据库失败/)
    assert.match(body.message, /disk full/)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    host.dispose()
  }
})

test('switching source query parameter advances epoch and updates credentialTag', async (t) => {
  withAmrHome(t, { prod: { controlKey: KEY_A } })
  const plane = mockPlane(t, { [KEY_A]: { workspaceId: 'wa', wallet: 10 } })
  const host = createHost(fakeCredentials())
  try {
    const first = await (await host.routes.get(PATHS.snapshot)(snapshotRequest())).json()
    const ctrlReq = {
      url: 'http://127.0.0.1/api/opendesign-runway/snapshot?interval=60&source=control',
      headers: { get: () => '127.0.0.1' },
    }
    const second = await (await host.routes.get(PATHS.snapshot)(ctrlReq)).json()
    assert.equal(second.source, 'control')
    assert.equal(second.epoch, first.epoch + 1)
    assert.notEqual(second.credentialTag, first.credentialTag)
  } finally {
    plane.restore()
    host.dispose()
  }
})
