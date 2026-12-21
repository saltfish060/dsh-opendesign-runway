import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Browser-half behaviour around credential switches.
 *
 * client.js is a single browser bundle, so it is executed in a VM with a small
 * hook runner. The checks below are behavioural: they mount the real components
 * and read what they render, rather than grepping the source.
 */

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const now = Date.now()

function readingOf({ pct, model, wallet, queriedAt = now }) {
  return {
    status: 'ok',
    queriedAt,
    identity: { label: '浏览器会话', tail: 'AAAA' },
    money: { amount: wallet, currency: 'USD' },
    windows: [{
      key: 'w7', label: '7 天', remainingPct: pct, durationSeconds: 604_800,
      resetAt: new Date(now + 86_400_000).toISOString(),
      windowStart: new Date(now - 86_400_000).toISOString(),
      credits: { used: '10', limit: '100', remaining: '90' },
    }],
    usage: {
      today: { input: 1000, output: 10 },
      recent: [{ model, at: new Date(now - 60_000).toISOString(), initiator: 'tester' }],
    },
    billing: { status: 'active', periodEnd: new Date(now + 86_400_000 * 20).toISOString(), cancelAtPeriodEnd: false },
    tier: 'go', channel: 'cookie', endpoint: 'coding-plan-usage', trail: [],
  }
}

function snapshotOf({ reading, credentialTag, epoch, tail, sessionSet = true }) {
  return {
    provider: 'opendesign',
    reading,
    session: sessionSet ? { set: true, tail } : { set: false, tail: '' },
    controlKey: { set: false, tail: '', reason: 'n/a' },
    login: { state: 'idle' },
    sourceLine: `OpenDesign · 浏览器会话 · ${tail} · cookie/coding-plan-usage`,
    asOf: now,
    credentialTag,
    epoch,
  }
}

const SNAP_A = snapshotOf({ reading: readingOf({ pct: 77, model: 'old-model', wallet: 9.99 }), credentialTag: 'tag-account-a', epoch: 1, tail: 'AAAA' })
const SNAP_B = snapshotOf({ reading: readingOf({ pct: 23, model: 'new-model', wallet: 2.5 }), credentialTag: 'tag-account-b', epoch: 2, tail: 'BBBB' })

/** A tiny React with persistent hooks, effects, and scheduled re-renders. */
function createMiniReact(renderers, fibers) {
  const pending = new Set()
  let scheduled = false
  function schedule() {
    for (const renderer of renderers) pending.add(renderer)
    if (scheduled) return
    scheduled = true
    Promise.resolve().then(() => {
      scheduled = false
      const batch = [...pending]
      pending.clear()
      for (const renderer of batch) renderer.renderPass()
    })
  }

  let current = null
  let pass = 0
  let idCounter = 0

  function slotOf(kind) {
    const { fiber, cursor } = current
    const index = cursor.value++
    if (fiber.hooks[index] === undefined) fiber.hooks[index] = { kind }
    return { slot: fiber.hooks[index], index }
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const { slot } = slotOf('state')
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        schedule()
      }
      return [slot.value, set]
    },
    useRef(initial) {
      const { slot } = slotOf('ref')
      if (!('current' in slot)) slot.current = initial
      return slot
    },
    useMemo(factory, deps) {
      const { slot } = slotOf('memo')
      if (!('value' in slot) || !sameDeps(slot.deps, deps)) {
        slot.value = factory()
        slot.deps = deps
      }
      return slot.value
    },
    useCallback(fn, deps) {
      const { slot } = slotOf('memo')
      if (!('value' in slot) || !sameDeps(slot.deps, deps)) {
        slot.value = fn
        slot.deps = deps
      }
      return slot.value
    },
    useId() {
      const { slot } = slotOf('id')
      if (!('value' in slot)) slot.value = `t${++idCounter}`
      return slot.value
    },
    useEffect(fn, deps) {
      const { slot } = slotOf('effect')
      if (!sameDeps(slot.deps, deps)) {
        slot.deps = deps
        current.fiber.effects.push({ slot, fn })
      }
    },
    useSyncExternalStore(subscribe, get) {
      const { slot } = slotOf('external')
      if (!slot.subscribed && typeof subscribe === 'function') {
        slot.subscribed = true
        slot.unsub = subscribe(() => schedule())
      }
      return get()
    },
  }

  function sameDeps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((value, index) => Object.is(value, b[index]))
  }

  function renderNode(node, path, renderer) {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}/${childKey(child, index)}`, renderer)).join(' ')
    const { type, props, children } = node
    if (typeof type === 'function') {
      let fiber = fibers.get(path)
      if (fiber === undefined) { fiber = { hooks: [], effects: [] }; fibers.set(path, fiber) }
      fiber.pass = pass
      current = { fiber, cursor: { value: 0 } }
      const output = type({ ...props, children })
      current = null
      return renderNode(output, `${path}:out`, renderer)
    }
    if (typeof type === 'string') {
      const label = children.filter((child) => typeof child === 'string' || typeof child === 'number').join('')
      renderer.elements.push({ type, props, label })
      return children.map((child, index) => renderNode(child, `${path}/${childKey(child, index)}`, renderer)).join(' ')
    }
    return ''
  }

  function childKey(child, index) {
    if (child !== null && typeof child === 'object' && child.props && child.props.key !== undefined) return String(child.props.key)
    return String(index)
  }

  class Renderer {
    constructor(rootKey, Component, props) {
      this.rootKey = rootKey
      this.Component = Component
      this.props = props
      this.text = ''
      this.elements = []
      renderers.add(this)
    }

    renderPass() {
      pass += 1
      this.elements = []
      this.text = renderNode(React.createElement(this.Component, this.props), this.rootKey, this)
      for (const [path, fiber] of fibers) {
        if (fiber.pass !== pass || fiber.effects.length === 0) continue
        const effects = fiber.effects
        fiber.effects = []
        for (const { slot, fn } of effects) {
          if (typeof slot.cleanup === 'function') slot.cleanup()
          const cleanup = fn()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : null
        }
      }
    }

    /** Find a button by its visible text and run its click handler. */
    click(label) {
      const element = this.elements.find((entry) => entry.type === 'button' && entry.label.includes(label))
      assert.ok(element, `button containing ${label} is rendered`)
      return element.props.onClick?.()
    }
  }

  return { React, makeRenderer: (rootKey, Component, props) => new Renderer(rootKey, Component, props) }
}

/** Run an async continuation until all scheduled renders and promises settle. */
async function settle(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function reply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function loadClient({ fetchImpl, initialStorage = {} }) {
  const map = new Map(Object.entries(initialStorage))
  const localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
  const renderers = new Set()
  const fibers = new Map()
  const { React, makeRenderer } = createMiniReact(renderers, fibers)
  const components = {}
  const docListeners = new Map()
  const document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn) },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
    createElement() { return { setAttribute() {}, textContent: '', remove() {} } },
    head: { appendChild() {} },
  }
  const winListeners = new Map()
  const window = {
    localStorage,
    addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn) },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
    __ModuleLoader__: {
      load({ factory }) {
        const ctx = {
          effect(fn) { try { return fn() } catch { return undefined } },
          inject() {},
          slots: {
            inject(_name, cb) { cb() },
            register(slot, component) {
              components[slot.name] = { component, inject: slot.inject }
              return () => {}
            },
          },
        }
        factory(() => React).apply(ctx)
      },
    },
  }
  // The components schedule their next poll tens of seconds out; unref those
  // timers so the test process is not kept alive by a poll that will never run.
  const vmSetTimeout = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer }
  const vmSetInterval = (fn, ms) => { const timer = setInterval(fn, ms); timer.unref?.(); return timer }
  const channels = []
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      channels.push(this)
    }
    postMessage(data) {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name) peer.onmessage?.({ data })
      }
    }
    close() {}
  }
  runInNewContext(CLIENT, {
    window,
    document,
    fetch: fetchImpl,
    AbortController,
    BroadcastChannel: FakeBroadcastChannel,
    console,
    setTimeout: vmSetTimeout,
    clearTimeout,
    setInterval: vmSetInterval,
    clearInterval,
    queueMicrotask,
  })
  const pillInfo = components['conversation.input.right']
  const settingsInfo = components['settings.section']
  assert.ok(pillInfo && settingsInfo, 'client registered both slots')
  const directories = {
    directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'opendesign' } }) } }),
  }
  const mount = (which, props = {}) => {
    const renderer = makeRenderer(which, components[which].component, props)
    renderer.renderPass()
    return renderer
  }
  return { map, fibers, components, directories, localStorage, window, document, docListeners, winListeners, channels, mount }
}

test('a cache from before credential tagging is ignored by both pages', async () => {
  const cache = {
    provider: 'opendesign', at: now,
    // No credentialTag: written by an older build, possibly for another account.
    body: snapshotOf({ reading: readingOf({ pct: 77, model: 'old-model', wallet: 9.99 }), credentialTag: 'tag-account-a', epoch: 1, tail: 'AAAA' }),
  }
  // simulate an older envelope by deleting the tag fields
  delete cache.body.credentialTag
  delete cache.body.epoch
  const env = loadClient({
    initialStorage: { 'opendesign-runway.lastSnapshot': JSON.stringify(cache) },
    fetchImpl: () => new Promise(() => {}),
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  const settings = env.mount('settings.section')
  await settle()
  assert.equal(pill.text.includes('77%'), false)
  assert.equal(settings.text.includes('old-model'), false)
  assert.equal(settings.text.includes('9.99'), false)
})

test('a live snapshot from another account replaces the cached account immediately', async () => {
  let current = SNAP_A
  let snapshotCalls = 0
  const cache = {
    provider: 'opendesign', at: now, credentialTag: 'tag-account-a', body: SNAP_A,
  }
  const env = loadClient({
    initialStorage: { 'opendesign-runway.lastSnapshot': JSON.stringify(cache) },
    fetchImpl: (url) => {
      if (url.startsWith('/api/opendesign-runway/snapshot')) {
        snapshotCalls += 1
        return Promise.resolve(reply(current))
      }
      return Promise.resolve(reply({}, 404))
    },
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  // First frame is the cached account A.
  assert.equal(pill.text.includes('77%'), true)
  await settle()
  assert.equal(snapshotCalls > 0, true)
  assert.equal(pill.text.includes('77%'), true)
  // The host now reports account B (tag changed, epoch increased).
  current = SNAP_B
  for (const listener of env.winListeners.get('focus') ?? []) listener()
  await settle()
  assert.equal(pill.text.includes('23%'), true)
  assert.equal(pill.text.includes('77%'), false)
  const written = JSON.parse(env.localStorage.getItem('opendesign-runway.lastSnapshot'))
  assert.equal(written.credentialTag, 'tag-account-b')
  assert.equal(written.body.credentialTag, 'tag-account-b')
})

test('a stale-epoch reply arriving late is ignored', async () => {
  const replies = []
  const env = loadClient({
    fetchImpl: (url) => {
      if (url.startsWith('/api/opendesign-runway/snapshot')) {
        return new Promise((resolve) => { replies.push(resolve) })
      }
      return Promise.resolve(reply({}, 404))
    },
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  await settle()
  assert.equal(replies.length, 1)
  // The first live reply establishes the current epoch (account B).
  replies[0](reply(SNAP_B))
  await settle()
  assert.equal(pill.text.includes('23%'), true)
  // Trigger another load (focus -> load), then answer it with the old account
  // carrying a lower epoch: the pill must not regress to account A.
  for (const listener of env.winListeners.get('focus') ?? []) listener()
  await settle()
  assert.equal(replies.length, 2)
  replies[1](reply(SNAP_A))
  await settle()
  assert.equal(pill.text.includes('23%'), true)
  assert.equal(pill.text.includes('77%'), false)
})

test('clearing the session requires confirmation and then clears the pill without waiting for its poll', async () => {
  let current = SNAP_A
  let logoutSeen = false
  const env = loadClient({
    initialStorage: {
      'opendesign-runway.lastSnapshot': JSON.stringify({ provider: 'opendesign', at: now, credentialTag: 'tag-account-a', body: SNAP_A }),
    },
    fetchImpl: (url, init = {}) => {
      if (url === '/api/opendesign-runway/logout' && (init.method ?? 'GET').toUpperCase() === 'POST') {
        logoutSeen = true
        current = snapshotOf({ reading: readingOf({ pct: 23, model: 'new-model', wallet: 2.5 }), credentialTag: 'tag-account-b', epoch: 2, tail: 'BBBB', sessionSet: false })
        return Promise.resolve(reply({ ok: true }))
      }
      if (url.startsWith('/api/opendesign-runway/snapshot')) return Promise.resolve(reply(current))
      return Promise.resolve(reply({}, 404))
    },
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  const settings = env.mount('settings.section')
  await settle(12)
  assert.equal(pill.text.includes('77%'), true)
  // First click only arms confirmation to prevent accidental sign-out.
  await settings.click('清除浏览器会话')
  await settle(6)
  assert.equal(logoutSeen, false)
  // Confirming actually signs out and refreshes the pill immediately.
  await settings.click('确认清除')
  await settle(16)
  assert.equal(logoutSeen, true)
  assert.equal(pill.text.includes('23%'), true)
  assert.equal(pill.text.includes('77%'), false)
  const written = JSON.parse(env.localStorage.getItem('opendesign-runway.lastSnapshot'))
  assert.equal(written.credentialTag, 'tag-account-b')
})

test('transient network failure keeps the last healthy reading visible instead of wiping the pill', async () => {
  let current = SNAP_A
  const env = loadClient({
    fetchImpl: (url) => {
      if (url.startsWith('/api/opendesign-runway/snapshot')) return Promise.resolve(reply(current))
      return Promise.resolve(reply({}, 404))
    },
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  await settle(10)
  assert.equal(pill.text.includes('77%'), true)
  // Open the panel so we can inspect error feedback too.
  pill.elements.find((el) => el.type === 'button' && el.props.className === 'ql-pill').props.onClick()
  await settle(6)
  assert.equal(pill.text.includes('剩余 20 天'), true)
  assert.equal(pill.text.includes('days left'), false)

  // Now simulate a transient network failure on the same account.
  current = snapshotOf({
    reading: { status: 'network-error', message: '连不上 OpenDesign 控制面。', queriedAt: Date.now(), windows: [] },
    credentialTag: 'tag-account-a',
    epoch: 1,
    tail: 'AAAA',
  })
  for (const listener of env.winListeners.get('online') ?? []) listener()
  await settle(10)
  // Quota percentage remains visible while the error bar explains it is cached.
  assert.equal(pill.text.includes('77%'), true)
  assert.equal(pill.text.includes('当前显示上次读数'), true)
})

test('5-minute refresh interval does not falsely show 正在刷新 for a 3.5-minute reading', async () => {
  const reading = readingOf({ pct: 64, model: 'm', wallet: 5, queriedAt: Date.now() - 3.5 * 60_000 })
  const snap = snapshotOf({ reading, credentialTag: 'tag-account-a', epoch: 1, tail: 'AAAA' })
  const env = loadClient({
    initialStorage: { 'opendesign-runway.refreshSeconds': '300' },
    fetchImpl: () => Promise.resolve(reply(snap)),
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  await settle(10)
  pill.elements.find((el) => el.type === 'button' && el.props.className === 'ql-pill').props.onClick()
  await settle(6)
  assert.equal(pill.text.includes('正在刷新'), false)
  assert.equal(pill.text.includes('较早读数'), false)
})

test('storage event synchronizes pill display preferences across tabs', async () => {
  const env = loadClient({
    fetchImpl: () => Promise.resolve(reply(SNAP_A)),
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  await settle(10)
  assert.equal(pill.text.includes('77%'), true)
  // Another tab hides both text and indicator.
  env.localStorage.setItem('opendesign-runway.pillMode', 'none')
  env.localStorage.setItem('opendesign-runway.indicator', 'none')
  for (const listener of env.winListeners.get('storage') ?? []) listener({ key: 'opendesign-runway.pillMode' })
  await settle(6)
  assert.equal(pill.text.trim(), '')
})

test('unauthorized panel exposes a quick sign-in button directly inside the pill dialog', async () => {
  let loginPosted = false
  const unauthSnap = snapshotOf({
    reading: { status: 'unauthorized', message: '浏览器会话已失效。', queriedAt: Date.now(), windows: [] },
    credentialTag: 'tag-unauth',
    epoch: 1,
    tail: 'AAAA',
  })
  unauthSnap.availability = { available: true, reason: null }
  const env = loadClient({
    fetchImpl: (url, init = {}) => {
      if (url === '/api/opendesign-runway/login' && (init.method ?? 'GET').toUpperCase() === 'POST') {
        loginPosted = true
        return Promise.resolve(reply({ status: { state: 'starting', message: '正在打开' }, availability: { available: true } }))
      }
      return Promise.resolve(reply(unauthSnap))
    },
  })
  const pill = env.mount('conversation.input.right', { sessionId: 's1', directories: env.directories })
  await settle(10)
  pill.elements.find((el) => el.type === 'button' && el.props.className === 'ql-pill').props.onClick()
  await settle(6)
  assert.equal(pill.text.includes('重新登录'), true)
  await pill.click('重新登录')
  await settle(6)
  assert.equal(loginPosted, true)
})

test('cross-tab credential change overrides an in-flight manual refresh in settings instead of blanking out', async () => {
  const hungManual = Promise.withResolvers()
  let current = SNAP_A
  const env = loadClient({
    fetchImpl: (url) => {
      if (url.includes('refresh=1')) return hungManual.promise
      return Promise.resolve(reply(current))
    },
  })
  const settings = env.mount('settings.section')
  await settle(10)
  assert.equal(settings.text.includes('77%'), true)

  // Start a slow manual refresh, then broadcast an account switch from another tab.
  settings.click('刷新额度')
  await settle(4)
  current = SNAP_B
  for (const ch of env.channels) {
    ch.onmessage?.({ data: { kind: 'bind', origin: 'other-tab', at: Date.now() } })
  }
  await settle(12)
  assert.equal(settings.text.includes('23%'), true)
  assert.equal(settings.text.includes('77%'), false)
  // Resolve the old hung manual refresh late; it must not regress to account A.
  hungManual.resolve(reply(SNAP_A))
  await settle(8)
  assert.equal(settings.text.includes('23%'), true)
})
