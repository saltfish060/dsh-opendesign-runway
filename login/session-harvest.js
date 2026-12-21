/**
 * Interactive OpenDesign sign-in: a throwaway browser, a human login, and a
 * verification that means the same thing the console means.
 *
 * The previous implementation guessed which cookie carried the session (a name
 * containing "session", on an `open-design.ai` domain). Measured on this machine
 * that guess never matched: the console authenticates against
 * `amr-api.open-design.ai/api/auth/*`, and its session is only observable by
 * asking that service. So this version does not guess:
 *
 *   1. open the console's login page in a fresh profile;
 *   2. harvest every cookie over CDP, grouped by domain;
 *   3. ask `GET /api/auth/get-session` with them;
 *   4. persist only when that call returns a session id.
 *
 * The page title carries the current step, so the person waiting in the window
 * can see that the plugin is working and what it is waiting for. A cookie value
 * never appears in a status message, a log line, or an error.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { verifySession } from '../adapters/opendesign.js'

/** Chrome/Edge install paths, first that exists wins. */
export const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]

export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
export const CDP_CONNECT_TIMEOUT_MS = 45 * 1000
export const HARVEST_INTERVAL_MS = 2000
export const LOGIN_PAGE_URL = 'https://open-design.ai/cloud/login'
/** Domains whose cookies may be sent to the console API. */
export const COOKIE_DOMAIN_HINTS = ['open-design.ai']

/** One line of error text, safe to display. */
function describe(error) {
  const message = error instanceof Error && error.message ? error.message : String(error)
  return message.split('\n')[0].slice(0, 240)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The first installed browser, or null. */
export function findBrowser(exists = existsSync, env = process.env) {
  const candidates = []
  const override = typeof env?.OPENDESIGN_BROWSER_PATH === 'string' && env.OPENDESIGN_BROWSER_PATH.trim() !== ''
    ? env.OPENDESIGN_BROWSER_PATH.trim()
    : (typeof env?.CHROME_PATH === 'string' && env.CHROME_PATH.trim() !== '' ? env.CHROME_PATH.trim() : null)
  if (override !== null) candidates.push(override)
  candidates.push(...BROWSER_CANDIDATES)
  const localAppData = typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
    ? env.LOCALAPPDATA.trim()
    : null
  if (localAppData !== null) {
    candidates.push(
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  }
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    )
  }
  return candidates.find((candidate) => exists(candidate)) ?? null
}

/**
 * Whether the sign-in window can be seen at all.
 *
 * The window opens on the host's screen, so a GUI driven from another machine
 * would start a flow nobody can complete. Reporting that up front is better than
 * a five-minute timeout.
 */
export function loginAvailability(input = {}) {
  if (input.remote === true || input.lanBind === true) {
    return {
      available: false,
      reason: '临时登录窗口会开在运行 DSH 的这台电脑上，你现在是远程访问，看不到它。请在本机打开界面后再登录。',
    }
  }
  return { available: true, reason: null }
}

/** True when a bare host or IP refers to local loopback only. */
function isLoopbackHost(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const bare = raw.trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1' || bare === '::ffff:127.0.0.1'
}

/** Whether a request reached this host through a non-loopback address or proxy. */
export function isRemoteAuthority(request) {
  try {
    const forwardedHost = request?.headers?.get?.('x-forwarded-host')
    if (typeof forwardedHost === 'string' && forwardedHost.trim() !== '') {
      const firstHost = forwardedHost.split(',')[0].trim()
      if (!isLoopbackHost(firstHost)) return true
    }
    const forwardedFor = request?.headers?.get?.('x-forwarded-for')
    if (typeof forwardedFor === 'string' && forwardedFor.trim() !== '') {
      const firstIp = forwardedFor.split(',')[0].trim()
      if (!isLoopbackHost(firstIp)) return true
    }
    const header = request?.headers?.get?.('host')
    const authority = typeof header === 'string' && header !== '' ? header : new URL(request.url).host
    return !isLoopbackHost(authority)
  } catch {
    return false
  }
}

/** Strict domain match: exact domain or proper subdomain, never `evilopen-design.ai`. */
function matchesCookieDomain(domain, hint) {
  return domain === hint || domain.endsWith(`.${hint}`)
}

/**
 * Build a Cookie header from a CDP cookie list.
 *
 * Only non-expired cookies belonging strictly to the console's own domains
 * travel, and duplicate cookie names resolve to the most specific host/path so
 * stale sibling cookies cannot shadow a fresh session token.
 */
export function cookieHeaderFrom(cookies, nowSec = Date.now() / 1000) {
  const chosen = new Map()
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    if (cookie === null || typeof cookie !== 'object') continue
    const domain = typeof cookie.domain === 'string' ? cookie.domain.replace(/^\./, '').toLowerCase() : ''
    if (!COOKIE_DOMAIN_HINTS.some((hint) => matchesCookieDomain(domain, hint))) continue
    if (typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires < nowSec) continue
    if (typeof cookie.name !== 'string' || cookie.name === '' || /[;\r\n\x00-\x1f\x7f]/.test(cookie.name)) continue
    if (typeof cookie.value !== 'string' || /[\r\n\x00-\x1f\x7f]/.test(cookie.value)) continue

    const path = typeof cookie.path === 'string' ? cookie.path : '/'
    // Prefer API-scoped cookies, more specific hostnames, and longer paths.
    const score = (domain === 'amr-api.open-design.ai' ? 10_000 : 0)
      + domain.length * 10
      + path.length
    const prev = chosen.get(cookie.name)
    if (prev === undefined || score >= prev.score) {
      chosen.set(cookie.name, { pair: `${cookie.name}=${cookie.value}`, score })
    }
  }
  return [...chosen.values()].map((entry) => entry.pair).join('; ')
}

/** A free loopback port, reserved and released. */
export function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address !== null && typeof address === 'object' ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('无法分配调试端口'))))
    })
  })
}

/** A minimal CDP client over one target's WebSocket. */
async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 1
  let closed = false

  socket.addEventListener('message', (event) => {
    let message
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch {
      return
    }
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new Error(typeof message.error.message === 'string' ? message.error.message : 'CDP 调用失败'))
    } else {
      entry.resolve(message.result)
    }
  })
  socket.addEventListener('close', () => {
    closed = true
    for (const entry of pending.values()) entry.reject(new Error('CDP 连接已关闭'))
    pending.clear()
  })

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 握手超时')), 15_000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(undefined) }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) }, { once: true })
  })

  return {
    send(method, params = {}, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error('CDP 连接已关闭'))
      return new Promise((resolve, reject) => {
        const id = nextId++
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)) }, timeoutMs)
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value) },
          reject: (error) => { clearTimeout(timer); reject(error) },
        })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    close() {
      try { socket.close() } catch {}
    },
  }
}

/** The browser's first page target, bailing immediately if aborted or exited. */
async function waitForPageTarget(port, deadline, shouldAbort = () => false) {
  const endpoint = `http://127.0.0.1:${port}/json/list`
  while (Date.now() < deadline) {
    if (shouldAbort()) throw new Error('登录窗口已关闭或已取消')
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(2000) })
      if (response.ok) {
        const targets = await response.json()
        const page = Array.isArray(targets)
          ? targets.find((target) => target !== null && typeof target === 'object'
            && target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string')
          : undefined
        if (page !== undefined) return page
      }
    } catch {}
    if (shouldAbort()) throw new Error('登录窗口已关闭或已取消')
    await delay(300)
  }
  throw new Error('浏览器没有开放调试通道')
}

/**
 * Create the sign-in controller: one flow per host process.
 *
 * @param {object} input
 * @param {(cookie: string) => Promise<{ ok: boolean, message?: string }>} input.verify
 * @param {(session: { cookie: string, generation: number, isStale: () => boolean }) => Promise<void>} input.onSuccess
 * @param {{ lanBind?: boolean, remote?: boolean } | (() => { lanBind?: boolean, remote?: boolean })} [input.deployment]
 * @param {{
 *   exists?: (path: string) => boolean,
 *   spawn?: typeof spawn,
 *   now?: () => number,
 *   findFreePort?: typeof findFreePort,
 *   waitForPageTarget?: typeof waitForPageTarget,
 *   connectCdp?: typeof connectCdp,
 *   harvestIntervalMs?: number,
 * }} [input.io]
 */
export function createLoginFlow(input) {
  const io = input.io ?? {}
  const exists = typeof io.exists === 'function' ? io.exists : existsSync
  const spawnImpl = typeof io.spawn === 'function' ? io.spawn : spawn
  const now = typeof io.now === 'function' ? io.now : Date.now
  const findPortImpl = typeof io.findFreePort === 'function' ? io.findFreePort : findFreePort
  const waitPageImpl = typeof io.waitForPageTarget === 'function' ? io.waitForPageTarget : waitForPageTarget
  const connectCdpImpl = typeof io.connectCdp === 'function' ? io.connectCdp : connectCdp
  const harvestIntervalMs = Number.isFinite(io.harvestIntervalMs) && io.harvestIntervalMs > 0
    ? io.harvestIntervalMs
    : HARVEST_INTERVAL_MS
  const deploymentOf = (getter) => {
    if (typeof getter === 'function') {
      try { return getter() ?? {} } catch { return {} }
    }
    return getter ?? {}
  }

  const state = { status: { state: 'idle' }, flow: null, generation: 0 }

  function setStatus(next) {
    state.status = { ...next, updatedAt: now() }
    return { ...state.status }
  }

  function loginStatus() {
    return { ...state.status }
  }

  function makeResources() {
    return {
      child: null,
      cdp: null,
      profileDir: null,
      cancelled: false,
      generation: state.generation,
      teardown: null,
      done: null,
    }
  }

  async function release(resources) {
    if (resources === null) return
    if (resources.teardown !== null) return resources.teardown
    resources.teardown = (async () => {
      if (resources.cdp !== null) {
        try { await resources.cdp.send('Browser.close', {}, 5000) } catch {}
        resources.cdp.close()
        resources.cdp = null
      }
      const child = resources.child
      if (child !== null && child !== undefined) {
        for (let i = 0; i < 20; i += 1) {
          if (child.exitCode !== null || child.killed) break
          await delay(100)
        }
        if (child.exitCode === null && child.killed !== true) {
          try { child.kill('SIGKILL') } catch {}
          if (typeof child.pid === 'number' && process.platform === 'win32') {
            try { spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
          }
        }
        resources.child = null
      }
      const dir = resources.profileDir
      if (typeof dir === 'string' && dir !== '') {
        for (let i = 0; i < 10; i += 1) {
          try { rmSync(dir, { recursive: true, force: true }); break } catch { await delay(250) }
        }
        resources.profileDir = null
      }
    })()
    return resources.teardown
  }

  async function run(resources) {
    const generation = resources.generation
    const stale = () => resources.cancelled || state.generation !== generation
    const write = (next) => (stale() ? loginStatus() : setStatus(next))

    const browser = findBrowser(exists)
    if (browser === null) {
      return write({ state: 'failed', message: '没有找到 Chrome 或 Edge。' })
    }
    const availability = loginAvailability(deploymentOf(input.deployment))
    if (!availability.available) return write({ state: 'failed', message: availability.reason })

    write({ state: 'starting', message: '正在打开登录窗口…' })
    let port
    try {
      port = await findPortImpl()
    } catch (error) {
      return write({ state: 'failed', message: describe(error) })
    }
    if (stale()) return loginStatus()

    const profileDir = join(tmpdir(), `opendesign-runway-login-${randomBytes(6).toString('hex')}`)
    try {
      mkdirSync(profileDir, { recursive: true })
    } catch (error) {
      return write({ state: 'failed', message: `无法创建临时目录：${describe(error)}` })
    }
    resources.profileDir = profileDir

    let child
    try {
      child = spawnImpl(browser, [
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        LOGIN_PAGE_URL,
      ], { stdio: 'ignore', windowsHide: false })
    } catch (error) {
      return write({ state: 'failed', message: `无法启动浏览器：${describe(error)}` })
    }
    resources.child = child
    let exited = false
    let spawnError = null
    child.on?.('error', (error) => {
      spawnError = error
      exited = true
    })
    child.on?.('exit', () => { exited = true })

    let page
    try {
      page = await waitPageImpl(port, now() + CDP_CONNECT_TIMEOUT_MS, () => stale() || exited)
    } catch (error) {
      if (stale()) return loginStatus()
      if (spawnError !== null) {
        return write({ state: 'failed', message: `无法启动浏览器：${describe(spawnError)}` })
      }
      return write({
        state: 'failed',
        message: exited ? '浏览器启动后立刻退出了。它可能已经在运行，或不允许远程调试。' : describe(error),
      })
    }
    if (stale()) return loginStatus()

    try {
      resources.cdp = await connectCdpImpl(page.webSocketDebuggerUrl)
    } catch (error) {
      if (stale()) return loginStatus()
      return write({ state: 'failed', message: `无法连接登录窗口：${describe(error)}` })
    }
    if (stale()) return loginStatus()

    const deadline = now() + LOGIN_TIMEOUT_MS
    let lastNote = ''
    let polls = 0

    write({ state: 'pending', message: '请在这个窗口里登录 OpenDesign。' })
    while (now() < deadline) {
      if (stale()) return loginStatus()
      if (exited) return write({ state: 'failed', message: '登录窗口被关闭了，本次登录没有完成。' })
      polls += 1

      // Tell the person in the window what is happening; a title is the only
      // surface a throwaway profile can rely on.
      try {
        await resources.cdp.send('Runtime.evaluate', {
          expression: `document.title = ${JSON.stringify(`[OpenDesign] 等待登录… ${polls}`)}`,
          returnByValue: true,
        }, 4000)
      } catch {}
      if (stale()) return loginStatus()

      let cookies = []
      try {
        const result = await resources.cdp.send('Storage.getCookies', {}, 8000)
        cookies = Array.isArray(result?.cookies) ? result.cookies : []
      } catch (error) {
        lastNote = describe(error)
      }
      if (stale()) return loginStatus()

      const cookie = cookieHeaderFrom(cookies, now() / 1000)
      if (cookie !== '') {
        write({ state: 'pending', message: '检测到登录态，正在验证…' })
        let verdict
        try {
          verdict = await input.verify(cookie)
        } catch (error) {
          lastNote = describe(error)
          verdict = { ok: false, message: lastNote }
        }
        // Re-check cancellation AFTER verify resolves: a cancelled flow must
        // never persist a cookie into the credential store.
        if (stale()) return loginStatus()
        if (verdict?.ok === true) {
          try {
            await input.onSuccess({ cookie, generation, isStale: stale })
          } catch (error) {
            if (stale()) return loginStatus()
            return write({ state: 'failed', message: `登录成功但保存失败：${describe(error)}` })
          }
          if (stale()) return loginStatus()
          return write({ state: 'success', message: '登录完成，浏览器已自动关闭。' })
        }
        lastNote = verdict?.message ?? '接口还没有确认登录态。'
        write({ state: 'pending', message: `登录态尚未生效（${lastNote}），继续等待…` })
      }

      await delay(harvestIntervalMs)
    }

    return write({
      state: 'failed',
      message: lastNote === ''
        ? '超时：5 分钟内没有完成登录。'
        : `超时：5 分钟内没有完成登录（最后一步：${lastNote}）。`,
    })
  }

  return {
    loginStatus,

    /** Start one flow; an in-progress flow is reported, not restarted. */
    async startLogin() {
      if (state.flow !== null) return loginStatus()
      const resources = makeResources()
      state.flow = resources
      state.generation += 1
      resources.generation = state.generation
      setStatus({ state: 'starting', message: '正在准备登录窗口…' })
      resources.done = (async () => {
        try {
          await run(resources)
        } catch (error) {
          if (!resources.cancelled && state.generation === resources.generation) {
            setStatus({ state: 'failed', message: describe(error) })
          }
        } finally {
          await release(resources)
          if (state.flow === resources) state.flow = null
        }
      })()
      return { ...state.status }
    },

    async cancelLogin() {
      const resources = state.flow
      if (!resources) return loginStatus()
      resources.cancelled = true
      state.generation += 1
      setStatus({ state: 'idle', message: '已取消，正在关闭窗口。' })
      await release(resources)
      if (resources.done !== null) {
        await Promise.race([resources.done, delay(2000)])
      }
      if (state.flow === resources) state.flow = null
      return { ...state.status }
    },

    async dispose() {
      const resources = state.flow
      if (!resources) return
      resources.cancelled = true
      state.generation += 1
      await release(resources)
      if (resources.done !== null) {
        await Promise.race([resources.done, delay(2000)])
      }
      if (state.flow === resources) state.flow = null
    },
  }
}

/** The verifier this module uses by default: the console's own session call. */
export function defaultVerifier(fetchTimeoutMs = 12000) {
  return async (cookie) => {
    const verdict = await verifySession(cookie, fetchTimeoutMs)
    if (verdict.ok) return { ok: true }
    const status = verdict.result.status
    if (status === 401 || status === 403) return { ok: false, message: `会话被拒绝（HTTP ${status}）` }
    if (status === null) return { ok: false, message: `连不上认证服务（${describe(verdict.result.error)}）` }
    return { ok: false, message: `认证服务返回 HTTP ${status}` }
  }
}
