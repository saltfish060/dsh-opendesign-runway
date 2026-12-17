/**
 * dsh-opendesign-runway — host half.
 *
 * One provider, one reading contract. What it deliberately does not do: write the
 * vendor's config file, drive a password login (the console requires Turnstile),
 * or touch a browser profile the user actually browses in.
 */

import { createHash } from 'node:crypto'
import { read as readOpenDesign, sourceLine as openDesignSource } from './adapters/opendesign.js'
import {
  KEYS,
  controlKeyFromDisk,
  maskCookie,
  openDesignCookie,
  revokeCookie,
  writeRecord,
} from './lib/credentials.js'
import { createStore } from './lib/store.js'
import { describeError, echo } from './lib/http.js'
import { createLoginFlow, defaultVerifier, isRemoteAuthority, loginAvailability } from './login/session-harvest.js'

export const name = 'opendesign-runway'
export const inject = ['tools']

/**
 * The single provider this plugin answers.
 *
 * The DSH route is configured as `opendesign`, but the console and older plugins
 * have also spelled it `open-design` / `open_design`; all three are accepted so a
 * rename on either side does not make the pill silently disappear.
 */
export const PROVIDER = 'opendesign'
export const PROVIDER_ALIASES = Object.freeze(['opendesign', 'open-design', 'open_design'])

/** Browser-half routes. */
export const PATHS = Object.freeze({
  snapshot: '/api/opendesign-runway/snapshot',
  login: '/api/opendesign-runway/login',
  credential: '/api/opendesign-runway/credential',
  logout: '/api/opendesign-runway/logout',
})

/** Default refresh floor, in seconds. */
const DEFAULT_MIN_INTERVAL_SEC = 60
const REFRESH_INTERVALS_SEC = [60, 120, 300, 600]
/** Default failure cooldown, in seconds. */
const DEFAULT_COOLDOWN_SEC = 300

/** A trimmed non-empty string, else null. */
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** JSON response helper. */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const tools = ctx.tools
  if (tools === undefined) return

  let credentials
  ctx.inject(['credentials'], (cctx) => { credentials = cctx.credentials })

  const store = createStore({
    minIntervalMs: DEFAULT_MIN_INTERVAL_SEC * 1000,
    cooldownMs: DEFAULT_COOLDOWN_SEC * 1000,
  })

  /** Resolve the reading for one credentials snapshot, bypassing the cache policy. */
  const readProvider = async (fingerprint) => readOpenDesign({
    source: 'auto',
    cookie: fingerprint.cookie,
    controlKey: fingerprint.controlKey,
  })

  /**
   * A stable tag for the current credential pair.
   *
   * The client keeps the last good snapshot in localStorage across restarts, so
   * the tag has to survive a restart too; a process counter would not. Two
   * different accounts produce two different tags, which is what lets the
   * browser drop a cache written under the previous account.
   */
  const tagOf = (cookie, controlKey) => createHash('sha256')
    .update(JSON.stringify([cookie ?? '', controlKey ?? '']))
    .digest('hex')
    .slice(0, 16)

  /** Read the credential pair as it exists right now, with its tag. */
  const credentialsNow = async () => {
    const cookie = await openDesignCookie(credentials)
    const disk = controlKeyFromDisk()
    const controlKey = disk.ok ? disk.controlKey : null
    return { cookie, disk, controlKey, tag: tagOf(cookie, controlKey) }
  }

  // The epoch increases whenever the credential pair changes, whether through
  // this plugin's own routes or because ~/.amr/config.json was rewritten by the
  // vendor CLI. Responses carry it so an older in-flight reply cannot be taken
  // for the current account.
  let credentialRevision = 0
  let activeTag = null

  /** This plugin changed its own stored credential (login, bind, sign-out). */
  function credentialsChanged() {
    credentialRevision += 1
    activeTag = null
    store.invalidate(PROVIDER)
  }

  /**
   * Bring the store in line with the credentials on disk and resolve a reading.
   * @param {{ force?: boolean, intervalSec?: number }} [options]
   * @returns {Promise<{ reading: object, epoch: number, tag: string, cookie: string | null, disk: object }>}
   */
  const refreshState = async (options = {}) => {
    const fingerprint = await credentialsNow()
    if (activeTag === null) {
      activeTag = fingerprint.tag
    } else if (activeTag !== fingerprint.tag) {
      // The pair changed without going through our routes: the vendor CLI was
      // pointed at another account, or the stored cookie was replaced elsewhere.
      activeTag = fingerprint.tag
      credentialRevision += 1
      store.invalidate(PROVIDER)
    }
    if (options.force === true) store.clearCooldown(PROVIDER)
    const intervalMs = (options.intervalSec ?? DEFAULT_MIN_INTERVAL_SEC) * 1000
    if (options.force !== true && !store.mayAutoRefresh(PROVIDER, intervalMs)) {
      return { reading: store.get(PROVIDER), epoch: credentialRevision, tag: activeTag, cookie: fingerprint.cookie, disk: fingerprint.disk }
    }
    const revision = credentialRevision
    const outcome = await store.coalesce(PROVIDER, async () => {
      let reading
      try {
        reading = await readProvider(fingerprint)
      } catch (error) {
        reading = {
          provider: PROVIDER,
          status: 'network-error',
          identity: null,
          money: null,
          windows: [],
          usage: null,
          trail: [],
          message: `读取失败：${describeError(error)}`,
          queriedAt: Date.now(),
        }
      }
      if (revision !== credentialRevision) return { stale: true }
      if (reading.status === 'ok') store.recordSuccess(PROVIDER, reading)
      else store.recordFailure(PROVIDER, reading)
      return { stale: false }
    })
    // This read belonged to a credential pair that is already gone. Answer the
    // caller with the current account's reading instead of a half-empty one.
    if (outcome?.stale === true) return refreshState({ ...options, force: false })
    return { reading: store.get(PROVIDER), epoch: credentialRevision, tag: activeTag, cookie: fingerprint.cookie, disk: fingerprint.disk }
  }

  /**
   * Refresh, subject to the store's policy.
   * @param {{ force?: boolean, intervalSec?: number }} [options]
   */
  const refresh = async (options = {}) => (await refreshState(options)).reading

  /** A snapshot payload for the panel. */
  const snapshotOf = async (options = {}) => {
    const state = await refreshState(options)
    const reading = state.reading
    const disk = state.disk
    return {
      provider: PROVIDER,
      reading,
      burnRate: store.burnRate(PROVIDER),
      session: maskCookie(state.cookie),
      controlKey: { set: disk.ok, tail: disk.ok ? disk.controlKey.slice(-4) : '', path: disk.path, reason: disk.reason },
      login: loginFlow.loginStatus(),
      sourceLine: openDesignSource(reading),
      minIntervalSec: DEFAULT_MIN_INTERVAL_SEC,
      asOf: Date.now(),
      credentialTag: state.tag,
      epoch: state.epoch,
    }
  }

  // ── the agent tool ───────────────────────────────────────────────────────
  const quotaTool = {
    name: 'quota_lens',
    description:
      'Read the OpenDesign (AMR) balance and Design Plan quota for this machine. '
      + 'Returns a structured reading: identity of the credential used, wallet amount, plan '
      + 'windows with remaining percentage, exact credits (used / limit / remaining), reset time, '
      + 'and a `trail` of every HTTP step with its status. '
      + 'An empty `windows` array means the account has no Design Plan window — that is not an '
      + 'error, and the wallet figure is still valid. When `status` is not "ok", report its '
      + '`message` verbatim and do NOT estimate a number. '
      + 'To answer "will the quota run out before it resets", compute the rate from each window\'s '
      + 'credits.used divided by the elapsed time since its `windowStart`; the reading does not '
      + 'carry a precomputed rate because it depends on when the question is asked.',
    parameters: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description: 'Force a fresh request, bypassing the refresh floor and failure cooldown.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const reading = await refresh({ force: args?.refresh === true })
      const usage = reading.usage
      const output = Array.isArray(usage?.recent) ? {
        ...reading,
        usage: { ...usage, recent: usage.recent.map(({ model, at }) => ({ model, at })) },
      } : reading
      return JSON.stringify(output, null, 2)
    },
  }
  ctx.effect(() => tools.register(quotaTool), 'opendesign-runway: quota_lens')

  // ── interactive sign-in ──────────────────────────────────────────────────
  const loginFlow = createLoginFlow({
    deployment: () => ({ lanBind: false }),
    verify: defaultVerifier(),
    onSuccess: async ({ cookie }) => {
      await writeRecord(credentials, KEYS['opendesign-session'], { cookie, savedAt: Date.now() })
      credentialsChanged()
    },
  })
  ctx.effect(() => () => { void loginFlow.dispose() }, 'opendesign-runway: sign-in teardown')

  // ── routes for the browser half ──────────────────────────────────────────
  ctx.inject(['connection'], (cctx) => {
    const conn = cctx.connection
    if (conn === undefined || conn === null || typeof conn.fetch?.register !== 'function') return

    const mount = (path, methods, handler, label) => {
      try {
        cctx.effect(() => conn.fetch.register({ path, methods, requestBody: 'buffered', fetch: handler }), `opendesign-runway: ${label}`)
      } catch (error) {
        console.error('[opendesign-runway]', `${label} registration skipped: ${describeError(error)}`)
      }
    }

    mount(PATHS.snapshot, ['GET'], async (request) => {
      const url = new URL(request.url)
      const force = url.searchParams.get('refresh') === '1'
      const requested = Number(url.searchParams.get('interval'))
      const intervalSec = REFRESH_INTERVALS_SEC.includes(requested) ? requested : DEFAULT_MIN_INTERVAL_SEC
      return json({ ...(await snapshotOf({ force, intervalSec })), availability: loginAvailability({ remote: isRemoteAuthority(request) }) })
    }, 'snapshot route')

    mount(PATHS.login, ['POST'], async (request) => {
      const availability = loginAvailability({ remote: isRemoteAuthority(request) })
      if (!availability.available) return json({ status: { state: 'failed', message: availability.reason }, availability })
      let body = {}
      try { body = await request.json() } catch {}
      if (body !== null && typeof body === 'object' && body.cancel === true) {
        return json({ status: await loginFlow.cancelLogin(), cancelled: true, availability })
      }
      return json({ status: await loginFlow.startLogin(), availability })
    }, 'login route')

    mount(PATHS.credential, ['POST'], async (request) => {
      let body
      try { body = await request.json() } catch { return json({ ok: false, message: '请求体不是合法 JSON。' }, 400) }
      const cookie = text(body?.cookie)
      if (cookie === undefined || cookie === null || cookie === '') return json({ ok: false, message: 'Cookie 是空的。' }, 400)
      // Prove the cookie before storing it; a refused one must not replace a working session.
      const probe = await readOpenDesign({ source: 'cookie', cookie, controlKey: null })
      if (probe.status !== 'ok') return json({ ok: false, message: probe.message ?? 'Cookie 未被接受。' }, 400)
      await writeRecord(credentials, KEYS['opendesign-session'], { cookie, savedAt: Date.now() })
      credentialsChanged()
      return json({ ok: true, windows: probe.windows.length, balance: probe.money?.amount ?? null })
    }, 'credential route')

    mount(PATHS.logout, ['POST'], async () => {
      // Replace the own record with a revocation marker rather than deleting it:
      // with no own record, reading would fall back to an older key's cookie and
      // sign the user back in. A failed write must not look like a sign-out.
      try {
        await revokeCookie(credentials)
      } catch (error) {
        return json({ ok: false, message: `无法清除本机浏览器会话：${describeError(error)}` }, 500)
      }
      credentialsChanged()
      return json({ ok: true })
    }, 'logout route')
  })
}

/** Exported for tests: the raw reading with no cache in the way. */
export { readOpenDesign, echo }
