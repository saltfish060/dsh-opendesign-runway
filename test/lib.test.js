import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

import { createStore } from '../lib/store.js'
import { call, describeError, echo, parseRetryAfter } from '../lib/http.js'
import { controlKeyFromDisk, amrConfigPath, maskCookie, sanitizeCookieInput } from '../lib/credentials.js'

test('call() classifies a transport failure without throwing', async () => {
  const result = await call({ url: 'https://example.invalid/api', timeoutMs: 200 })
  assert.equal(result.status, null)
  assert.equal(result.kind, 'network-error')
  assert.ok(result.error)
})

test('call() rejects non-https URLs instead of guessing a scheme', async () => {
  const result = await call({ url: 'http://example.invalid/api', timeoutMs: 200 })
  assert.equal(result.kind, 'network-error')
  assert.match(String(result.error?.message), /https/)
})

test('describeError keeps one line and echo caps the body', () => {
  assert.equal(describeError(new Error('first\nsecond')), 'first')
  assert.ok(echo('x'.repeat(1000)).length <= 401)
  assert.equal(echo('短').endsWith('…'), false)
})

test('store: a single reading cannot yield a burn rate', () => {
  const store = createStore({ now: () => 1_000 })
  store.recordSuccess('p', { status: 'ok', money: { amount: 10 }, queriedAt: 1_000 })
  assert.equal(store.burnRate('p'), null)
})

test('store: two readings 60s apart produce a daily rate', () => {
  let clock = 0
  const store = createStore({ now: () => clock })
  clock = 0
  store.recordSuccess('p', { status: 'ok', money: { amount: 10 }, queriedAt: 0 })
  clock = 60_000
  store.recordSuccess('p', { status: 'ok', money: { amount: 9 }, queriedAt: 60_000 })
  const rate = store.burnRate('p')
  assert.ok(rate !== null)
  assert.equal(Math.round(rate.perDay), 1440)
})

test('store: a top-up is not counted as a burn rate', () => {
  let clock = 0
  const store = createStore({ now: () => clock })
  store.recordSuccess('p', { status: 'ok', money: { amount: 10 }, queriedAt: 0 })
  clock = 60_000
  store.recordSuccess('p', { status: 'ok', money: { amount: 20 }, queriedAt: 60_000 })
  assert.equal(store.burnRate('p'), null)
})

test('store: the refresh floor holds until minIntervalMs elapses', () => {
  let clock = 0
  const store = createStore({ minIntervalMs: 60_000, now: () => clock })
  store.recordSuccess('p', { status: 'ok', money: { amount: 10 }, queriedAt: 0 })
  clock = 30_000
  assert.equal(store.mayAutoRefresh('p'), false)
  clock = 61_000
  assert.equal(store.mayAutoRefresh('p'), true)
})

test('store: a caller can wait longer but cannot lower the upstream refresh floor', () => {
  let t = 100_000
  const store = createStore({ now: () => t, minIntervalMs: 60_000 })
  store.recordSuccess('p', { status: 'ok', queriedAt: t })
  t += 30_000
  assert.equal(store.mayAutoRefresh('p', 30_000), false)
  t += 30_000
  assert.equal(store.mayAutoRefresh('p'), true)
  assert.equal(store.mayAutoRefresh('p', 120_000), false)
  t += 60_000
  assert.equal(store.mayAutoRefresh('p', 120_000), true)
})

test('store: a failure arms the cooldown and a forced refresh clears it', () => {
  let clock = 0
  const store = createStore({ cooldownMs: 300_000, now: () => clock })
  store.recordFailure('p', { status: 'http-error', queriedAt: 0 })
  clock = 10_000
  assert.equal(store.mayAutoRefresh('p'), false)
  store.clearCooldown('p')
  assert.equal(store.mayAutoRefresh('p'), true)
})

test('store: concurrent callers share one request', async () => {
  const store = createStore()
  let runs = 0
  const run = async () => { runs += 1; return 'value' }
  const [first, second] = await Promise.all([store.coalesce('p', run), store.coalesce('p', run)])
  assert.equal(first, 'value')
  assert.equal(second, 'value')
  assert.equal(runs, 1)
})

test('store: invalidation detaches an old request and clears its account data', async () => {
  const store = createStore()
  store.recordSuccess('p', { status: 'ok', queriedAt: Date.now() })
  const old = Promise.withResolvers()
  const next = Promise.withResolvers()
  const oldRead = store.coalesce('p', () => old.promise)
  store.invalidate('p')
  assert.equal(store.get('p').status, 'no-reading')
  const freshRead = store.coalesce('p', () => next.promise)
  old.resolve('old')
  await oldRead
  assert.equal(store.coalesce('p', () => 'duplicate'), freshRead)
  next.resolve('new')
  assert.equal(await freshRead, 'new')
})

test('AMR config is resolved the way the vendor CLI resolves it', () => {
  assert.equal(amrConfigPath({ AMR_HOME: 'C:\\custom' }), 'C:\\custom\\config.json')
  assert.ok(amrConfigPath({}).endsWith('config.json'))
})

test('controlKeyFromDisk reports a missing file instead of throwing', () => {
  const result = controlKeyFromDisk({ AMR_HOME: 'C:\\definitely\\not\\here' }, () => {
    const error = new Error('missing')
    error.code = 'ENOENT'
    throw error
  })
  assert.equal(result.ok, false)
  assert.match(String(result.reason), /没有/)
})

test('controlKeyFromDisk picks the only profile when no profile was explicitly named', () => {
  const config = JSON.stringify({ profiles: { work: { controlKey: 'vela_ctrl_test1234', apiUrl: 'https://api.example' } } })
  const result = controlKeyFromDisk({ AMR_HOME: '' }, () => config)
  assert.equal(result.ok, true)
  assert.equal(result.controlKey, 'vela_ctrl_test1234')
  assert.equal(result.apiUrl, 'https://api.example')
})

test('controlKeyFromDisk never substitutes another account for an explicitly named missing profile', () => {
  // One profile on disk is still not the one the caller asked for.
  const config = JSON.stringify({ profiles: { work: { controlKey: 'vela_ctrl_test1234' } } })
  const explicit = controlKeyFromDisk({ OPEN_DESIGN_AMR_PROFILE: 'nope' }, () => config)
  assert.equal(explicit.ok, false)
  assert.equal(explicit.controlKey, null)
  assert.match(String(explicit.reason), /没有「nope」档案/)
  const viaVela = controlKeyFromDisk({ VELA_PROFILE: 'nope' }, () => config)
  assert.equal(viaVela.ok, false)
})

test('controlKeyFromDisk refuses to choose between two profiles', () => {
  const config = JSON.stringify({ profiles: { prod: { controlKey: 'a' }, other: { controlKey: 'b' } } })
  const result = controlKeyFromDisk({ OPEN_DESIGN_AMR_PROFILE: 'missing' }, () => config)
  assert.equal(result.ok, false)
  assert.match(String(result.reason), /现有/)
})

test('maskCookie exposes only the tail', () => {
  assert.deepEqual(maskCookie(null), { set: false, tail: '' })
  assert.deepEqual(maskCookie('session=abcdefgh7890'), { set: true, tail: '7890' })
  // A real harvested header ends with URL-encoded padding and a semicolon.
  assert.deepEqual(maskCookie('session=abcDEF%3D%3D; other=x'), { set: true, tail: 'cDEF' })
})

test('amrConfigPath expands Windows tilde paths as well as POSIX ones', () => {
  const winTilde = amrConfigPath({ AMR_HOME: '~\\.custom-amr' })
  assert.equal(winTilde.includes('~'), false)
  assert.ok(winTilde.endsWith('.custom-amr\\config.json') || winTilde.endsWith('.custom-amr/config.json'))
})

test('sanitizeCookieInput strips Cookie header prefix, quotes and newlines, and rejects control chars', () => {
  assert.equal(sanitizeCookieInput('Cookie: session=abc; theme=dark'), 'session=abc; theme=dark')
  assert.equal(sanitizeCookieInput('  "cookie: session=xyz\r\n"  '), 'session=xyz')
  assert.equal(sanitizeCookieInput('session=bad\x00value'), null)
  assert.equal(sanitizeCookieInput('   '), null)
})

test('parseRetryAfter parses delta seconds and HTTP dates', () => {
  const base = Date.UTC(2026, 11, 18, 12, 0, 0)
  assert.equal(parseRetryAfter('45', base), 45_000)
  assert.equal(parseRetryAfter(new Date(base + 30_000).toUTCString(), base), 30_000)
  assert.equal(parseRetryAfter('not-a-date', base), null)
})

test('call() follows same-origin HTTPS redirects, refuses cross-origin redirects, and parses Retry-After', async (t) => {
  const seen = []
  const mock = t.mock.method(https, 'request', (options, callback) => {
    seen.push(`${options.hostname}${options.path}`)
    const req = new EventEmitter()
    req.setTimeout = () => {}
    req.destroy = () => {}
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter()
      res.complete = true
      if (options.path === '/redirect-same') {
        res.statusCode = 302
        res.headers = { location: '/final' }
        callback(res)
        res.emit('end')
      } else if (options.path === '/final') {
        res.statusCode = 200
        res.headers = {}
        callback(res)
        res.emit('data', JSON.stringify({ ok: true }))
        res.emit('end')
      } else if (options.path === '/redirect-cross') {
        res.statusCode = 302
        res.headers = { location: 'https://evil.example/steal' }
        callback(res)
        res.emit('end')
      } else if (options.path === '/limited') {
        res.statusCode = 429
        res.headers = { 'retry-after': '42' }
        callback(res)
        res.emit('end')
      } else if (options.path === '/truncated') {
        res.statusCode = 200
        res.headers = {}
        res.complete = false
        callback(res)
        res.emit('data', '{"ok":true}')
        res.emit('end')
      }
    })
    return req
  })
  syncBuiltinESMExports()
  try {
    const ok = await call({ url: 'https://amr-api.open-design.ai/redirect-same' })
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.body, { ok: true })

    const cross = await call({ url: 'https://amr-api.open-design.ai/redirect-cross' })
    assert.equal(cross.ok, false)
    assert.equal(cross.kind, 'http-error')
    assert.equal(seen.some((u) => u.includes('evil.example')), false)

    const limited = await call({ url: 'https://amr-api.open-design.ai/limited' })
    assert.equal(limited.kind, 'rate-limited')
    assert.equal(limited.retryAfterMs, 42_000)

    const truncated = await call({ url: 'https://amr-api.open-design.ai/truncated' })
    assert.equal(truncated.kind, 'network-error')
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('store: supports custom failure cooldown and resets failureCount on success', () => {
  let clock = 1000
  const store = createStore({ cooldownMs: 300_000, now: () => clock })
  store.recordFailure('p', { status: 'network-error', queriedAt: clock }, { cooldownMs: 15_000 })
  assert.equal(store.failureCount('p'), 1)
  assert.equal(store.cooldownUntil('p'), 16_000)
  clock = 10_000
  assert.equal(store.mayAutoRefresh('p'), false)
  clock = 16_000
  assert.equal(store.mayAutoRefresh('p'), true)
  store.recordSuccess('p', { status: 'ok', queriedAt: clock })
  assert.equal(store.failureCount('p'), 0)
  assert.equal(store.cooldownUntil('p'), null)
})
