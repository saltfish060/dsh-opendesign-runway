/**
 * HTTP(S) transport for the account APIs.
 *
 * Why not plain `fetch`: on this machine `fetch` to some of these hosts fails TLS
 * with `CERT_HAS_EXPIRED` while an HTTP/1.1 request to the same origin answers
 * normally — `fetch` negotiates HTTP/2, and that path is fronted by an
 * interceptor here. `node:https` offers HTTP/1.1 only and reaches the real host.
 *
 * Every failure is classified rather than thrown: a caller decides what a 401
 * means, and a network failure must never look like a refused credential.
 */

import { Agent, request as httpsRequest } from 'node:https'

/** How much of an unparseable body is echoed back for diagnosis. */
const ECHO_LIMIT = 400
/** Maximum response payload collected from a billing endpoint (2 MiB). */
const MAX_BODY_BYTES = 2 * 1024 * 1024
/** Maximum same-origin HTTPS redirects followed for idempotent GET requests. */
const MAX_REDIRECTS = 2

/**
 * Shared HTTP/1.1 keep-alive agent.
 *
 * Reusing TLS sessions against `amr-api.open-design.ai` cuts several sequential
 * handshakes out of every refresh without switching to HTTP/2 (`fetch`).
 */
const httpAgent = new Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: 4,
  maxFreeSockets: 2,
})

/** Close any idle keep-alive sockets held by the shared agent. */
export function destroyAgent() {
  httpAgent.destroy()
}

/** Parse a Retry-After header (delta seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null
  }
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return null
  return Math.max(0, at - now)
}

/** A short, safe description of an error. Never contains a header value. */
export function describeError(error) {
  if (error !== null && typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : null
    const message = typeof error.message === 'string' ? error.message : String(error)
    const first = message.split('\n')[0].slice(0, 200)
    return code !== null ? `${code}: ${first}` : first
  }
  return String(error).split('\n')[0].slice(0, 200)
}

/** Truncate a body for an error message. */
export function echo(raw) {
  const value = String(raw ?? '')
  return value.length <= ECHO_LIMIT ? value : `${value.slice(0, ECHO_LIMIT)}…`
}

/** One GET/POST over HTTP/1.1, collecting the whole response with hard limits. */
function once(url, options, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch {
      reject(new Error(`无效的 URL：${url}`))
      return
    }
    if (target.protocol !== 'https:') {
      reject(new Error(`只支持 https：${url}`))
      return
    }
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'))
      return
    }

    const body = options.body
    const headers = { ...options.headers }
    if (body !== undefined && body !== null) headers['content-length'] = Buffer.byteLength(body)

    let settled = false
    let req = null
    let totalTimer = null

    const cleanup = () => {
      if (totalTimer !== null) {
        clearTimeout(totalTimer)
        totalTimer = null
      }
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
    const finishResolve = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onAbort = () => {
      const error = signal?.reason instanceof Error ? signal.reason : new Error('请求已取消')
      try { req?.destroy(error) } catch {}
      finishReject(error)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    req = httpsRequest({
      hostname: target.hostname,
      port: Number(target.port) || 443,
      path: `${target.pathname}${target.search}`,
      method: options.method ?? 'GET',
      headers,
      agent: httpAgent,
      servername: target.hostname,
    }, (response) => {
      const chunks = []
      let bytes = 0
      response.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        bytes += buf.length
        if (bytes > MAX_BODY_BYTES) {
          const error = Object.assign(new Error(`响应体超过上限（${MAX_BODY_BYTES} 字节）`), { code: 'ERR_BODY_TOO_LARGE' })
          try { req.destroy(error) } catch {}
          finishReject(error)
          return
        }
        chunks.push(buf)
      })
      response.on('end', () => {
        // Keep-alive idle sockets must not keep short-lived CLI/test processes alive.
        req.socket?.unref?.()
        // Real IncomingMessage marks truncated streams with `complete === false`.
        if (response.complete === false) {
          finishReject(new Error('连接在响应结束前中断'))
          return
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        finishResolve({ status: response.statusCode ?? null, headers: response.headers ?? {}, raw })
      })
      response.on('error', finishReject)
      response.on('aborted', () => finishReject(new Error('响应连接被中止')))
    })

    // Both idle timeout and a hard total deadline so a trickle server cannot hang.
    if (typeof req.setTimeout === 'function') {
      req.setTimeout(timeoutMs, () => {
        try { req.destroy(new Error('请求超时')) } catch {}
        finishReject(new Error('请求超时'))
      })
    }
    totalTimer = setTimeout(() => {
      try { req.destroy(new Error('请求超时')) } catch {}
      finishReject(new Error('请求超时'))
    }, timeoutMs)
    totalTimer.unref?.()

    req.on('error', finishReject)
    if (body !== undefined && body !== null) req.write(body)
    req.end()
  })
}

/**
 * One request, classified.
 *
 * Follows at most two same-origin HTTPS redirects for GET requests; cross-host
 * redirects are refused so credentials never leave the intended host.
 *
 * @param {object} input
 * @param {string} input.url
 * @param {'GET'|'POST'} [input.method]
 * @param {Record<string, string>} [input.headers]
 * @param {unknown} [input.json] JSON body
 * @param {number} [input.timeoutMs]
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number | null,
 *   body: unknown,
 *   raw: string,
 *   ms: number,
 *   retryAfterMs: number | null,
 *   kind: 'ok' | 'unauthorized' | 'rate-limited' | 'http-error' | 'network-error' | 'parse-failed',
 *   error: unknown,
 * }>}
 */
export async function call(input) {
  const startedAt = Date.now()
  const method = input.method ?? 'GET'
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 12000
  const headers = { accept: 'application/json', ...input.headers }
  let body
  if (input.json !== undefined) {
    body = JSON.stringify(input.json)
    headers['content-type'] = 'application/json'
  }

  let currentUrl = input.url
  let response
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remainingMs = Math.max(200, timeoutMs - (Date.now() - startedAt))
    try {
      response = await once(currentUrl, { method, headers, body }, remainingMs, input.signal)
    } catch (error) {
      if (error?.code === 'ERR_BODY_TOO_LARGE') {
        return {
          ok: false,
          status: null,
          body: null,
          raw: '',
          ms: Date.now() - startedAt,
          retryAfterMs: null,
          kind: 'parse-failed',
          error,
        }
      }
      return {
        ok: false,
        status: null,
        body: null,
        raw: '',
        ms: Date.now() - startedAt,
        retryAfterMs: null,
        kind: 'network-error',
        error,
      }
    }

    const isRedirect = method === 'GET' && [301, 302, 303, 307, 308].includes(response.status)
    const location = response.headers?.location
    if (isRedirect && typeof location === 'string' && location !== '' && hop < MAX_REDIRECTS) {
      let nextUrl
      try {
        const origin = new URL(currentUrl)
        const resolved = new URL(location, origin)
        // Refuse cross-origin or downgrade redirects so cookies / Bearer keys never leak.
        if (resolved.protocol !== 'https:' || resolved.host !== origin.host) {
          return {
            ok: false,
            status: response.status,
            body: null,
            raw: response.raw,
            ms: Date.now() - startedAt,
            retryAfterMs: null,
            kind: 'http-error',
            error: new Error('拒绝跨源重定向'),
          }
        }
        nextUrl = resolved.toString()
      } catch {
        break
      }
      currentUrl = nextUrl
      continue
    }
    break
  }

  const ms = Date.now() - startedAt
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: response.status, body: null, raw: response.raw, ms, retryAfterMs: null, kind: 'unauthorized', error: null }
  }
  // 429 is not a credential verdict and not a generic HTTP error: the account is
  // fine and asking again later is the only correct response, so it gets its own
  // kind and the caller can surface "slow down" instead of "re-login".
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers?.['retry-after'])
    return { ok: false, status: 429, body: null, raw: response.raw, ms, retryAfterMs, kind: 'rate-limited', error: null }
  }
  if (response.status === null || response.status < 200 || response.status >= 300) {
    return { ok: false, status: response.status, body: null, raw: response.raw, ms, retryAfterMs: null, kind: 'http-error', error: null }
  }
  try {
    return { ok: true, status: response.status, body: JSON.parse(response.raw), raw: response.raw, ms, retryAfterMs: null, kind: 'ok', error: null }
  } catch (error) {
    return { ok: false, status: response.status, body: null, raw: response.raw, ms, retryAfterMs: null, kind: 'parse-failed', error }
  }
}

/**
 * A trail entry: one request, in the shape the panel renders.
 *
 * `at` is carried as an epoch millisecond stamp rather than a formatted string:
 * the browser half formats it with the reader's locale, which the host process
 * cannot know.
 * @param {object} input
 * @param {string} input.channel
 * @param {string} input.url
 * @param {{ status: number | null, ms: number, kind: string, error?: unknown }} input.result
 * @param {string} [input.note]
 * @param {number} [input.at]
 */
export function trailEntry(input) {
  return {
    channel: input.channel,
    url: input.url,
    at: Number.isFinite(input.at) ? input.at : Date.now(),
    httpStatus: input.result.status,
    ms: input.result.ms,
    result: input.note ?? input.result.kind,
  }
}
