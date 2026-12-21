import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

import { read as readOpenDesign } from '../adapters/opendesign.js'

/**
 * One reading describes one account.
 *
 * The browser cookie and the on-disk controlKey can belong to different accounts.
 * Whatever is chosen, the window figures, wallet, usage history, workspace id and
 * identity must all come from that same channel; nothing from the other account
 * may be attached to it.
 */

const HOUR_WINDOW = {
  policyId: 'policy-1',
  durationSeconds: 18_000,
  usedCredits: '1000',
  limitCredits: '50000',
  remainingCredits: '49000',
  windowStart: '2026-11-20T00:00:00Z',
  resetsAt: '2026-11-20T05:00:00Z',
}

const DAY_WINDOW = {
  policyId: 'policy-7',
  durationSeconds: 604_800,
  usedCredits: '1000',
  limitCredits: '150000',
  remainingCredits: '149000',
  windowStart: '2026-11-18T00:00:00Z',
  resetsAt: '2026-11-25T00:00:00Z',
}

const USAGE_ENTRY = {
  // The plugin asks for "today" in UTC; stamp the fixture with the current moment
  // so it always falls in that day.
  createdAt: new Date().toISOString(),
  model: 'model-a',
  inputTokens: 1000,
  outputTokens: 10,
  cacheReadTokens: 0,
  listChargedUsd: '0.001',
  amountUsd: '0',
  designPlanContribution: { amountUsd: '0.0005' },
  unitPrices: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
}

/** Mock node:https request, keyed by cookie or Bearer key in the request headers. */
function mockHttps(t, handler) {
  const paths = []
  const mock = t.mock.method(https, 'request', (options, callback) => {
    paths.push({ path: options.path, headers: options.headers })
    const reply = handler(options.headers, options.path)
    const request = new EventEmitter()
    request.setTimeout = () => {}
    request.end = () => queueMicrotask(() => {
      const response = new EventEmitter()
      response.statusCode = reply.status ?? 200
      response.setEncoding = () => {}
      callback(response)
      response.emit('data', JSON.stringify(reply.body))
      response.emit('end')
    })
    return request
  })
  syncBuiltinESMExports()
  return { paths, restore() { mock.mock.restore(); syncBuiltinESMExports() } }
}

/**
 * Account A on the cookie: free, no plan windows, wallet 0.
 * Account B on the controlKey: pro plan with a window, wallet 20.
 */
function twoAccounts() {
  return (headers, path) => {
    if (path === '/api/auth/get-session') return { body: { session: { id: 'session-a' } } }
    if (headers.authorization === 'Bearer key-b') {
      if (path === '/api/v1/workspaces') return { body: { items: [{ workspaceId: 'wb', workspaceType: 'personal' }] } }
      if (path === '/api/v1/workspaces/wb/billing/preflight') {
        return { body: { balanceUsd: '20', codingPlan: { tier: 'pro', windows: [DAY_WINDOW] } } }
      }
      if (path === '/api/v1/billing/summary') {
        return { body: { membershipTier: 'pro', subscriptionCurrentPeriodEnd: '2026-12-01T00:00:00.000Z', todayConsumedUsd: 0.5 } }
      }
      throw new Error(`unexpected control request ${path}`)
    }
    if (headers.cookie === 'session=account-a') {
      if (path === '/api/v1/workspaces') return { body: { items: [{ workspaceId: 'wa', workspaceType: 'personal' }] } }
      if (path === '/api/v1/workspaces/wa/billing/coding-plan-usage') {
        return { body: { codingPlan: { tier: 'free', windows: [] } } }
      }
      if (path === '/api/v1/workspaces/wa/wallet/balance') return { body: { balanceUsd: '0' } }
      if (path.startsWith('/api/v1/workspaces/wa/billing/usage')) {
        return { body: { entries: [USAGE_ENTRY], hasMore: false } }
      }
      if (path === '/api/v1/billing/summary') return { body: { subscriptionStatus: 'none' } }
      throw new Error(`unexpected cookie request ${path}`)
    }
    throw new Error(`unexpected request ${path} ${JSON.stringify(headers)}`)
  }
}

/**
 * Cookie is account A (free), controlKey is account B (pro with windows).
 * The reading is B; nothing from A may appear in it.
 */
test('a controlKey reading carries no usage or workspace from a different cookie account', async (t) => {
  const mock = mockHttps(t, twoAccounts())
  try {
    const reading = await readOpenDesign({ source: 'auto', cookie: 'session=account-a', controlKey: 'key-b' })
    assert.equal(reading.status, 'ok')
    assert.equal(reading.channel, 'control')
    assert.equal(reading.identity.label, 'controlKey')
    assert.equal(reading.money.amount, 20)
    assert.equal(reading.tier, 'pro')
    assert.equal(reading.windows.length, 1)
    assert.equal(reading.workspaceId, 'wb')
    assert.equal(reading.usage, null)
    assert.equal(reading.summaryUsage.today, 0.5)
    assert.equal(mock.paths.some(({ path }) => path.includes('/workspaces/wa/billing/usage')), false)
  } finally {
    mock.restore()
  }
})

/**
 * The controlKey is still present in auto mode, but the cookie account is the
 * one with plan windows. The reading is A: its workspace id and its usage.
 */
test('a cookie reading reports the cookie workspace and its own token usage', async (t) => {
  const handler = (headers, path) => {
    if (path.endsWith('/billing/coding-plan-usage') && headers.cookie === 'session=account-a') {
      return { body: { codingPlan: { tier: 'go', windows: [HOUR_WINDOW] } } }
    }
    if (path.endsWith('/wallet/balance') && headers.cookie === 'session=account-a') {
      return { body: { balanceUsd: '1.10' } }
    }
    if (path.startsWith('/api/v1/workspaces/wa/billing/usage') && headers.cookie === 'session=account-a') {
      return { body: { entries: [USAGE_ENTRY], hasMore: false } }
    }
    if (path === '/api/v1/billing/summary' && headers.cookie === 'session=account-a') {
      return { body: { subscriptionStatus: 'active', subscriptionCurrentPeriodEnd: '2026-12-01T00:00:00.000Z' } }
    }
    return twoAccounts()(headers, path)
  }
  const mock = mockHttps(t, handler)
  try {
    const reading = await readOpenDesign({ source: 'auto', cookie: 'session=account-a', controlKey: 'key-b' })
    assert.equal(reading.status, 'ok')
    assert.equal(reading.channel, 'cookie')
    assert.equal(reading.identity.label, '浏览器会话')
    assert.equal(reading.money.amount, 1.1)
    assert.equal(reading.windows.length, 1)
    assert.equal(reading.workspaceId, 'wa')
    assert.equal(reading.tier, 'go')
    assert.equal(reading.usage.today.requests, 1)
    assert.equal(reading.usage.recent[0].model, 'model-a')
    assert.equal(reading.summaryUsage, null)
  } finally {
    mock.restore()
  }
})

/** With only a controlKey, the money summary must not masquerade as token usage. */
test('a control-only reading keeps its money summary separate from token usage', async (t) => {
  const mock = mockHttps(t, twoAccounts())
  try {
    const reading = await readOpenDesign({ source: 'auto', cookie: null, controlKey: 'key-b' })
    assert.equal(reading.status, 'ok')
    assert.equal(reading.channel, 'control')
    assert.equal(reading.workspaceId, 'wb')
    assert.equal(reading.usage, null)
    assert.equal(reading.summaryUsage.today, 0.5)
  } finally {
    mock.restore()
  }
})

test('auto mode skips redundant control requests when cookie already returns plan windows', async (t) => {
  const handler = (headers, path) => {
    if (path === '/api/auth/get-session') {
      return { body: { session: { id: 'session-a' }, user: { email: 'amber060@example.com' } } }
    }
    if (headers.cookie === 'session=account-a') {
      if (path === '/api/v1/workspaces') return { body: { items: [{ workspaceId: 'wa', workspaceType: 'personal' }] } }
      if (path.endsWith('/billing/coding-plan-usage')) return { body: { codingPlan: { tier: 'go', windows: [HOUR_WINDOW] } } }
      if (path.endsWith('/wallet/balance')) return { body: { balanceUsd: '1.10' } }
      if (path.startsWith('/api/v1/workspaces/wa/billing/usage')) return { body: { entries: [USAGE_ENTRY], hasMore: false } }
      if (path === '/api/v1/billing/summary') return { body: { subscriptionStatus: 'active' } }
    }
    throw new Error(`control channel should not have been called: ${path}`)
  }
  const mock = mockHttps(t, handler)
  try {
    const reading = await readOpenDesign({ source: 'auto', cookie: 'session=account-a', controlKey: 'key-b' })
    assert.equal(reading.status, 'ok')
    assert.equal(reading.channel, 'cookie')
    assert.equal(reading.identity.account, 'am***@example.com')
    assert.equal(mock.paths.some(({ headers }) => headers.authorization !== undefined), false)
  } finally {
    mock.restore()
  }
})

test('an expired browser cookie reports unauthorized instead of silently falling back to another account controlKey', async (t) => {
  const handler = (headers, path) => {
    if (path === '/api/auth/get-session') return { status: 200, body: null }
    throw new Error(`controlKey account must not be queried when browser session expired: ${path}`)
  }
  const mock = mockHttps(t, handler)
  try {
    const reading = await readOpenDesign({ source: 'auto', cookie: 'session=expired-a', controlKey: 'key-b' })
    assert.equal(reading.status, 'unauthorized')
    assert.equal(reading.money, null)
    assert.match(reading.message, /浏览器会话已失效/)
  } finally {
    mock.restore()
  }
})

test('rate-limited and malformed 200 responses are classified accurately instead of no-credential or empty plan', async (t) => {
  const mock429 = mockHttps(t, (_headers, path) => {
    if (path === '/api/v1/workspaces') return { status: 429, body: { error: 'too many requests' } }
    throw new Error(`unexpected ${path}`)
  })
  try {
    const limited = await readOpenDesign({ source: 'auto', cookie: null, controlKey: 'key-b' })
    assert.equal(limited.status, 'rate-limited')
    assert.equal(limited.money, null)
  } finally {
    mock429.restore()
  }

  const mockMalformed = mockHttps(t, (_headers, path) => {
    if (path === '/api/v1/workspaces') return { body: { items: [{ workspaceId: 'wb', workspaceType: 'personal' }] } }
    if (path.endsWith('/billing/preflight')) return { body: { error: 'upstream_oops' } }
    throw new Error(`unexpected ${path}`)
  })
  try {
    const malformed = await readOpenDesign({ source: 'control', cookie: null, controlKey: 'key-b' })
    assert.equal(malformed.status, 'parse-failed')
    assert.equal(malformed.money, null)
  } finally {
    mockMalformed.restore()
  }
})
