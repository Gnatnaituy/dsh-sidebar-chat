/**
 * Client-half smoke tests.
 *
 * The bundle is not a module: it installs itself through
 * `window.__ModuleLoader__.load()`. These tests run it in a `node:vm` context
 * with a minimal DOM, a stub React and a mock plugin context, then check the
 * two things a browser would otherwise be the first to discover — that the tab
 * type and both of its seats are registered under the right keys, and that the
 * component tree actually renders (including a seeded transcript).
 *
 * Run with `node --test test/`.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { describe, it } from 'node:test'

/** A React stub that is just real enough to run the components. */
function createReactStub() {
  /** Hook slots per component, so state survives a re-render like React's. */
  const hookStore = new Map()
  /** The component currently being invoked. */
  let current = null
  let cursor = 0
  /** Effects queued by the current render pass, run by `flushEffects`. */
  let effects = []
  /** Cleanups returned by the effects that have run, applied by `flushCleanups`. */
  let cleanups = []
  /**
   * Start rendering one component: hooks are addressed per component, so two
   * renders of the same component see each other's state.
   * @param component - the function component about to run.
   */
  const begin = (component) => {
    current = component
    cursor = 0
  }
  /** The hook slots of the component being rendered. */
  const slotsOf = () => {
    let slots = hookStore.get(current)
    if (slots === undefined) {
      slots = []
      hookStore.set(current, slots)
    }
    return slots
  }
  /**
   * Run the effects queued since the last flush, the way React runs them after
   * a commit. Tests that need mount behaviour call this explicitly.
   */
  const flushEffects = () => {
    const queued = effects
    effects = []
    for (const effect of queued) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
  }

  /**
   * Run the queued effect cleanups, the way React does when a component
   * unmounts. Tests that need teardown behaviour call this explicitly.
   */
  const flushCleanups = () => {
    const queued = cleanups.splice(0)
    for (const cleanup of queued.reverse()) cleanup()
  }

  class Component {
    /** @param props - the element's props. */
    constructor(props) {
      this.props = props ?? {}
      this.state = {}
    }

    /** Minimal state setter for class components. */
    setState(patch) {
      this.state = Object.assign({}, this.state, typeof patch === 'function' ? patch(this.state) : patch)
    }
  }

  const React = {
    Component,
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const merged = Object.assign({}, props)
      const flat = children.length <= 1 ? children[0] : children
      if (flat !== undefined) merged.children = flat
      return { type, props: merged }
    },
    useState(initial) {
      const slots = slotsOf()
      const index = cursor
      cursor += 1
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) {
      const slots = slotsOf()
      const index = cursor
      cursor += 1
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect) {
      effects.push(effect)
    },
    useLayoutEffect(effect) {
      effects.push(effect)
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
  return { React, begin, flushEffects, flushCleanups }
}

/**
 * Assert every element in a rendered tree is renderable.
 *
 * The stub React builds elements without validating their type, so a component
 * face that is missing from a kit (or from the fallback set) would only blow up
 * in the browser. This walk is the cheap stand-in for that check.
 *
 * @param node - the rendered tree.
 * @param path - where the walk currently is, for the failure message.
 */
function assertRenderable(node, path = 'root') {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((child, index) => assertRenderable(child, `${path}[${index}]`))
    return
  }
  assert.ok(
    node.type !== null && node.type !== undefined,
    `${path} has no element type (a missing component face or icon would crash React here)`,
  )
  assertRenderable(node.props?.children, path)
}

/**
 * Walk an element tree, invoking every function component, so rendering is
 * exercised rather than just element construction.
 * @param element - the element (or array, or text).
 * @param react - the stub React, whose hook state is reset per component.
 * @param depth - recursion guard for a runaway tree.
 * @returns the tree with components expanded.
 */
function deepRender(element, react, depth = 0) {
  if (depth > 60 || element === null || typeof element !== 'object') return element
  if (Array.isArray(element)) return element.map((child) => deepRender(child, react, depth + 1))
  const type = element.type
  if (typeof type === 'function') {
    if (type.prototype && typeof type.prototype.render === 'function') {
      const instance = new type(element.props)
      return deepRender(instance.render(), react, depth + 1)
    }
    react.begin(type)
    return deepRender(type(element.props), react, depth + 1)
  }
  const props = Object.assign({}, element.props)
  if (props.children !== undefined) props.children = deepRender(props.children, react, depth + 1)
  return { type, props }
}

/** Every string in a rendered tree, for content assertions. */
function textsOf(node, found = []) {
  if (typeof node === 'string') {
    found.push(node)
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, found)
    return found
  }
  textsOf(node.props?.children, found)
  return found
}

/** Every element of one tag in a rendered tree. */
function elementsOf(node, tag, found = []) {
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) elementsOf(child, tag, found)
    return found
  }
  if (node.type === tag) found.push(node)
  elementsOf(node.props?.children, tag, found)
  return found
}

/**
 * A `fetch` response shaped the way the tab reads one.
 * @param payload - the JSON body.
 * @param ok - whether the transport succeeded.
 * @returns a response stand-in.
 */
function jsonResponse(payload, ok = true) {
  return { ok, status: ok ? 200 : 500, text: async () => JSON.stringify(payload) }
}

/**
 * A stand-in for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * It renders the same semantics the real kit does — an anchor plus a list of
 * rows for `Menu`, the text for `MarkdownText`, the icon for each icon export —
 * so the tab's structure can be asserted without the shell's stylesheet.
 *
 * @param React - the stub React.
 * @returns the kit's faces.
 */
function createKitStub(React) {
  const h = React.createElement
  const icon = (name) => (props) => h('svg', { 'data-icon': name, width: props?.size ?? 16, height: props?.size ?? 16 })
  // The real kit's Button is a `forwardRef` object, not a function: the stub
  // mirrors that so the loader's capability check is exercised the same way.
  const Button = { $$typeof: Symbol.for('react.forward_ref'), render: (props) => props }
  const Pill = (props) =>
    h(
      props.onClick ? 'button' : 'span',
      {
        className: props.className,
        onClick: props.onClick,
        disabled: props.disabled,
        title: props.title,
        // The real kit spreads its remaining props onto the button.
        'aria-pressed': props['aria-pressed'],
        'data-pill': props.active === true ? 'on' : 'off',
        'data-dsh-sc': props['data-dsh-sc'],
      },
      props.children,
    )
  const Tooltip = (props) => h('span', { 'data-tooltip': props.label }, props.children)
  const TextShimmer = (props) => h('span', { 'data-shimmer': props.active === true ? 'on' : 'off' }, props.children)
  const DisclosureRow = (props) =>
    h(
      'div',
      { 'data-disclosure': props.open === true ? 'open' : 'closed' },
      h('button', { type: 'button', 'data-disclosure-toggle': true, onClick: () => props.expandable !== false && props.onToggle() }, props.icon, props.title),
      props.open === true ? props.children : null,
    )
  // The real kit reads this vocabulary WITHOUT defaults: a code fence reaches
  // `labels.code.copyLabel` and `labels.code.toolbarLabels.*`, footnotes reach
  // `labels.footnotes`. A throw in there retires the whole sidebar tab, so the
  // stub dereferences the same keys — an incomplete bag must fail here.
  const MarkdownText = (props) =>
    h(
      'div',
      {
        'data-md': props.streaming === true ? 'streaming' : 'settled',
        'data-variant': props.variant,
        'data-copy-label': props.labels.code.copyLabel,
        'data-copied-label': props.labels.code.copiedLabel,
        'data-toolbar-labels': [
          props.labels.code.toolbarLabels.codeLabel,
          props.labels.code.toolbarLabels.wrapLabel,
          props.labels.code.toolbarLabels.unwrapLabel,
        ].join('/'),
        'data-footnotes': props.labels.footnotes,
      },
      props.text,
    )
  const ImageLightbox = (props) => h('div', { 'data-lightbox': props.src }, props.alt)
  const FishLogo = (props) => h('svg', { 'data-fish': true, width: props?.size ?? 24 })
  // The real helper writes to the host clipboard; the stub records the calls so
  // a test can assert what the copy action asked to be copied.
  const clipboard = []
  const writeClipboard = async (text) => {
    clipboard.push(text)
    return true
  }
  const Menu = (props) => {
    if (props.open !== true) return h('span', { 'data-menu': 'closed', className: props.className }, props.anchor)
    const rows = []
    for (const entry of props.items ?? []) {
      if (entry.type === 'separator') continue
      if (entry.type === 'label') {
        rows.push(h('div', { key: entry.id, 'data-menu-label': entry.text }))
        continue
      }
      rows.push(
        h('button', { key: entry.id, type: 'button', 'data-menu-item': entry.id, onClick: () => props.onSelect?.(entry.id) }, entry.label),
      )
      for (const sub of entry.submenu ?? []) {
        rows.push(h('button', { key: sub.id, type: 'button', 'data-menu-item': sub.id, onClick: () => props.onSelect?.(sub.id) }, sub.label))
      }
    }
    return h('span', { 'data-menu': 'open', className: props.className }, props.anchor, h('div', null, rows))
  }
  return {
    Button,
    Pill,
    Tooltip,
    Menu,
    MarkdownText,
    ImageLightbox,
    TextShimmer,
    DisclosureRow,
    FishLogo,
    writeClipboard,
    clipboard,
    IconNewChatOutlineRegular: icon('chat'),
    IconPlusOutlineRegular: icon('plus'),
    IconPaperclipOutlineRegular: icon('paperclip'),
    IconPaperPlaneOutlineRegular: icon('paper-plane'),
    IconSendOutlineRegular: icon('send'),
    IconStopFillRegular: icon('stop'),
    IconFlatListOutlineRegular: icon('list'),
    IconCloseOutlineRegular: icon('close'),
    IconTrashOutlineRegular: icon('trash'),
    IconChevronDownOutlineRegular: icon('chevron-down'),
    IconRefreshOutlineRegular: icon('refresh'),
    IconWarningOutlineRegular: icon('warning'),
    IconSparkleRegular: icon('sparkle'),
    IconThinkOutlineRegular: icon('think'),
    IconCheckOutlineRegular: icon('check'),
    IconCopyOutlineRegular: icon('copy'),
    IconGlobeOutlineRegular: icon('globe'),
    IconSearchOutlineRegular: icon('search'),
  }
}

/**
 * Load the client bundle in a sandbox.
 * @param options - `withPrimitives` decides whether the shell's component kit resolves.
 * @returns the plugin module the bundle exported, plus its sandbox window.
 */
async function loadClient(options = {}) {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const { React, begin, flushEffects, flushCleanups } = createReactStub()
  /** The render harness `deepRender` drives. */
  const react = { React, begin, flushEffects, flushCleanups }
  let definition
  /** A localStorage good enough for the tab's two preference keys. */
  const storage = new Map()
  const windowStub = {
    location: { origin: 'http://127.0.0.1:19387' },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    __ModuleLoader__: { load: (value) => { definition = value } },
  }
  /** Style elements this page has, keyed by id, mirroring a live DOM. */
  const styles = new Map()
  /**
   * Page-level listeners, by event type.
   *
   * The tab watches `visibilitychange` to re-ask the host what it offers, so the
   * harness has to be able to fire one the way a real `document` does.
   */
  const listeners = new Map()
  const sandbox = {
    window: windowStub,
    document: {
      hidden: false,
      getElementById: (id) => styles.get(id) ?? null,
      createElement: () => ({ style: {} }),
      head: { appendChild: (node) => styles.set(node.id, node) },
      addEventListener: (type, handler) => {
        listeners.set(type, (listeners.get(type) ?? []).concat([handler]))
      },
      removeEventListener: (type, handler) => {
        listeners.set(type, (listeners.get(type) ?? []).filter((row) => row !== handler))
      },
      dispatchEvent: (event) => {
        for (const handler of listeners.get(event.type) ?? []) handler(event)
        return true
      },
    },
    URL,
    TextDecoder,
    AbortController,
    Image: class { set src(_value) {} },
    // Timers exist in the page; the stub keeps deferred work (and the plugin's
    // own temporary hooks) from running inside a test.
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: options.fetch ?? (async () => { throw new Error('network disabled in this test') }),
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)

  assert.ok(definition !== undefined, 'the bundle must call window.__ModuleLoader__.load')
  assert.equal(definition.id, 'dsh-sidebar-chat')

  // One kit instance for the whole load, so a test can read back what the tab
  // handed to the shell (the clipboard, for instance).
  const kit = options.withPrimitives === true ? createKitStub(React) : null
  const require = (spec) => {
    if (spec === 'react') return React
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
      if (kit !== null) return kit
      throw new Error('client-modules: require missed the module table')
    }
    throw new Error(`unexpected require("${spec}")`)
  }

  const plugin = definition.factory(require)

  /**
   * Render the tab body with the given props, the way its seat would.
   * @param body - the registered body component.
   * @param props - the slot props.
   * @returns the rendered tree.
   */
  const renderBody = (body, props) => {
    begin(body)
    return deepRender(body(props), react)
  }

  return { plugin, react, renderBody, windowStub, document: sandbox.document, styles, kit }
}

/**
 * The component registered for one slot in a mock context.
 * @param ctx - the mock context.
 * @param name - the slot name to look up.
 * @returns the registered component.
 */
function componentOf(ctx, name) {
  const entry = ctx.slots.entries.find((item) => item.options.name === name)
  assert.ok(entry !== undefined, `no component registered for ${name}`)
  return entry.component
}

/** A mock client plugin context recording every registration. */
function createContext() {
  const registered = []
  const injected = []
  const service = {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(deps, callback) {
      injected.push(deps)
      if (deps.includes('sidebarRightTabs')) {
        return callback({ get: (name) => (name === 'sidebarRightTabs' ? service : undefined) })
      }
      return callback({ get: () => undefined })
    },
    slots: {
      declare: [],
      inject(key, callback) {
        ctx.slots.declare.push(key)
        return callback()
      },
      register(options, component) {
        ctx.slots.entries = ctx.slots.entries ?? []
        ctx.slots.entries.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, registered }
}

describe('client bundle', () => {
  it('registers the tab type and both seats under the type id', async () => {
    const { plugin } = await loadClient()
    const { ctx, registered } = createContext()
    assert.equal(plugin.name, 'dsh-sidebar-chat')
    assert.deepEqual(Array.from(plugin.inject), ['slots'])

    plugin.apply(ctx)

    assert.equal(registered.length, 1)
    const definition = registered[0]
    assert.equal(definition.kind, 'sidebar-chat')
    assert.equal(definition.id, 'dsh-sidebar-chat/panel')
    assert.equal(definition.priority, 'extension')
    assert.equal(definition.keepMounted, true)
    assert.equal(definition.title(), '聊天')
    assert.equal(definition.guide.length, 1)
    assert.equal(definition.guide[0].id, 'chat')

    // Only the tab body and its chip title: the composer has no entry of its
    // own any more, the right sidebar's guide entry is the single way in.
    assert.deepEqual(Array.from(ctx.slots.declare), [
      'sidebar.right.pane.tab',
      'sidebar.right.pane.tab.title',
    ])
    const bodies = ctx.slots.entries.filter((entry) => entry.options.name.startsWith('sidebar.right'))
    assert.deepEqual(
      bodies.map((entry) => entry.options.key),
      ['dsh-sidebar-chat/panel', 'dsh-sidebar-chat/panel'],
    )
    assert.deepEqual(
      bodies.map((entry) => entry.options.name),
      ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'],
    )
  })

  it('renders the empty transcript and the composer', async () => {
    const { plugin, react, renderBody } = await loadClient()
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    plugin._internal.stateOf('tab-1').set({ status: 'ready' })

    const info = { tab: { id: 'tab-1' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })
    assertRenderable(tree)
    const texts = textsOf(tree)
    assert.ok(texts.some((text) => String(text).includes('不绑定工作目录')), 'the empty state explains the tab')
    assert.ok(texts.includes('今天有什么可以帮到你？'), 'the empty tab opens on the chat web greeting')
    assert.equal(elementsOf(tree, 'textarea').length, 1)
    assert.equal(elementsOf(tree, 'input')[0].props.type, 'file')
    assert.ok(texts.includes('内容由 AI 生成，请仔细甄别'), 'the composer carries the chat web caveat')
    assert.equal(elementsOf(tree, 'button').filter((node) => node.props['data-dsh-sc'] === 'copy').length, 0, 'nothing to copy in an empty tab')
  })

  it('heads the thinking trace the way the chat web does, and only copies settled answers', async () => {
    const { plugin, react, renderBody, kit } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-think')
    state.set({
      status: 'ready',
      conversation: {
        id: 'c-think',
        title: 't',
        provider: 'p',
        model: 'm',
        messages: [
          // A settled turn that measured its thinking time, a stopped one, and
          // a turn still in flight.
          { id: 'a1', role: 'assistant', text: '答一', reasoning: '想一', status: 'done', reasoningMs: 4200, at: 1 },
          { id: 'a2', role: 'assistant', text: '答二', reasoning: '想二', status: 'aborted', at: 2 },
          { id: 'a3', role: 'assistant', text: '答三', reasoning: '想三', status: 'streaming', at: 3 },
          // A transcript restored from a build that stored no timing.
          { id: 'a4', role: 'assistant', text: '答四', reasoning: '想四', status: 'done', at: 4 },
        ],
      },
    })

    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-think' }, sidebar: {}, panel: {} }) })
    assertRenderable(tree)
    const texts = textsOf(tree).map(String)
    assert.ok(texts.includes('已思考（用时 4 秒）'), 'a measured trace names its duration')
    assert.ok(texts.includes('思考已停止'), 'a stopped turn says so instead of inventing a time')
    assert.ok(texts.includes('正在思考'), 'a live turn shimmers as thinking')
    assert.ok(texts.includes('已思考'), 'a trace with no stored timing still gets a heading')

    // Opening a trace reveals the muted block the chat web uses for it — one
    // step down from the answer and with no rule around it.
    const toggles = elementsOf(tree, 'button').filter((node) => node.props['data-disclosure-toggle'] !== undefined)
    assert.equal(toggles.length, 4, 'every trace is a disclosure')
    toggles[0].props.onClick()
    const opened = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-think' }, sidebar: {}, panel: {} }) })
    const traces = elementsOf(opened, 'div').filter((node) => node.props['data-dsh-sc'] === 'thinking')
    assert.equal(traces.length, 1, 'only the opened trace renders its body')
    assert.equal(traces[0].props.className, 'dsh-sc-thinkBody')
    assert.equal(textsOf(traces[0]).map(String).join(''), '想一')

    // Every answer that has text and is no longer streaming carries the action
    // — a stopped turn included, since its partial answer is still readable.
    const copies = elementsOf(tree, 'button').filter((node) => node.props['data-dsh-sc'] === 'copy')
    assert.equal(copies.length, 3, 'one copy action per settled or stopped answer')

    await copies[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(kit.clipboard, ['答一'], 'the copy action hands the answer text to the shell clipboard')

    // The answer is body markdown on the page, not the dimmed compact variant.
    const markdown = elementsOf(tree, 'div').filter((node) => node.props['data-md'] !== undefined)
    assert.ok(markdown.every((node) => node.props['data-variant'] === 'body'), 'answers render as body markdown')

    // The greeting's whale is the shell's own mark when the kit resolves.
    const empty = plugin._internal.stateOf('tab-think-empty')
    empty.set({ status: 'ready', conversation: { id: 'c-e', title: 't', provider: 'p', model: 'm', messages: [] } })
    const emptyTree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-think-empty' }, sidebar: {}, panel: {} }) })
    assert.equal(elementsOf(emptyTree, 'svg').filter((node) => node.props['data-fish'] === true).length, 1, 'the greeting sits under the whale')
  })

  it('tallies each settled turn in tokens and elapsed time', async () => {
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    // The formatter on its own: a tenth at the fast end, whole seconds in the
    // middle, minutes once a turn runs long — and nothing at all without a span.
    const durationText = plugin._internal.durationText
    assert.equal(durationText(0), '', 'no clock, no claim')
    assert.equal(durationText(undefined), '')
    assert.equal(durationText(1), '0.1 秒')
    assert.equal(durationText(4240), '4.2 秒')
    assert.equal(durationText(9500), '9.5 秒')
    assert.equal(durationText(12400), '12 秒')
    assert.equal(durationText(59900), '1 分', 'a hair under a minute rounds to it, never to "60 秒"')
    assert.equal(durationText(60500), '1 分 1 秒')
    assert.equal(durationText(120000), '2 分')

    plugin._internal.stateOf('tab-tally').set({
      status: 'ready',
      conversation: {
        id: 'c-tally',
        title: 't',
        provider: 'p',
        model: 'm',
        messages: [
          // Both halves known: tokens first, the elapsed time after them.
          { id: 'u1', role: 'user', text: '问一', at: 1000 },
          { id: 't1', role: 'assistant', text: '答一', status: 'done', usage: { inputTokens: 120, outputTokens: 34 }, durationMs: 2600, at: 3600 },
          // A stored turn with no recorded clock reads one back from the two
          // ends the transcript kept: the question it answers, and itself.
          { id: 'u2', role: 'user', text: '问二', at: 1000000 },
          { id: 't2', role: 'assistant', text: '答二', status: 'done', at: 1012400 },
          // A row with neither a clock nor a start keeps its token line alone.
          { id: 't3', role: 'assistant', text: '答三', status: 'done', usage: { inputTokens: 8, outputTokens: 2 } },
          // A stopped turn ends the same way.
          { id: 't4', role: 'assistant', text: '答四', status: 'aborted', durationMs: 61000, at: 4000000 },
          // A row the tab is still holding itself: its two ends are the moment
          // the words were typed, so their difference is not a wait.
          { id: 'u5', role: 'user', text: '问五', at: 2000000 },
          { id: 'local-assistant-5', role: 'assistant', text: '答五', status: 'done', at: 2000002 },
          // Nothing settled yet, so no tally at all — even with usage already
          // reported mid-stream.
          { id: 't6', role: 'assistant', text: '答六', status: 'streaming', usage: { inputTokens: 3, outputTokens: 0 }, at: 5000000 },
        ],
      },
    })

    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-tally' }, sidebar: {}, panel: {} }) })
    assertRenderable(tree)
    const tallies = elementsOf(tree, 'span')
      .filter((node) => node.props['data-dsh-sc'] === 'tally-text')
      .map((node) => textsOf(node).map(String).join(''))
    assert.deepEqual(tallies, [
      '输入 120 · 输出 34 tokens · 耗时 2.6 秒',
      '耗时 12 秒',
      '输入 8 · 输出 2 tokens',
      '耗时 1 分 1 秒',
      '输入 3 · 输出 0 tokens',
    ], 'one line per turn that has something to report, in transcript order')

    // The copy button rides at the end of that same row rather than on a line
    // of its own, and a turn with no numbers still gets the row for the button.
    const rows = elementsOf(tree, 'div').filter((node) => node.props['data-dsh-sc'] === 'tally')
    const copiesPerRow = rows.map(
      (row) => elementsOf(row, 'button').filter((node) => node.props['data-dsh-sc'] === 'copy').length,
    )
    assert.deepEqual(copiesPerRow, [1, 1, 1, 1, 1, 0], 'each settled answer copies from its tally line; a live one cannot yet')
    assert.equal(
      elementsOf(rows[4], 'span').filter((node) => node.props['data-dsh-sc'] === 'tally-text').length,
      0,
      'the optimistic row with nothing to tally is the button on its own',
    )
  })

  it('names both composer chips the way the chat web does', async () => {
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-chips' }, sidebar: {}, panel: {} }
    plugin._internal.stateOf('tab-chips').set({
      status: 'ready',
      catalogSearch: true,
      searchOn: true,
      provider: 'p',
      model: 'thinking',
      catalog: {
        default: {},
        groups: [{ id: 'p', name: '供应商', models: [{ id: 'thinking', name: '会思考', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'max', name: 'Max' }] } }] }],
      },
    })

    const tree = renderBody(body, { useTabInfo: () => info })
    const chipText = (mark) => {
      const chip = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === mark)
      assert.ok(chip !== undefined, `no ${mark} chip`)
      return textsOf(chip).map(String).join('')
    }
    assert.equal(chipText('effort-button'), '深度思考', 'the effort chip is the chat web DeepThink switch')
    assert.ok(chipText('search-toggle').includes('联网搜索'), 'the search chip is labelled in full')
    assert.equal(elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'search-toggle').props['data-pill'], 'on')
  })

  it('renders a seeded transcript, falling back to plain text without the primitives module', async () => {
    const { plugin, react, renderBody, windowStub } = await loadClient()
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    // Seed the tab's store through the same module the component reads.
    const internal = plugin._internal
    const state = internal.stateOf('tab-2')
    state.set({
      status: 'ready',
      conversation: {
        id: 'c-1',
        title: '看图',
        provider: 'p',
        model: 'm',
        messages: [
          { id: 'u1', role: 'user', text: '这是什么？', attachments: [{ id: 'a-1', name: 'x.png', mediaType: 'image/png' }], at: 1 },
          { id: 'a1', role: 'assistant', text: '**一张图**', reasoning: '想想', status: 'streaming', at: 2 },
          { id: 'a2', role: 'assistant', text: 'done', status: 'done', usage: { inputTokens: 5, outputTokens: 7 }, durationMs: 4200, at: 3 },
          { id: 'a3', role: 'assistant', text: '', status: 'error', error: { code: 'RATE_LIMIT', message: '慢一点' }, durationMs: 900, at: 4 },
        ],
      },
      draft: '接下来问什么',
      conversations: [{ id: 'c-1', title: '看图', model: 'm', messageCount: 4, updatedAt: Date.now() }],
    })

    const info = { tab: { id: 'tab-2' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })
    assertRenderable(tree)
    const texts = textsOf(tree).map(String)
    // Without the shell kit the markdown renderer is the stand-in, which shows
    // the assistant's raw text — and nothing throws.
    assert.ok(texts.includes('**一张图**'))
    assert.ok(texts.includes('这是什么？'))
    // The host-composed message is what a reader can act on; the raw provider
    // code stays in the tooltip instead of being printed in the transcript.
    assert.ok(texts.includes('慢一点'), 'the failed turn shows its actionable message')
    assert.ok(
      !texts.some((text) => text.startsWith('RATE_LIMIT')),
      'the raw provider code is not part of the visible text',
    )
    const failureRow = elementsOf(tree, 'div').find((node) => node.props.title === '错误码：RATE_LIMIT')
    assert.ok(failureRow !== undefined, 'the code is still available on hover')
    assert.ok(
      texts.includes('输入 5 · 输出 7 tokens · 耗时 4.2 秒'),
      'the elapsed time sits after the token counts, on the same meta line',
    )
    assert.ok(texts.includes('耗时 0.9 秒'), 'a failed turn still says how long the reader waited')
    assert.ok(texts.includes('正在思考'), 'a streaming turn names its reasoning as running')
    assert.equal(elementsOf(tree, 'textarea')[0].props.value, '接下来问什么')
    assert.equal(windowStub.localStorage.getItem('dsh-sidebar-chat:last-model'), null)
    assert.equal(plugin._internal.usingKit, false, 'the fallback kit is what rendered here')

    // The model menu lists providers, models and the chosen model's efforts.
    state.set({
      menu: 'models',
      provider: 'p',
      model: 'm',
      catalog: {
        default: {},
        groups: [
          {
            id: 'p',
            name: '供应商',
            models: [
              {
                id: 'm',
                name: '模型',
                image: true,
                contextWindow: 1000000,
                reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'max', name: 'Max' }], defaultEffort: 'low' },
              },
            ],
          },
        ],
      },
    })
    const panelTree = renderBody(body, { useTabInfo: () => info })
    assertRenderable(panelTree)

    // The picker card carries one group band per provider; the reasoning
    // effort is NOT in it (it lives in its own chip beside the model chip).
    const labels = elementsOf(panelTree, 'div')
      .filter((node) => node.props.className === 'dsh-sc-pickerGroup')
      .map((node) => textsOf(node).map(String).join(''))
    assert.deepEqual(labels, ['供应商'])
    const modelRows = elementsOf(panelTree, 'button').filter((node) => node.props['data-dsh-sc'] === 'model-row')
    assert.deepEqual(modelRows.map((node) => node.props.key), ['model:p/m'])
    assert.ok(textsOf(panelTree).map(String).includes('图片'), 'the vision badge is shown')
    assert.equal(elementsOf(panelTree, 'button').filter((node) => node.props['data-dsh-sc'] === 'effort-row').length, 0)

    // Picking a model adopts it, defaults the effort to the strongest, and
    // closes the picker — leaving the effort chip beside the model chip.
    modelRows[0].props.onClick()
    const chosen = JSON.parse(windowStub.localStorage.getItem('dsh-sidebar-chat:last-model'))
    assert.deepEqual(chosen, { provider: 'p', model: 'm', reasoningEffort: 'max' })
    assert.equal(state.get().menu, '')

    // The effort chip sits next to the model selector and lists the levels
    // vertically (the kit menu, no sideways submenu).
    renderBody(body, { useTabInfo: () => info })
    const effortChip = elementsOf(panelTree, 'button').find((node) => node.props['data-dsh-sc'] === 'effort-button')
    assert.ok(effortChip !== undefined, 'the effort chip appears once a model is chosen')
    effortChip.props.onClick()
    assert.equal(state.get().menu, 'efforts')
  })

  it('renders through the shell kit when it resolves', async () => {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    assert.equal(plugin._internal.usingKit, true)

    const state = plugin._internal.stateOf('tab-3')
    state.set({
      status: 'ready',
      conversation: {
        id: 'c-9',
        title: 't',
        provider: 'p',
        model: 'm',
        messages: [
          { id: 'a1', role: 'assistant', text: '# 标题', reasoning: '推理', status: 'streaming', at: 1 },
          { id: 'u1', role: 'user', text: '问题', at: 2 },
        ],
      },
      conversations: [{ id: 'c-9', title: 't', updatedAt: Date.now() }],
      menu: 'conversations',
    })

    const info = { tab: { id: 'tab-3' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })
    assertRenderable(tree)
    const markdown = elementsOf(tree, 'div').filter((node) => node.props['data-md'] !== undefined)
    assert.equal(markdown.length, 1)
    assert.equal(markdown[0].props.children, '# 标题')
    assert.equal(markdown[0].props['data-md'], 'streaming', 'the streaming flag reaches the renderer')
    assert.ok(elementsOf(tree, 'div').some((node) => node.props['data-disclosure'] !== undefined), 'reasoning uses the kit disclosure')

    // The conversation panel lists the stored conversation plus its actions.
    const rows = elementsOf(tree, 'button').filter(
      (node) => node.props['data-dsh-sc'] === 'conversation-row',
    )
    assert.deepEqual(
      rows.map((node) => node.props['data-conversation-id']),
      ['c-9'],
    )
    const scoped = elementsOf(tree, 'button').map((node) => node.props['data-dsh-sc'])
    assert.ok(scoped.includes('conversation-new'), 'the panel can start a conversation')
    assert.ok(scoped.includes('conversation-delete-button'), 'a row can be deleted')
    assert.ok(scoped.includes('conversation-rename-button'), 'a row can be renamed')
    const inputs = elementsOf(tree, 'input').map((node) => node.props['data-dsh-sc'])
    assert.ok(inputs.includes('conversation-search'), 'the panel is searchable')
  })

  it('hands the shell markdown renderer its complete chrome vocabulary', async () => {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-4')
    state.set({
      status: 'ready',
      conversation: {
        id: 'c-9',
        title: 't',
        provider: 'p',
        model: 'm',
        messages: [{ id: 'a1', role: 'assistant', text: '```js\nconst a = 1\n```', status: 'done', at: 1 }],
      },
      conversations: [{ id: 'c-9', title: 't', updatedAt: Date.now() }],
    })

    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-4' }, sidebar: {}, panel: {} }) })
    assertRenderable(tree)

    // The stub above dereferences the same keys the real kit does, so reaching
    // this line at all is the regression check; the values are this plugin's own.
    const labels = plugin._internal.markdownLabels
    assert.equal(labels.code.copyLabel, '复制代码')
    assert.equal(labels.code.copiedLabel, '已复制')
    assert.equal(labels.code.toolbarLabels.codeLabel, '代码')
    assert.equal(labels.code.toolbarLabels.wrapLabel, '自动换行')
    assert.equal(labels.code.toolbarLabels.unwrapLabel, '取消自动换行')
    assert.equal(labels.footnotes, '脚注')
    assert.ok(Object.isFrozen(labels) && Object.isFrozen(labels.code), 'the bag stays reference-stable')

    const rendered = elementsOf(tree, 'div').find((node) => node.props['data-md'] !== undefined)
    assert.equal(rendered.props['data-copy-label'], '复制代码')
    assert.equal(rendered.props['data-toolbar-labels'], '代码/自动换行/取消自动换行')
    assert.equal(rendered.props['data-footnotes'], '脚注')
  })

  it('keeps a crashing markdown renderer from blanking the tab', async () => {
    const { plugin } = await loadClient({ withPrimitives: true })
    const Boundary = plugin._internal.MarkdownBoundary

    // React asks the boundary for the next state when a child throws.
    const next = Boundary.getDerivedStateFromError(new Error('boom'))
    assert.equal(next.failed, true)

    // Before the crash it is a pass-through: the kit's output is what shows.
    const healthy = new Boundary({ text: '# 标题', children: 'kit output' })
    assert.equal(healthy.render(), 'kit output')

    // After the crash the same answer survives as plain text.
    const failed = new Boundary({ text: '# 标题' })
    failed.state = { failed: true }
    const tree = failed.render()
    assert.equal(tree.type, 'div')
    assert.equal(tree.props.className, 'dsh-sc-plain')
    assert.equal(tree.props.children, '# 标题')
  })

  it('paints the answer in the chat web palette and the reasoning dimmer', async () => {
    const { plugin, styles } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)

    const css = styles.get('dsh-sidebar-chat-style').textContent
    // The answer is body markdown on the page itself: no bubble, no dimming
    // override — the kit's own body variant already paints label-primary.
    assert.match(css, /\.dsh-sc-bubbleUser \{[^}]*background: var\(--dsh-sc-bubble\)/)
    assert.match(css, /\.dsh-sc-bubbleUser \{[^}]*border-radius: 22px/)
    assert.match(css, /\.dsh-sc-bubbleUser \{[^}]*padding: 10px 16px/)
    // The thinking trace is a muted block with no rule around it, one step
    // down from the answer — the chat web's own `.ds-think-content` treatment.
    assert.match(css, /\.dsh-sc-thinkBody \{[^}]*color: var\(--dsw-alias-label-secondary\)/)
    assert.match(css, /\.dsh-sc-thinkBody \{[^}]*font-size: var\(--dsh-content-font-size-secondary/)
    assert.doesNotMatch(css, /\.dsh-sc-thinkBody \{[^}]*border-left/)
    // The composer is the chat web's card: 24px radius, the input surface, a
    // hairline, and the brand-blue circle for send.
    assert.match(css, /\.dsh-sc-card \{[^}]*border-radius: 24px/)
    assert.match(css, /\.dsh-sc-card \{[^}]*background: var\(--dsh-sc-card\)/)
    assert.match(css, /\.dsh-sc-send \{[^}]*background: var\(--dsh-sc-accent\)/)
    assert.match(css, /body\[data-ds-dark-theme\] \.dsh-sc-card \{ box-shadow: none; \}/)
    // A chip that is on reads brand-blue, not grey.
    assert.match(css, /\.dsh-sc-chip\.dsh-sc-chipOn \{[^}]*color: var\(--dsh-sc-accent-text\)/)
  })

  it('refuses to paint a dropdown from a tab body nobody can see', async () => {
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-hidden' }, sidebar: {}, panel: {} }
    const props = { useTabInfo: () => info }
    const menuRows = (tree) =>
      elementsOf(tree, 'button').filter((node) => node.props['data-dsh-sc'] === 'conversation-row')

    const state = plugin._internal.stateOf('tab-hidden')
    state.set({
      status: 'ready',
      menu: 'conversations',
      conversations: [{ id: 'c-1', title: '一个会话', updatedAt: Date.now() }],
      conversation: { id: 'c-1', title: '一个会话', messages: [] },
    })

    // On screen: the menu is drawn, and the anchor that opens it stays put.
    const shown = renderBody(body, props)
    react.flushEffects()
    assert.equal(menuRows(shown).length, 1, 'a visible tab draws its conversation menu')

    // The shell keeps one sidebar per session mounted and hides the inactive
    // ones with `display: none`; the body then has no box, and a portalled menu
    // would land at the viewport corner with nothing under it.
    const root = elementsOf(shown, 'div').find((node) => node.props['data-dsh-sidebar-chat'] === 'body')
    assert.ok(root !== undefined && root.props.ref !== undefined, 'the body carries the ref the gate measures')
    root.props.ref.current = {
      ownerDocument: { defaultView: { innerWidth: 1200, innerHeight: 800 } },
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    }
    renderBody(body, props)
    react.flushEffects()
    const hidden = renderBody(body, props)
    assert.equal(menuRows(hidden).length, 0, 'a body with no box draws no floating layer')
    assert.ok(
      elementsOf(hidden, 'button').some((node) => node.props['data-dsh-sc'] === 'conversation-button'),
      'the anchor itself is still there, so the state is not lost',
    )

    // And it comes back the moment the body has a box again.
    root.props.ref.current = {
      ownerDocument: { defaultView: { innerWidth: 1200, innerHeight: 800 } },
      getBoundingClientRect: () => ({ top: 40, left: 900, right: 1200, bottom: 700, width: 300, height: 660 }),
    }
    renderBody(body, props)
    react.flushEffects()
    assert.equal(menuRows(renderBody(body, props)).length, 1, 'the menu returns with the box')
  })

  it('judges "on screen" from the box, the visibility chain, and the viewport', async () => {
    const { plugin } = await loadClient({ withPrimitives: true })
    const { isOnScreen } = plugin._internal

    // Before the ref attaches there is nothing to judge; drawing is the safe
    // default, or the first paint of every tab would lose its menus.
    assert.equal(isOnScreen(null), true)
    assert.equal(isOnScreen({}), true, 'a node without a box API is not evidence of anything')

    const view = { innerWidth: 1200, innerHeight: 800 }
    const node = (rect, extra = {}) =>
      Object.assign(
        {
          ownerDocument: { defaultView: view },
          getBoundingClientRect: () => Object.assign({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }, rect),
        },
        extra,
      )
    const box = { top: 10, left: 900, right: 1200, bottom: 700, width: 300, height: 690 }

    assert.equal(isOnScreen(node(box)), true)
    assert.equal(isOnScreen(node({ ...box, width: 0, height: 0 })), false, 'display:none leaves no box')
    assert.equal(isOnScreen(node({ ...box, left: 1300, right: 1500 })), false, 'a sidebar slid off the right edge')
    assert.equal(isOnScreen(node({ ...box, top: -900, bottom: -100 })), false, 'scrolled above the viewport')
    assert.equal(
      isOnScreen(node(box, { checkVisibility: () => false })),
      false,
      'visibility:hidden keeps the box, so only checkVisibility catches it',
    )
    assert.equal(isOnScreen(node(box, { checkVisibility: () => true })), true)
    assert.equal(
      isOnScreen(node(box, { checkVisibility: () => { throw new Error('unsupported options') } })),
      true,
      'an engine that rejects the options object falls back to the box',
    )
  })

  it('refreshes its stylesheet when a live page reloads the module', async () => {
    const { plugin, styles } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)

    const injected = styles.get('dsh-sidebar-chat-style')
    assert.ok(injected !== undefined, 'the first load injects a stylesheet')
    assert.ok(injected.textContent.includes('.dsh-sc-root'))
    assert.ok(injected.textContent.includes('.dsh-sc-bubbleUser'))

    // A client-plugin HMR reload swaps the module but not the page, so the
    // previous version's element is still there: it must be refreshed, not
    // reused as-is.
    injected.textContent = '.dsh-sc-root{color:red}'
    plugin.apply(ctx)
    assert.equal(styles.size, 1, 'no second stylesheet is stacked')
    assert.ok(styles.get('dsh-sidebar-chat-style').textContent.includes('.dsh-sc-send'))
  })

  it('resolves every glyph it renders, with or without the shell kit', async () => {
    for (const withPrimitives of [false, true]) {
      const { plugin } = await loadClient({ withPrimitives })
      assert.equal(plugin._internal.usingKit, withPrimitives)
      assert.deepEqual(
        Array.from(plugin._internal.missingIcons),
        [],
        `missing glyphs with withPrimitives=${withPrimitives}: ${plugin._internal.missingIcons}`,
      )
      assert.ok(plugin._internal.iconNames.length >= 14)
    }
  })

  it('starts a new conversation even when others already exist', async () => {
    const calls = []
    const oldRow = { id: 'c-old', title: '旧的会话', updatedAt: 2, messageCount: 2, model: 'm', provider: 'p' }
    const fetchStub = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      calls.push({ path, method })
      if (path.endsWith('/conversations') && method === 'GET') {
        return jsonResponse({ ok: true, conversations: [oldRow] })
      }
      if (path.endsWith('/conversations') && method === 'POST') {
        return jsonResponse({ ok: true, conversation: { id: 'c-new', title: '新对话', provider: 'p', model: 'm', reasoningEffort: '', messages: [] } })
      }
      if (path.endsWith('/conversations/c-new') && method === 'GET') {
        return jsonResponse({ ok: true, conversation: { id: 'c-new', title: '新对话', provider: 'p', model: 'm', messages: [] } })
      }
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-new')
    state.set({
      status: 'ready',
      conversation: { id: 'c-old', title: '旧的会话', provider: 'p', model: 'm', messages: [{ id: 'm1', role: 'user', text: 'hi', at: 1 }] },
      conversations: [oldRow],
      provider: 'p',
      model: 'm',
      draft: '还没发出去的草稿',
    })

    const info = { tab: { id: 'tab-new' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })

    const plus = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'new-conversation')
    assert.ok(plus !== undefined, 'the header has a new-conversation button')
    await plus.props.onClick()

    assert.ok(
      calls.some((call) => call.method === 'POST' && call.path.endsWith('/conversations')),
      'a new conversation is created, not the most recent one reopened',
    )
    assert.equal(state.get().conversation.id, 'c-new')
    assert.equal(state.get().draft, '', 'the new conversation starts with an empty composer')
  })

  it('recovers when the conversation was deleted before the send landed', async () => {
    const calls = []
    const fetchStub = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      calls.push({ path, method })
      if (path.endsWith('/chat')) return jsonResponse({ ok: false, error: '会话不存在' }, false)
      if (path.endsWith('/conversations') && method === 'POST') {
        return jsonResponse({ ok: true, conversation: { id: 'c-fresh', title: '新对话', provider: 'p', model: 'm', messages: [] } })
      }
      if (path.endsWith('/conversations') && method === 'GET') {
        return jsonResponse({ ok: true, conversations: [{ id: 'c-fresh', title: '新对话', updatedAt: 9, messageCount: 0, model: 'm' }] })
      }
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-vanished')
    state.set({
      status: 'ready',
      conversation: { id: 'c-gone', title: '已删除', provider: 'p', model: 'm', messages: [] },
      conversations: [],
      provider: 'p',
      model: 'm',
      draft: '这句要发出去',
    })

    const info = { tab: { id: 'tab-vanished' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })
    const send = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    await send.props.onClick()

    assert.ok(calls.some((call) => call.path.endsWith('/conversations') && call.method === 'POST'), 'a replacement conversation is created')
    assert.equal(state.get().conversation.id, 'c-fresh')
    assert.equal(state.get().draft, '这句要发出去', 'the words survive the restart')
    assert.match(state.get().error, /已经不存在/)
  })

  it('resumes the most recent conversation when the tab attaches with none remembered', async () => {
    const calls = []
    const fetchStub = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      calls.push({ path, method })
      if (path.endsWith('/conversations') && method === 'GET') {
        return jsonResponse({ ok: true, conversations: [{ id: 'c-recent', title: '最近的', updatedAt: 5, messageCount: 1, model: 'm', provider: 'p' }] })
      }
      if (path.endsWith('/conversations/c-recent') && method === 'GET') {
        return jsonResponse({ ok: true, conversation: { id: 'c-recent', title: '最近的', provider: 'p', model: 'm', messages: [] } })
      }
      if (path.includes('/models')) return jsonResponse({ ok: true, default: {}, groups: [], failures: [] })
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    plugin._internal.stateOf('tab-resume').set({ status: 'ready' })

    const info = { tab: { id: 'tab-resume' }, sidebar: {}, panel: {} }
    renderBody(body, { useTabInfo: () => info })
    react.flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.ok(
      calls.some((call) => call.path.endsWith('/conversations/c-recent')),
      'attaching loads the most recent conversation',
    )
    assert.ok(
      !calls.some((call) => call.method === 'POST'),
      'attaching to a tab with history never creates a conversation',
    )
  })

  it('shows the 联网 toggle on by default, gated by availability', async () => {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-search' }, sidebar: {}, panel: {} }
    const toggleOf = (tree) => elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'search-toggle')

    // A fresh tab searches by default.
    const state = plugin._internal.stateOf('tab-search')
    assert.equal(state.get().searchOn, true, '联网 starts on')

    // No search provider in this deployment: the chip shows, dimmed and off,
    // and a click re-probes instead of leaving the reader with a dead control.
    state.set({ status: 'ready', conversation: { id: 'c-1', title: 't', messages: [] }, catalogSearch: false })
    let toggle = toggleOf(renderBody(body, { useTabInfo: () => info }))
    assert.ok(toggle !== undefined, 'the composer carries a search chip')
    assert.equal(toggle.props.disabled, undefined, 'it is still a button, so it can be clicked to re-ask')
    assert.equal(toggle.props['data-pill'], 'off', 'no provider behind it reads as off')
    assert.ok(String(toggle.props.className).includes('dsh-sc-chipUnavailable'), 'and is visibly dimmed')
    assert.ok(textsOf(toggle).some((text) => String(text).includes('联网')), 'the chip is labelled, not just an icon')
    toggle.props.onClick()
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.match(state.get().notice, /模型目录暂时不可用/, 'a failed re-probe says so instead of doing nothing')

    // Available, and explicitly turned off: it reads as off and can be clicked back on.
    state.set({ catalogSearch: true, searchOn: false })
    toggle = toggleOf(renderBody(body, { useTabInfo: () => info }))
    assert.equal(toggle.props.disabled, undefined, 'it is clickable while available')
    assert.equal(toggle.props['data-pill'], 'off')
    assert.ok(
      !String(toggle.props.className).includes('dsh-sc-chipOn'),
      'a chip that is off must not wear the on-palette class',
    )
    assert.equal(toggle.props['aria-pressed'], false)
    toggle.props.onClick()
    assert.equal(state.get().searchOn, true)

    // …and the very same chip now visibly reads as on. The class is what the
    // stylesheet keys the blue state off, so a click has feedback.
    toggle = toggleOf(renderBody(body, { useTabInfo: () => info }))
    assert.equal(toggle.props['data-pill'], 'on')
    assert.ok(String(toggle.props.className).includes('dsh-sc-chipOn'), 'turning it on must paint the on state')
    assert.equal(toggle.props['aria-pressed'], true)
  })

  it('keeps the effort chip out of the picker until a model with efforts is chosen', async () => {
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const state = plugin._internal.stateOf('tab-effort')
    state.set({
      status: 'ready',
      provider: 'p',
      model: 'no-effort',
      conversation: null,
      catalog: {
        default: {},
        groups: [
          {
            id: 'p',
            name: '供应商',
            models: [
              { id: 'no-effort', name: '朴素', contextWindow: 64000 },
              { id: 'thinking', name: '会思考', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'max', name: 'Max' }] } },
            ],
          },
        ],
      },
    })
    const info = { tab: { id: 'tab-effort' }, sidebar: {}, panel: {} }
    const chipOf = (tree, mark) => elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === mark)

    const tree = renderBody(body, { useTabInfo: () => info })
    assert.equal(chipOf(tree, 'effort-button'), undefined, 'no effort chip while the model declares none')

    // Open the picker: the card hugs its content and the groups are bands.
    state.set({ menu: 'models' })
    const pickerTree = renderBody(body, { useTabInfo: () => info })
    const card = elementsOf(pickerTree, 'div').find((node) => node.props['data-dsh-sc'] === 'model-picker')
    assert.ok(card !== undefined)
    assert.match(card.props.className, /dsh-sc-picker/)
    assert.deepEqual(
      elementsOf(pickerTree, 'div')
        .filter((node) => node.props.className === 'dsh-sc-pickerGroup')
        .map((node) => node.props['data-dsh-sc']),
      ['model-group'],
      'providers are one band each',
    )

    // Pick the thinking model: the 深度思考 chip appears in the composer's
    // left group, reading as on. The strongest level is the default, so naming
    // it would be noise — the chip says what it does, not what it is set to.
    elementsOf(pickerTree, 'button').find((node) => node.props.key === 'model:p/thinking').props.onClick()
    const after = renderBody(body, { useTabInfo: () => info })
    const effortChip = chipOf(after, 'effort-button')
    assert.ok(effortChip !== undefined, 'the 深度思考 chip appears after picking a model with efforts')
    const chipText = textsOf(effortChip).map(String).join('')
    assert.ok(chipText.includes('深度思考'), 'the chip is labelled the way the chat web labels it')
    assert.ok(!chipText.includes('Max'), 'the strongest level is the default and stays unnamed')
    assert.equal(effortChip.props['data-pill'], 'on', 'thinking is on for a model that declares efforts')
    assert.equal(state.get().menu, '', 'picking a model closes the picker')

    // Lowering the level names it on the chip, so the choice is visible
    // without opening the menu.
    state.set({ reasoningEffort: 'low' })
    const lowered = chipOf(renderBody(body, { useTabInfo: () => info }), 'effort-button')
    assert.ok(textsOf(lowered).map(String).join('').includes('低'), 'a lowered level is named on the chip')
  })

  it('treats a conversation without a stored preference as searching', async () => {
    const fetchStub = async (url) => {
      const path = String(url)
      if (path.endsWith('/conversations') ) return jsonResponse({ ok: true, conversations: [{ id: 'c-legacy', title: '旧的', updatedAt: 3, messageCount: 1, model: 'm' }] })
      if (path.endsWith('/conversations/c-legacy')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-legacy', title: '旧的', provider: 'p', model: 'm', messages: [] } })
      }
      if (path.includes('/models')) return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      return jsonResponse({ ok: false, error: 'unexpected ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    plugin._internal.stateOf('tab-legacy').set({ status: 'ready' })

    renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-legacy' }, sidebar: {}, panel: {} }) })
    react.flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The stored conversation carries no `search` field at all.
    assert.equal(plugin._internal.stateOf('tab-legacy').get().searchOn, true)
  })

  it('starts a new conversation with 联网 on even after a turn had it off', async () => {
    const posted = []
    const fetchStub = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      if (path.endsWith('/conversations') && method === 'POST') {
        posted.push(JSON.parse(init.body))
        return jsonResponse({ ok: true, conversation: { id: 'c-new', title: '新对话', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      // Nothing stored yet, so resuming the tab starts a conversation.
      if (path.endsWith('/conversations')) return jsonResponse({ ok: true, conversations: [] })
      if (path.includes('/models')) return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    // The tab was left with 联网 switched off, which is what every later
    // conversation then inherited.
    plugin._internal.stateOf('tab-off').set({ status: 'ready', provider: 'p', model: 'm', searchOn: false })
    renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-off' }, sidebar: {}, panel: {} }) })
    react.flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(posted.length, 1, 'the empty store starts one conversation')
    assert.equal(posted[0].search, true, 'a new conversation asks for the web regardless of the last toggle')
    assert.equal(plugin._internal.stateOf('tab-off').get().searchOn, true)
  })

  it('re-reads a catalog that reported no search provider instead of trusting it for the page', async () => {
    const modelsCalls = []
    const fetchStub = async (url) => {
      const path = String(url)
      if (path.includes('/models')) {
        modelsCalls.push(path)
        // The host answers `search` from whichever web provider is mounted at
        // request time: the first answer can predate it.
        const search = modelsCalls.length > 1
        return jsonResponse({ ok: true, search, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/conversations')) return jsonResponse({ ok: true, conversations: [{ id: 'c-1', title: '旧的', updatedAt: 3, messageCount: 1, model: 'm' }] })
      if (path.endsWith('/conversations/c-1')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: '旧的', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + path }, false)
    }

    const loaded = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { plugin, react, renderBody } = loaded
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    // The tab has been open since before the web provider existed, so its cached
    // catalog says there is no search — the answer that greys the chip out for
    // the rest of the page's life.
    const state = plugin._internal.stateOf('tab-stale')
    state.set({ status: 'ready', catalog: { search: false, groups: [], failures: [] }, catalogSearch: false, searchOn: false })
    const page = loaded.document
    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-stale' }, sidebar: {}, panel: {} }) })
    react.flushEffects()
    // The mount path is several awaits deep (catalog, then conversation), so
    // give the real timers more than one turn of the loop to settle.
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(modelsCalls.length, 1, 'the mount reads the catalog once')
    assert.equal(state.get().catalogSearch, false, 'and keeps the answer it got')

    // The reader leaves the page and comes back — by then the host has the web
    // provider mounted, and the answer on the tab is stale.
    page.dispatchEvent({ type: 'visibilitychange' })
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(modelsCalls.length, 2, 'the stale answer is re-read on the way back')
    assert.equal(state.get().catalogSearch, true, 'the answer that exists now is the one kept')
    // The chip is usable again from inside the same page, without a refresh.
    const after = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-stale' }, sidebar: {}, panel: {} }) })
    const toggle = elementsOf(after, 'button').find((node) => node.props['data-dsh-sc'] === 'search-toggle')
    assert.equal(Boolean(toggle.props.disabled), false, 'the chip is no longer disabled')

    // …and a second return does not ask again, because the answer is good now.
    page.dispatchEvent({ type: 'visibilitychange' })
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(modelsCalls.length, 2, 'a catalog that reports search is not re-read')
  })

  it('renders search activity: running, sources, and failure', async () => {
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-tools')
    state.set({
      status: 'ready',
      conversation: {
        id: 'c-tools',
        title: 't',
        provider: 'p',
        model: 'm',
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            text: '根据搜索结果……',
            status: 'done',
            at: 1,
            tools: [
              { id: 'call-1', name: 'web_search', status: 'done', queries: ['今日天气'], sources: [{ url: 'https://example.com/x', title: '天气页' }] },
              { id: 'call-2', name: 'web_search', status: 'error', queries: ['别的'], message: '额度用尽' },
              { id: 'call-3', name: 'web_search', status: 'running', queries: ['正在进行'] },
            ],
          },
        ],
      },
    })

    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-tools' }, sidebar: {}, panel: {} }) })
    assertRenderable(tree)
    const texts = textsOf(tree).map(String)
    assert.ok(texts.some((text) => text.includes('搜索到 1 个网页')))
    assert.ok(texts.some((text) => text.includes('联网搜索暂不可用：额度用尽')))
    assert.ok(texts.some((text) => text.includes('正在搜索：正在进行')))
    // Opening the finished search's disclosure reveals its sources as links.
    const disclosure = elementsOf(tree, 'button').find((node) => node.props['data-disclosure-toggle'] !== undefined)
    assert.ok(disclosure !== undefined, 'the finished search is a disclosure')
    disclosure.props.onClick()
    const opened = textsOf(renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-tools' }, sidebar: {}, panel: {} }) })).map(String)
    assert.ok(opened.some((text) => text.includes('[天气页](https://example.com/x)')), 'the sources render as markdown links')
  })

  it('sends the 联网 toggle with the turn and remembers it on the conversation', async () => {
    const calls = []
    const fetchStub = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      calls.push({ path, method, body: init?.body })
      if (path.endsWith('/chat')) return jsonResponse({ ok: false, error: '会话不存在' }, false)
      if (path.endsWith('/conversations/c-1') && method === 'PATCH') {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: 't', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      if (path.endsWith('/conversations') && method === 'POST') {
        return jsonResponse({ ok: true, conversation: { id: 'c-2', title: '新对话', provider: 'p', model: 'm', messages: [] } })
      }
      if (path.endsWith('/conversations') && method === 'GET') return jsonResponse({ ok: true, conversations: [] })
      if (path.includes('/models')) return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }

    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')

    const state = plugin._internal.stateOf('tab-toggle')
    state.set({
      status: 'ready',
      catalogSearch: true,
      searchOn: true,
      provider: 'p',
      model: 'm',
      conversation: { id: 'c-1', title: 't', provider: 'p', model: 'm', messages: [] },
      draft: '问一句',
    })

    const info = { tab: { id: 'tab-toggle' }, sidebar: {}, panel: {} }
    const tree = renderBody(body, { useTabInfo: () => info })
    const toggle = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'search-toggle')
    toggle.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(state.get().searchOn, false, 'the default-on toggle turns off')
    const patched = calls.find((call) => call.method === 'PATCH')
    assert.ok(patched !== undefined, 'the preference is written to the conversation')
    assert.deepEqual(JSON.parse(patched.body), { search: false })

    // …and the next turn carries it to the host.
    const nextTree = renderBody(body, { useTabInfo: () => info })
    const send = elementsOf(nextTree, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    await send.props.onClick()
    const chat = calls.find((call) => call.path.endsWith('/chat'))
    assert.ok(chat !== undefined)
    assert.equal(JSON.parse(chat.body).search, false, 'an explicit off rides the turn')
  })

  it('keeps one state object per tab and notifies subscribers on change', async () => {
    const { plugin } = await loadClient()
    const first = plugin._internal.stateOf('a')
    const second = plugin._internal.stateOf('a')
    const other = plugin._internal.stateOf('b')
    assert.equal(first, second)
    assert.notEqual(first, other)

    let notifications = 0
    const unsubscribe = first.subscribe(() => {
      notifications += 1
    })
    first.set({ draft: 'hi' })
    assert.equal(first.get().draft, 'hi')
    assert.equal(notifications, 1)
    unsubscribe()
    first.set({ draft: 'bye' })
    assert.equal(notifications, 1)
  })
})

/**
 * A response whose SSE reader is released by the test.
 *
 * The first frame (normally `start`) is delivered immediately; the rest wait
 * for `release()`. That is what lets a test hold a turn open while it switches
 * conversations, exactly as a reader would.
 */
function gatedChatResponse(events, release, gateAt = 1) {
  const encoder = new TextEncoder()
  const frames = events.map((event) => `data: ${JSON.stringify(event)}\n\n`)
  let at = 0
  return {
    ok: true,
    status: 200,
    text: async () => '',
    body: {
      getReader: () => ({
        async read() {
          if (at === gateAt) await release
          if (at >= frames.length) return { done: true, value: undefined }
          const value = encoder.encode(frames[at])
          at += 1
          return { done: false, value }
        },
        async cancel() {},
      }),
    },
  }
}

/** A deferred promise a test can resolve from outside. */
function deferred() {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

describe('tab lifecycle and turn ownership', () => {
  it("runs one mount's side effects when the shell has two copies of the tab", async () => {
    const calls = []
    const fetchStub = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(method + ' ' + path)
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations') && method === 'POST') {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: '新对话', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations')) return jsonResponse({ ok: true, conversations: [] })
      if (path.endsWith('/conversations/c-1')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: '新对话', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    const { plugin, react, renderBody, document: page } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    let added = 0
    const originalAdd = page.addEventListener
    page.addEventListener = (type, handler) => {
      added += 1
      originalAdd(type, handler)
    }
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-two-copies' }, sidebar: {}, panel: {} }
    // The shell keeps a hidden copy for the non-current session: two bodies,
    // one shared state.
    renderBody(body, { useTabInfo: () => info })
    renderBody(body, { useTabInfo: () => info })
    react.flushEffects()
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))

    const created = calls.filter((call) => call.startsWith('POST ') && call.endsWith('/dsh-sidebar-chat/conversations'))
    assert.equal(created.length, 1, 'two mounted copies must create one conversation, not two')
    const catalogs = calls.filter((call) => call.endsWith('/dsh-sidebar-chat/models'))
    assert.equal(catalogs.length, 1, 'the catalog is read once for the tab')
    assert.equal(added, 1, 'one visibility watcher, not one per copy')
    const state = plugin._internal.stateOf('tab-two-copies')
    assert.equal(state.get().conversation.id, 'c-1')
    assert.equal(state.get().conversations.length, 1)

    // Closing every copy detaches the watcher.
    let removed = 0
    const originalRemove = page.removeEventListener
    page.removeEventListener = (type, handler) => {
      removed += 1
      originalRemove(type, handler)
    }
    react.flushCleanups()
    assert.equal(removed, 1, 'the tab watcher is removed when the last copy unmounts')
  })

  it('still loads the stored history when the model catalog is down', async () => {
    let catalogCalls = 0
    const fetchStub = async (url) => {
      const path = String(url)
      if (path.includes('/models')) {
        catalogCalls += 1
        // The first read fails (host still coming up); the one triggered by
        // returning to the page answers.
        if (catalogCalls === 1) return jsonResponse({ ok: false, error: '目录服务暂时不可用' }, false)
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations')) {
        return jsonResponse({ ok: true, conversations: [{ id: 'c-1', title: '旧的', updatedAt: 1, messageCount: 1 }] })
      }
      if (path.endsWith('/conversations/c-1')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: '旧的', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + path }, false)
    }
    const loaded = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { plugin, react, renderBody } = loaded
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-catalog-down' }, sidebar: {}, panel: {} }) })
    react.flushEffects()
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))

    const state = plugin._internal.stateOf('tab-catalog-down')
    assert.equal(state.get().status, 'ready', 'history is independent of the catalog')
    assert.equal(state.get().conversation.id, 'c-1')
    assert.match(state.get().catalogError, /目录服务暂时不可用/)

    // Coming back to the page re-asks; the answer that exists now is kept.
    loaded.document.dispatchEvent({ type: 'visibilitychange' })
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(state.get().catalogSearch, true, 'the 联网 chip is usable again without a reload')
    assert.equal(state.get().catalogError, '')
    assert.equal(catalogCalls, 2, 'one re-read per return, not a loop')
  })

  it('keeps the conversation the reader switched to when an old turn lands late', async () => {
    const gate = deferred()
    const calls = []
    let chatSignal = null
    const conversations = [
      { id: 'c-1', title: '一', updatedAt: 2, messageCount: 0 },
      { id: 'c-2', title: '二', updatedAt: 1, messageCount: 0 },
    ]
    const fetchStub = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(method + ' ' + path)
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations')) return jsonResponse({ ok: true, conversations })
      if (path.endsWith('/conversations/c-1') || path.endsWith('/conversations/c-2')) {
        const id = path.endsWith('/c-1') ? 'c-1' : 'c-2'
        return jsonResponse({ ok: true, conversation: { id, title: id, provider: 'p', model: 'm', search: true, messages: [] } })
      }
      if (path.endsWith('/dsh-sidebar-chat/chat')) {
        chatSignal = init?.signal
        return gatedChatResponse(
          [
            { type: 'start', runId: 'r-1' },
            { type: 'delta', text: '迟到的回答' },
            { type: 'done' },
          ],
          gate.promise,
        )
      }
      if (path.endsWith('/dsh-sidebar-chat/stop')) return jsonResponse({ ok: true })
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-switch' }, sidebar: {}, panel: {} }
    renderBody(body, { useTabInfo: () => info })
    react.flushEffects()
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    const state = plugin._internal.stateOf('tab-switch')
    assert.equal(state.get().conversation.id, 'c-1')

    // Send, let the stream deliver `start`, then leave for the other conversation.
    state.set({ draft: '问题' })
    const tree = renderBody(body, { useTabInfo: () => info })
    const send = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    const turn = send.props.onClick()
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(state.get().streaming, true)

    state.set({ menu: 'conversations' })
    const menuTree = renderBody(body, { useTabInfo: () => info })
    const target = elementsOf(menuTree, 'button').find(
      (node) => node.props['data-dsh-sc'] === 'conversation-row' && node.props['data-conversation-id'] === 'c-2',
    )
    assert.ok(target !== undefined, 'the conversation menu offers the other conversation')
    await target.props.onClick()
    assert.equal(state.get().conversation.id, 'c-2')
    assert.equal(chatSignal?.aborted, true, 'the abandoned turn aborts its own reader, not just the host run')

    gate.resolve()
    await turn
    assert.equal(state.get().conversation.id, 'c-2', 'the abandoned turn must not drag the tab back')
    assert.equal(state.get().streaming, false)
    assert.ok(
      calls.some((call) => call.startsWith('POST ') && call.endsWith('/dsh-sidebar-chat/stop')),
      'the abandoned turn was told to stop on the host',
    )
  })

  it('sends the stop to the host even when stop is pressed before the run id arrives', async () => {
    const gate = deferred()
    const calls = []
    const fetchStub = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path.endsWith('/dsh-sidebar-chat/chat')) {
        // Hold the stream before its very first frame, so the reader can press
        // stop while no run id exists yet. The host answers a stop with ABORTED.
        return gatedChatResponse(
          [
            { type: 'start', runId: 'r-early' },
            { type: 'error', code: 'ABORTED', message: '已停止生成' },
          ],
          gate.promise,
          0,
        )
      }
      if (path.endsWith('/dsh-sidebar-chat/stop')) {
        calls.push('stop ' + JSON.parse(init.body).runId)
        return jsonResponse({ ok: true })
      }
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations')) {
        return jsonResponse({ ok: true, conversations: [{ id: 'c-1', title: '一', updatedAt: 1, messageCount: 0 }] })
      }
      if (path.endsWith('/conversations/c-1')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-1', title: '一', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-early-stop' }, sidebar: {}, panel: {} }
    renderBody(body, { useTabInfo: () => info })
    react.flushEffects()
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    const state = plugin._internal.stateOf('tab-early-stop')

    state.set({ draft: '问题' })
    const tree = renderBody(body, { useTabInfo: () => info })
    const send = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    const turn = send.props.onClick()
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))

    const streamingTree = renderBody(body, { useTabInfo: () => info })
    const stop = elementsOf(streamingTree, 'button').find((node) => node.props['data-dsh-sc'] === 'stop')
    assert.ok(stop !== undefined, 'a live turn offers the stop button')
    stop.props.onClick()
    assert.equal(calls.length, 0, 'no run id is known yet, so the host has not been told')

    gate.resolve()
    await turn
    assert.deepEqual(calls, ['stop r-early'], 'the stop is sent as soon as the run id arrives')
    assert.equal(state.get().error, '', 'a stop the reader asked for is not announced as an error')
  })

  it('reads CRLF frames and a last frame without a blank line', async () => {
    const encoder = new TextEncoder()
    const frames = [
      'data: {"type":"start","runId":"r-1"}\r\n\r\n',
      'data: {"type":"delta","text":"你好"}\r\n\r\n',
      'data: {"type":"done"}',
    ]
    let at = 0
    const fetchStub = async () => ({
      ok: true,
      status: 200,
      text: async () => '',
      body: {
        getReader: () => ({
          async read() {
            if (at >= frames.length) return { done: true, value: undefined }
            const value = encoder.encode(frames[at])
            at += 1
            return { done: false, value }
          },
          async cancel() {},
        }),
      },
    })
    const { plugin } = await loadClient({ fetch: fetchStub })
    const events = []
    await plugin._internal.streamTurn({}, (event) => events.push(event))
    assert.deepEqual(events.map((event) => event.type), ['start', 'delta', 'done'])
    assert.equal(events[1].text, '你好')
  })

  it('streams and settles a normal turn without the ownership gate interfering', async () => {
    let stored = { id: 'c-1', title: '一', provider: 'p', model: 'm', search: true, messages: [] }
    const fetchStub = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path.includes('/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations') && method === 'GET') {
        return jsonResponse({ ok: true, conversations: [{ id: 'c-1', title: '一', updatedAt: 1, messageCount: 0 }] })
      }
      if (path.endsWith('/conversations/c-1')) return jsonResponse({ ok: true, conversation: stored })
      if (path.endsWith('/dsh-sidebar-chat/chat')) {
        // By the time the tab re-reads the transcript the host has committed
        // both rows under its own ids — the optimistic rows must give way.
        stored = {
          id: 'c-1',
          title: '一',
          provider: 'p',
          model: 'm',
          search: true,
          messages: [
            { id: 'm-user', role: 'user', text: '问题', at: 2, attachments: [] },
            { id: 'm-answer', role: 'assistant', text: '正常回答', at: 3, status: 'done', durationMs: 900 },
          ],
        }
        return gatedChatResponse(
          [
            { type: 'start', runId: 'r-normal' },
            { type: 'delta', text: '正常' },
            { type: 'delta', text: '回答' },
            { type: 'done' },
          ],
          Promise.resolve(),
          99,
        )
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    const { plugin, react, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const info = { tab: { id: 'tab-normal' }, sidebar: {}, panel: {} }
    renderBody(body, { useTabInfo: () => info })
    react.flushEffects()
    for (let tick = 0; tick < 40; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))

    const state = plugin._internal.stateOf('tab-normal')
    assert.equal(state.get().status, 'ready')
    state.set({ draft: '问题' })
    const tree = renderBody(body, { useTabInfo: () => info })
    const send = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    await send.props.onClick()

    assert.equal(state.get().streaming, false)
    assert.equal(state.get().error, '')
    assert.equal(state.get().status, 'ready')
    const messages = state.get().conversation.messages
    assert.equal(
      Array.from(messages, (message) => message.id).join(','),
      'm-user,m-answer',
      'the settled transcript replaces the optimistic rows',
    )
    assert.equal(messages[1].text, '正常回答')
    assert.equal(messages[1].status, 'done')
  })
})

describe('composer and transcript affordances', () => {
  it('offers a way back to the bottom and lets a notice be dismissed', async () => {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const state = plugin._internal.stateOf('tab-affordances')
    state.set({
      status: 'ready',
      conversation: { id: 'c-1', title: '一', provider: 'p', model: 'm', messages: [{ id: 'u1', role: 'user', text: '嗨', at: 1 }] },
      atBottom: false,
      error: '请求失败了一次',
    })
    const tree = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-affordances' }, sidebar: {}, panel: {} }) })

    const jump = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'jump-to-bottom')
    assert.ok(jump !== undefined, 'an out-of-bottom transcript offers the jump control')
    jump.props.onClick()
    assert.equal(state.get().atBottom, true)

    const dismiss = elementsOf(tree, 'button').find((node) => node.props['data-dsh-sc'] === 'dismiss-error')
    assert.ok(dismiss !== undefined, 'the error alert is dismissible')
    dismiss.props.onClick()
    assert.equal(state.get().error, '')

    const input = elementsOf(tree, 'textarea')[0]
    assert.equal(input.props['aria-label'], '给 DeepSeek 发送消息', 'the composer has an accessible name')
  })

  it('does not send while an image is still uploading', async () => {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const state = plugin._internal.stateOf('tab-uploading')
    state.set({
      status: 'ready',
      provider: 'p',
      model: 'm',
      conversation: { id: 'c-1', title: '一', provider: 'p', model: 'm', messages: [] },
      draft: '这张图是什么？',
      uploading: 1,
    })
    const uploading = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-uploading' }, sidebar: {}, panel: {} }) })
    const sendWhile = elementsOf(uploading, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    assert.equal(sendWhile.props.disabled, true, 'the send button waits for the upload')

    state.set({ uploading: 0 })
    const ready = renderBody(body, { useTabInfo: () => ({ tab: { id: 'tab-uploading' }, sidebar: {}, panel: {} }) })
    const sendReady = elementsOf(ready, 'button').find((node) => node.props['data-dsh-sc'] === 'send')
    assert.equal(Boolean(sendReady.props.disabled), false)
  })

  it('asks twice before deleting a conversation', async () => {
    const calls = []
    const fetchStub = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(method + ' ' + path)
      if (path.endsWith('/dsh-sidebar-chat/conversations') && method === 'DELETE') return jsonResponse({ ok: true })
      if (path.endsWith('/dsh-sidebar-chat/conversations') && method === 'POST') {
        return jsonResponse({ ok: true, conversation: { id: 'c-new', title: '新对话', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      if (path.endsWith('/dsh-sidebar-chat/conversations')) return jsonResponse({ ok: true, conversations: [] })
      if (path.endsWith('/dsh-sidebar-chat/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      if (path.endsWith('/conversations/c-new')) {
        return jsonResponse({ ok: true, conversation: { id: 'c-new', title: '新对话', provider: 'p', model: 'm', search: true, messages: [] } })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    const { plugin, renderBody } = await loadClient({ withPrimitives: true, fetch: fetchStub })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const state = plugin._internal.stateOf('tab-delete')
    state.set({
      status: 'ready',
      menu: 'conversations',
      conversations: [{ id: 'c-1', title: '一', updatedAt: 1, messageCount: 1 }],
      conversation: { id: 'c-1', title: '一', provider: 'p', model: 'm', messages: [{ id: 'u1', role: 'user', text: '嗨', at: 1 }] },
    })
    const props = { tab: { id: 'tab-delete' }, sidebar: {}, panel: {} }
    const rowDelete = (rendered) =>
      elementsOf(rendered, 'button').find((node) => node.props['data-dsh-sc'] === 'conversation-delete-button')
    const tree = renderBody(body, { useTabInfo: () => props })
    const first = rowDelete(tree)
    assert.ok(first !== undefined)
    first.props.onClick()
    assert.equal(calls.filter((call) => call.startsWith('DELETE')).length, 0, 'the first click only arms the row')

    const armed = renderBody(body, { useTabInfo: () => props })
    assert.ok(textsOf(armed).includes('确认'), 'the row says what the second click does')
    assert.equal(rowDelete(armed).props['aria-label'], '再点一次确认删除', 'the row explains itself to a reader too')
    await rowDelete(armed).props.onClick()
    assert.equal(calls.filter((call) => call.startsWith('DELETE')).length, 1, 'the second click deletes once')
  })
})

describe('conversation record', () => {
  /**
   * A host stub that holds a conversation list and records what was asked of it.
   * @param rows - the conversations the list endpoint answers with.
   * @returns `{ fetch, calls, state }`, where `state.rows` is the live list.
   */
  function conversationServer(rows) {
    const calls = []
    const state = { rows: rows.map((row) => ({ ...row })), deleted: new Set() }
    const fetch = async (url, init) => {
      const path = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(method + ' ' + path + (init?.body ? ' ' + init.body : ''))
      if (path.endsWith('/dsh-sidebar-chat/conversations') && method === 'GET') {
        return jsonResponse({
          ok: true,
          conversations: state.rows.filter((row) => !state.deleted.has(row.id)),
        })
      }
      const one = /\/conversations\/([^/]+)$/.exec(path)
      if (one !== null && method === 'PATCH') {
        const id = decodeURIComponent(one[1])
        const body = JSON.parse(String(init.body))
        state.rows = state.rows.map((row) => (row.id === id ? { ...row, ...body } : row))
        return jsonResponse({ ok: true, conversation: { ...state.rows.find((row) => row.id === id), messages: [] } })
      }
      if (one !== null && method === 'DELETE') {
        state.deleted.add(decodeURIComponent(one[1]))
        return jsonResponse({ ok: true })
      }
      if (path.endsWith('/dsh-sidebar-chat/models')) {
        return jsonResponse({ ok: true, search: true, default: { provider: 'p', model: 'm' }, groups: [], failures: [] })
      }
      return jsonResponse({ ok: false, error: 'unexpected ' + method + ' ' + path }, false)
    }
    return { fetch, calls, state }
  }

  /** The rows the panel drew, in order. */
  function rowsOf(tree) {
    return elementsOf(tree, 'button').filter((node) => node.props['data-dsh-sc'] === 'conversation-row')
  }

  /** One row's wrapper, so its actions can be found without guessing order. */
  function itemOf(tree, id) {
    return elementsOf(tree, 'div').find(
      (node) => node.props['data-dsh-sc'] === 'conversation-item' && node.props['data-conversation-id'] === id,
    )
  }

  /** The button with one `data-dsh-sc` inside a subtree. */
  function buttonIn(node, marker) {
    return elementsOf(node, 'button').find((entry) => entry.props['data-dsh-sc'] === marker)
  }

  /** Let the async handlers behind a click finish. */
  async function settle() {
    for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  /** Midnight today, so the fixtures do not depend on the hour the suite runs. */
  function midnight() {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    return start.getTime()
  }

  async function openPanel(server, rows, seed) {
    const { plugin, renderBody } = await loadClient({ withPrimitives: true, fetch: server.fetch })
    const { ctx } = createContext()
    plugin.apply(ctx)
    const body = componentOf(ctx, 'sidebar.right.pane.tab')
    const state = plugin._internal.stateOf('tab-record')
    state.set({
      status: 'ready',
      menu: 'conversations',
      conversations: rows,
      conversation: { id: 'c-1', title: '一', provider: 'p', model: 'm', messages: [] },
      ...seed,
    })
    const props = { tab: { id: 'tab-record' }, sidebar: {}, panel: {} }
    return { renderBody: () => renderBody(body, { useTabInfo: () => props }), state }
  }

  it('filters on the title and on the preview the one-line row keeps as a tooltip', async () => {
    const rows = [
      { id: 'c-1', title: '看图', preview: '这张图里有什么', updatedAt: Date.now(), messageCount: 3 },
      { id: 'c-2', title: '部署', preview: '怎么配置反向代理', updatedAt: Date.now(), messageCount: 2 },
    ]
    const server = conversationServer(rows)
    const { renderBody } = await openPanel(server, rows)
    const search = () => elementsOf(renderBody(), 'input').find((node) => node.props['data-dsh-sc'] === 'conversation-search')

    assert.deepEqual(rowsOf(renderBody()).map((node) => node.props['data-conversation-id']), ['c-1', 'c-2'])
    assert.ok(
      String(rowsOf(renderBody())[1].props.title).includes('怎么配置反向代理'),
      'the row still says what the conversation was about, without spending a second line on it',
    )
    assert.ok(
      !textsOf(rowsOf(renderBody())[1]).includes('怎么配置反向代理'),
      'the excerpt is not printed inline: one line per record is the whole point',
    )

    search().props.onChange({ target: { value: '部署' } })
    assert.deepEqual(rowsOf(renderBody()).map((node) => node.props['data-conversation-id']), ['c-2'])

    // A body word matches too: the preview is part of what is searched.
    search().props.onChange({ target: { value: '反向代理' } })
    assert.deepEqual(rowsOf(renderBody()).map((node) => node.props['data-conversation-id']), ['c-2'])

    search().props.onChange({ target: { value: '没有这个' } })
    assert.equal(rowsOf(renderBody()).length, 0)
    assert.ok(textsOf(renderBody()).some((text) => text.includes('没有匹配「没有这个」')))
  })

  it('groups the list by when each conversation was last touched', async () => {
    const day = 24 * 60 * 60 * 1000
    const rows = [
      { id: 'c-1', title: '今天的', updatedAt: midnight() + 1000, messageCount: 1 },
      { id: 'c-2', title: '昨天的', updatedAt: midnight() - 12 * 60 * 60 * 1000, messageCount: 1 },
      { id: 'c-3', title: '上周的', updatedAt: midnight() - 40 * day, messageCount: 1 },
    ]
    const server = conversationServer(rows)
    const { renderBody } = await openPanel(server, rows)
    const tree = renderBody()
    const headings = elementsOf(tree, 'div')
      .filter((node) => node.props.className === 'dsh-sc-pickerGroup')
      .map((node) => textsOf(node).join(''))
    assert.deepEqual(headings, ['今天', '昨天', '更早'])
    assert.deepEqual(rowsOf(tree).map((node) => node.props['data-conversation-id']), ['c-1', 'c-2', 'c-3'])
  })

  it('renames a conversation in place and sends only the title', async () => {
    const rows = [{ id: 'c-1', title: '旧名字', updatedAt: Date.now(), messageCount: 2 }]
    const server = conversationServer(rows)
    const { renderBody, state } = await openPanel(server, rows)

    buttonIn(itemOf(renderBody(), 'c-1'), 'conversation-rename-button').props.onClick()
    const field = elementsOf(renderBody(), 'input').find((node) => node.props['data-dsh-sc'] === 'conversation-rename')
    assert.equal(field.props.value, '旧名字', 'the field starts from the current title')

    field.props.onChange({ target: { value: '  新名字  ' } })
    const edited = elementsOf(renderBody(), 'input').find((node) => node.props['data-dsh-sc'] === 'conversation-rename')
    edited.props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await settle()

    const patch = server.calls.find((call) => call.startsWith('PATCH'))
    assert.ok(patch !== undefined, 'the rename reaches the host')
    assert.deepEqual(JSON.parse(patch.slice(patch.indexOf('{'))), { title: '新名字' }, 'whitespace is trimmed, nothing else is sent')
    assert.equal(state.get().conversation.title, '新名字', 'the header follows the rename')
    assert.equal(state.get().conversations[0].title, '新名字', 'the list in the panel follows it too')
  })

  it('deletes a row that is not the one on screen, and stays where it is', async () => {
    const rows = [
      { id: 'c-1', title: '开着的', updatedAt: Date.now(), messageCount: 2 },
      { id: 'c-2', title: '想删的', updatedAt: Date.now() - 1000, messageCount: 1 },
    ]
    const server = conversationServer(rows)
    const { renderBody, state } = await openPanel(server, rows)

    const target = () => buttonIn(itemOf(renderBody(), 'c-2'), 'conversation-delete-button')
    target().props.onClick()
    assert.equal(server.calls.filter((call) => call.startsWith('DELETE')).length, 0, 'one click only arms that row')
    assert.equal(
      buttonIn(itemOf(renderBody(), 'c-1'), 'conversation-delete-button').props['aria-label'],
      '删除会话',
      'arming one row does not arm the others',
    )

    await target().props.onClick()
    await settle()
    const deletes = server.calls.filter((call) => call.startsWith('DELETE'))
    assert.equal(deletes.length, 1)
    assert.ok(deletes[0].endsWith('/conversations/c-2'), 'only the clicked row is removed')
    assert.equal(state.get().conversation.id, 'c-1', 'the tab keeps showing what it was showing')
  })

  it('clears only the conversations that never got a message', async () => {
    const rows = [
      { id: 'c-1', title: '开着的', updatedAt: Date.now(), messageCount: 2 },
      { id: 'c-2', title: '新对话', updatedAt: Date.now() - 1000, messageCount: 0 },
      { id: 'c-3', title: '新对话', updatedAt: Date.now() - 2000, messageCount: 0 },
    ]
    const server = conversationServer(rows)
    const { renderBody } = await openPanel(server, rows)

    const clear = elementsOf(renderBody(), 'button').find(
      (node) => node.props['data-dsh-sc'] === 'conversation-clear-empty',
    )
    assert.ok(textsOf(renderBody()).includes('清空 2 个空会话'), 'the action says how many it would remove')

    await clear.props.onClick()
    await settle()
    const deletes = server.calls.filter((call) => call.startsWith('DELETE')).map((call) => call.split('/').pop())
    assert.deepEqual(deletes.sort(), ['c-2', 'c-3'], 'the conversation with messages survives')
  })
})
