import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Settings section caching, polling, visibility and manual refresh behaviour.
 *
 * Upgraded from brittle source-regex checks to behavioural VM tests running the
 * real `SettingsSection` component from `client.js`.
 */

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const CACHE_KEY = 'opendesign-runway.lastSnapshot'

function createMiniReact() {
  const fibers = new Map()
  const renderers = new Set()
  const pending = new Set()
  let scheduled = false
  let current = null
  let pass = 0
  let idCounter = 0

  function schedule() {
    for (const r of renderers) pending.add(r)
    if (scheduled) return
    scheduled = true
    Promise.resolve().then(() => {
      scheduled = false
      const batch = [...pending]
      pending.clear()
      for (const r of batch) r.renderPass()
    })
  }

  function sameDeps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((v, i) => Object.is(v, b[i]))
  }

  function slotOf(kind) {
    const { fiber, cursor } = current
    const index = cursor.value++
    if (fiber.hooks[index] === undefined) fiber.hooks[index] = { kind }
    return { slot: fiber.hooks[index] }
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const { slot } = slotOf('state')
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        schedule()
      }]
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
      if (!('value' in slot)) slot.value = `s${++idCounter}`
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
        subscribe(() => schedule())
      }
      return get()
    },
  }

  function childKey(child, index) {
    if (child !== null && typeof child === 'object' && child.props && child.props.key !== undefined) return String(child.props.key)
    return String(index)
  }

  function renderNode(node, path, renderer) {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((c, i) => renderNode(c, `${path}/${childKey(c, i)}`, renderer)).join(' ')
    const { type, props, children } = node
    if (typeof type === 'function') {
      let fiber = fibers.get(path)
      if (!fiber) { fiber = { hooks: [], effects: [] }; fibers.set(path, fiber) }
      fiber.pass = pass
      current = { fiber, cursor: { value: 0 } }
      const out = type({ ...props, children })
      current = null
      return renderNode(out, `${path}:out`, renderer)
    }
    if (typeof type === 'string') {
      const label = children.filter((c) => typeof c === 'string' || typeof c === 'number').join('')
      renderer.elements.push({ type, props, label })
      return children.map((c, i) => renderNode(c, `${path}/${childKey(c, i)}`, renderer)).join(' ')
    }
    return ''
  }

  function mount(Component) {
    const renderer = {
      text: '',
      elements: [],
      renderPass() {
        pass += 1
        this.elements = []
        this.text = renderNode(React.createElement(Component, {}), 'settings', this)
        for (const fiber of fibers.values()) {
          if (fiber.pass !== pass || fiber.effects.length === 0) continue
          const effects = fiber.effects
          fiber.effects = []
          for (const { slot, fn } of effects) {
            if (typeof slot.cleanup === 'function') slot.cleanup()
            const cleanup = fn()
            slot.cleanup = typeof cleanup === 'function' ? cleanup : null
          }
        }
      },
      click(label) {
        const el = this.elements.find((e) => e.type === 'button' && e.label.includes(label))
        assert.ok(el, `button containing "${label}" not found`)
        return el.props.onClick?.()
      },
    }
    renderers.add(renderer)
    renderer.renderPass()
    return renderer
  }

  return { React, mount }
}

async function settle(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function okSnapshot(overrides = {}) {
  const now = Date.now()
  return {
    provider: 'opendesign',
    reading: {
      status: 'ok',
      queriedAt: now,
      identity: { label: '浏览器会话', tail: 'ABCD', account: 'am***@example.com' },
      money: { amount: 12.34, currency: 'USD' },
      windows: [{
        key: 'w5', label: '5 小时', remainingPct: 88, durationSeconds: 18_000,
        resetAt: new Date(now + 3600_000).toISOString(),
        windowStart: new Date(now - 3600_000).toISOString(),
        credits: { used: '120', limit: '1000', remaining: '880' },
      }],
      usage: {
        today: { requests: 4, input: 1000, output: 200, cacheRead: 5000, cacheSaved: 0.05 },
        byModel: [{ model: 'deepseek-v4.1-flash', requests: 4, input: 1000, output: 200, list: 0.02 }],
        recent: [{ model: 'deepseek-v4.1-flash', at: new Date(now - 60_000).toISOString(), initiator: '3mber' }],
      },
      billing: { status: 'active', periodEnd: new Date(now + 10 * 86_400_000).toISOString(), cancelAtPeriodEnd: false },
      tier: 'go', channel: 'cookie', endpoint: 'coding-plan-usage', trail: [],
    },
    session: { set: true, tail: 'ABCD' },
    controlKey: { set: false, tail: '', reason: 'n/a' },
    login: { state: 'idle' },
    availability: { available: true, reason: null },
    sourceLine: 'OpenDesign · 浏览器会话 · am***@example.com · ABCD',
    asOf: now,
    credentialTag: 'tag-1234',
    epoch: 1,
    ...overrides,
  }
}

function runSettings({ fetchImpl, storageImpl, initialStorage = {}, visibilityState = 'visible' }) {
  const map = new Map(Object.entries(initialStorage))
  const localStorage = storageImpl ?? {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
  }
  const { React, mount } = createMiniReact()
  let SettingsSection = null
  const timers = []
  const document = {
    visibilityState,
    addEventListener() {},
    removeEventListener() {},
    createElement() { return { setAttribute() {}, textContent: '', remove() {} } },
    head: { appendChild() {} },
  }
  const window = {
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load({ factory }) {
        factory(() => React).apply({
          effect(fn) { try { return fn() } catch { return undefined } },
          inject() {},
          slots: {
            inject(_name, cb) { cb() },
            register(slot, component) {
              if (slot.name === 'settings.section') SettingsSection = component
              return () => {}
            },
          },
        })
      },
    },
  }
  runInNewContext(CLIENT, {
    window,
    document,
    fetch: fetchImpl,
    AbortController,
    console,
    setTimeout: (fn, ms) => { timers.push(ms); const t = setTimeout(fn, ms); t.unref?.(); return t },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t },
    clearInterval,
    queueMicrotask,
  })
  return { view: mount(SettingsSection), map, timers, document }
}

function reply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

test('the settings section seeds its first render from a valid cached snapshot and shows account & usage summary', async () => {
  const snap = okSnapshot()
  const { view } = runSettings({
    initialStorage: {
      [CACHE_KEY]: JSON.stringify({ provider: 'opendesign', at: Date.now(), credentialTag: snap.credentialTag, body: snap }),
    },
    fetchImpl: () => new Promise(() => {}),
  })
  assert.equal(view.text.includes('88%'), true)
  assert.equal(view.text.includes('12.34'), true)
  assert.equal(view.text.includes('am***@example.com'), true)
  assert.equal(view.text.includes('今日 4 次调用'), true)
  assert.equal(view.text.includes('按模型分布'), true)
})

test('an expired cached entry (>30m) is refused on initial render', () => {
  const snap = okSnapshot()
  const { view } = runSettings({
    initialStorage: {
      [CACHE_KEY]: JSON.stringify({ provider: 'opendesign', at: Date.now() - 31 * 60_000, credentialTag: snap.credentialTag, body: snap }),
    },
    fetchImpl: () => new Promise(() => {}),
  })
  assert.equal(view.text.includes('88%'), false)
  assert.equal(view.text.includes('正在读取额度'), true)
})

test('only ok readings are persisted to cache; storage errors never throw', async () => {
  const failed = okSnapshot({ reading: { status: 'unauthorized', message: '登录失效', queriedAt: Date.now(), windows: [] } })
  const { map } = runSettings({ fetchImpl: () => Promise.resolve(reply(failed)) })
  await settle(10)
  assert.equal(map.has(CACHE_KEY), false)

  const throwingStorage = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('denied') },
    removeItem: () => { throw new Error('denied') },
  }
  const { view } = runSettings({
    storageImpl: throwingStorage,
    fetchImpl: () => Promise.resolve(reply(okSnapshot())),
  })
  await settle(10)
  assert.equal(view.text.includes('88%'), true)
})

test('hidden settings tab pauses idle polling, while manual refresh forces refresh=1', async () => {
  const urls = []
  const hidden = runSettings({
    visibilityState: 'hidden',
    fetchImpl: (url) => { urls.push(url); return Promise.resolve(reply(okSnapshot())) },
  })
  await settle(8)
  assert.equal(urls.length, 0)

  // Manual refresh works immediately with refresh=1 and does not stack while in flight.
  const gate = Promise.withResolvers()
  const forcedUrls = []
  const visible = runSettings({
    visibilityState: 'visible',
    fetchImpl: (url) => {
      forcedUrls.push(url)
      if (url.includes('refresh=1')) return gate.promise
      return Promise.resolve(reply(okSnapshot()))
    },
  })
  await settle(8)
  visible.view.click('刷新额度')
  await settle(4)
  // Clicking again while in flight is ignored.
  assert.equal(forcedUrls.filter((u) => u.includes('refresh=1')).length, 1)
  gate.resolve(reply(okSnapshot()))
  await settle(8)
  assert.equal(visible.view.text.includes('刷新额度'), true)
})
