/**
 * Credential access for dsh-opendesign-runway.
 *
 * Two hard rules:
 *   - DSH's credential service is the only place this plugin writes a secret;
 *   - `~/.amr/config.json` is read-only here. The vendor's CLI owns that file, and
 *     writing it from a plugin would fight the next `vela login`.
 *
 * A refused credential is never persisted, and a missing credential is reported
 * as missing rather than as an empty reading.
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Credential record keys this plugin owns. */
export const KEYS = Object.freeze({
  'opendesign-session': 'opendesign-runway/opendesign-session',
})

/**
 * Keys written by earlier builds and by the plugins this one replaces.
 *
 * A working OpenDesign session may already sit under one of these on this machine,
 * so they are read while this plugin has no record of its own. The first cookie
 * found is copied into this plugin's key; from then on the old keys are ignored,
 * which is what lets an explicit sign-out stick. They are never deleted or
 * written here, so a co-installed older plugin keeps whatever it stored itself.
 */
export const LEGACY_KEYS = Object.freeze({
  'opendesign-session': 'dsh-opendesign-limit/browser-session',
  'quota-lens-session': 'quota-lens/opendesign-session',
})

/** Where OpenDesign's own clients keep the controlKey. */
export const AMR_DIR = '.amr'
export const DEFAULT_AMR_API = 'https://amr-api.open-design.ai'

/** A trimmed non-empty string, else null. */
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Clean a manually pasted Cookie header value.
 *
 * Users copying from DevTools often include a leading `Cookie:` prefix,
 * wrapping quotes, or line breaks. Strip those safely and reject control chars.
 */
export function sanitizeCookieInput(raw) {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (value === '') return null
  // Unwrap matching quotes if the whole string was copied as a quoted literal.
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim()
  }
  value = value.replace(/^cookie\s*:\s*/i, '').trim()
  value = value.replace(/[\r\n]+/g, ' ').trim()
  if (value === '' || /[\x00-\x1f\x7f]/.test(value)) return null
  return value
}

/** Whether a credential store error indicates a missing key rather than a storage failure. */
function isMissingRecordError(error) {
  if (error === null || error === undefined) return false
  const code = typeof error.code === 'string' ? error.code.toUpperCase() : ''
  if (code === 'ENOENT' || code === 'ERR_NOT_FOUND' || code === 'NOT_FOUND') return true
  const message = typeof error.message === 'string' ? error.message : String(error)
  return /\bnot\s*found\b|\bno\s+such\b|\bmissing\b|不存在/i.test(message)
}

/**
 * Read one credential record while distinguishing "missing" from "store error".
 *
 * @returns {Promise<{ ok: boolean, found: boolean, payload: object | null, error: unknown }>}
 */
export async function readRecordDetailed(credentials, key) {
  if (credentials === undefined || credentials === null || typeof credentials.readRecord !== 'function') {
    return { ok: true, found: false, payload: null, error: null }
  }
  try {
    const record = await credentials.readRecord(key)
    if (record === undefined || record === null) {
      return { ok: true, found: false, payload: null, error: null }
    }
    const payload = typeof record === 'object' ? record.payload : null
    if (payload !== null && typeof payload === 'object') {
      return { ok: true, found: true, payload, error: null }
    }
    return { ok: true, found: false, payload: null, error: null }
  } catch (error) {
    if (isMissingRecordError(error)) {
      return { ok: true, found: false, payload: null, error: null }
    }
    return { ok: false, found: false, payload: null, error }
  }
}

/** Read the payload of one credential record, or null. */
export async function readRecord(credentials, key) {
  const result = await readRecordDetailed(credentials, key)
  return result.ok && result.found ? result.payload : null
}

/**
 * Write one record, replacing any previous value.
 * @throws when the store refuses the write, because a sign-in that did not
 *   persist must not look like success.
 */
export async function writeRecord(credentials, key, payload) {
  if (credentials === undefined || credentials === null || typeof credentials.modifyRecord !== 'function') {
    throw new Error('这个 DSH 没有提供凭据服务。')
  }
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload }))
}

/** Remove one record; a missing record is already the desired state. */
export async function clearRecord(credentials, key) {
  if (credentials === undefined || credentials === null || typeof credentials.deleteRecord !== 'function') return
  try {
    await credentials.deleteRecord(key)
  } catch {}
}

/** Whether a record is this plugin's signed-out marker rather than a cookie. */
export function isRevoked(payload) {
  return payload !== null && typeof payload === 'object'
    && (typeof payload.revokedAt === 'number' || payload.revoked === true)
}

/**
 * Read the OpenDesign browser session cookie together with any store failure.
 *
 * When reading this plugin's own key fails with a storage error (not "missing"),
 * legacy keys are NOT consulted — otherwise a transient store glitch could
 * silently resurrect an older account's cookie.
 *
 * @returns {Promise<{ cookie: string | null, error: unknown }>}
 */
export async function openDesignCookieState(credentials) {
  const own = await readRecordDetailed(credentials, KEYS['opendesign-session'])
  if (!own.ok) return { cookie: null, error: own.error }
  if (own.found) {
    if (isRevoked(own.payload)) return { cookie: null, error: null }
    // An own record without a usable cookie is still an own record: falling back
    // to a legacy key here would resurrect a session the user already replaced.
    return { cookie: text(own.payload?.cookie), error: null }
  }
  for (const [name, key] of Object.entries(LEGACY_KEYS)) {
    const legacy = await readRecordDetailed(credentials, key)
    if (!legacy.ok) continue
    const cookie = text(legacy.payload?.cookie)
    if (cookie === null) continue
    try {
      await writeRecord(credentials, KEYS['opendesign-session'], {
        cookie,
        savedAt: Date.now(),
        migratedFrom: { key, name },
      })
    } catch {
      // Migration is a convenience; a read-only store still leaves the legacy
      // cookie usable for this session.
    }
    return { cookie, error: null }
  }
  return { cookie: null, error: null }
}

/**
 * The stored OpenDesign browser session cookie, or null.
 *
 * This plugin's own key is authoritative. A cookie under an older key is used
 * only while no own record exists; it is then copied here once, so a later
 * sign-out (which replaces the own record with a revocation marker) cannot be
 * undone by the older copy still sitting in the store.
 */
export async function openDesignCookie(credentials) {
  return (await openDesignCookieState(credentials)).cookie
}

/** Replace the stored cookie with a marker that blocks all legacy fallbacks. */
export async function revokeCookie(credentials) {
  await writeRecord(credentials, KEYS['opendesign-session'], { revokedAt: Date.now() })
}

/**
 * A short, readable tail of one cookie value.
 *
 * The stored header is URL-encoded and may end with a semicolon and padding, so
 * naive slicing once produced tails like "%3D;". Decode the session/token cookie,
 * drop punctuation, and only then take the last four characters.
 */
export function cookieTail(cookie) {
  const value = text(cookie)
  if (value === null) return ''
  const pairs = value.split(';').map((part) => part.trim()).filter(Boolean)
  const session = pairs.find((pair) => /(?:^|[_-])(?:session|token)/i.test(pair.split('=')[0]))
  const picked = session ?? pairs[0] ?? ''
  const eq = picked.indexOf('=')
  let raw = eq >= 0 ? picked.slice(eq + 1) : picked
  try { raw = decodeURIComponent(raw) } catch {}
  const alnum = raw.replace(/=+$/, '').replace(/[^A-Za-z0-9]/g, '')
  return alnum.length >= 4 ? alnum.slice(-4) : alnum
}

/** What the UI may know about a stored session: whether it exists and a short tail. */
export function maskCookie(cookie) {
  const value = text(cookie)
  if (value === null) return { set: false, tail: '' }
  return { set: true, tail: cookieTail(value) }
}

/**
 * Resolve the AMR config path the vendor's own daemon uses:
 * `$AMR_HOME/config.json`, else `<home>/.amr/config.json`.
 */
export function amrConfigPath(env = process.env) {
  const raw = typeof env.AMR_HOME === 'string' ? env.AMR_HOME.trim() : ''
  if (raw === '') return join(homedir(), AMR_DIR, 'config.json')
  if (raw === '~') return join(homedir(), 'config.json')
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2), 'config.json')
  return join(raw, 'config.json')
}

/**
 * Read the on-disk controlKey. Read-only by design; a failure is reported, not
 * repaired.
 * @returns {{ ok: boolean, controlKey: string | null, apiUrl: string, path: string, reason: string | null }}
 */
export function controlKeyFromDisk(env = process.env, readFile = readFileSync) {
  const path = amrConfigPath(env)
  const base = { ok: false, controlKey: null, apiUrl: DEFAULT_AMR_API, path, reason: null }
  let doc
  try {
    doc = JSON.parse(readFile(path, 'utf8'))
  } catch (error) {
    return { ...base, reason: error?.code === 'ENOENT' ? `没有 ${path}` : `读取失败：${String(error?.message ?? error)}` }
  }
  const profiles = doc !== null && typeof doc === 'object' ? doc.profiles : undefined
  if (profiles === null || typeof profiles !== 'object') return { ...base, reason: `${path} 里没有 profiles` }
  const names = Object.keys(profiles)
  if (names.length === 0) return { ...base, reason: `${path} 里没有登录档案` }
  const explicit = text(env.OPEN_DESIGN_AMR_PROFILE) ?? text(env.VELA_PROFILE)
  const wanted = explicit ?? 'prod'
  // An explicitly named profile must exist. Falling back to the only other
  // profile would silently read a different account than the one asked for.
  const name = names.includes(wanted)
    ? wanted
    : (explicit === null && names.length === 1 ? names[0] : null)
  if (name === null) return { ...base, reason: `没有「${wanted}」档案（现有：${names.join('、')}）` }
  const record = profiles[name] !== null && typeof profiles[name] === 'object' ? profiles[name] : {}
  const controlKey = text(record.controlKey)
  const apiUrl = text(record.apiUrl) ?? text(env.VELA_API_URL) ?? DEFAULT_AMR_API
  if (controlKey === null) return { ...base, apiUrl, reason: `档案「${name}」里没有 controlKey` }
  return { ok: true, controlKey, apiUrl, path, reason: null }
}
