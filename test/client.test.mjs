// Client-half behavioral tests for Model Crew (the browser bundle).
//
// Everything runs offline against ../client.js with a fake React implementation:
// no Host, no network, no React renderer. `host` (../index.js) is imported only
// to compare the mirror of PRIORITY_ORDER and to prove the two copies agree.
//
// Run: node test/client.test.mjs   (or `node test/run-all.mjs` for all suites)
//
// Sections:
//   1. registration, static regressions, i18n
//   2. pure helpers (sessions, search, priority, balances, inline slider state)
//   3. createMixWriter (optimistic single-flight queue, conflicts, awaiting, lifecycle)
//   4. createCatalogStore (TTL, single-flight, stale cache, empty retry, activate)
//   5. createBalanceStore (relay, account, TTL, failure retention, dedupe)
//   6. tiny hook runtime rendering CrewModelsOptions + EffortSelect fallback

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const failures = []
let checks = 0

function check(label, fn) {
  checks += 1
  try {
    return fn()
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

async function checkAsync(label, fn) {
  checks += 1
  try {
    return await fn()
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timed out: ${label}`)
    await flush(1)
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const clone = value => structuredClone(value)

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const HOST_SOURCE = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

/** Comments may describe behaviour the code no longer has; inspect code only. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

// ---------------------------------------------------------------------------
// Load the bundle through the same ModuleLoader seam the web shell uses.
// ---------------------------------------------------------------------------

let registration
let activeRuntime = null

const hooks = {
  createElement: (type, props, ...children) => {
    const element = {
      type,
      tagName: String(type).toUpperCase(),
      props: props === null || props === undefined ? {} : props,
      children: children.flat(Infinity),
      focusCount: 0,
      selectCount: 0,
    }
    // Minimal DOM-like focus hooks: the search-shortcut / focus-parking code calls
    // `.focus()` on refs, so the fake elements record the call and move activeElement.
    element.focus = () => {
      element.focusCount += 1
      if (typeof globalThis.document !== 'undefined' && globalThis.document !== null) {
        globalThis.document.activeElement = element
      }
    }
    element.select = () => { element.selectCount += 1 }
    // React sets object refs to the host element after mount; mirror that so
    // `searchRef.current` / `crewRef.current` are usable from handlers.
    if (element.props.ref !== null && element.props.ref !== undefined
      && typeof element.props.ref === 'object') {
      element.props.ref.current = element
    }
    return element
  },
  Fragment: 'Fragment',
  useCallback: fn => fn,
  useId: () => 'r0',
  useMemo: fn => fn(),
  useRef: value => (activeRuntime !== null ? activeRuntime.useRef(value) : { current: value }),
  useState: value => (activeRuntime !== null ? activeRuntime.useState(value) : [value, () => {}]),
  useEffect: (fn, deps) => {
    if (activeRuntime !== null) activeRuntime.useEffect(fn, deps)
  },
  useSyncExternalStore: (subscribe, getSnapshot) => (
    activeRuntime !== null ? activeRuntime.useSyncExternalStore(subscribe, getSnapshot) : getSnapshot()
  ),
}

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}

await import('../client.js')

check('bundle registers one factory with the expected id', () => {
  assert.ok(registration !== undefined, '__ModuleLoader__.load was never called')
  assert.equal(registration.id, 'dsh-model-crew')
  assert.equal(typeof registration.factory, 'function')
})

const plugin = registration.factory(specifier => {
  if (specifier === 'react') return hooks
  throw new Error(`unexpected require(${JSON.stringify(specifier)})`)
})

const internals = plugin.internals
const host = await import('../index.js')
const routing = await import('../routing.js')

// ---------------------------------------------------------------------------
// Helpers shared by the pure-function sections.
// ---------------------------------------------------------------------------

const M = (provider, model, effort = '') => ({ provider, model, effort })
const S = (sessionId, models) => ({ sessionId, models })
const snapshotOf = (sessions, revision = 1, extra = {}) => ({
  status: 'ready',
  value: { sessions },
  revision,
  writable: true,
  ...extra,
})

const addAction = (sessionId, provider, model, effort = '') => sessions => internals.withModel(
  sessions,
  sessionId,
  { provider, model, effort },
  true,
)
const removeAction = (sessionId, provider, model) => sessions => internals.withModel(
  sessions,
  sessionId,
  { provider, model, effort: '' },
  false,
)

const TEST_IDS = [
  'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon-preview',
  'gemini-3.1-pro-preview', 'gemini-3-pro',
  'grok-5', 'grok-5-mini', 'grok-4',
  'deepseek-v4-pro', 'deepseek-v4.1-pro', 'deepseek-pro',
  'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-flash',
  'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6', 'gpt-5',
  'claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'claude-fable-5.1', 'claude-opus-5',
  'kimi-k3.1-pro', 'kimi-k3', 'kimi-k2',
  'qwen-3.6-max', 'qwen-3.6', 'qwen-3',
  'glm-5.3-flashx', 'glm-5.3', 'glm-5.2',
  'o3', 'o3-mini', 'o4-mini', 'gpt-4o', 'some-unknown-model', '',
]

// ---------------------------------------------------------------------------
// 1. Registration, internals, static regressions, i18n
// ---------------------------------------------------------------------------

function makeApplyForm() {
  return {
    namespace: 'model-crew',
    subscribe: () => () => {},
    getSnapshot: () => snapshotOf([]),
    mutate: async () => true,
  }
}

function makeApplyCtx(options = {}) {
  const record = {
    bind: [],
    locale: [],
    injected: [],
    registered: [],
    formGets: [],
    effects: [],
  }
  const form = options.form !== undefined ? options.form : makeApplyForm()
  const remote = options.remote !== undefined
    ? options.remote
    : { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } }
  const locale = {
    bind(namespace) {
      record.bind.push(namespace)
      return (key, params) => (params === undefined ? key : `${key}(${JSON.stringify(params)})`)
    },
    register(namespace, dictionaries) {
      record.locale.push({ namespace, dictionaries })
      return () => {}
    },
  }
  const slots = {
    inject(owner, callback) {
      record.injected.push(owner)
      if (typeof callback === 'function') return callback()
      return undefined
    },
    register(entry, component) {
      record.registered.push({ entry, component })
      return () => {}
    },
  }
  const configForms = options.configForms !== undefined
    ? options.configForms
    : {
      get(namespace) {
        record.formGets.push(namespace)
        return form
      },
    }
  const ctx = {
    effect(fn, label) {
      record.effects.push(label)
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    get(service) {
      return options.services === undefined ? undefined : options.services[service]
    },
    locale,
    slots,
    remote,
    configForms,
  }
  return { ctx, record, form, remote, locale }
}

const applyFixture = makeApplyCtx()
check('apply registers the dictionaries, the inline slot and the family-picker compatibility slot', () => {
  plugin.apply(applyFixture.ctx)
  assert.deepEqual(applyFixture.record.bind, ['settings.modelCrew'])
  assert.equal(applyFixture.record.locale.length, 1)
  assert.equal(applyFixture.record.locale[0].namespace, 'settings.modelCrew')
  assert.deepEqual(applyFixture.record.formGets, ['model-crew'])
  assert.deepEqual(applyFixture.record.injected, ['conversation.input.model.options', 'dsh-model-family-picker.options', 'conversation.input.right', 'settings.section'])
  assert.equal(applyFixture.record.registered.length, 4)
  const expectedSlots = ['conversation.input.model.options', 'dsh-model-family-picker.options', 'conversation.input.right', 'settings.section']
  applyFixture.record.registered.forEach(({ entry, component }, index) => {
    assert.equal(entry.name, expectedSlots[index])
    assert.equal(typeof entry.inject, 'function')
    assert.equal(typeof component, 'function')
    const face = entry.inject()
    assert.equal(typeof face.t, 'function')
    if (index < 2) {
      assert.equal(entry.id, 'model-crew')
      assert.equal(entry.order, 100)
      assert.equal(typeof face.accountFace, 'function')
    } else if (index === 2) {
      assert.equal(entry.id, 'model-crew-quick-start')
      assert.equal(entry.order, 60)
      assert.equal(typeof entry.label, 'function')
      assert.equal(typeof face.getModelDirectories, 'function')
    } else {
      assert.equal(entry.id, 'model-crew-routing')
      assert.equal(entry.order, 36)
      assert.equal(typeof entry.label, 'function')
      assert.equal(typeof face.accountFace, 'function')
    }
  })
})

check('slot inject() provides t/form/remote/locale/accountFace and reuses the live form', () => {
  const { entry } = applyFixture.record.registered[0]
  const row = entry.inject()
  assert.deepEqual(Object.keys(row).sort(), ['accountFace', 'form', 'locale', 'remote', 't'])
  assert.equal(row.form, applyFixture.form)
  assert.equal(row.remote, applyFixture.remote)
  assert.equal(row.locale, applyFixture.locale)
  assert.equal(typeof row.t, 'function')
  assert.equal(typeof row.accountFace, 'function')
  assert.equal(row.accountFace(), undefined, 'no remote.account service means no account face')
  assert.equal(row.t('mixLabel'), 'mixLabel')
})

check('accountFace resolves the optional account namespace through ctx.get, not ctx.remote', () => {
  const accountService = { getBalance: async () => ({ ok: true, value: { status: 'ready', value: [] } }) }
  // A traced remote would throw on `remote.account` without the inject entry; the
  // plugin must obtain the face through the unchecked ctx.get accessor instead.
  const tracedRemote = {}
  Object.defineProperty(tracedRemote, 'account', {
    get() { throw new Error('cannot get property "remote.account" without inject') },
  })
  const fixture = makeApplyCtx({ remote: tracedRemote, services: { 'remote.account': accountService } })
  plugin.apply(fixture.ctx)
  const { entry } = fixture.record.registered[0]
  const row = entry.inject()
  assert.equal(row.accountFace(), accountService)
  assert.equal(row.remote, tracedRemote)
})

check('plugin.inject is the exact service list (no remote.account / remote.session)', () => {
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote', 'remote.models', 'configForms'])
  assert.ok(!plugin.inject.includes('remote.account'), 'remote.account must stay optional')
  assert.ok(!plugin.inject.includes('remote.session'), 'remote.session must not be injected')
})

check('internals exposes the documented contract surface', () => {
  const expected = [
    'NS', 'ENTRY_ID', 'MIXED_PROVIDER', 'MIXED_MODEL', 'PRIORITY_ORDER',
    'entriesOf', 'mixOfEntries', 'mixOf', 'modelsOf', 'isChatModel', 'effortsOf',
    'effortStops', 'defaultEffortOf', 'routeKey', 'withModel', 'withSessionModels', 'isMixedRoute',
    'mixedRouteSelected', 'currentStopIndex', 'priorityOf', 'chiefOf', 'recommendedModels', 'filterGroups',
    'familyViewOf', 'filterFamilies',
    'orphanModels', 'sameSessions', 'inlineMixState', 'createMixWriter', 'createCatalogStore',
    'catalogStoreFor', 'createBalanceStore', 'balanceStoreFor', 'prettyGroupName',
    'balanceTextOf', 'accountBalanceText', 'accountLocaleOf', 'groupBalanceText',
    'InlineEffortHost', 'EffortSelect', 'QuickStartButton',
  ]
  for (const key of expected) {
    assert.ok(Object.prototype.hasOwnProperty.call(internals, key), `missing internals.${key}`)
    assert.notEqual(internals[key], undefined, `internals.${key} is undefined`)
  }
  assert.equal(internals.NS, 'settings.modelCrew')
  assert.equal(internals.ENTRY_ID, 'model-crew')
  assert.equal(internals.MIXED_PROVIDER, 'model-crew')
  assert.equal(internals.MIXED_MODEL, 'mixed')
  assert.ok(Array.isArray(internals.PRIORITY_ORDER))
  for (const name of ['entriesOf', 'mixOf', 'withModel', 'withSessionModels', 'createMixWriter', 'createCatalogStore',
    'createBalanceStore', 'inlineMixState', 'filterGroups', 'familyViewOf', 'filterFamilies',
    'orphanModels', 'priorityOf', 'chiefOf', 'recommendedModels', 'InlineEffortHost', 'EffortSelect', 'QuickStartButton']) {
    assert.equal(typeof internals[name], 'function', `internals.${name} must be a function`)
  }
})

check('apply does not mount when the config form is missing, undefined or throwing', () => {
  for (const configForms of [
    {},
    { get: () => undefined },
    { get() { throw new Error('namespace not served') } },
  ]) {
    const fixture = makeApplyCtx({ configForms })
    assert.doesNotThrow(() => plugin.apply(fixture.ctx))
    assert.equal(fixture.record.registered.length, 0, 'slot registered without a config form')
    assert.equal(fixture.record.locale.length, 1, 'copy dictionaries must still register')
    assert.deepEqual(fixture.record.effects, ['model-crew: copy dictionaries'])
  }
})

// --- static regressions ------------------------------------------------------

const CODE = stripComments(CLIENT_SOURCE)

check('static: old click/dismiss/slider/remote.session code is gone', () => {
  const forbidden = [
    ['onCrewClick', /onCrewClick/],
    ['dismiss', /dismiss/],
    ['FIXED_STOPS', /FIXED_STOPS/],
    ['mcTrack', /mcTrack/],
    ['mcThumb', /mcThumb/],
    ['standalone EffortSlider component', /(^|[^A-Za-z0-9_$])EffortSlider\b/],
    ['remote.session', /remote\.session/],
    ['native range input', /type:\s*'range'/],
    ['pointer/mouse handlers on the panel', /onMouseDown|onPointerDown|onTouchStart/],
  ]
  for (const [name, pattern] of forbidden) assert.ok(!pattern.test(CODE), `forbidden token found: ${name}`)
})

check('static: the panel never handles menu close keys or close callbacks', () => {
  assert.ok(!/Escape/.test(CODE), 'Escape handling belongs to the host')
  assert.ok(!/onClose|closeMenu|closePanel|requestClose/.test(CODE), 'no menu-close callback may exist')
  // The root only handles the "/" search shortcut and is programmatically focusable;
  // it must never install a click handler (outside clicks belong to the host).
  const rootAt = CODE.indexOf("className: 'mcCrew'")
  assert.ok(rootAt > 0, 'the root section must exist')
  const rootSlice = CODE.slice(rootAt - 40, rootAt + 280)
  assert.ok(!/onClick/.test(rootSlice), 'root section must not install a click handler')
  assert.ok(/onKeyDown: onCrewKeyDown/.test(rootSlice), 'root section installs the "/" search shortcut handler')
  assert.ok(/tabIndex: -1/.test(rootSlice), 'root is focusable for focus parking but stays out of the Tab order')
  assert.ok(!/onCrewClick|onOutsideClick|onDismiss/.test(CODE))
})

check('static: required mount point / switch / a11y / cache contracts are present', () => {
  const required = [
    ['window.__dshCodexEffortSlider', /window\.__dshCodexEffortSlider/],
    ['apiNow.mount(el, ...)', /apiNow\.mount\(el,/],
    ['mount option label', /apiNow\.mount\(el,\s*\{[\s\S]*?\blabel,/],
    ['role switch', /role:\s*'switch'/],
    ['aria-checked', /'aria-checked':/],
    ['aria-keyshortcuts', /'aria-keyshortcuts':/],
    ['aria-keyshortcuts value', /'ArrowLeft ArrowRight'/],
    ['search shortcut aria-keyshortcuts', /'aria-keyshortcuts':\s*'\/'/],
    ['aria-label', /'aria-label':/],
    ['slot order 100', /\border:\s*100\b/],
    ['catalogPartial copy key', /catalogPartial/],
    ['searchShortcut copy key', /searchShortcut/],
    ['orphanGroup copy key', /orphanGroup/],
    ['orphanHint copy key', /orphanHint/],
    ['orphanModels helper', /orphanModels/],
    ['isChatModel filter', /isChatModel/],
    ['row keydown handler', /onKeyDown:\s*onRowKeyDown/],
    ['row ArrowLeft/ArrowRight guard', /event\.key !== 'ArrowLeft' && event\.key !== 'ArrowRight'/],
    ['root "/" shortcut handler', /onKeyDown:\s*onCrewKeyDown/],
    ['search arrow handler', /onKeyDown:\s*onSearchKeyDown/],
    ['search input ref', /ref:\s*searchRef/],
    ['surrounding focus ref', /ref:\s*crewRef/],
    ['retry role menuitem', /role:\s*'menuitem'/],
    ['orphan group marker', /'data-orphan-group':\s*'1'/],
    ['orphan row marker', /'data-orphan':\s*'1'/],
    ['orphan block class', /mcOrphanBlock/],
    ['orphan row class', /mcRowOrphan/],
    ['native select fallback', /h\(EffortSelect, \{ stops, activeId, disabled, label, onChange \}\)/],
    ['inlineMixState hand-off', /inlineMixState\(current\.stops, current\.activeId/],
  ]
  for (const [name, pattern] of required) {
    assert.ok(pattern.test(CODE), `missing required client contract: ${name}`)
  }
})

check('static: only row ticks, orphan removal, retry, quick pick and clear install onClick in the model menu; no search/group/root click', () => {
  // The routing settings page contributes its own onClick handlers; strip that
  // component before counting the model-menu panel's click sites.
  const panelOnly = CODE.replace(/function RoutingSettingsPage[\s\S]*?function mixedRouteSelected/, '')
  const quickStartAt = panelOnly.indexOf('function QuickStartButton')
  const panelSlice = quickStartAt >= 0 ? panelOnly.slice(0, quickStartAt) : panelOnly
  const clickSites = [...panelSlice.matchAll(/onClick:/g)].length
  assert.equal(clickSites, 5, `expected 5 onClick sites in the model menu (row toggle + orphan removal + catalog retry + quick pick + clear all), found ${clickSites}`)
  assert.ok(!/h\('div',\s*\{\s*className:\s*'mcGroup'[^}]*onClick/.test(panelSlice))
  assert.ok(!/h\('input',\s*\{[\s\S]*?onClick/.test(panelSlice))
})

check('static: routing settings rows support drag reordering and keep the arrow buttons', () => {
  assert.ok(/onDragStart:\s*event\s*=>\s*beginDrag/.test(CODE), 'provider rows lack an onDragStart handler')
  assert.ok(/onDragOver:\s*event\s*=>\s*overRow/.test(CODE), 'provider rows lack an onDragOver handler')
  assert.ok(/onDrop:\s*event\s*=>\s*dropOn/.test(CODE), 'provider rows lack an onDrop handler')
  assert.ok(/onDragEnd:\s*\(\)\s*=>\s*setDrag\(null\)/.test(CODE), 'provider rows do not clear drag state')
  assert.ok(/draggable:\s*!lock\s*&&\s*!saving/.test(CODE), 'provider rows are not draggable')
  assert.ok(/className:\s*'mrGrip'/.test(CODE), 'provider rows lack a drag grip')
  assert.ok(/t\('routingDragHint'\)/.test(CODE), 'the drag hint copy is not rendered')
  assert.ok(/onClick:\s*\(\)\s*=>\s*move\(row, group\.provider, -1\)/.test(CODE), 'the up arrow button is missing')
  assert.ok(/onClick:\s*\(\)\s*=>\s*move\(row, group\.provider, 1\)/.test(CODE), 'the down arrow button is missing')
})

// --- i18n --------------------------------------------------------------------

const DICTIONARIES = applyFixture.record.locale[0].dictionaries
const en = DICTIONARIES.en
const zh = DICTIONARIES.zh

const placeholderNames = text => [...String(text).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(match => match[1]).sort()

check('i18n: en and zh carry the same key set with no empty copy', () => {
  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.ok(enKeys.length >= 32, `expected at least 32 copy keys (29 + searchShortcut/orphanGroup/orphanHint), found ${enKeys.length}`)
  for (const key of ['searchShortcut', 'orphanGroup', 'orphanHint']) {
    assert.ok(enKeys.includes(key), `missing second-round copy key: ${key}`)
  }
  for (const key of enKeys) {
    assert.equal(typeof en[key], 'string', `en.${key} is not a string`)
    assert.equal(typeof zh[key], 'string', `zh.${key} is not a string`)
    assert.ok(en[key].trim() !== '', `en.${key} is empty`)
    assert.ok(zh[key].trim() !== '', `zh.${key} is empty`)
  }
})

check('i18n: required Chinese labels are exact', () => {
  assert.equal(zh.mixLabel, '混合模型')
  // The user asked the selected row itself to read 混合模型; the route name and the
  // panel title now share the label instead of the old 自定义 / Custom.
  assert.equal(zh.mixRouteName, '混合模型')
  assert.equal(zh.chiefBadge, '主回答')
  assert.equal(zh.searchShortcut, '按 / 开始找')
  assert.equal(zh.orphanGroup, '找不到的模型')
  assert.ok(zh.orphanHint.includes('不在列表') && zh.orphanHint.includes('移出'), 'zh.orphanHint must explain missing models and how to remove them')
  assert.equal(en.mixLabel, 'Model crew')
  assert.equal(en.mixRouteName, 'Model crew')
  assert.equal(en.chiefBadge, 'Main')
  assert.equal(en.searchShortcut, 'Press / to find')
  assert.equal(en.orphanGroup, 'Models not found')
  assert.ok(en.orphanHint.includes('hidden') && en.orphanHint.includes('remove'), 'en.orphanHint must explain hidden models and how to remove them')
  assert.equal(zh.pickForMe, '一键帮我选好')
  assert.equal(en.pickForMe, 'Pick for me')
  assert.equal(zh.clearAllConfirm, '再点一次，全部清空')
  assert.equal(en.clearAllConfirm, 'Tap again to clear all')
  assert.ok(!JSON.stringify(zh).includes('自定义'), 'the old 自定义 label must be gone from the zh dictionary')
  assert.ok(!JSON.stringify(en).includes('"Custom"'), 'the old Custom label must be gone from the en dictionary')
})

check('i18n: placeholders match between en and zh for every key', () => {
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholderNames(en[key]), placeholderNames(zh[key]), `placeholder mismatch on ${key}`)
  }
  for (const token of ['model', 'effort', 'names']) {
    assert.ok(Object.values(en).some(text => text.includes(`{${token}}`)), `{${token}} is never used in en copy`)
    assert.ok(Object.values(zh).some(text => text.includes(`{${token}}`)), `{${token}} is never used in zh copy`)
  }
})

check('i18n: every t(...) call site uses a known key with exactly its placeholders', () => {
  const callPattern = /\bt\(\s*'([A-Za-z0-9_]+)'\s*(?:,\s*\{([^{}]*)\})?\s*\)/g
  const usedKeys = new Set()
  let callCount = 0
  for (const match of CODE.matchAll(callPattern)) {
    callCount += 1
    const key = match[1]
    const rawParams = match[2]
    usedKeys.add(key)
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `t('${key}') has no dictionary entry`)
    const expected = placeholderNames(en[key])
    const provided = rawParams === undefined
      ? []
      : [...rawParams.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)].map(param => param[1]).sort()
    assert.deepEqual(provided, expected, `t('${key}') params ${JSON.stringify(provided)} != placeholders ${JSON.stringify(expected)}`)
  }
  assert.ok(callCount >= 20, `only ${callCount} t(...) call sites found`)
  for (const key of Object.keys(en)) {
    if (placeholderNames(en[key]).length > 0) {
      assert.ok(usedKeys.has(key), `key with placeholders is never passed params at a call site: ${key}`)
    }
  }
  assert.ok(usedKeys.has('mixLabel'))
  assert.ok(usedKeys.has('mixRouteName'))
})

check('i18n: inlineMixState resolves labels through the same dictionary keys', () => {
  assert.ok(/labels\('mixLabel'\)/.test(CODE), 'inlineMixState must read mixLabel via the labels callback')
  assert.ok(/labels\('mixRouteName'\)/.test(CODE), 'inlineMixState must read mixRouteName via the labels callback')
})

// ---------------------------------------------------------------------------
// 2. Pure helpers
// ---------------------------------------------------------------------------

check('routeKey / isMixedRoute / mixedRouteSelected basics', () => {
  assert.equal(internals.routeKey('deepseek-account', 'deepseek-v4-pro'), 'deepseek-account/deepseek-v4-pro')
  assert.equal(internals.isMixedRoute('model-crew'), true)
  assert.equal(internals.isMixedRoute({ id: 'model-crew' }), true)
  assert.equal(internals.isMixedRoute({ id: 'deepseek-account' }), false)
  assert.equal(internals.isMixedRoute(null), false)
  assert.equal(internals.mixedRouteSelected({ next: { provider: 'model-crew', model: 'mixed' } }), true)
  assert.equal(internals.mixedRouteSelected({ next: null, lastUsed: { provider: 'model-crew', model: 'mixed' } }), true)
  assert.equal(internals.mixedRouteSelected({ next: { provider: 'deepseek-account', model: 'deepseek-flash' } }), false)
  assert.equal(internals.mixedRouteSelected({ next: undefined, lastUsed: { provider: 'deepseek-account', model: 'x' } }), false)
  assert.equal(internals.mixedRouteSelected(undefined), false)
  assert.equal(internals.mixedRouteSelected(null), false)
})

check('entriesOf accepts snapshots and raw arrays, tolerates missing/invalid input', () => {
  const raw = [S('s1', [M('p', 'm', 'high')])]
  assert.deepEqual(internals.entriesOf(snapshotOf(raw)), [S('s1', [M('p', 'm', 'high')])])
  assert.deepEqual(internals.entriesOf(raw), [S('s1', [M('p', 'm', 'high')])])
  for (const invalid of [undefined, null, 'nope', 5, true, {}, { value: null }, { value: 'x' }, { value: { sessions: 'x' } }]) {
    assert.deepEqual(internals.entriesOf(invalid), [], `entriesOf(${String(invalid)}) must be empty`)
  }
  const normalized = internals.entriesOf({
    value: {
      sessions: [
        null,
        'nope',
        { sessionId: '', models: [] },
        {
          sessionId: 's1',
          extra: true,
          models: [
            null,
            'x',
            { provider: 'p', model: 'm', effort: 'high', extra: 1 },
            { provider: 5, model: null, effort: 7 },
          ],
        },
        { sessionId: 's2', models: 'not-an-array' },
      ],
    },
  })
  assert.deepEqual(normalized, [
    { sessionId: 's1', models: [{ provider: 'p', model: 'm', effort: 'high' }, { provider: '', model: '', effort: '' }] },
    { sessionId: 's2', models: [] },
  ])
})

check('mixOfEntries/mixOf are session-scoped and skip half-filled models', () => {
  const snapshot = snapshotOf([
    S('s1', [M('p1', 'm1', 'high'), { provider: '', model: 'x' }, { provider: 'p', model: '' }, { provider: 'p', model: 'm', effort: 5 }, null]),
    S('s2', [M('p2', 'm2')]),
  ])
  assert.deepEqual(internals.mixOf(snapshot, 's1'), [M('p1', 'm1', 'high'), M('p', 'm')])
  assert.deepEqual(internals.mixOf(snapshot, 's2'), [M('p2', 'm2')])
  assert.deepEqual(internals.mixOf(snapshot, 's3'), [])
  assert.deepEqual(internals.mixOf(snapshot, ''), [])
  assert.deepEqual(internals.mixOf(snapshot, '   '), [])
  assert.deepEqual(internals.mixOf(undefined, 's1'), [])
  assert.deepEqual(internals.mixOf({ status: 'loading' }, 's1'), [])
  assert.deepEqual(internals.mixOfEntries(internals.entriesOf(snapshot), 's1'), [M('p1', 'm1', 'high'), M('p', 'm')])
  assert.deepEqual(internals.mixOfEntries(null, 's1'), [])
  assert.deepEqual(internals.mixOfEntries([S('s1', [M('p', 'm')])], '  '), [])
})

check('withModel appends, updates in place, removes, and drops emptied sessions', () => {
  const empty = []
  const first = internals.withModel(empty, 's1', M('p', 'm1'), true)
  assert.deepEqual(first, [S('s1', [M('p', 'm1')])])
  assert.equal(empty.length, 0, 'input array must not be mutated')

  const second = internals.withModel(first, 's1', M('p', 'm2', 'high'), true)
  assert.deepEqual(second, [S('s1', [M('p', 'm1'), M('p', 'm2', 'high')])])

  // Updating an existing route keeps its position and replaces only the effort.
  const updated = internals.withModel(second, 's1', M('p', 'm1', 'max'), true)
  assert.deepEqual(updated, [S('s1', [M('p', 'm1', 'max'), M('p', 'm2', 'high')])])

  const removed = internals.withModel(updated, 's1', M('p', 'm2'), false)
  assert.deepEqual(removed, [S('s1', [M('p', 'm1', 'max')])])

  const last = internals.withModel(removed, 's1', M('p', 'm1'), false)
  assert.deepEqual(last, [], 'removing the last model drops the conversation entry')
})

check('withModel keeps other sessions and their order, appends new sessions', () => {
  const base = [S('s1', [M('p', 'm1')]), S('s2', [M('q', 'n')]), S('s3', [M('r', 'o')])]
  const changed = internals.withModel(base, 's2', M('q', 'n2'), true)
  assert.deepEqual(changed, [
    S('s1', [M('p', 'm1')]),
    S('s2', [M('q', 'n'), M('q', 'n2')]),
    S('s3', [M('r', 'o')]),
  ])
  const appended = internals.withModel(base, 's4', M('t', 'u', 'low'), true)
  assert.deepEqual(appended, [
    S('s1', [M('p', 'm1')]),
    S('s2', [M('q', 'n')]),
    S('s3', [M('r', 'o')]),
    S('s4', [M('t', 'u', 'low')]),
  ])
  const cleared = internals.withModel(base, 's2', M('q', 'n'), false)
  assert.deepEqual(cleared, [S('s1', [M('p', 'm1')]), S('s3', [M('r', 'o')])])
  // Removal on an untouched session never invents an entry.
  const noop = internals.withModel(base, 's9', M('x', 'y'), false)
  assert.deepEqual(noop, [S('s1', [M('p', 'm1')]), S('s2', [M('q', 'n')]), S('s3', [M('r', 'o')])])
})

check('withModel returns the original reference for invalid session ids and entries', () => {
  const base = [S('s1', [M('p', 'm1')])]
  for (const sessionId of ['', '   ', null, undefined, 5, {}, []]) {
    assert.equal(internals.withModel(base, sessionId, M('p', 'm2'), true), base, `sessionId ${String(sessionId)}`)
  }
  for (const entry of [null, undefined, 'x', 5, {}, { provider: 'p' }, { model: 'm' }, { provider: '', model: 'm' }, { provider: 'p', model: '' }, { provider: 1, model: 2 }]) {
    assert.equal(internals.withModel(base, 's1', entry, true), base, `entry ${JSON.stringify(entry)}`)
  }
})

check('withModel normalizes unknown fields away and updates duplicate routes predictably', () => {
  const messy = [{ sessionId: 's1', extra: 1, models: [{ provider: 'p', model: 'm', effort: '', junk: 2 }] }]
  const added = internals.withModel(messy, 's1', { provider: 'q', model: 'n', extra: 9 }, true)
  assert.deepEqual(added, [S('s1', [M('p', 'm'), M('q', 'n')])])

  const duplicated = [S('s1', [M('p', 'm', 'low'), M('p', 'm', 'high')])]
  const updated = internals.withModel(duplicated, 's1', M('p', 'm', 'max'), true)
  assert.deepEqual(updated, [S('s1', [M('p', 'm', 'max'), M('p', 'm', 'high')])])
  const removed = internals.withModel(duplicated, 's1', M('p', 'm'), false)
  assert.deepEqual(removed, [], 'deselecting a route removes every duplicate')

  const nonStringEffort = internals.withModel([], 's1', { provider: 'p', model: 'm', effort: 7 }, true)
  assert.deepEqual(nonStringEffort, [S('s1', [M('p', 'm')])])
})

check('sameSessions is session-order insensitive, model-order sensitive and ignores unknown fields', () => {
  const a = [S('s1', [M('p', 'm')]), S('s2', [M('q', 'n')])]
  const b = [S('s2', [M('q', 'n', '')]), S('s1', [M('p', 'm', '')])]
  assert.equal(internals.sameSessions(a, b), true)
  assert.equal(internals.sameSessions({ value: { sessions: a } }, b), true)
  assert.equal(internals.sameSessions({ sessions: a }, b), true)
  assert.equal(internals.sameSessions(a, a), true)
  assert.equal(internals.sameSessions(null, []), true)
  assert.equal(internals.sameSessions([], null), true)

  assert.equal(internals.sameSessions(
    [S('s1', [M('p', 'm1'), M('p', 'm2')])],
    [S('s1', [M('p', 'm2'), M('p', 'm1')])],
  ), false, 'model tick order changes chief tie-breaking and must be significant')
  assert.equal(internals.sameSessions(
    [{ sessionId: 's1', extra: 1, models: [{ provider: 'p', model: 'm', effort: '', junk: true }] }],
    [S('s1', [M('p', 'm')])],
  ), true, 'unknown fields are ignored')
  assert.equal(internals.sameSessions([S('s1', [M('p', 'm1')])], [S('s1', [M('p', 'm2')])]), false)
  assert.equal(internals.sameSessions([S('s1', [M('p', 'm1')])], [S('s1', [M('p', 'm1', 'high')])]), false)
  assert.equal(internals.sameSessions([S('s1', [M('p', 'm')])], [S('s1', [M('p', 'm')]), S('s2', [])]), false)
  // Duplicate entries for one session: the first wins, matching mixOfEntries.
  assert.equal(internals.sameSessions(
    [S('s1', [M('p', 'm')]), S('s1', [M('q', 'n')])],
    [S('s1', [M('p', 'm')])],
  ), true)
})

// --- effort stops ------------------------------------------------------------

const SEVEN = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const FIVE = ['off', 'low', 'medium', 'high', 'max']
const sevenStops = SEVEN.map(id => ({ id, name: id.toUpperCase() }))
const fiveStops = FIVE.map(id => ({ id, name: id.toUpperCase() }))
const stopsGroup = {
  id: 'p',
  name: 'Provider',
  models: [
    { id: 'seven', name: 'Seven', reasoning: { efforts: sevenStops, defaultEffort: 'high' } },
    { id: 'five', name: 'Five', reasoning: { efforts: fiveStops, defaultEffort: 'low' } },
    { id: 'none', name: 'None' },
    { id: 'empty-list', name: 'Empty list', reasoning: { efforts: [], defaultEffort: 'high' } },
    { id: 'ninja', name: 'Ninja' },
    { id: 'bad-list', name: 'Bad list', reasoning: { efforts: 'high', defaultEffort: 'high' } },
    { id: 'dedupe', name: 'Dedupe', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'high', name: 'High again' }, { id: 'low' }, { id: '' }, { id: 5 }, { name: 'nameless' }, null, 'x'], defaultEffort: 'high' } },
    { id: 'bad-default', name: 'Bad default', reasoning: { efforts: fiveStops, defaultEffort: 7 } },
  ],
}

check('effortStops keeps the advertised 7-stop list verbatim (no fallback list)', () => {
  assert.deepEqual(internals.effortStops(stopsGroup, 'seven'), sevenStops)
  assert.equal(internals.effortStops(stopsGroup, 'seven').length, 7)
  assert.equal(internals.effortsOf(stopsGroup, 'seven').length, 7)
  assert.deepEqual(internals.effortStops(stopsGroup, 'five'), fiveStops)
  assert.equal(internals.effortStops(stopsGroup, 'five').length, 5)
})

check('effortStops has no generic 4-level fallback and no stops for unadvertised models', () => {
  for (const modelId of ['none', 'empty-list', 'bad-list', 'ninja', 'unknown-model']) {
    assert.deepEqual(internals.effortStops(stopsGroup, modelId), [], `${modelId} must not get a fallback stop list`)
  }
  assert.deepEqual(internals.effortStops(stopsGroup, 'ninja'), [])
  assert.equal(internals.effortStops(stopsGroup, 'none').some(stop => stop.id === 'medium'), false)
  assert.deepEqual(internals.effortStops(null, 'seven'), [])
  assert.deepEqual(internals.effortStops({ models: 'x' }, 'seven'), [])
})

check('effortStops deduplicates by id and falls back to the id as display name', () => {
  assert.deepEqual(internals.effortStops(stopsGroup, 'dedupe'), [
    { id: 'high', name: 'High' },
    { id: 'low', name: 'low' },
  ])
})

check('defaultEffortOf reads the model-level default or empty string', () => {
  assert.equal(internals.defaultEffortOf(stopsGroup, 'seven'), 'high')
  assert.equal(internals.defaultEffortOf(stopsGroup, 'five'), 'low')
  assert.equal(internals.defaultEffortOf(stopsGroup, 'none'), '')
  assert.equal(internals.defaultEffortOf(stopsGroup, 'bad-default'), '')
  assert.equal(internals.defaultEffortOf(stopsGroup, 'unknown'), '')
  assert.equal(internals.defaultEffortOf(null, 'seven'), '')
})

check('currentStopIndex prefers stored effort, then the model default, then the first stop', () => {
  assert.equal(internals.currentStopIndex(sevenStops, 'xhigh', 'high'), 5)
  assert.equal(internals.currentStopIndex(sevenStops, 'low', 'high'), 2, 'stored effort wins over the default')
  assert.equal(internals.currentStopIndex(sevenStops, '', 'high'), 4)
  assert.equal(internals.currentStopIndex(sevenStops, 'ultra', 'high'), 4, 'invalid stored effort falls back to the model default')
  assert.equal(internals.currentStopIndex(sevenStops, 'ultra', 'bogus'), 0, 'invalid fallback falls back to the first stop')
  assert.equal(internals.currentStopIndex(sevenStops, 'off', 'high'), 0)
  assert.equal(internals.currentStopIndex(sevenStops, undefined, undefined), 0)
  assert.equal(internals.currentStopIndex([], 'high', 'low'), 0)
  assert.equal(internals.currentStopIndex(null, 'high', 'low'), 0)
})

// --- search ------------------------------------------------------------------

const EMBED_MODEL = { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' }
const CATALOG = [
  {
    id: 'deepseek-account',
    name: 'DeepSeek 账号',
    models: [
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-flash', name: 'DeepSeek Flash' },
      EMBED_MODEL,
    ],
  },
  { id: 'cephalon', name: 'Cephalon', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
  { id: 'google', name: 'Google', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
  { id: 'empty-provider', name: 'Empty', models: [] },
  { id: 'embed-only', name: 'Embed Only', models: [EMBED_MODEL] },
]
const idsOf = groups => groups.map(group => group.id)

check('isChatModel hides embedding/rerank/audio/moderation ids and keeps real chat models', () => {
  for (const id of ['qwen3-embedding:latest', 'text-embedding-3-small', 'Qwen3-Embedding', 'bge-rerank-v2', 'whisper-1', 'tts-1', 'omni-moderation-latest', 'transcribe-1']) {
    assert.equal(internals.isChatModel({ id }), false, `${id} must be hidden`)
  }
  for (const id of ['deepseek-v4-pro', 'deepseek-flash', 'kimi-k3.1-pro', 'gemini-4-neon', 'gpt-6.2-astra', 'claude-opus-5.5', 'qwen-3.6-max']) {
    assert.equal(internals.isChatModel({ id }), true, `${id} must stay visible`)
  }
  assert.equal(internals.isChatModel({ id: '' }), false)
  assert.equal(internals.isChatModel(null), false)
  assert.equal(internals.isChatModel('qwen3-embedding'), false)
})

check('filterGroups empty query returns chat-only non-empty groups without mutating input', () => {
  const result = internals.filterGroups(CATALOG, '')
  assert.deepEqual(idsOf(result), ['deepseek-account', 'cephalon', 'google'])
  assert.deepEqual(result[0].models.map(model => model.id), ['deepseek-v4-pro', 'deepseek-flash'])
  assert.deepEqual(result[1].models.map(model => model.id), ['kimi-k3.1-pro'])
  // The partially filtered group is a detached copy; untouched groups are kept as-is.
  assert.notEqual(result[0], CATALOG[0])
  assert.equal(result[1], CATALOG[1])
  // Original catalog is untouched.
  assert.equal(CATALOG.length, 6)
  assert.equal(CATALOG[0].models.length, 3)
  assert.equal(CATALOG[0].models[2], EMBED_MODEL)
  // Mixed pseudo-provider, empty groups and embed-only groups never appear.
  assert.ok(!idsOf(result).includes('model-crew'))
  assert.ok(!idsOf(result).includes('empty-provider'))
  assert.ok(!idsOf(result).includes('embed-only'))
  assert.deepEqual(internals.filterGroups(CATALOG, undefined), result)
  assert.deepEqual(internals.filterGroups(CATALOG, 5), result)
  assert.deepEqual(internals.filterGroups(null, 'x'), [])
  assert.deepEqual(internals.filterGroups(undefined, ''), [])
})

check('filterGroups is case-insensitive over model id/name and provider id/name/pretty title', () => {
  const ids = query => idsOf(internals.filterGroups(CATALOG, query))
  assert.deepEqual(ids('   '), ['deepseek-account', 'cephalon', 'google'])
  assert.deepEqual(ids('DEEPSEEK'), ['deepseek-account'])
  assert.deepEqual(ids('deepseek-v4-pro'), ['deepseek-account'])
  assert.deepEqual(ids('V4 PRO'), ['deepseek-account'])
  assert.deepEqual(ids('pro'), ['deepseek-account', 'cephalon'], 'a model-name fragment may match several providers')
  assert.deepEqual(ids('kimi'), ['cephalon'])
  assert.deepEqual(ids('KIMI K3'), ['cephalon'])
  assert.deepEqual(ids('Kimi K3.1 Pro'), ['cephalon'])
  assert.deepEqual(ids('端脑云'), ['cephalon'], 'readable provider title must be searchable')
  assert.deepEqual(ids('cephalon'), ['cephalon'])
  assert.deepEqual(ids('google'), ['google'])
  assert.deepEqual(ids('gemini-4'), ['google'])
  assert.deepEqual(ids('Neon'), ['google'])
  assert.deepEqual(ids('gemini 4 neon'), ['google'])
  assert.deepEqual(ids('mixed'), [])
  assert.deepEqual(ids('混合'), [])
  assert.deepEqual(ids('embedding'), [])
  assert.deepEqual(ids('qwen3-embedding'), [])
  assert.deepEqual(ids('no-such-model'), [])
})

check('filterGroups narrows models within a matched provider and never leaks non-chat models', () => {
  const matched = internals.filterGroups(CATALOG, 'deepseek')
  assert.equal(matched.length, 1)
  assert.deepEqual(matched[0].models.map(model => model.id), ['deepseek-v4-pro', 'deepseek-flash'])
  const proOnly = internals.filterGroups(CATALOG, 'deepseek-v4-pro')
  assert.equal(proOnly.length, 1)
  assert.deepEqual(proOnly[0].models.map(model => model.id), ['deepseek-v4-pro'])
  // A generic model-name fragment ('pro') narrows each provider to its matching model(s).
  const proGroups = internals.filterGroups(CATALOG, 'pro')
  assert.deepEqual(proGroups.map(group => group.id), ['deepseek-account', 'cephalon'])
  assert.deepEqual(proGroups[0].models.map(model => model.id), ['deepseek-v4-pro'])
  assert.deepEqual(proGroups[1].models.map(model => model.id), ['kimi-k3.1-pro'])
  for (const group of internals.filterGroups(CATALOG, '')) {
    for (const model of group.models) {
      assert.notEqual(model.id, 'qwen3-embedding:latest')
      assert.equal(internals.isChatModel(model), true)
    }
  }
  assert.deepEqual(CATALOG[0].models.map(model => model.id), ['deepseek-v4-pro', 'deepseek-flash', 'qwen3-embedding:latest'])
})

// --- synced family view (family-picker active) -------------------------------

const FAMILY_VIEW = [
  {
    family: 'DeepSeek',
    choices: [
      { group: CATALOG[0], model: CATALOG[0].models[1], display: 'DeepSeek Flash - DeepSeek 账号' },
      { group: CATALOG[0], model: CATALOG[0].models[0], display: 'DeepSeek V4 Pro - DeepSeek 账号' },
    ],
  },
  {
    family: 'Kimi',
    choices: [{ group: CATALOG[1], model: CATALOG[1].models[0], display: 'Kimi K3.1 Pro - Cephalon' }],
  },
  {
    family: 'Gemini',
    choices: [{ group: CATALOG[2], model: CATALOG[2].models[0], display: 'Gemini 4 Neon - Google' }],
  },
]

check('filterFamilies keeps family/row order and searches display, family and provider titles', () => {
  const all = internals.filterFamilies(FAMILY_VIEW, '')
  assert.deepEqual(all.map(entry => entry.family), ['DeepSeek', 'Kimi', 'Gemini'])
  assert.deepEqual(all[0].choices.map(choice => choice.display), ['DeepSeek Flash - DeepSeek 账号', 'DeepSeek V4 Pro - DeepSeek 账号'])
  assert.equal(all[0], FAMILY_VIEW[0], 'blank query returns the same entries')
  assert.deepEqual(internals.filterFamilies(FAMILY_VIEW, undefined), all)
  assert.deepEqual(internals.filterFamilies(FAMILY_VIEW, 5), all)
  assert.deepEqual(internals.filterFamilies(null, 'x'), [])

  const families = query => internals.filterFamilies(FAMILY_VIEW, query)
  assert.deepEqual(families('kimi').map(entry => entry.family), ['Kimi'])
  assert.deepEqual(families('KIMI K3').map(entry => entry.family), ['Kimi'])
  assert.deepEqual(families('deepseek').map(entry => entry.family), ['DeepSeek'])
  assert.deepEqual(families('deepseek').map(entry => entry.choices.length), [2])
  const pro = families('pro')
  assert.deepEqual(pro.map(entry => entry.family), ['DeepSeek', 'Kimi'], 'generic "pro" matches both the DeepSeek Pro and Kimi Pro rows')
  assert.deepEqual(pro[0].choices.map(choice => choice.model.id), ['deepseek-v4-pro'])
  assert.deepEqual(pro[1].choices.map(choice => choice.model.id), ['kimi-k3.1-pro'])
  assert.deepEqual(families('端脑云').map(entry => entry.family), ['Kimi'], 'pretty provider title must match')
  assert.deepEqual(families('Cephalon').map(entry => entry.family), ['Kimi'])
  assert.deepEqual(families('google').map(entry => entry.family), ['Gemini'])
  assert.deepEqual(families('gemini-4').map(entry => entry.family), ['Gemini'])
  assert.deepEqual(families('no-such-model'), [])
  assert.deepEqual(families('embedding'), [], 'non-chat rows are not in the family view')
  // Malformed entries are ignored and the input is not mutated.
  const messy = [null, { family: 'X', choices: [] }, { family: 'Y', choices: [{ group: CATALOG[1], model: CATALOG[1].models[0], display: 'Kimi K3.1 Pro - Cephalon' }] }]
  assert.deepEqual(internals.filterFamilies(messy, '').map(entry => entry.family), ['Y'])
  assert.equal(FAMILY_VIEW.length, 3)
})

check('familyViewOf consumes the family-picker ordering API and falls back safely', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis.window, '__dshModelFamilyPicker')
  const previous = globalThis.window.__dshModelFamilyPicker
  try {
    delete globalThis.window.__dshModelFamilyPicker
    assert.equal(internals.familyViewOf(CATALOG), null, 'no API -> provider view fallback')

    let received
    globalThis.window.__dshModelFamilyPicker = {
      version: 1,
      orderGroups(groups) {
        received = groups
        return [
          { family: 'Kimi', choices: [{ group: CATALOG[1], model: CATALOG[1].models[0], display: 'Kimi K3.1 Pro - Cephalon' }] },
          { family: 'DeepSeek', choices: [{ group: CATALOG[0], model: CATALOG[0].models[0], display: 'DeepSeek V4 Pro - DeepSeek 账号' }] },
        ]
      },
    }
    assert.equal(globalThis.window.__dshModelFamilyPicker.version, 1)
    const view = internals.familyViewOf(CATALOG)
    assert.equal(received, CATALOG, 'the raw catalog groups are passed to the picker API')
    assert.deepEqual(view.map(entry => entry.family), ['Kimi', 'DeepSeek'], 'API order is preserved verbatim')
    assert.deepEqual(view[0].choices.map(choice => choice.display), ['Kimi K3.1 Pro - Cephalon'])
    assert.equal(view[1].choices[0].group, CATALOG[0])
    assert.equal(view[1].choices[0].model, CATALOG[0].models[0])
    assert.deepEqual(internals.filterFamilies(view, 'kimi').map(entry => entry.family), ['Kimi'])

    // A broken or malformed API must never break the panel.
    globalThis.window.__dshModelFamilyPicker = { version: 1, orderGroups() { throw new Error('boom') } }
    assert.equal(internals.familyViewOf(CATALOG), null, 'throwing API falls back')
    globalThis.window.__dshModelFamilyPicker = { version: 1, orderGroups: () => 'nope' }
    assert.equal(internals.familyViewOf(CATALOG), null, 'non-array API result falls back')
    globalThis.window.__dshModelFamilyPicker = { version: 1, orderGroups: () => [{ family: 'X', choices: [{ group: null, model: null }] }] }
    assert.equal(internals.familyViewOf(CATALOG), null, 'empty/malformed families fall back')
    globalThis.window.__dshModelFamilyPicker = { version: 1 }
    assert.equal(internals.familyViewOf(CATALOG), null, 'missing orderGroups falls back')
  } finally {
    if (had) globalThis.window.__dshModelFamilyPicker = previous
    else delete globalThis.window.__dshModelFamilyPicker
  }
})

// --- orphan (ticked but unselectable) models --------------------------------

check('orphanModels lists ticked models with no selectable chat row, in mix order and deduped', () => {
  const groups = [
    {
      id: 'deepseek-account',
      name: 'DeepSeek 账号',
      models: [
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' }, // non-chat: filtered out of the picker
      ],
    },
    { id: 'cephalon', name: 'Cephalon', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
    { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
  ]
  const mix = [
    M('deepseek-account', 'deepseek-v4-pro', 'high'), // present
    M('deepseek-account', 'qwen3-embedding:latest'), // hidden non-chat: orphan
    M('cephalon', 'kimi-k3.1-pro'), // present
    M('deepseek-account', 'deepseek-v9'), // removed from the catalog: orphan
    M('deepseek-account', 'qwen3-embedding:latest'), // duplicate orphan
    M('unknown-provider', 'mystery-model'), // provider gone: orphan
    { provider: '', model: 'half' },
    { provider: 'p', model: '' },
    null,
    'nope',
  ]
  assert.deepEqual(internals.orphanModels(mix, groups), [
    M('deepseek-account', 'qwen3-embedding:latest'),
    M('deepseek-account', 'deepseek-v9'),
    M('unknown-provider', 'mystery-model'),
  ])
  // The mixed pseudo-route has no selectable chat row either.
  assert.deepEqual(internals.orphanModels([M('model-crew', 'mixed')], groups), [M('model-crew', 'mixed')])
  // A raw (unnormalized) group with a hidden non-chat row behaves the same.
  assert.deepEqual(
    internals.orphanModels([M('deepseek-account', 'qwen3-embedding:latest')], groups),
    [M('deepseek-account', 'qwen3-embedding:latest')],
  )
  // Empty / missing catalogs make every ticked model an orphan; no mix means no orphans.
  assert.deepEqual(internals.orphanModels([M('p', 'm')], []), [M('p', 'm')])
  assert.deepEqual(internals.orphanModels([M('p', 'm')], null), [M('p', 'm')])
  assert.deepEqual(internals.orphanModels([], groups), [])
  assert.deepEqual(internals.orphanModels(null, groups), [])
  assert.deepEqual(internals.orphanModels(undefined, null), [])
  // The effort is preserved on the orphan entry (used for nothing but a stable shape).
  assert.deepEqual(internals.orphanModels([M('p', 'gone', 'max')], groups), [M('p', 'gone', 'max')])
})

// --- provider names & balances ----------------------------------------------

check('prettyGroupName maps known providers, account suffixes and unknown names', () => {
  assert.equal(internals.prettyGroupName({ id: 'deepseek-account', name: 'DeepSeek 账号' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'deepseek-account', name: 'DeepSeek Account' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'deepseek-account', name: 'DeepSeek' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'deepseek-official', name: 'DeepSeek Official' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'deepseek', name: 'DeepSeek 账户' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'unknown-provider', name: 'DeepSeek 账号' }), 'DeepSeek')
  assert.equal(internals.prettyGroupName({ id: 'cephalon', name: 'Cephalon' }), '端脑云')
  assert.equal(internals.prettyGroupName({ id: 'cephalon-cloud', name: 'Cephalon Cloud' }), '端脑云')
  assert.equal(internals.prettyGroupName({ id: 'openai' }), 'OpenAI')
  assert.equal(internals.prettyGroupName({ id: 'acme', name: 'Acme AI' }), 'Acme AI')
  assert.equal(internals.prettyGroupName({ id: 'Acme', name: '  ' }), 'Acme')
  assert.equal(internals.prettyGroupName({ id: 'acme', name: 'Acme Account' }), 'Acme')
  assert.equal(internals.prettyGroupName({ id: 'acme' }), 'acme')
  assert.equal(internals.prettyGroupName(null), '')
  assert.equal(internals.prettyGroupName(undefined), '')
})

check('balanceTextOf renders relay balances and rejects non-ok entries', () => {
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: 9.53, currency: 'CNY' }), '¥9.53')
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: '12.5', currency: 'USD' }), '$12.50')
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: 0, currency: 'USD' }), '$0.00')
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: 1, currency: 'EUR' }), '1.00')
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: 18.75, currency: 'CNY' }), '¥18.75', 'WorkBuddy credits arrive already converted to CNY')
  assert.equal(internals.balanceTextOf({ status: 'error', amount: 9.53, currency: 'CNY' }), '')
  assert.equal(internals.balanceTextOf({ status: 'ok', amount: 'not-a-number', currency: 'CNY' }), '')
  assert.equal(internals.balanceTextOf({ status: 'ok', currency: 'CNY' }), '')
  assert.equal(internals.balanceTextOf(null), '')
  assert.equal(internals.balanceTextOf(undefined), '')
  assert.equal(internals.balanceTextOf('x'), '')
})

check('accountBalanceText reads a ready wallet and returns null otherwise', () => {
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'ready', value: [{ balance: 12.3, currency: 'CNY' }] } }), '¥12.30')
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'ready', value: [{ balance: '3.5', currency: 'USD' }] } }), '$3.50')
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'ready', value: [null, { balance: 2, currency: 'CNY' }] } }), '¥2.00')
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'loading', value: [] } }), null)
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'ready', value: [] } }), null)
  assert.equal(internals.accountBalanceText({ ok: true, value: { status: 'ready', value: [{ balance: 'x', currency: 'CNY' }] } }), null)
  assert.equal(internals.accountBalanceText({ ok: false, value: { status: 'ready', value: [{ balance: 2, currency: 'CNY' }] } }), null)
  assert.equal(internals.accountBalanceText({ ok: true, value: null }), null)
  assert.equal(internals.accountBalanceText(null), null)
  assert.equal(internals.accountBalanceText(undefined), null)
})

check('accountLocaleOf prefers the injected locale, then navigator, then zh-CN', () => {
  assert.equal(internals.accountLocaleOf({ getSnapshot: () => ({ active: 'en-US' }) }), 'en-US')
  assert.equal(internals.accountLocaleOf({ getSnapshot: () => ({ active: 'zh-CN' }) }), 'zh-CN')
  const browserFallback = typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language !== ''
    ? navigator.language
    : 'zh-CN'
  assert.equal(internals.accountLocaleOf(undefined), browserFallback)
  assert.equal(internals.accountLocaleOf({ getSnapshot: () => ({ active: '' }) }), browserFallback)
  assert.equal(internals.accountLocaleOf({ getSnapshot: () => ({ active: 5 }) }), browserFallback)
  assert.equal(internals.accountLocaleOf({ getSnapshot() { throw new Error('no locale') } }), browserFallback)
})

check('groupBalanceText only uses the account balance for deepseek-account', () => {
  const state = {
    balances: {
      'deepseek-official': { status: 'ok', amount: 3, currency: 'CNY' },
      cephalon: { status: 'ok', amount: 8.5, currency: 'CNY' },
      google: { status: 'ok', amount: 1.25, currency: 'USD' },
      broken: { status: 'error', amount: 4, currency: 'CNY' },
    },
    account: '¥12.50',
  }
  assert.equal(internals.groupBalanceText({ id: 'deepseek-account' }, state), '¥12.50')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-account' }, { balances: {}, account: '' }), '')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-account' }, { balances: { 'deepseek-account': { status: 'ok', amount: 99, currency: 'CNY' } }, account: '¥12.50' }), '¥12.50')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-official' }, state), '¥3.00', 'deepseek-official must never borrow the account balance')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-official' }, { balances: {}, account: '¥12.50' }), '')
  assert.equal(internals.groupBalanceText({ id: 'cephalon' }, state), '¥8.50')
  assert.equal(internals.groupBalanceText({ id: 'google' }, state), '$1.25')
  assert.equal(internals.groupBalanceText({ id: 'broken' }, state), '')
  assert.equal(internals.groupBalanceText({ id: 'model-crew' }, state), '')
  assert.equal(internals.groupBalanceText({ id: 'missing' }, state), '')
  assert.equal(internals.groupBalanceText(null, state), '')
  assert.equal(internals.groupBalanceText({ id: 'cephalon' }, null), '')
})

// ---------------------------------------------------------------------------
// 3. Chief priority — mirror of index.js PRIORITY_ORDER
// ---------------------------------------------------------------------------

/** Extract the regex literals of `const PRIORITY_ORDER = [...]` from a source string. */
function priorityPatterns(source) {
  const lines = source.split('\n')
  const start = lines.findIndex(line => line.includes('const PRIORITY_ORDER = ['))
  if (start < 0) throw new Error('PRIORITY_ORDER declaration not found')
  const patterns = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line.startsWith(']')) break
    const match = /^\/(.+)\/([a-z]*),?$/.exec(line)
    if (match !== null) patterns.push(`/${match[1]}/${match[2]}`)
  }
  return patterns
}

const hostPatterns = priorityPatterns(HOST_SOURCE)

check('PRIORITY_ORDER is a verbatim mirror of the host table (same regexes, same order)', () => {
  assert.ok(hostPatterns.length >= 25, `expected the host table to be populated, found ${hostPatterns.length}`)
  const clientPatterns = internals.PRIORITY_ORDER.map(regex => `/${regex.source}/${regex.flags}`)
  assert.deepEqual(clientPatterns, hostPatterns)
  assert.deepEqual(priorityPatterns(CLIENT_SOURCE), hostPatterns, 'client.js source and exported table disagree')
  assert.equal(internals.PRIORITY_ORDER.length, hostPatterns.length)
  assert.equal(host.priorityOf('__definitely_unranked__'), hostPatterns.length)
})

check('priorityOf matches the host for the full model matrix', () => {
  assert.equal(typeof host.priorityOf, 'function')
  for (const id of TEST_IDS) {
    assert.equal(internals.priorityOf(id), host.priorityOf(id), `priorityOf(${JSON.stringify(id)}) differs from host`)
  }
  // Table order sanity (not just equality): Gemini 4 Neon first, then Carbon/Hydrogen, then Gemini 3.
  const rank = id => internals.priorityOf(id)
  assert.ok(rank('gemini-4-neon') < rank('gemini-4-carbon'))
  assert.ok(rank('gemini-4-carbon') < rank('gemini-4-hydrogen'))
  assert.ok(rank('gemini-4-hydrogen') < rank('gemini-3.1-pro-preview'))
  assert.ok(rank('gemini-3.1-pro-preview') < rank('grok-5'))
  assert.ok(rank('grok-5') < rank('grok-4'))
  assert.ok(rank('grok-4') < rank('deepseek-v4-pro'))
  assert.ok(rank('deepseek-v4-pro') < rank('deepseek-flash'))
  assert.ok(rank('deepseek-flash') < rank('gpt-6.2-astra'))
  assert.ok(rank('gpt-6.2-sol') < rank('gpt-6.1-sol'))
  assert.ok(rank('gpt-6.1-sol') < rank('gpt-6-astra'))
  assert.ok(rank('gpt-6-astra') < rank('gpt-6-sol'))
  assert.ok(rank('claude-opus-5.5') < rank('claude-fable-5.1'))
  assert.ok(rank('claude-fable-5.1') < rank('claude-opus-5'))
  assert.ok(rank('claude-opus-5') < rank('claude-sonnet-5.5'))
  assert.ok(rank('claude-sonnet-5.5') < rank('claude-haiku-5.5'))
  assert.ok(rank('claude-haiku-5.5') < rank('kimi-k3.1-pro'))
  assert.ok(rank('kimi-k3.1-pro') < rank('kimi-k3'))
  assert.ok(rank('kimi-k3') < rank('kimi-k2'))
  assert.ok(rank('qwen-3.6-max') < rank('qwen-3.6'))
  assert.ok(rank('qwen-3.6') < rank('qwen-3'))
  assert.ok(rank('glm-5.3-flashx') < rank('glm-5.3'))
  assert.ok(rank('glm-5.3') < rank('glm-5.2'))
  assert.ok(rank('glm-5.2') < rank('gpt-5.6'))
  assert.ok(rank('gpt-5.6') < rank('gpt-5'))
  assert.ok(rank('gpt-5') < rank('o3'))
  assert.ok(rank('o3') < rank('o4-mini'))
  assert.ok(rank('o4-mini') < rank('gpt-4o'))
  assert.equal(rank('gpt-4o'), rank('some-unknown-model'))
  assert.equal(rank('gpt-4o'), rank(''))
})

check('chiefOf picks the best priority, keeps ties in tick order, and tolerates unranked/malformed entries', () => {
  assert.equal(internals.chiefOf([]), undefined)
  assert.equal(internals.chiefOf(undefined), undefined)
  assert.equal(internals.chiefOf(null), undefined)

  // Gemini beats everything, even when ticked last.
  assert.deepEqual(internals.chiefOf([
    { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
    { provider: 'google', model: 'gemini-4-neon' },
  ]), { provider: 'google', model: 'gemini-4-neon' })

  // Ties keep the earlier tick.
  const tieA = { provider: 'deepseek-account', model: 'deepseek-v4-pro' }
  const tieB = { provider: 'deepseek-account', model: 'deepseek-v4.1-pro' }
  assert.equal(internals.chiefOf([tieA, tieB]), tieA)
  assert.equal(internals.chiefOf([tieB, tieA]), tieB)
  assert.equal(internals.chiefOf(['deepseek-v4-pro', 'deepseek-v4.1-pro']), 'deepseek-v4-pro')

  // Unranked models rank last and keep tick order.
  assert.equal(internals.chiefOf([{ provider: 'x', model: 'zzz' }, { provider: 'x', model: 'aaa' }]).model, 'zzz')
  assert.equal(internals.chiefOf([{ provider: 'x', model: 'zzz' }, { provider: 'deepseek-account', model: 'deepseek-flash' }]).model, 'deepseek-flash')
  assert.equal(internals.chiefOf([{ provider: 'x', model: 'zzz' }, { provider: 'deepseek-account', model: 'deepseek-v4-pro' }]).model, 'deepseek-v4-pro')

  // Bare strings are accepted; the original element is returned.
  assert.equal(internals.chiefOf(['kimi-k3.1-pro', 'deepseek-v4-pro']), 'deepseek-v4-pro')
  assert.equal(internals.chiefOf(['grok-4', 'gemini-4-neon']), 'gemini-4-neon')

  // Malformed entries never win over a ranked one.
  assert.equal(internals.chiefOf([null, { provider: 'p', model: '' }, { provider: 'q', model: 'grok-5' }]).model, 'grok-5')
})

check('chiefOf agrees with host pickChief on a set of mixed rosters', () => {
  const rosters = [
    ['gemini-4-neon', 'grok-5', 'deepseek-v4-pro'],
    ['deepseek-v4-pro', 'gemini-4-carbon'],
    ['deepseek-flash', 'deepseek-v4-pro'],
    ['deepseek-v4-pro', 'deepseek-v4.1-pro'],
    ['grok-5', 'grok-4', 'deepseek-v4-pro'],
    ['kimi-k3.1-pro', 'qwen-3.6-max', 'glm-5.3-flashx'],
    ['claude-opus-5.5', 'gpt-6.2-astra', 'grok-4'],
    ['unknown-a', 'unknown-b'],
    ['unknown-a', 'deepseek-flash'],
    ['o3', 'o4-mini', 'gpt-5.6'],
    ['some-model', 'kimi-k3.1-pro'],
  ]
  for (const modelIds of rosters) {
    const entries = modelIds.map(model => ({ provider: 'deepseek-account', model, effort: '' }))
    const config = { sessions: [{ sessionId: 's1', models: entries }] }
    const hostMix = host.mixOf(config, 's1')
    const clientMix = internals.mixOfEntries([S('s1', entries)], 's1')
    const hostChief = host.pickChief(hostMix)
    const clientChief = internals.chiefOf(clientMix)
    assert.equal(clientChief.model, hostChief.model, `chief mismatch for ${modelIds.join(', ')}`)
    assert.equal(clientChief.provider, hostChief.provider)
  }
})

// ---------------------------------------------------------------------------
// 4. inlineMixState — directory snapshot for the real codex slider
// ---------------------------------------------------------------------------

check('inlineMixState builds the exact directory snapshot around the advertised stops', () => {
  const state = internals.inlineMixState(sevenStops, 'high')
  assert.equal(state.status, 'ready')
  assert.deepEqual(state.current, { provider: 'model-crew', model: 'mixed', reasoningEffort: 'high' })
  assert.equal(state.groups.length, 1)
  assert.equal(state.groups[0].id, 'model-crew')
  assert.equal(state.groups[0].name, 'Model crew')
  assert.equal(state.groups[0].models.length, 1)
  assert.equal(state.groups[0].models[0].id, 'mixed')
  // The route name now matches the panel title ("Model crew" / 混合模型), not "Custom".
  assert.equal(state.groups[0].models[0].name, 'Model crew')
  assert.deepEqual(state.groups[0].models[0].reasoning.efforts, sevenStops)
  assert.equal(state.groups[0].models[0].reasoning.defaultEffort, 'high')
  assert.deepEqual(state.failures, [])
  assert.equal(state.pending, null)
  assert.equal(state.error, null)
  assert.equal(state.retainedEffort, undefined)
})

check('inlineMixState resolves activeId from a stop id, a numeric index, or the first stop', () => {
  assert.equal(internals.inlineMixState(sevenStops, 'max').current.reasoningEffort, 'max')
  assert.equal(internals.inlineMixState(sevenStops, 'max').groups[0].models[0].reasoning.defaultEffort, 'max')
  assert.equal(internals.inlineMixState(sevenStops, 2).current.reasoningEffort, 'low')
  assert.equal(internals.inlineMixState(sevenStops, 3).current.reasoningEffort, 'medium')
  assert.equal(internals.inlineMixState(sevenStops, 0).current.reasoningEffort, 'off')
  assert.equal(internals.inlineMixState(sevenStops, 99).current.reasoningEffort, 'max', 'numeric index clamps at the end')
  assert.equal(internals.inlineMixState(sevenStops, -5).current.reasoningEffort, 'off', 'numeric index clamps at the start')
  assert.equal(internals.inlineMixState(sevenStops, 1.9).current.reasoningEffort, 'minimal', 'fractional index truncates')
  assert.equal(internals.inlineMixState(sevenStops, 'ultra').current.reasoningEffort, 'off', 'invalid effort falls back to the first stop')
  assert.equal(internals.inlineMixState(sevenStops, undefined).current.reasoningEffort, 'off')
  assert.equal(internals.inlineMixState(sevenStops, NaN).current.reasoningEffort, 'off')
  assert.equal(internals.inlineMixState([], '').current.reasoningEffort, '')
  assert.deepEqual(internals.inlineMixState([], '').groups[0].models[0].reasoning.efforts, [])
})

check('inlineMixState deduplicates stops and applies localized labels', () => {
  const stops = [{ id: 'low', name: 'Low' }, { id: 'low', name: 'Duplicate' }, { id: 'high' }, null, { id: '' }]
  const deduped = internals.inlineMixState(stops, 'low', { groupName: '混合模型', modelName: '混合模型' })
  assert.deepEqual(deduped.groups[0].models[0].reasoning.efforts, [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'high' },
  ])
  assert.equal(deduped.groups[0].name, '混合模型')
  assert.equal(deduped.groups[0].models[0].name, '混合模型')

  // Feeding the real dictionary translator proves both keys exist and read 混合模型.
  const translated = internals.inlineMixState(sevenStops, 'high', makeT(zh))
  assert.equal(translated.groups[0].name, '混合模型')
  assert.equal(translated.groups[0].models[0].name, '混合模型')
  const english = internals.inlineMixState(sevenStops, 'high', makeT(en))
  assert.equal(english.groups[0].name, 'Model crew')
  assert.equal(english.groups[0].models[0].name, 'Model crew')

  const brokenLabel = () => { throw new Error('no dictionary') }
  const fallback = internals.inlineMixState(sevenStops, 'high', brokenLabel)
  assert.equal(fallback.groups[0].name, 'Model crew')
  assert.equal(fallback.groups[0].models[0].name, 'Model crew')
  assert.equal(internals.inlineMixState(sevenStops, 'high', 'not-an-object').groups[0].name, 'Model crew')
})

// ---------------------------------------------------------------------------
// 5. createMixWriter — single-flight optimistic write queue
// ---------------------------------------------------------------------------

/**
 * Fake config form with manually settled mutations.
 * `mutate` records `{ops, revision, argCount}` and parks a deferred; tests call
 * `resolveNext` / `rejectNext` to decide the outcome and whether the snapshot
 * observes the written value (or stays stale for the `awaiting` cases).
 */
function makeWriterForm(initialSessions = [], options = {}) {
  const state = {
    sessions: clone(initialSessions),
    revision: 'revision' in options ? options.revision : 1,
    calls: [],
    pending: [],
    auto: null,
  }
  const form = {
    getSnapshot() {
      return {
        status: 'ready',
        value: { sessions: clone(state.sessions) },
        revision: state.revision,
        writable: true,
      }
    },
    mutate(ops, revision) {
      const call = {
        ops: clone(ops),
        revision,
        argCount: arguments.length,
      }
      state.calls.push(call)
      if (typeof state.auto === 'function') {
        const result = state.auto(ops, revision, state, call)
        if (result !== undefined) return result
      }
      return new Promise((resolve, reject) => {
        state.pending.push({ resolve, reject, call })
      })
    },
  }
  function resolveNext(result = true, settle = {}) {
    const entry = state.pending.shift()
    if (entry === undefined) throw new Error('no pending mutate to resolve')
    const apply = 'apply' in settle ? settle.apply : result === true
    const revision = 'revision' in settle
      ? settle.revision
      : (typeof state.revision === 'number' ? state.revision + 1 : state.revision)
    if (apply) {
      state.sessions = clone(entry.call.ops[0].value)
      state.revision = revision
    }
    entry.resolve(result)
    return entry
  }
  function rejectNext(error) {
    const entry = state.pending.shift()
    if (entry === undefined) throw new Error('no pending mutate to reject')
    entry.reject(error)
    return entry
  }
  function setSessions(next, revision) {
    state.sessions = clone(next)
    if (revision !== undefined) state.revision = revision
  }
  return { form, state, calls: state.calls, resolveNext, rejectNext, setSessions }
}

check('createMixWriter refuses forms without getSnapshot()/mutate()', () => {
  for (const bad of [undefined, null, {}, { form: {} }, { form: { getSnapshot() {} } }, { form: { mutate() {} } }]) {
    assert.throws(() => internals.createMixWriter(bad), TypeError, `createMixWriter(${JSON.stringify(bad)}) should throw`)
  }
  const writer = internals.createMixWriter({ form: makeApplyForm() })
  assert.equal(typeof writer.getState, 'function')
  assert.equal(typeof writer.getSnapshot, 'function')
  assert.equal(writer.getSnapshot(), writer.getState())
  assert.equal(typeof writer.subscribe, 'function')
  assert.equal(typeof writer.dispatch, 'function')
  assert.equal(typeof writer.sync, 'function')
  assert.equal(typeof writer.whenIdle, 'function')
  assert.equal(typeof writer.attach, 'function')
  assert.equal(typeof writer.detach, 'function')
  assert.equal(typeof writer.dispose, 'function')
})

const firstModel = M('deepseek-account', 'deepseek-flash', 'high')
const secondModel = M('deepseek-account', 'deepseek-v4-pro', 'max')
const kimiModel = M('cephalon', 'kimi-k3.1-pro', '')
const geminiModel = M('google', 'gemini-4-neon', '')

await checkAsync('writer: one dispatch is optimistic, sends ops+revision, then clears the overlay', async () => {
  const wf = makeWriterForm([])
  const writer = internals.createMixWriter({ form: wf.form })
  const seen = []
  const unsubscribe = writer.subscribe(() => seen.push(writer.getState()))

  const expected = [S('s1', [firstModel])]
  assert.equal(writer.dispatch(addAction('s1', firstModel.provider, firstModel.model, firstModel.effort)), true)

  // Immediately after dispatch: optimistic overlay + saving, one mutate parked.
  let state = writer.getState()
  assert.deepEqual(state.desired, expected)
  assert.equal(state.pending, state.desired)
  assert.deepEqual(state.sessions, expected)
  assert.equal(state.saving, true)
  assert.equal(state.error, null)
  assert.equal(wf.calls.length, 1)
  assert.equal(wf.calls[0].argCount, 2)
  assert.equal(wf.calls[0].revision, 1)
  assert.deepEqual(wf.calls[0].ops, [{ op: 'set', path: ['sessions'], value: expected }])
  assert.ok(seen.length >= 1)

  wf.resolveNext(true)
  await writer.whenIdle()

  state = writer.getState()
  assert.deepEqual(state.host, expected)
  assert.deepEqual(state.sessions, expected)
  assert.equal(state.desired, null)
  assert.equal(state.pending, null)
  assert.equal(state.saving, false)
  assert.equal(state.error, null)
  assert.equal(wf.state.revision, 2)
  // Exactly one write for one gesture.
  assert.equal(wf.calls.length, 1)
  assert.equal(typeof unsubscribe, 'function')
  unsubscribe()
})

await checkAsync('writer: rapid dispatches during a write merge into one follow-up write, nothing lost', async () => {
  const wf = makeWriterForm([])
  const writer = internals.createMixWriter({ form: wf.form })

  const a = writer.dispatch(addAction('s1', 'p', 'a'))
  const b = writer.dispatch(addAction('s1', 'p', 'b', 'high'))
  const c = writer.dispatch(addAction('s1', 'p', 'c'))
  assert.equal(a, true)
  assert.equal(b, true)
  assert.equal(c, true)

  // Still one in-flight write; the first payload only covers the first gesture.
  assert.equal(wf.calls.length, 1)
  assert.deepEqual(wf.calls[0].ops[0].value, [S('s1', [M('p', 'a')])])
  const merged = [S('s1', [M('p', 'a'), M('p', 'b', 'high'), M('p', 'c')])]
  assert.deepEqual(writer.getState().desired, merged)
  assert.equal(writer.getState().saving, true)

  wf.resolveNext(true)
  await waitFor(() => wf.calls.length === 2, 2000, 'second merged write')
  assert.equal(wf.calls.length, 2, 'only one follow-up write may be sent')
  assert.equal(wf.calls[1].revision, 2)
  assert.deepEqual(wf.calls[1].ops[0].value, merged, 'the follow-up payload must contain every queued gesture')
  assert.equal(writer.getState().saving, true)

  wf.resolveNext(true)
  await writer.whenIdle()
  assert.equal(wf.calls.length, 2)
  const state = writer.getState()
  assert.deepEqual(state.host, merged)
  assert.equal(state.desired, null)
  assert.equal(state.saving, false)
  assert.equal(state.error, null)
})

await checkAsync('writer: a conflict re-reads the snapshot, replays every queued action, and retries once', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })

  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model, kimiModel.effort)), true)
  assert.equal(wf.calls.length, 1)
  assert.equal(wf.calls[0].revision, 1)
  assert.deepEqual(wf.calls[0].ops[0].value, [S('s1', [firstModel, secondModel])])

  // Someone else edited the form: s2 appeared and s1 already gained kimi.
  const external = [
    S('s2', [geminiModel]),
    S('s1', [firstModel, kimiModel]),
  ]
  wf.setSessions(external, 2)
  wf.resolveNext(false)
  await waitFor(() => wf.calls.length === 2, 2000, 'conflict retry')

  const retry = wf.calls[1]
  assert.equal(retry.revision, 2, 'retry must use the fresh revision')
  assert.deepEqual(retry.ops[0].value, [
    S('s2', [geminiModel]),
    S('s1', [firstModel, kimiModel, secondModel]),
  ], 'retry must replay all pending actions onto the latest snapshot and keep external rows')
  assert.equal(writer.getState().saving, true)

  wf.resolveNext(true)
  await writer.whenIdle()
  const state = writer.getState()
  assert.equal(state.error, null)
  assert.equal(state.saving, false)
  assert.equal(state.desired, null)
  assert.deepEqual(state.host, [
    S('s2', [geminiModel]),
    S('s1', [firstModel, kimiModel, secondModel]),
  ])
  // External s2 and external kimi survived the conflict.
  assert.ok(state.host.some(entry => entry.sessionId === 's2' && entry.models[0].model === 'gemini-4-neon'))
  assert.ok(state.host.find(entry => entry.sessionId === 's1').models.some(model => model.model === 'kimi-k3.1-pro'))
})

await checkAsync('writer: a second rejection surfaces a conflict error and allows a later recovery', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })

  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  const external = [S('s2', [geminiModel]), S('s1', [firstModel])]
  wf.setSessions(external, 2)
  wf.resolveNext(false)
  await waitFor(() => wf.calls.length === 2, 2000, 'conflict retry')
  assert.equal(wf.calls[1].revision, 2)
  assert.deepEqual(wf.calls[1].ops[0].value, [S('s2', [geminiModel]), S('s1', [firstModel, secondModel])])
  wf.resolveNext(false)
  await writer.whenIdle()

  let state = writer.getState()
  assert.deepEqual(state.error, { kind: 'conflict' })
  assert.equal(state.desired, null)
  assert.equal(state.saving, false)
  assert.deepEqual(state.host, external, 'overlay is dropped and the UI falls back to host values')
  assert.deepEqual(state.sessions, external)

  // A later gesture starts cleanly from the host snapshot and clears the error.
  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model, kimiModel.effort)), true)
  assert.equal(wf.calls.length, 3)
  assert.equal(wf.calls[2].revision, 2)
  assert.deepEqual(wf.calls[2].ops[0].value, [S('s2', [geminiModel]), S('s1', [firstModel, kimiModel])])
  assert.equal(writer.getState().error, null)
  wf.resolveNext(true)
  await writer.whenIdle()
  state = writer.getState()
  assert.equal(state.error, null)
  assert.equal(state.desired, null)
  assert.deepEqual(state.host, [S('s2', [geminiModel]), S('s1', [firstModel, kimiModel])])
  // The failed secondModel gesture is gone; external rows remain.
  assert.ok(!state.host.find(entry => entry.sessionId === 's1').models.some(model => model.model === 'deepseek-v4-pro'))
  assert.ok(state.host.some(entry => entry.sessionId === 's2'))
})

await checkAsync('writer: a thrown mutation becomes a failed error that keeps its message', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })
  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model)), true)
  wf.rejectNext(new Error('save exploded'))
  await writer.whenIdle()
  let state = writer.getState()
  assert.deepEqual(state.error, { kind: 'failed', message: 'save exploded' })
  assert.equal(state.desired, null)
  assert.equal(state.saving, false)
  assert.deepEqual(state.host, [S('s1', [firstModel])], 'host values are shown again')
  assert.deepEqual(state.sessions, [S('s1', [firstModel])])

  // A non-Error rejection keeps the plain string message.
  const wf2 = makeWriterForm([])
  const writer2 = internals.createMixWriter({ form: wf2.form })
  assert.equal(writer2.dispatch(addAction('s1', 'p', 'a')), true)
  wf2.rejectNext('plain failure')
  await writer2.whenIdle()
  assert.deepEqual(writer2.getState().error, { kind: 'failed', message: 'plain failure' })

  // Next dispatch clears the error and writes normally.
  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model)), true)
  wf.resolveNext(true)
  await writer.whenIdle()
  state = writer.getState()
  assert.equal(state.error, null)
  assert.deepEqual(state.host, [S('s1', [firstModel, kimiModel])])
})

await checkAsync('writer: after going idle it re-reads the live snapshot and keeps external edits', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })
  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  wf.resolveNext(true)
  await writer.whenIdle()
  assert.deepEqual(writer.getState().host, [S('s1', [firstModel, secondModel])])

  // External edit while the writer is idle: another session + a new model on s1.
  const external = [
    S('s1', [firstModel, secondModel, geminiModel]),
    S('s2', [kimiModel]),
  ]
  wf.setSessions(external, 7)

  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model, 'low')), true)
  assert.equal(wf.calls.length, 2)
  assert.equal(wf.calls[1].revision, 7, 'the fresh snapshot revision must be used, not a cached one')
  const expected = [
    S('s1', [firstModel, secondModel, geminiModel, M('cephalon', 'kimi-k3.1-pro', 'low')]),
    S('s2', [kimiModel]),
  ]
  assert.deepEqual(wf.calls[1].ops[0].value, expected, 'external s2 and the external gemini must be preserved')
  wf.resolveNext(true)
  await writer.whenIdle()
  assert.deepEqual(writer.getState().host, expected)
  assert.equal(writer.getState().desired, null)
})

await checkAsync('writer: awaiting keeps the accepted overlay until the snapshot catches up; sync() then clears it', async () => {
  const wf = makeWriterForm([])
  const writer = internals.createMixWriter({ form: wf.form })
  assert.equal(writer.dispatch(addAction('s1', firstModel.provider, firstModel.model, firstModel.effort)), true)
  // Accepted, but the form snapshot still shows the pre-write value.
  wf.resolveNext(true, { apply: false })
  await writer.whenIdle()

  let state = writer.getState()
  const accepted = [S('s1', [firstModel])]
  assert.equal(state.saving, false)
  assert.deepEqual(state.desired, accepted)
  assert.deepEqual(state.sessions, accepted, 'the overlay must stay visible without flicker')
  assert.deepEqual(state.host, [])
  // A sync against the still-stale snapshot keeps the overlay.
  writer.sync()
  assert.deepEqual(writer.getState().desired, accepted)

  // Second gesture while the snapshot still lags: it builds on the accepted value.
  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  const accepted2 = [S('s1', [firstModel, secondModel])]
  assert.equal(wf.calls.length, 2)
  assert.equal(wf.calls[1].revision, 1, 'the stale snapshot revision is passed as-is')
  assert.deepEqual(wf.calls[1].ops[0].value, accepted2, 'the second write must build on the accepted (not stale) value')
  states: {
    const optimistic = writer.getState()
    assert.deepEqual(optimistic.desired, accepted2)
    assert.equal(optimistic.saving, true)
  }
  wf.resolveNext(true, { apply: false })
  await writer.whenIdle()
  state = writer.getState()
  assert.equal(state.saving, false)
  assert.deepEqual(state.desired, accepted2)
  assert.deepEqual(state.sessions, accepted2)

  // Snapshot finally catches up: sync() clears the overlay.
  wf.setSessions(accepted2, 2)
  writer.sync()
  state = writer.getState()
  assert.equal(state.desired, null)
  assert.deepEqual(state.host, accepted2)
  assert.deepEqual(state.sessions, accepted2)
})

await checkAsync('writer: an external value arriving while awaiting wins on sync()', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })
  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  wf.resolveNext(true, { apply: false })
  await writer.whenIdle()
  assert.deepEqual(writer.getState().desired, [S('s1', [firstModel, secondModel])])
  assert.deepEqual(writer.getState().host, [S('s1', [firstModel])])

  // Somebody else rewrote the config to a different value.
  const external = [S('s2', [geminiModel])]
  wf.setSessions(external, 5)
  writer.sync()
  const state = writer.getState()
  assert.equal(state.desired, null, 'the accepted overlay must be dropped for a newer external value')
  assert.deepEqual(state.host, external)
  assert.deepEqual(state.sessions, external)
})

await checkAsync('writer: no-op/invalid actions never write; a valid action afterwards still works', async () => {
  const wf = makeWriterForm([S('s1', [firstModel])])
  const writer = internals.createMixWriter({ form: wf.form })

  assert.equal(writer.dispatch(sessions => sessions), false, 'identity action')
  assert.equal(writer.dispatch(() => undefined), false, 'non-array result')
  assert.equal(writer.dispatch(() => { throw new Error('action boom') }), false, 'throwing action')
  assert.equal(writer.dispatch(sessions => sessions.map(entry => ({ ...entry }))), false, 'semantically identical copy')
  assert.equal(writer.dispatch(sessions => internals.withModel(sessions, 's1', M('x', 'y'), false)), false, 'removing an absent route')
  assert.equal(writer.dispatch('not-a-function'), false)
  assert.equal(writer.dispatch(sessions => internals.withModel(sessions, '  ', M('x', 'y'), true)), false, 'invalid session id')
  assert.equal(writer.dispatch(sessions => internals.withModel(sessions, 's1', { provider: 'x', model: '' }, true)), false, 'invalid entry')
  assert.equal(wf.calls.length, 0)
  assert.equal(writer.getState().saving, false)
  assert.equal(writer.getState().desired, null)

  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model)), true)
  assert.equal(wf.calls.length, 1)
  wf.resolveNext(true)
  await writer.whenIdle()
  assert.deepEqual(writer.getState().host, [S('s1', [firstModel, kimiModel])])
})

await checkAsync('writer: dispose ignores later dispatches; detach drains silently and attach revives', async () => {
  // dispose(): dispatch refused, no exception, no write.
  const wfDisposed = makeWriterForm([])
  const disposed = internals.createMixWriter({ form: wfDisposed.form })
  disposed.dispose()
  assert.equal(disposed.dispatch(addAction('s1', 'p', 'a')), false)
  assert.doesNotThrow(() => disposed.dispatch(addAction('s1', 'p', 'a')))
  assert.equal(wfDisposed.calls.length, 0)
  const lateListener = disposed.subscribe(() => {})
  assert.equal(typeof lateListener, 'function')
  assert.doesNotThrow(() => lateListener())

  // detach(): queued write still completes, but listeners are cleared/not notified.
  const wf = makeWriterForm([])
  const writer = internals.createMixWriter({ form: wf.form })
  writer.attach()
  const seen = []
  writer.subscribe(() => seen.push('notified'))
  assert.equal(writer.dispatch(addAction('s1', firstModel.provider, firstModel.model, firstModel.effort)), true)
  assert.equal(wf.calls.length, 1)
  const beforeDetach = seen.length
  const drained = writer.detach()
  assert.equal(typeof drained.then, 'function')
  wf.resolveNext(true)
  await drained
  await writer.whenIdle()
  assert.equal(seen.length, beforeDetach, 'detached writer must not notify subscribers')
  const state = writer.getState()
  assert.deepEqual(state.host, [S('s1', [firstModel])], 'the queued write must still complete after detach')
  assert.equal(state.desired, null)
  assert.equal(state.saving, false)

  // StrictMode replay: attach -> detach -> attach, then keep writing.
  const seen2 = []
  writer.attach()
  writer.subscribe(() => seen2.push('notified'))
  assert.equal(writer.dispatch(addAction('s1', secondModel.provider, secondModel.model, secondModel.effort)), true)
  assert.equal(wf.calls.length, 2)
  const drained2 = writer.detach()
  writer.attach()
  wf.resolveNext(true)
  await drained2
  await writer.whenIdle()
  assert.deepEqual(writer.getState().host, [S('s1', [firstModel, secondModel])])
  if (seen2.length === 0) {
    // The listener was cleared by detach; re-subscribing before the next write proves recovery.
    writer.subscribe(() => seen2.push('notified'))
  }
  assert.equal(writer.dispatch(addAction('s1', kimiModel.provider, kimiModel.model)), true)
  assert.equal(wf.calls.length, 3)
  wf.resolveNext(true)
  await writer.whenIdle()
  assert.ok(seen2.length > 0, 'attach() must re-enable notifications for current subscribers')
  assert.deepEqual(writer.getState().host, [S('s1', [firstModel, secondModel, kimiModel])])
})

await checkAsync('writer: a non-numeric revision makes mutate receive only the ops argument', async () => {
  for (const revision of [undefined, '7', null, NaN, {}]) {
    const wf = makeWriterForm([], { revision })
    const writer = internals.createMixWriter({ form: wf.form })
    assert.equal(writer.dispatch(addAction('s1', 'p', 'a')), true)
    assert.equal(wf.calls.length, 1)
    assert.equal(wf.calls[0].argCount, 1, `revision ${String(revision)} must not be forwarded`)
    assert.equal(wf.calls[0].revision, undefined)
    assert.deepEqual(wf.calls[0].ops[0].value, [S('s1', [M('p', 'a')])])
    wf.resolveNext(true, { revision })
    await writer.whenIdle()
    const state = writer.getState()
    assert.equal(state.error, null)
    assert.deepEqual(state.host, [S('s1', [M('p', 'a')])])
    assert.equal(state.desired, null)
  }
})

// ---------------------------------------------------------------------------
// 6. createCatalogStore
// ---------------------------------------------------------------------------

function makeClock(start = 0) {
  let at = start
  let nextId = 1
  const timers = new Map()
  return {
    now: () => at,
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      timers.set(id, { fn, due: at + ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    advance(ms) {
      at += ms
      let fired = true
      while (fired) {
        fired = false
        for (const [id, timer] of [...timers]) {
          if (timer.due <= at) {
            timers.delete(id)
            timer.fn()
            fired = true
          }
        }
      }
    },
    pending: () => timers.size,
  }
}

function makeCatalog(handler) {
  const calls = []
  const fn = () => {
    calls.push(1)
    return handler(calls.length)
  }
  fn.calls = calls
  return fn
}

const ALL_GROUPS = {
  'deepseek-account': {
    id: 'deepseek-account',
    name: 'DeepSeek 账号',
    models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }, { id: 'deepseek-flash', name: 'DeepSeek Flash' }],
  },
  cephalon: { id: 'cephalon', name: 'Cephalon', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
  google: { id: 'google', name: 'Google', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  'model-crew': { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
  empty: { id: 'empty', name: 'Empty', models: [] },
}

function rawCatalog(ids, failures = []) {
  return { ok: true, value: { groups: ids.map(id => ALL_GROUPS[id]), failures } }
}

const makeCatalogStore = (catalog, clock, extra = {}) => internals.createCatalogStore({
  catalog,
  now: clock.now,
  setTimeout: clock.setTimeout,
  clearTimeout: clock.clearTimeout,
  ...extra,
})

await checkAsync('catalog: normalizes groups/failures, loads once, and caches within the TTL', async () => {
  const clock = makeClock(1000)
  const catalog = makeCatalog(() => ({
    ok: true,
    value: {
      groups: [
        { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed' }] },
        { id: '', name: 'no id', models: [{ id: 'x' }] },
        { id: 'empty', name: 'Empty', models: [] },
        { id: 'embed-only', name: 'Embed', models: [{ id: 'qwen3-embedding:latest' }, { id: 'tts-1' }] },
        {
          id: 'deepseek-account',
          name: 'DeepSeek 账号',
          models: [
            { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
            { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' },
            { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
          ],
        },
        { id: 'noname', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
      ],
      failures: [
        { id: 'bad', name: 'Bad', message: 'nope' },
        { id: '' },
        null,
        { id: 'x' },
        { name: 'Only Name' },
        { id: '', name: '', message: 'dropped' },
      ],
    },
  }))
  const store = makeCatalogStore(catalog, clock)
  const snapshots = []
  store.subscribe(() => snapshots.push(store.getSnapshot()))
  assert.equal(store.getSnapshot().status, 'idle')
  assert.deepEqual(store.getSnapshot().groups, [])

  await store.ensure()
  const state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, false)
  assert.equal(state.error, null)
  assert.equal(state.fetchedAt, 1000)
  assert.equal(state.attemptedAt, 1000)
  assert.deepEqual(state.groups.map(group => group.id), ['deepseek-account', 'noname'])
  assert.deepEqual(state.groups[0].models.map(model => model.id), ['deepseek-v4-pro', 'kimi-k3.1-pro'])
  assert.equal(state.groups[1].name, '')
  assert.deepEqual(state.failures, [
    { id: 'bad', name: 'Bad', message: 'nope' },
    { id: 'x', name: '', message: '' },
    { id: '', name: 'Only Name', message: '' },
  ])
  assert.equal(catalog.calls.length, 1)
  // A loading snapshot was published first.
  assert.ok(snapshots.some(snapshot => snapshot.status === 'loading' && snapshot.groups.length === 0))

  // Within the TTL another ensure() is a no-op.
  await store.ensure()
  assert.equal(catalog.calls.length, 1)
  clock.advance(29999)
  await store.ensure()
  assert.equal(catalog.calls.length, 1)
})

await checkAsync('catalog: a stale refresh keeps the old groups on screen and swaps them when done', async () => {
  const clock = makeClock(0)
  let releaseRefresh
  const catalog = makeCatalog(call => {
    if (call === 1) return rawCatalog(['deepseek-account', 'cephalon'])
    return new Promise(resolve => { releaseRefresh = resolve })
  })
  const store = makeCatalogStore(catalog, clock)
  const snapshots = []
  store.subscribe(() => snapshots.push(store.getSnapshot()))
  await store.ensure()
  const oldGroups = store.getSnapshot().groups
  assert.deepEqual(oldGroups.map(group => group.id), ['deepseek-account', 'cephalon'])

  clock.advance(30001)
  const pending = store.ensure()
  // The refresh is in flight: still ready with the cached rows, marked refreshing.
  assert.equal(catalog.calls.length, 2)
  let state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, true)
  assert.equal(state.groups, oldGroups, 'cached rows must stay mounted during a refresh')
  assert.equal(state.error, null)
  assert.equal(state.fetchedAt, 0)

  releaseRefresh(rawCatalog(['google']))
  await pending
  state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.refreshing, false)
  assert.deepEqual(state.groups.map(group => group.id), ['google'])
  assert.equal(state.fetchedAt, 30001)
  // No published state while a cache existed ever flashed an empty or loading list.
  let sawCached = false
  for (const snapshot of snapshots) {
    if (snapshot.status === 'ready' && snapshot.groups.length > 0) sawCached = true
    if (sawCached) assert.ok(snapshot.status !== 'loading' && snapshot.groups.length > 0, 'refresh flashed an empty list')
  }
})

await checkAsync('catalog: concurrent ensure()/retry() calls share one in-flight read', async () => {
  const clock = makeClock(0)
  let release
  const catalog = makeCatalog(() => new Promise(resolve => { release = resolve }))
  const store = makeCatalogStore(catalog, clock)
  const first = store.ensure()
  const second = store.ensure()
  const third = store.retry()
  assert.equal(catalog.calls.length, 1, 'only one catalog read may leave')
  assert.equal(store.getSnapshot().status, 'loading')
  release(rawCatalog(['deepseek-account']))
  await Promise.all([first, second, third])
  assert.equal(catalog.calls.length, 1)
  assert.equal(store.getSnapshot().status, 'ready')
  assert.deepEqual(store.getSnapshot().groups.map(group => group.id), ['deepseek-account'])
})

await checkAsync('catalog: failures without cache surface an error and are not retried within the TTL', async () => {
  const clock = makeClock(0)
  const catalog = makeCatalog(call => {
    if (call === 1) return { ok: false, error: { message: 'catalog down' } }
    if (call === 2) return { ok: false, error: { code: 'E_CODE' } }
    if (call === 3) return { ok: false }
    if (call === 4) throw new Error('thrown down')
    return rawCatalog(['deepseek-account'])
  })
  const store = makeCatalogStore(catalog, clock)

  await store.ensure()
  let state = store.getSnapshot()
  assert.equal(state.status, 'error')
  assert.equal(state.error, 'catalog down')
  assert.deepEqual(state.groups, [])
  assert.deepEqual(state.failures, [])
  assert.equal(state.refreshing, false)
  assert.equal(state.attemptedAt, 0)
  await store.ensure()
  assert.equal(catalog.calls.length, 1, 'error must be throttled for one TTL')

  clock.advance(30001)
  await store.ensure()
  assert.equal(catalog.calls.length, 2)
  assert.equal(store.getSnapshot().status, 'error')
  assert.equal(store.getSnapshot().error, 'E_CODE')

  clock.advance(30001)
  await store.ensure()
  assert.equal(catalog.calls.length, 3)
  assert.equal(store.getSnapshot().status, 'error')
  assert.equal(store.getSnapshot().error, '')

  clock.advance(30001)
  await store.ensure()
  assert.equal(catalog.calls.length, 4)
  assert.equal(store.getSnapshot().status, 'error')
  assert.equal(store.getSnapshot().error, 'thrown down')

  clock.advance(30001)
  await store.ensure()
  assert.equal(catalog.calls.length, 5)
  state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.error, null)
  assert.deepEqual(state.groups.map(group => group.id), ['deepseek-account'])
})

await checkAsync('catalog: a failed refresh keeps cached groups and the stale error; retry() bypasses the TTL', async () => {
  const clock = makeClock(0)
  let phase = 'ok'
  const catalog = makeCatalog(() => (
    phase === 'ok' ? rawCatalog(['deepseek-account']) : { ok: false, error: { message: 'refresh down' } }
  ))
  const store = makeCatalogStore(catalog, clock)
  await store.ensure()
  const oldGroups = store.getSnapshot().groups

  clock.advance(30001)
  phase = 'fail'
  await store.ensure()
  let state = store.getSnapshot()
  assert.equal(state.status, 'ready', 'cached rows keep the state ready')
  assert.equal(state.groups, oldGroups)
  assert.equal(state.error, 'refresh down')
  assert.equal(state.refreshing, false)
  assert.equal(state.fetchedAt, 0, 'the old fetchedAt is preserved')
  assert.equal(state.attemptedAt, 30001)
  await store.ensure()
  assert.equal(catalog.calls.length, 2, 'a failed refresh must not be hammered within the TTL')

  // The explicit retry button ignores the TTL and the previous failure.
  phase = 'ok'
  await store.retry()
  assert.equal(catalog.calls.length, 3)
  state = store.getSnapshot()
  assert.equal(state.status, 'ready')
  assert.equal(state.error, null)
  assert.deepEqual(state.groups.map(group => group.id), ['deepseek-account'])
  assert.equal(state.fetchedAt, 30001)

  // retry() also bypasses the TTL right after a success.
  await store.retry()
  assert.equal(catalog.calls.length, 4)
})

await checkAsync('catalog: an empty first read retries twice after 1200 ms, then stops', async () => {
  const clock = makeClock(0)
  const catalog = makeCatalog(() => ({ ok: true, value: { groups: [], failures: [] } }))
  const store = makeCatalogStore(catalog, clock)

  await store.ensure()
  assert.equal(catalog.calls.length, 1)
  assert.equal(store.getSnapshot().status, 'ready')
  assert.deepEqual(store.getSnapshot().groups, [])
  assert.equal(clock.pending(), 1, 'an empty catalog schedules a delayed re-read')
  // ensure() inside the TTL re-uses the scheduled timer instead of adding a second one.
  await store.ensure()
  assert.equal(catalog.calls.length, 1)
  assert.equal(clock.pending(), 1)

  clock.advance(1199)
  await flush()
  assert.equal(catalog.calls.length, 1, 'no retry before 1200 ms')
  clock.advance(1)
  await flush()
  assert.equal(catalog.calls.length, 2, 'first delayed retry')
  assert.equal(clock.pending(), 1, 'second retry is scheduled')
  clock.advance(1200)
  await flush()
  assert.equal(catalog.calls.length, 3, 'second delayed retry')
  assert.equal(clock.pending(), 0, 'only two delayed retries are allowed')
  clock.advance(10000)
  await flush()
  assert.equal(catalog.calls.length, 3, 'no third retry')

  // An explicit retry resets the empty budget and schedules again.
  await store.retry()
  assert.equal(catalog.calls.length, 4)
  assert.equal(clock.pending(), 1)
  clock.advance(1200)
  await flush()
  assert.equal(catalog.calls.length, 5)
})

await checkAsync('catalog: activate() triggers a read and deactivation cancels the pending empty retry', async () => {
  const clock = makeClock(0)
  const catalog = makeCatalog(() => ({ ok: true, value: { groups: [], failures: [] } }))
  const store = makeCatalogStore(catalog, clock)

  const deactivate = store.activate()
  assert.equal(catalog.calls.length, 1, 'activate() must start the load immediately')
  await flush()
  assert.equal(clock.pending(), 1, 'empty result schedules the delayed retry while visible')
  deactivate()
  assert.equal(clock.pending(), 0, 'the last deactivation cancels the delayed retry')
  clock.advance(5000)
  await flush()
  assert.equal(catalog.calls.length, 1, 'a cancelled timer must not fire')

  // With two active panels, only the last deactivation cancels the timer.
  const d1 = store.activate()
  const d2 = store.activate()
  await flush()
  assert.equal(clock.pending(), 1)
  d1()
  assert.equal(clock.pending(), 1, 'one panel still visible keeps the timer')
  d2()
  assert.equal(clock.pending(), 0, 'last panel unmounted cancels the timer')
  d1()
  d2()
  assert.equal(clock.pending(), 0)
  clock.advance(5000)
  await flush()
  assert.equal(catalog.calls.length, 1)
})

check('catalogStoreFor shares one store per remote face', () => {
  const remoteA = { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } }
  const remoteB = { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } }
  assert.equal(internals.catalogStoreFor(remoteA), internals.catalogStoreFor(remoteA))
  assert.notEqual(internals.catalogStoreFor(remoteA), internals.catalogStoreFor(remoteB))
  assert.equal(internals.catalogStoreFor(null), internals.catalogStoreFor(undefined))
  assert.equal(typeof internals.catalogStoreFor(remoteA).ensure, 'function')
})

// ---------------------------------------------------------------------------
// 7. createBalanceStore
// ---------------------------------------------------------------------------

function makeRelayFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    const outcome = await handler(url, calls.length)
    if (outcome instanceof Error) throw outcome
    return { ok: outcome.ok !== false, json: async () => outcome.body }
  }
  fn.calls = calls
  return fn
}

const tzOffset = () => -new Date().getTimezoneOffset() * 60

await checkAsync('balance: relay skips model-crew/deepseek-account, account only serves deepseek-account, TTL dedupes', async () => {
  const clock = makeClock(1000)
  let relayMode = 'ok'
  const relayBody = {
    balances: {
      'deepseek-official': { status: 'ok', amount: 3, currency: 'CNY' },
      cephalon: { status: 'ok', amount: 8.5, currency: 'CNY' },
      google: { status: 'ok', amount: 1.25, currency: 'USD' },
    },
  }
  const fetchFn = makeRelayFetch(() => (relayMode === 'ok'
    ? { ok: true, body: relayBody }
    : { ok: false, body: {} }))
  const accountCalls = []
  let accountMode = 'ok'
  const account = {
    async getBalance(options) {
      accountCalls.push(options)
      if (accountMode === 'ok') {
        return { ok: true, value: { status: 'ready', value: [{ balance: 12.5, currency: 'CNY' }] } }
      }
      throw new Error('account down')
    },
  }
  const remote = { account }
  const store = internals.createBalanceStore({ remote, fetch: fetchFn, now: clock.now })
  const groups = [
    { id: 'model-crew' },
    { id: 'deepseek-account' },
    { id: 'deepseek-official' },
    { id: 'cephalon' },
    { id: 'google' },
    { id: 'deepseek-account' },
  ]
  await store.ensure(groups, { locale: 'zh-CN' })

  assert.equal(fetchFn.calls.length, 1)
  const url = fetchFn.calls[0].url
  assert.equal(url, `api/dsh-account-balance-rows/balances?providers=${encodeURIComponent('deepseek-official,cephalon,google')}`)
  assert.ok(url.includes('providers='))
  assert.ok(!url.includes('model-crew'))
  assert.ok(!url.includes('deepseek-account'))
  assert.deepEqual(fetchFn.calls[0].init, { headers: { accept: 'application/json' } })
  assert.equal(accountCalls.length, 1)
  assert.deepEqual(accountCalls[0], { version: '1', locale: 'zh-CN', timezoneOffsetSeconds: tzOffset() })

  let state = store.getSnapshot()
  assert.deepEqual(state.balances, relayBody.balances)
  assert.equal(state.account, '¥12.50')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-account' }, state), '¥12.50')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-official' }, state), '¥3.00')
  assert.equal(internals.groupBalanceText({ id: 'cephalon' }, state), '¥8.50')
  assert.equal(internals.groupBalanceText({ id: 'google' }, state), '$1.25')
  assert.equal(internals.groupBalanceText({ id: 'model-crew' }, state), '')

  // Within the TTL neither the relay nor the account service is called again.
  await store.ensure(groups, { locale: 'en-US' })
  assert.equal(fetchFn.calls.length, 1)
  assert.equal(accountCalls.length, 1)
  clock.advance(59999)
  await store.ensure(groups, { locale: 'zh-CN' })
  assert.equal(fetchFn.calls.length, 1)
  assert.equal(accountCalls.length, 1)

  // Past the TTL both refresh again.
  clock.advance(2)
  await store.ensure(groups, { locale: 'zh-CN' })
  assert.equal(fetchFn.calls.length, 2)
  assert.equal(accountCalls.length, 2)
  assert.deepEqual(accountCalls[1], { version: '1', locale: 'zh-CN', timezoneOffsetSeconds: tzOffset() })

  // Failures keep the previous values and suppress retries for one TTL.
  relayMode = 'fail'
  accountMode = 'fail'
  clock.advance(60001)
  await store.ensure(groups, { locale: 'zh-CN' })
  assert.equal(fetchFn.calls.length, 3)
  assert.equal(accountCalls.length, 3)
  state = store.getSnapshot()
  assert.deepEqual(state.balances, relayBody.balances, 'cached relay balances survive a failed refresh')
  assert.equal(state.account, '¥12.50', 'cached account text survives a failed refresh')
  await store.ensure(groups, { locale: 'zh-CN' })
  assert.equal(fetchFn.calls.length, 3, 'a failed relay read must not be retried within the TTL')
  assert.equal(accountCalls.length, 3, 'a failed account read must not be retried within the TTL')
})

await checkAsync('balance: traced remote.account (throws without inject) still works through accountFace', async () => {
  const clock = makeClock(0)
  const fetchFn = makeRelayFetch(() => ({ ok: true, body: { balances: { cephalon: { status: 'ok', amount: 2, currency: 'CNY' } } } }))
  const accountCalls = []
  const accountService = {
    async getBalance(options) {
      accountCalls.push(options)
      return { ok: true, value: { status: 'ready', value: [{ balance: 6.5, currency: 'CNY' }] } }
    },
  }
  const tracedRemote = {}
  Object.defineProperty(tracedRemote, 'account', {
    get() { throw new Error('cannot get property "remote.account" without inject') },
  })
  const store = internals.createBalanceStore({ remote: tracedRemote, fetch: fetchFn, now: clock.now })
  await store.ensure([{ id: 'deepseek-account' }, { id: 'cephalon' }], {
    locale: 'zh-CN',
    accountFace: () => accountService,
  })
  assert.equal(accountCalls.length, 1, 'the lazy account face must be used despite the traced remote')
  assert.deepEqual(accountCalls[0], { version: '1', locale: 'zh-CN', timezoneOffsetSeconds: tzOffset() })
  const state = store.getSnapshot()
  assert.equal(state.account, '¥6.50')
  assert.equal(internals.groupBalanceText({ id: 'deepseek-account' }, state), '¥6.50')
  assert.equal(state.balances.cephalon.amount, 2)
  // Without any account face the traced remote stays unavailable instead of throwing.
  const store2 = internals.createBalanceStore({ remote: tracedRemote, fetch: fetchFn, now: clock.now })
  await store2.ensure([{ id: 'deepseek-account' }], { locale: 'zh-CN' })
  assert.equal(store2.getSnapshot().account, '')
})

await checkAsync('balance: concurrent ensure() calls share one relay and one account request', async () => {
  const clock = makeClock(0)
  const relayDeferred = deferred()
  const accountDeferred = deferred()
  const fetchFn = makeRelayFetch(() => relayDeferred.promise)
  const accountCalls = []
  const remote = {
    account: {
      getBalance(options) {
        accountCalls.push(options)
        return accountDeferred.promise
      },
    },
  }
  const store = internals.createBalanceStore({ remote, fetch: fetchFn, now: clock.now })
  const groups = [{ id: 'deepseek-account' }, { id: 'cephalon' }]
  const first = store.ensure(groups, { locale: 'zh-CN' })
  const second = store.ensure(groups, { locale: 'zh-CN' })
  // Both reads are launched after one microtask, once each.
  await waitFor(() => fetchFn.calls.length === 1 && accountCalls.length === 1, 2000, 'relay+account launch')
  assert.equal(fetchFn.calls.length, 1)
  assert.equal(accountCalls.length, 1)
  relayDeferred.resolve({ ok: true, body: { balances: { cephalon: { status: 'ok', amount: 2, currency: 'CNY' } } } })
  accountDeferred.resolve({ ok: true, value: { status: 'ready', value: [{ balance: 4, currency: 'CNY' }] } })
  await Promise.all([first, second])
  assert.equal(fetchFn.calls.length, 1, 'queued duplicate ids must not trigger a second relay request')
  assert.equal(accountCalls.length, 1, 'only one account request may be in flight')
  const state = store.getSnapshot()
  assert.deepEqual(state.balances, { cephalon: { status: 'ok', amount: 2, currency: 'CNY' } })
  assert.equal(state.account, '¥4.00')
  await store.ensure(groups, { locale: 'zh-CN' })
  assert.equal(fetchFn.calls.length, 1)
  assert.equal(accountCalls.length, 1)
})

await checkAsync('balance: a missing or broken remote.account never breaks the relay', async () => {
  const clock = makeClock(0)
  const fetchFn = makeRelayFetch(() => ({ ok: true, body: { balances: { cephalon: { status: 'ok', amount: 5, currency: 'CNY' } } } }))
  for (const remote of [{}, { account: null }, { account: { getBalance: 'not-a-function' } }]) {
    const store = internals.createBalanceStore({ remote, fetch: fetchFn, now: clock.now })
    const callsBefore = fetchFn.calls.length
    await assert.doesNotReject(() => store.ensure([{ id: 'deepseek-account' }, { id: 'cephalon' }], { locale: 'zh-CN' }))
    assert.equal(fetchFn.calls.length, callsBefore + 1)
    assert.equal(store.getSnapshot().account, '')
    assert.deepEqual(store.getSnapshot().balances, { cephalon: { status: 'ok', amount: 5, currency: 'CNY' } })
  }

  // A throwing getBalance is caught, leaves state.account empty and is throttled.
  let calls = 0
  const throwing = {
    account: {
      getBalance() {
        calls += 1
        throw new Error('account down')
      },
    },
  }
  const fetch2 = makeRelayFetch(() => ({ ok: true, body: { balances: {} } }))
  const store = internals.createBalanceStore({ remote: throwing, fetch: fetch2, now: clock.now })
  await assert.doesNotReject(() => store.ensure([{ id: 'deepseek-account' }], { locale: 'zh-CN' }))
  await store.ensure([{ id: 'deepseek-account' }], { locale: 'zh-CN' })
  assert.equal(calls, 1, 'a failed account read is suppressed for one TTL')
  assert.equal(store.getSnapshot().account, '')
})

await checkAsync('balance: a dirty/invalid account result stores nothing and a dispose silences reads', async () => {
  const clock = makeClock(0)
  const fetchFn = makeRelayFetch(() => ({ ok: true, body: { balances: {} } }))
  const account = {
    async getBalance() {
      return { ok: true, value: { status: 'loading', value: [] } }
    },
  }
  const store = internals.createBalanceStore({ remote: { account }, fetch: fetchFn, now: clock.now })
  await store.ensure([{ id: 'deepseek-account' }], { locale: 'zh-CN' })
  assert.equal(store.getSnapshot().account, '')
  await store.ensure([{ id: 'deepseek-account' }], { locale: 'zh-CN' })
  // accountAt was recorded even for a non-ready result: no retry inside the TTL.
  assert.equal(fetchFn.calls.length, 0)

  store.dispose()
  await assert.doesNotReject(() => store.ensure([{ id: 'cephalon' }], { locale: 'zh-CN' }))
  assert.equal(fetchFn.calls.length, 0, 'a disposed store must not start reads')
})

check('balanceStoreFor shares one store per remote face', () => {
  const remoteA = { account: { getBalance: async () => null } }
  const remoteB = { account: { getBalance: async () => null } }
  assert.equal(internals.balanceStoreFor(remoteA), internals.balanceStoreFor(remoteA))
  assert.notEqual(internals.balanceStoreFor(remoteA), internals.balanceStoreFor(remoteB))
  assert.equal(internals.balanceStoreFor(null), internals.balanceStoreFor(undefined))
  assert.equal(typeof internals.balanceStoreFor(remoteA).ensure, 'function')
})

// ---------------------------------------------------------------------------
// 8. Component behaviour — tiny hook runtime, no React renderer
// ---------------------------------------------------------------------------

function createHookRuntime(Component, props) {
  let hookState = []
  let cursor = 0
  let dirty = false
  let unmounted = false
  let pendingEffects = []
  let currentTree = null

  function depsChanged(previous, next) {
    if (previous === undefined || next === undefined) return true
    if (previous.length !== next.length) return true
    for (let index = 0; index < previous.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true
    }
    return false
  }

  const runtime = {
    get tree() { return currentTree },
    get dirty() { return dirty },
    useRef(initial) {
      const index = cursor
      cursor += 1
      if (hookState[index] === undefined) hookState[index] = { kind: 'ref', ref: { current: initial } }
      return hookState[index].ref
    },
    useState(initial) {
      const index = cursor
      cursor += 1
      if (hookState[index] === undefined) {
        const hook = { kind: 'state', value: initial, setter: undefined }
        hook.setter = next => {
          if (unmounted) return
          const value = typeof next === 'function' ? next(hook.value) : next
          if (Object.is(value, hook.value)) return
          hook.value = value
          dirty = true
        }
        hookState[index] = hook
      }
      return [hookState[index].value, hookState[index].setter]
    },
    useEffect(fn, deps) {
      const index = cursor
      cursor += 1
      const previous = hookState[index]
      if (previous !== undefined && !depsChanged(previous.deps, deps)) return
      pendingEffects.push({ index, fn, deps })
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const index = cursor
      cursor += 1
      if (hookState[index] === undefined) {
        const listener = () => { dirty = true }
        const unsubscribe = typeof subscribe === 'function' ? subscribe(listener) : undefined
        hookState[index] = { kind: 'store', unsubscribe }
      }
      return getSnapshot()
    },
    render() {
      cursor = 0
      pendingEffects = []
      dirty = false
      const tree = Component(props)
      currentTree = tree
      for (const effect of pendingEffects) {
        const previous = hookState[effect.index]
        if (previous !== undefined && typeof previous.cleanup === 'function') {
          try { previous.cleanup() } catch { /* cleanup must not break the render */ }
        }
        const cleanup = effect.fn()
        const hook = previous !== undefined ? previous : { kind: 'effect' }
        hook.kind = 'effect'
        hook.deps = effect.deps
        hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        hookState[effect.index] = hook
      }
      return tree
    },
    unmount() {
      if (unmounted) return
      unmounted = true
      for (const hook of hookState) {
        if (hook === undefined) continue
        if (hook.kind === 'effect' && typeof hook.cleanup === 'function') {
          try { hook.cleanup() } catch { /* ignore */ }
          hook.cleanup = undefined
        }
        if (hook.kind === 'store' && typeof hook.unsubscribe === 'function') {
          try { hook.unsubscribe() } catch { /* ignore */ }
          hook.unsubscribe = undefined
        }
      }
    },
  }
  return runtime
}

function renderComponent(Component, props) {
  const runtime = createHookRuntime(Component, props)
  activeRuntime = runtime
  try {
    runtime.render()
  } finally {
    activeRuntime = null
  }
  return runtime
}

function rerender(runtime) {
  activeRuntime = runtime
  try {
    return runtime.render()
  } finally {
    activeRuntime = null
  }
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children === undefined ? [] : node.children) findAll(child, predicate, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (node === null || node === undefined || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children === undefined ? [] : node.children).map(textOf).join('')
}

const CrewModelsOptions = applyFixture.record.registered[0].component

function makeT(dict) {
  return (key, params) => {
    if (!Object.prototype.hasOwnProperty.call(dict, key)) return key
    return dict[key].replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => {
      if (params === null || params === undefined || !Object.prototype.hasOwnProperty.call(params, name)) return whole
      return String(params[name])
    })
  }
}

function makeUiForm(initialSessions = [], options = {}) {
  let snapshot = {
    status: 'ready',
    value: { sessions: clone(initialSessions) },
    revision: options.revision === undefined ? 1 : options.revision,
    writable: options.writable !== false,
  }
  const calls = []
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    mutate(ops, revision) {
      calls.push({ ops: clone(ops), revision, argCount: arguments.length })
      snapshot = {
        ...snapshot,
        value: { sessions: clone(ops[0].value) },
        revision: typeof snapshot.revision === 'number' ? snapshot.revision + 1 : snapshot.revision,
      }
      return Promise.resolve(true)
    },
  }
  return { form, calls, snapshot: () => snapshot }
}

const UI_GROUPS = [
  { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
  {
    id: 'deepseek-account',
    name: 'DeepSeek 账号',
    models: [
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          defaultEffort: 'high',
        },
      },
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          defaultEffort: 'high',
        },
      },
      { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' },
    ],
  },
  { id: 'cephalon', name: 'Cephalon', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
  {
    id: 'google',
    name: 'Google',
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
      },
    ],
  },
  { id: 'empty', name: 'Empty', models: [] },
]

const realFetch = globalThis.fetch
const relayRequests = []
globalThis.fetch = async (url, init) => {
  relayRequests.push({ url, init })
  return {
    ok: true,
    json: async () => ({
      balances: {
        cephalon: { status: 'ok', amount: 8.5, currency: 'CNY' },
        google: { status: 'ok', amount: 1.25, currency: 'USD' },
      },
    }),
  }
}
// The root "/" shortcut and orphan focus parking read document.activeElement; the
// fake elements' .focus() (see createElement above) moves this activeElement.
const previousDocument = globalThis.document
globalThis.document = { activeElement: null }

try {
  const remote = {
    models: { catalog: async () => ({ ok: true, value: { groups: UI_GROUPS, failures: [] } }) },
    account: {
      getBalance: async () => ({ ok: true, value: { status: 'ready', value: [{ balance: 12.5, currency: 'CNY' }] } }),
    },
  }
  const catalogStore = internals.catalogStoreFor(remote)
  await catalogStore.ensure()
  const balanceStore = internals.balanceStoreFor(remote)
  await balanceStore.ensure(catalogStore.getSnapshot().groups, { locale: 'zh-CN' })

  // A wider catalog: 10 chat models, so the search box (threshold > 8) appears.
  const SEARCH_GROUPS = [
    { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
    {
      id: 'deepseek-account',
      name: 'DeepSeek 账号',
      models: [
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          reasoning: {
            efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
            defaultEffort: 'high',
          },
        },
        { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' },
      ],
    },
    { id: 'cephalon', name: 'Cephalon', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
    { id: 'google', name: 'Google', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
    { id: 'grok', name: 'Grok', models: [{ id: 'grok-5', name: 'Grok 5' }, { id: 'grok-4', name: 'Grok 4' }] },
    { id: 'qwen', name: 'Qwen', models: [{ id: 'qwen-3.6-max', name: 'Qwen 3.6 Max' }, { id: 'qwen-3.6', name: 'Qwen 3.6' }] },
    { id: 'glm', name: 'GLM', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] },
  ]
  const searchRemote = {
    models: { catalog: async () => ({ ok: true, value: { groups: SEARCH_GROUPS, failures: [] } }) },
    account: {
      getBalance: async () => ({ ok: true, value: { status: 'ready', value: [{ balance: 12.5, currency: 'CNY' }] } }),
    },
  }
  const searchCatalogStore = internals.catalogStoreFor(searchRemote)
  await searchCatalogStore.ensure()
  const searchBalanceStore = internals.balanceStoreFor(searchRemote)
  await searchBalanceStore.ensure(searchCatalogStore.getSnapshot().groups, { locale: 'zh-CN' })

  const baseProps = (form, overrides = {}) => ({
    t: makeT(en),
    form,
    remote,
    locale: { getSnapshot: () => ({ active: 'zh-CN' }) },
    sessionId: 's1',
    useProjection: name => (name === 'modelSelection' ? { next: { provider: 'model-crew', model: 'mixed' } } : undefined),
    ...overrides,
  })

  async function mountCrew(form, overrides = {}) {
    if (globalThis.document !== undefined && globalThis.document !== null) globalThis.document.activeElement = null
    const runtime = renderComponent(CrewModelsOptions, baseProps(form, overrides))
    await flush(5)
    rerender(runtime)
    return runtime
  }

  const rowByModel = (tree, modelId) => {
    const row = findAll(tree, node => node.type === 'button' && node.props.role === 'switch' && node.props['data-model-id'] === modelId)[0]
    if (row === undefined) throw new Error(`no switch row for ${modelId}`)
    return row
  }
  const orphanRows = tree => findAll(tree, node => node.type === 'button' && node.props.role === 'switch' && node.props['data-orphan'] === '1')
  const orphanRowByModel = (tree, modelId) => {
    const row = orphanRows(tree).find(node => node.props['data-model-id'] === modelId)
    if (row === undefined) throw new Error(`no orphan row for ${modelId}`)
    return row
  }
  const orphanBlock = tree => findAll(tree, node => node.type === 'div' && node.props['data-orphan-group'] === '1')[0]
  const retryButtons = tree => findAll(tree, node => node.type === 'button'
    && node.props.role === 'menuitem' && node.props.className === 'mcBtn')
  const searchInputs = tree => findAll(tree, node => node.type === 'input' && node.props.role === 'searchbox')
  const searchInputOf = tree => {
    const input = searchInputs(tree)[0]
    if (input === undefined) throw new Error('search input was not rendered')
    return input
  }
  const effortRows = tree => findAll(tree, node => node.type === 'div' && node.props.className === 'mcEffortRow')
  const rowModels = tree => findAll(tree, node => node.type === 'button' && node.props.role === 'switch').map(node => node.props['data-model-id'])
  const makeKeyEvent = (key, extra = {}) => {
    const event = {
      key,
      preventCount: 0,
      stopCount: 0,
      preventDefault() { event.preventCount += 1 },
      stopPropagation() { event.stopCount += 1 },
      ...extra,
    }
    return event
  }
  const press = (runtime, modelId, key) => {
    const event = makeKeyEvent(key)
    rowByModel(runtime.tree, modelId).props.onKeyDown(event)
    return event
  }
  const rootKey = (runtime, key, extra = {}) => {
    const event = makeKeyEvent(key, extra)
    runtime.tree.props.onKeyDown(event)
    return event
  }
  const click = (runtime, modelId) => {
    rowByModel(runtime.tree, modelId).props.onClick({ currentTarget: null })
  }
  const clickOrphan = (runtime, modelId) => {
    orphanRowByModel(runtime.tree, modelId).props.onClick({ currentTarget: null })
  }
  const settle = async runtime => {
    await flush(5)
    rerender(runtime)
  }
  const makeCatalogRemote = handler => {
    const calls = []
    const catalogRemote = {
      models: {
        catalog: async () => {
          calls.push(1)
          return handler(calls.length)
        },
      },
    }
    return { remote: catalogRemote, calls }
  }

  await checkAsync('component: rows are switch buttons; hidden groups, non-chat models and sliders stay out', async () => {
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form)
    try {
      const tree = runtime.tree
      assert.equal(tree.props.className, 'mcCrew')
      assert.equal(typeof tree.props.onClick, 'undefined', 'the section root must not install a click handler')
      assert.equal(tree.props.tabIndex, -1, 'the root is programmatically focusable for focus parking only')
      assert.equal(typeof tree.props.onKeyDown, 'function', 'the root installs the "/" search shortcut handler')
      assert.equal(searchInputs(tree).length, 0, 'the search box stays hidden for a small catalog')
      assert.deepEqual(rowModels(tree), ['deepseek-v4-pro', 'deepseek-flash', 'kimi-k3.1-pro', 'gemini-4-neon'])
      assert.equal(effortRows(tree).length, 0, 'no slider row before a model is ticked')

      const groups = findAll(tree, node => node.type === 'div' && node.props.className === 'mcGroup')
      const names = findAll(tree, node => node.type === 'span' && node.props.className === 'mcGroupName').map(textOf)
      assert.deepEqual(names, ['DeepSeek', '端脑云', 'Google'], 'the mixed pseudo-provider, empty group and embedding-only group are hidden')
      const balances = findAll(tree, node => node.type === 'span' && node.props.className === 'mcBalance').map(textOf)
      assert.deepEqual(balances, ['¥12.50', '¥8.50', '$1.25'], 'account balance only for deepseek-account; relay balances elsewhere')
      assert.equal(groups.length, 3)

      for (const modelId of ['deepseek-v4-pro', 'deepseek-flash', 'kimi-k3.1-pro', 'gemini-4-neon']) {
        const row = rowByModel(tree, modelId)
        assert.equal(row.type, 'button')
        assert.equal(row.props.type, 'button')
        assert.equal(row.props.role, 'switch')
        assert.equal(row.props['aria-checked'], false)
        assert.equal(row.props['aria-keyshortcuts'], undefined)
        assert.equal(row.props.disabled, false)
        assert.ok(typeof row.props['aria-label'] === 'string' && row.props['aria-label'].length > 0)
        assert.ok(typeof row.props.title === 'string' && row.props.title.includes(modelId))
      }
      const pro = rowByModel(tree, 'deepseek-v4-pro')
      assert.ok(pro.props['aria-label'].includes('DeepSeek V4 Pro'))
      assert.equal(pro.props['aria-label'], 'Add: DeepSeek V4 Pro')
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcChief').length, 0)
      const chiefNone = findAll(tree, node => node.props.className === 'mcChiefLine mcChiefNone')
      assert.equal(chiefNone.length, 1)
      assert.equal(textOf(chiefNone[0]), en.chiefNone)
      // The unticked row does not consume arrow keys and does not write.
      const event = press(runtime, 'deepseek-v4-pro', 'ArrowRight')
      assert.equal(event.preventCount, 0)
      assert.equal(event.stopCount, 0)
      assert.equal(ui.calls.length, 0)
      // Up/Down are intentionally left to the menu even on rows.
      const vertical = press(runtime, 'deepseek-v4-pro', 'ArrowDown')
      assert.equal(vertical.preventCount, 0)
      assert.equal(ui.calls.length, 0)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: one-tap pick chooses two recommended models; clear all needs two taps', async () => {
    assert.deepEqual(internals.recommendedModels(UI_GROUPS), [
      { provider: 'google', model: 'gemini-4-neon', effort: '' },
      { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: '' },
    ], 'recommended models follow priority, skip the pseudo provider and non-chat models')
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form)
    try {
      let tree = runtime.tree
      const pick = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickPrimary')[0]
      assert.ok(pick !== undefined, 'the quick pick button must exist')
      assert.equal(pick.props.disabled, false)
      assert.equal(pick.props['aria-label'], 'Pick two recommended models for me')
      pick.props.onClick({ currentTarget: pick })
      await settle(runtime)
      tree = runtime.tree
      assert.deepEqual(
        rowModels(tree).filter(model => rowByModel(tree, model).props['aria-checked']),
        ['deepseek-v4-pro', 'gemini-4-neon'],
        'the two recommended models are ticked after one tap',
      )
      assert.deepEqual(ui.snapshot().value.sessions, [
        S('s1', [M('google', 'gemini-4-neon'), M('deepseek-account', 'deepseek-v4-pro')]),
      ], 'the quick pick replaces the mix with the two recommended models')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').map(textOf)[0], 'Also helping: 1')

      // With a roster already in place, the first tap only asks before replacing it.
      const pickAgain = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickPrimary')[0]
      pickAgain.props.onClick({ currentTarget: pickAgain })
      await settle(runtime)
      tree = runtime.tree
      const armedPick = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickPrimary')[0]
      assert.equal(textOf(armedPick), 'Tap again to replace your models')
      assert.equal(armedPick.props['aria-label'], 'Tap again to replace the current models with two recommended ones')
      assert.equal(ui.calls.length, 1, 'the first tap must not replace yet')
      armedPick.props.onClick({ currentTarget: armedPick })
      await settle(runtime)
      tree = runtime.tree
      assert.equal(textOf(findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickPrimary')[0]), 'Pick for me')
      assert.equal(ui.calls.length, 1, 'the same recommended roster needs no new write')

      const clear = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickGhost')[0]
      assert.ok(clear !== undefined)
      assert.equal(textOf(clear), 'Clear all')
      clear.props.onClick({ currentTarget: clear })
      await settle(runtime)
      tree = runtime.tree
      const armed = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickGhost mcQuickDanger')[0]
      assert.ok(armed !== undefined, 'the first tap only asks for confirmation')
      assert.equal(textOf(armed), 'Tap again to clear all')
      assert.equal(ui.snapshot().value.sessions.length, 1, 'the first tap must not clear yet')
      armed.props.onClick({ currentTarget: armed })
      await settle(runtime)
      assert.deepEqual(ui.snapshot().value.sessions, [], 'the second tap clears the mix')
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: composer quick start fills two models and switches to the mixed route', async () => {
    const ui = makeUiForm([])
    const selectCalls = []
    let current = { provider: 'deepseek-account', model: 'deepseek-flash' }
    const directory = {
      store: { getSnapshot: () => ({ current }) },
      async select(selection) {
        selectCalls.push(selection)
        current = { provider: selection.provider, model: selection.model }
        return { ok: true, value: undefined }
      },
    }
    const service = { directoryFor: id => { assert.equal(id, 's1'); return directory } }
    const runtime = renderComponent(internals.QuickStartButton, {
      t: makeT(en),
      form: ui.form,
      remote,
      sessionId: 's1',
      useProjection: name => (name === 'modelSelection' ? { next: current } : undefined),
      useSession: () => false,
      useSessions: () => false,
      getModelDirectories: () => service,
    })
    await flush(5)
    try {
      let tree = rerender(runtime)
      const button = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickStart')[0]
      assert.ok(button !== undefined, 'the composer quick-start button must exist')
      assert.equal(textOf(button), 'Let two models help')
      assert.equal(button.props.title, 'Turn on two-model help for this chat')
      assert.equal(findAll(tree, node => node.type === 'style').length, 1, 'the button mounts its stylesheet even before the model menu opens')
      button.props.onClick({ currentTarget: button })
      await flush(20)
      await flush(20)
      tree = rerender(runtime)
      assert.equal(ui.calls.length, 1, 'the quick start writes the two recommended models once')
      assert.deepEqual(ui.snapshot().value.sessions, [
        S('s1', [M('google', 'gemini-4-neon'), M('deepseek-account', 'deepseek-v4-pro')]),
      ])
      assert.deepEqual(selectCalls, [{ provider: 'model-crew', model: 'mixed' }])
      const status = findAll(tree, node => node.props.className === 'mcQuickStartOn')[0]
      assert.ok(status !== undefined, 'the button turns into an on status')
      assert.equal(textOf(status), 'Two models are helping')
      assert.equal(findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickStart').length, 0)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: composer quick start is disabled and explains itself while settings are read-only', async () => {
    const ui = makeUiForm([], { writable: false })
    const selectCalls = []
    const directory = {
      store: { getSnapshot: () => ({ current: null }) },
      async select(selection) { selectCalls.push(selection); return { ok: true, value: undefined } },
    }
    const runtime = renderComponent(internals.QuickStartButton, {
      t: makeT(en),
      form: ui.form,
      remote,
      sessionId: 's1',
      useProjection: name => (name === 'modelSelection' ? { next: null } : undefined),
      useSession: () => false,
      useSessions: () => false,
      getModelDirectories: () => ({ directoryFor: () => directory }),
    })
    await flush(5)
    try {
      const tree = rerender(runtime)
      const button = findAll(tree, node => node.type === 'button' && node.props.className === 'mcQuickStart')[0]
      assert.equal(button.props.disabled, true)
      assert.equal(button.props.onClick !== undefined, true)
      assert.equal(findAll(tree, node => node.props.className === 'mcQuickStartNote').map(textOf)[0], 'Can only view, not change')
      button.props.onClick({ currentTarget: button })
      await flush(20)
      assert.equal(ui.calls.length, 0, 'a read-only form must not write')
      assert.equal(selectCalls.length, 0, 'a read-only form must not switch the route')
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: clicking an unticked row adds it optimistically and persists one write', async () => {
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form)
    try {
      click(runtime, 'deepseek-v4-pro')
      // Before the write resolves: optimistic tick + saving status, slider row shown.
      let tree = rerender(runtime)
      let pro = rowByModel(tree, 'deepseek-v4-pro')
      assert.equal(pro.props['aria-checked'], true)
      assert.equal(pro.props['aria-keyshortcuts'], 'ArrowLeft ArrowRight')
      assert.equal(pro.props['aria-label'], 'Remove: DeepSeek V4 Pro (thinks: High)')
      assert.equal(effortRows(tree).length, 1)
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcSaving').length, 1)
      const host = findAll(tree, node => node.type === internals.InlineEffortHost)[0]
      assert.ok(host !== undefined, 'the real codex slider host must be mounted for a multi-stop ticked model')
      assert.equal(host.props.activeId, 'high')
      assert.equal(host.props.disabled, false)
      assert.equal(host.props.label, 'DeepSeek V4 Pro: how hard to think')
      assert.equal(host.props.groupName, 'Model crew')
      assert.equal(host.props.modelName, 'Model crew')
      assert.deepEqual(host.props.stops.map(stop => stop.id), ['low', 'high', 'max'])
      assert.equal(effortRows(tree)[0].children.some(child => child === host || (child !== null && child.type === internals.InlineEffortHost)), true)
      // No other row has a slider.
      assert.equal(effortRows(tree)[0].props.className, 'mcEffortRow')

      await settle(runtime)
      tree = runtime.tree
      pro = rowByModel(tree, 'deepseek-v4-pro')
      assert.equal(pro.props['aria-checked'], true)
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcSaving').length, 0)
      assert.equal(ui.calls.length, 1)
      assert.equal(ui.calls[0].revision, 1)
      assert.equal(ui.calls[0].argCount, 2)
      assert.deepEqual(ui.calls[0].ops, [{
        op: 'set',
        path: ['sessions'],
        value: [S('s1', [M('deepseek-account', 'deepseek-v4-pro')])],
      }])
      assert.deepEqual(ui.snapshot().value.sessions, [S('s1', [M('deepseek-account', 'deepseek-v4-pro')])])
      assert.equal(ui.snapshot().revision, 2)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: arrow keys step the picked model effort and clamp at both ends', async () => {
    const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v4-pro')])])
    // The initial stored effort is empty -> the model default ("high", index 1) is shown.
    let runtime = await mountCrew(ui.form)
    const currentValue = tree => findAll(tree, node => node.type === 'span' && node.props.className === 'mcEffortValue').map(textOf)[0]
    const activeId = tree => {
      const host = findAll(tree, node => node.type === internals.InlineEffortHost)[0]
      return host === undefined ? '' : host.props.activeId
    }
    try {
      assert.equal(currentValue(runtime.tree), 'High')
      assert.equal(activeId(runtime.tree), 'high')
      const before = ui.calls.length

      let event = press(runtime, 'deepseek-v4-pro', 'ArrowRight')
      assert.equal(event.preventCount, 1)
      assert.equal(event.stopCount, 1)
      await settle(runtime)
      assert.equal(ui.calls.length, before + 1)
      assert.equal(currentValue(runtime.tree), 'Max')
      assert.equal(activeId(runtime.tree), 'max')
      assert.equal(ui.calls[before].ops[0].value[0].models[0].effort, 'max')
      assert.equal(rowByModel(runtime.tree, 'deepseek-v4-pro').props['aria-label'], 'Remove: DeepSeek V4 Pro (thinks: Max)')

      // At the top end the key is consumed but clamped: no extra write.
      event = press(runtime, 'deepseek-v4-pro', 'ArrowRight')
      assert.equal(event.preventCount, 1)
      await settle(runtime)
      assert.equal(ui.calls.length, before + 1, 'ArrowRight at the last stop must not write')
      assert.equal(activeId(runtime.tree), 'max')

      event = press(runtime, 'deepseek-v4-pro', 'ArrowLeft')
      assert.equal(event.preventCount, 1)
      await settle(runtime)
      assert.equal(ui.calls.length, before + 2)
      assert.equal(currentValue(runtime.tree), 'High')
      assert.equal(activeId(runtime.tree), 'high')

      event = press(runtime, 'deepseek-v4-pro', 'ArrowLeft')
      await settle(runtime)
      assert.equal(ui.calls.length, before + 3)
      assert.equal(currentValue(runtime.tree), 'Low')
      assert.equal(activeId(runtime.tree), 'low')

      // At the bottom end the key is consumed but clamped: no extra write.
      event = press(runtime, 'deepseek-v4-pro', 'ArrowLeft')
      assert.equal(event.preventCount, 1)
      await settle(runtime)
      assert.equal(ui.calls.length, before + 3, 'ArrowLeft at the first stop must not write')
      assert.equal(activeId(runtime.tree), 'low')

      // ArrowUp/ArrowDown stay with the host menu.
      for (const key of ['ArrowUp', 'ArrowDown', 'Tab', 'Escape', 'Enter']) {
        const other = press(runtime, 'deepseek-v4-pro', key)
        assert.equal(other.preventCount, 0, `${key} must pass through on a row`)
        assert.equal(other.stopCount, 0)
      }
      await settle(runtime)
      assert.equal(ui.calls.length, before + 3)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: unticked, zero-stop and single-stop rows show no slider and do not consume arrows', async () => {
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form)
    try {
      // Tick the zero-stop kimi row: no slider, plain aria-label, no arrow shortcut.
      click(runtime, 'kimi-k3.1-pro')
      await settle(runtime)
      let tree = runtime.tree
      assert.equal(rowByModel(tree, 'kimi-k3.1-pro').props['aria-checked'], true)
      assert.equal(rowByModel(tree, 'kimi-k3.1-pro').props['aria-label'], 'Remove: Kimi K3.1 Pro')
      assert.equal(rowByModel(tree, 'kimi-k3.1-pro').props['aria-keyshortcuts'], undefined)
      assert.equal(effortRows(tree).length, 0, 'a model without advertised stops gets no slider row')
      let before = ui.calls.length
      let event = press(runtime, 'kimi-k3.1-pro', 'ArrowRight')
      assert.equal(event.preventCount, 0)
      assert.equal(event.stopCount, 0)
      await settle(runtime)
      assert.equal(ui.calls.length, before, 'zero-stop rows must not write effort')

      // Tick the single-stop gemini row: still no slider, no arrow shortcut, no key consumption.
      click(runtime, 'gemini-4-neon')
      await settle(runtime)
      tree = runtime.tree
      assert.equal(rowByModel(tree, 'gemini-4-neon').props['aria-checked'], true)
      assert.equal(rowByModel(tree, 'gemini-4-neon').props['aria-label'], 'Remove: Gemini 4 Neon')
      assert.equal(rowByModel(tree, 'gemini-4-neon').props['aria-keyshortcuts'], undefined)
      assert.equal(effortRows(tree).length, 0, 'a single-stop model gets no slider row')
      before = ui.calls.length
      event = press(runtime, 'gemini-4-neon', 'ArrowRight')
      assert.equal(event.preventCount, 0)
      assert.equal(event.stopCount, 0)
      await settle(runtime)
      assert.equal(ui.calls.length, before)
      // Non-ticked multi-stop row after the mix has entries still passes arrows through.
      before = ui.calls.length
      event = press(runtime, 'deepseek-flash', 'ArrowRight')
      assert.equal(event.preventCount, 0)
      await settle(runtime)
      assert.equal(ui.calls.length, before)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: chief badge/line follow priority; removing ticked rows updates the mix', async () => {
    const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v4-pro', 'high'), M('deepseek-account', 'deepseek-flash')])])
    const runtime = await mountCrew(ui.form)
    try {
      let tree = runtime.tree
      // DeepSeek Pro (priority 6) beats Flash (7).
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: DeepSeek V4 Pro')
      let pro = rowByModel(tree, 'deepseek-v4-pro')
      assert.equal(findAll(pro, node => node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(rowByModel(tree, 'deepseek-flash'), node => node.props.className === 'mcChief').length, 0)

      // Ticking Gemini moves the chief badge to Gemini (highest priority).
      click(runtime, 'gemini-4-neon')
      await settle(runtime)
      tree = runtime.tree
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: Gemini 4 Neon')
      assert.equal(findAll(rowByModel(tree, 'gemini-4-neon'), node => node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(rowByModel(tree, 'deepseek-v4-pro'), node => node.props.className === 'mcChief').length, 0)

      // Unticking pro removes only pro; the mix and chief stay consistent.
      click(runtime, 'deepseek-v4-pro')
      await settle(runtime)
      tree = runtime.tree
      assert.equal(rowByModel(tree, 'deepseek-v4-pro').props['aria-checked'], false)
      // Only the still-ticked two-stop Flash keeps a slider row; the unticked multi-stop Pro lost its own.
      assert.equal(effortRows(tree).length, 1)
      assert.equal(findAll(effortRows(tree)[0], node => node.type === internals.InlineEffortHost)[0].props.label, 'DeepSeek Flash: how hard to think')
      assert.ok(rowModels(tree).includes('deepseek-flash'))
      assert.ok(rowModels(tree).includes('gemini-4-neon'))
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: Gemini 4 Neon')
      assert.equal(ui.snapshot().value.sessions[0].models.some(model => model.model === 'deepseek-v4-pro'), false)
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine mcChiefNone').length, 0)

      // Untick the remaining models: the conversation entry disappears and the empty hint shows.
      click(runtime, 'deepseek-flash')
      await settle(runtime)
      click(runtime, 'gemini-4-neon')
      await settle(runtime)
      tree = runtime.tree
      assert.deepEqual(ui.snapshot().value.sessions, [])
      const emptyChief = findAll(tree, node => node.props.className === 'mcChiefLine mcChiefNone')
      assert.equal(emptyChief.length, 1)
      assert.equal(textOf(emptyChief[0]), en.chiefNone)
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcChief').length, 0)
      assert.equal(rowModels(tree).every(model => rowByModel(tree, model).props['aria-checked'] === false), true)
      assert.ok(ui.calls.length >= 4)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: read-only config disables rows and ignores clicks', async () => {
    const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v4-pro')])], { writable: false })
    const runtime = await mountCrew(ui.form)
    try {
      const tree = runtime.tree
      for (const modelId of rowModels(tree)) {
        assert.equal(rowByModel(tree, modelId).props.disabled, true, `${modelId} row must be disabled when read-only`)
      }
      click(runtime, 'deepseek-flash')
      await settle(runtime)
      assert.equal(ui.calls.length, 0, 'a locked panel must not write')
      assert.equal(rowByModel(runtime.tree, 'deepseek-flash').props['aria-checked'], false)
      assert.equal(findAll(runtime.tree, node => node.type === 'p' && node.props.className === 'mcNote').map(textOf).includes('Can only view, not change'), true)
      assert.equal(findAll(runtime.tree, node => node.type === 'span' && node.props.className === 'mcSaving').length, 0)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: invalid or child sessions render nothing; non-mixed sessions show the entry hint', async () => {
    const mixed = { next: { provider: 'model-crew', model: 'mixed' } }
    const hiddenPropsList = [
      ['empty session id', { sessionId: '' }],
      ['whitespace session id', { sessionId: '   ' }],
      ['addressed child session', { useSession: () => true }],
      ['listed child session', { useSessions: () => true }],
    ]
    for (const [label, overrides] of hiddenPropsList) {
      const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v4-pro')])])
      const runtime = await mountCrew(ui.form, overrides)
      try {
        assert.equal(runtime.tree, null, `${label} must render nothing`)
        assert.equal(ui.calls.length, 0, `${label} must not write`)
      } finally {
        runtime.unmount()
      }
    }
    const hintPropsList = [
      ['non-mixed route', { useProjection: name => (name === 'modelSelection' ? { next: { provider: 'deepseek-account', model: 'deepseek-flash' } } : undefined) }],
      ['no projection', { useProjection: undefined }],
    ]
    for (const [label, overrides] of hintPropsList) {
      const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v4-pro')])])
      const runtime = await mountCrew(ui.form, overrides)
      try {
        assert.equal(runtime.tree.props.className, 'mcCrew mcHintOnly', `${label} must show the entry hint`)
        const hint = findAll(runtime.tree, node => node.type === 'p' && node.props.className === 'mcNote mcEntryHint')[0]
        assert.equal(textOf(hint), en.entryHint)
        assert.equal(findAll(runtime.tree, node => node.type === 'button').length, 0, `${label} hint must not be interactive`)
        assert.equal(ui.calls.length, 0, `${label} must not write`)
      } finally {
        runtime.unmount()
      }
    }

    // A non-child session with useSession/useSessions returning false stays visible.
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form, { useSession: () => false, useSessions: () => false })
    try {
      assert.notEqual(runtime.tree, null)
      assert.equal(rowModels(runtime.tree).length, 4)
    } finally {
      runtime.unmount()
    }
    // Sanity: the projection fixture used above is the mixed route.
    assert.equal(internals.mixedRouteSelected(mixed), true)
  })

  await checkAsync('component: the "/" shortcut focuses search, search arrows do not leak, and typing filters rows', async () => {
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form, { remote: searchRemote })
    try {
      let tree = runtime.tree
      assert.equal(rowModels(tree).length, 10, 'the wide catalog renders ten rows')
      const search = searchInputOf(tree)
      assert.equal(search.type, 'input')
      assert.equal(search.props.role, 'searchbox')
      assert.equal(search.props.className, 'mcSearch')
      assert.equal(search.props['aria-keyshortcuts'], '/')
      assert.equal(search.props['aria-description'], 'Press / to find')
      assert.equal(search.props.title, 'Press / to find')
      assert.equal(search.props.placeholder, 'Find a model…')
      assert.equal(search.props.value, '')
      assert.equal(tree.props.tabIndex, -1)

      // "/" from the panel (a row is focused) focuses the search field and claims the key.
      let event = rootKey(runtime, '/', { target: rowByModel(tree, 'deepseek-v4-pro') })
      assert.equal(event.preventCount, 1)
      assert.equal(event.stopCount, 1)
      assert.equal(search.focusCount, 1)
      assert.equal(globalThis.document.activeElement, search, 'focus moves to the search input')

      // "/" while the search box itself is the target keeps its normal typing meaning.
      const focusBefore = search.focusCount
      event = rootKey(runtime, '/', { target: search })
      assert.equal(event.preventCount, 0)
      assert.equal(event.stopCount, 0)
      assert.equal(search.focusCount, focusBefore)

      // "/" from any other editable target is not hijacked.
      for (const target of [
        { tagName: 'INPUT' },
        { tagName: 'textarea' },
        { tagName: 'DIV', isContentEditable: true },
        { tagName: 'DIV', closest: selector => (selector === '[contenteditable]' ? {} : null) },
      ]) {
        event = rootKey(runtime, '/', { target })
        assert.equal(event.preventCount, 0, `editable target ${JSON.stringify(target)} must keep "/"`)
        assert.equal(search.focusCount, focusBefore)
      }

      // Modifier chords, IME composition and every non-"/" key pass through untouched.
      for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { nativeEvent: { isComposing: true } }]) {
        event = rootKey(runtime, '/', { target: rowByModel(tree, 'deepseek-v4-pro'), ...extra })
        assert.equal(event.preventCount, 0, `"/" with ${JSON.stringify(extra)} must not be a shortcut`)
      }
      for (const key of ['Escape', 'Tab', 'Enter', 'ArrowDown', 'ArrowUp', 'x']) {
        event = rootKey(runtime, key, { target: rowByModel(tree, 'deepseek-v4-pro') })
        assert.equal(event.preventCount, 0, `root must leave ${key} to the host menu`)
        assert.equal(event.stopCount, 0, `root must not swallow ${key}`)
      }

      // ArrowUp/ArrowDown inside the search box stop bubbling (host row walk) without preventDefault.
      for (const key of ['ArrowUp', 'ArrowDown']) {
        const inputEvent = makeKeyEvent(key)
        search.props.onKeyDown(inputEvent)
        assert.equal(inputEvent.stopCount, 1, `${key} in the search box must not move menu focus`)
        assert.equal(inputEvent.preventCount, 0, `${key} keeps the caret/IME behaviour`)
      }
      for (const key of ['ArrowLeft', 'ArrowRight', 'Escape', 'Tab', 'Enter', '/']) {
        const inputEvent = makeKeyEvent(key)
        search.props.onKeyDown(inputEvent)
        assert.equal(inputEvent.stopCount, 0, `${key} in the search box must pass through`)
        assert.equal(inputEvent.preventCount, 0)
      }

      // Typing filters the rows; a matching query keeps only the matching models.
      search.props.onChange({ target: { value: 'kimi' } })
      tree = rerender(runtime)
      assert.deepEqual(rowModels(tree), ['kimi-k3.1-pro'])
      assert.equal(searchInputOf(tree).props.value, 'kimi')
      searchInputOf(tree).props.onChange({ target: { value: 'gemini' } })
      tree = rerender(runtime)
      assert.deepEqual(rowModels(tree), ['gemini-4-neon', 'gemini-4-carbon'])
      // No match: rows disappear and the empty-search hint shows.
      searchInputOf(tree).props.onChange({ target: { value: 'no-such-model' } })
      tree = rerender(runtime)
      assert.equal(rowModels(tree).length, 0)
      assert.equal(searchInputs(tree).length, 1, 'the search box stays visible while filtering')
      assert.ok(findAll(tree, node => node.type === 'p' && node.props.className === 'mcNote').map(textOf).includes('No model found.'))
      assert.equal(orphanBlock(tree), undefined)
      // Clearing restores every row.
      searchInputOf(tree).props.onChange({ target: { value: '' } })
      tree = rerender(runtime)
      assert.equal(rowModels(tree).length, 10)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: ticked-but-missing/hidden models show an orphan group that can be unticked', async () => {
    const ui = makeUiForm([S('s1', [
      M('google', 'gemini-4-hydrogen'), // missing from the catalog: orphan, and rank 2 -> chief
      M('cephalon', 'kimi-k3.1-pro'), // present in the catalog
      M('deepseek-account', 'qwen3-embedding:latest'), // hidden non-chat model: orphan
    ])])
    const runtime = await mountCrew(ui.form)
    try {
      let tree = runtime.tree
      assert.deepEqual(rowModels(tree), [
        'deepseek-v4-pro', 'deepseek-flash', 'kimi-k3.1-pro', 'gemini-4-neon',
        'gemini-4-hydrogen', 'qwen3-embedding:latest',
      ])
      assert.equal(effortRows(tree).length, 0, 'orphan rows never get a slider row')
      // Present rows keep their normal rows; the embedding never appears in the normal groups.
      assert.equal(rowByModel(tree, 'kimi-k3.1-pro').props['aria-checked'], true)
      assert.equal(rowByModel(tree, 'kimi-k3.1-pro').props['data-orphan'], undefined)
      assert.equal(rowByModel(tree, 'deepseek-v4-pro').props['aria-checked'], false)

      const block = orphanBlock(tree)
      assert.ok(block !== undefined, 'the orphan group must render')
      assert.equal(block.props.className, 'mcGroupBlock mcOrphanBlock')
      assert.deepEqual(findAll(block, node => node.type === 'span' && node.props.className === 'mcGroupName').map(textOf), ['Models not found'])
      assert.equal(findAll(block, node => node.type === 'p' && node.props.className === 'mcNote mcOrphanHint').map(textOf)[0], en.orphanHint)
      assert.deepEqual(
        findAll(block, node => node.type === 'button' && node.props.role === 'switch').map(node => node.props['data-model-id']),
        ['gemini-4-hydrogen', 'qwen3-embedding:latest'],
      )

      const orphan = orphanRowByModel(tree, 'gemini-4-hydrogen')
      assert.equal(orphan.props['data-orphan'], '1')
      assert.equal(orphan.props['data-provider-id'], 'google')
      assert.equal(orphan.props.role, 'switch')
      assert.equal(orphan.props['aria-checked'], true)
      assert.equal(orphan.props['aria-label'], 'Remove: gemini-4-hydrogen')
      assert.equal(orphan.props['aria-keyshortcuts'], undefined)
      assert.equal(orphan.props.className, 'mcRow mcRowOn mcRowOrphan')
      assert.equal(orphan.props.title, 'gemini-4-hydrogen · Tap to remove')
      assert.equal(orphan.props.disabled, false)
      assert.equal(orphanRowByModel(tree, 'qwen3-embedding:latest').props['aria-label'], 'Remove: qwen3-embedding:latest')

      // The chief badge/count follow the full mix, orphan included: Gemini 4 Hydrogen (rank 2) beats Kimi (18).
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: gemini-4-hydrogen')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').map(textOf)[0], 'Also helping: 2')
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(orphan, node => node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(rowByModel(tree, 'kimi-k3.1-pro'), node => node.props.className === 'mcChief').length, 0)

      // Clicking the focused orphan first parks focus on a stable control (here the
      // panel root: the small catalog renders no search box), then removes it.
      globalThis.document.activeElement = orphan
      orphan.props.onClick({ currentTarget: orphan })
      assert.equal(globalThis.document.activeElement, runtime.tree, 'focus is parked on the panel root before the row unmounts')
      assert.equal(runtime.tree.focusCount, 1)
      await settle(runtime)
      tree = runtime.tree
      assert.deepEqual(ui.snapshot().value.sessions, [
        S('s1', [M('cephalon', 'kimi-k3.1-pro'), M('deepseek-account', 'qwen3-embedding:latest')]),
      ])
      assert.throws(() => rowByModel(tree, 'gemini-4-hydrogen'), /no switch row/)
      assert.ok(orphanBlock(tree) !== undefined)
      assert.deepEqual(orphanRows(tree).map(node => node.props['data-model-id']), ['qwen3-embedding:latest'])
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: Kimi K3.1 Pro')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').map(textOf)[0], 'Also helping: 1')
      assert.equal(findAll(rowByModel(tree, 'kimi-k3.1-pro'), node => node.props.className === 'mcChief').length, 1)
      assert.equal(findAll(orphanRowByModel(tree, 'qwen3-embedding:latest'), node => node.props.className === 'mcChief').length, 0)

      // Removing the last orphan drops the group entirely; the chief stays on the present row.
      clickOrphan(runtime, 'qwen3-embedding:latest')
      await settle(runtime)
      tree = runtime.tree
      assert.deepEqual(ui.snapshot().value.sessions, [S('s1', [M('cephalon', 'kimi-k3.1-pro')])])
      assert.equal(orphanBlock(tree), undefined, 'no orphan group once every ticked model is in the catalog')
      assert.equal(orphanRows(tree).length, 0)
      assert.equal(rowModels(tree).length, 4)
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: Kimi K3.1 Pro')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').length, 0)
      assert.equal(ui.calls.length, 2)
      assert.equal(ui.calls[0].ops[0].value.length, 1)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: a failed catalog shows a menuitem retry; the orphan group waits for a ready catalog', async () => {
    const env = makeCatalogRemote(call => (call === 1
      ? { ok: false, error: { message: 'catalog down' } }
      : { ok: true, value: { groups: UI_GROUPS, failures: [] } }))
    const store = internals.catalogStoreFor(env.remote)
    await store.ensure()
    assert.equal(store.getSnapshot().status, 'error')
    const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-v9')])])
    const runtime = await mountCrew(ui.form, { remote: env.remote })
    try {
      let tree = runtime.tree
      assert.equal(env.calls.length, 1, 'a recent failure is not retried on mount')
      assert.equal(rowModels(tree).length, 0)
      assert.equal(orphanBlock(tree), undefined, 'a failed catalog must not label ticked models as orphaned')
      assert.equal(orphanRows(tree).length, 0)
      assert.equal(searchInputs(tree).length, 0)
      const alert = findAll(tree, node => node.type === 'div' && node.props.role === 'alert')[0]
      assert.ok(alert !== undefined)
      assert.ok(textOf(alert).includes('Could not load the model list.'))
      assert.ok(textOf(alert).includes('catalog down'))
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: deepseek-v9')
      const retries = retryButtons(tree)
      assert.equal(retries.length, 1)
      assert.equal(retries[0].props.type, 'button')
      assert.equal(retries[0].props.role, 'menuitem')
      assert.equal(retries[0].props.disabled, undefined)
      assert.equal(textOf(retries[0]), 'Try again')
      // The root leaves Tab/Enter (host menuitem activation) untouched.
      for (const key of ['Enter', 'Tab']) {
        const event = rootKey(runtime, key, { target: retries[0] })
        assert.equal(event.preventCount, 0, `${key} on the retry menuitem is the host's job`)
        assert.equal(event.stopCount, 0)
      }
      // Clicking retry re-reads the catalog; the panel then shows rows and the orphan group.
      retries[0].props.onClick({ currentTarget: null })
      await settle(runtime)
      assert.equal(env.calls.length, 2)
      tree = runtime.tree
      assert.equal(retryButtons(tree).length, 0, 'retry disappears once the catalog loaded')
      assert.equal(findAll(tree, node => node.type === 'div' && node.props.role === 'alert').length, 0)
      assert.equal(rowModels(tree).length, 5, '4 catalog rows + the ticked missing model')
      const orphan = orphanBlock(tree)
      assert.ok(orphan !== undefined)
      assert.ok(textOf(orphan).includes('Models not found'))
      assert.equal(orphanRowByModel(tree, 'deepseek-v9').props['aria-label'], 'Remove: deepseek-v9')
      assert.equal(findAll(orphanRowByModel(tree, 'deepseek-v9'), node => node.props.className === 'mcChief').length, 1, 'the lone orphan is the chief')
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], 'Now answering: deepseek-v9')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').length, 0)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: a failed refresh keeps rows and offers a menuitem retry', async () => {
    const env = makeCatalogRemote(call => (call === 1
      ? { ok: true, value: { groups: UI_GROUPS, failures: [] } }
      : call === 2
        ? { ok: false, error: { message: 'refresh down' } }
        : { ok: true, value: { groups: UI_GROUPS, failures: [] } }))
    const store = internals.catalogStoreFor(env.remote)
    await store.ensure()
    await store.retry()
    assert.equal(store.getSnapshot().status, 'ready')
    assert.equal(store.getSnapshot().error, 'refresh down')
    assert.equal(env.calls.length, 2)
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form, { remote: env.remote })
    try {
      let tree = runtime.tree
      assert.equal(env.calls.length, 2, 'the stale cache is shown without an immediate re-read')
      assert.equal(rowModels(tree).length, 4)
      const warn = findAll(tree, node => node.type === 'div' && node.props.className === 'mcNote mcNoteWarn')
      assert.equal(warn.length, 1)
      assert.ok(textOf(warn[0]).includes('Could not refresh. Showing the last list.'))
      assert.equal(findAll(tree, node => node.type === 'div' && node.props.role === 'alert').length, 0)
      const retries = retryButtons(tree)
      assert.equal(retries.length, 1)
      assert.equal(retries[0].props.role, 'menuitem')
      retries[0].props.onClick({ currentTarget: null })
      await settle(runtime)
      assert.equal(env.calls.length, 3)
      tree = runtime.tree
      assert.equal(retryButtons(tree).length, 0)
      assert.equal(findAll(tree, node => node.type === 'div' && node.props.className === 'mcNote mcNoteWarn').length, 0)
      assert.equal(rowModels(tree).length, 4)
      assert.equal(findAll(tree, node => node.type === 'span' && node.props.className === 'mcBalance').length, 2, 'relay balances still render after the stale refresh and the retry')
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: partial catalog failures keep rows and offer the same menuitem retry', async () => {
    const env = makeCatalogRemote(call => (call === 1
      ? { ok: true, value: { groups: UI_GROUPS, failures: [{ id: 'bad', name: 'Bad Provider', message: 'nope' }] } }
      : { ok: true, value: { groups: UI_GROUPS, failures: [] } }))
    const store = internals.catalogStoreFor(env.remote)
    await store.ensure()
    assert.equal(store.getSnapshot().failures.length, 1)
    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form, { remote: env.remote })
    try {
      let tree = runtime.tree
      assert.equal(env.calls.length, 1)
      assert.equal(rowModels(tree).length, 4)
      assert.equal(findAll(tree, node => node.type === 'div' && node.props.role === 'alert').length, 0)
      const warn = findAll(tree, node => node.type === 'div' && node.props.className === 'mcNote mcNoteWarn')
      assert.equal(warn.length, 1)
      assert.ok(textOf(warn[0]).includes('Some models could not be loaded: Bad Provider'))
      const retries = retryButtons(tree)
      assert.equal(retries.length, 1)
      assert.equal(retries[0].props.role, 'menuitem')
      retries[0].props.onClick({ currentTarget: null })
      await settle(runtime)
      assert.equal(env.calls.length, 2)
      tree = runtime.tree
      assert.equal(retryButtons(tree).length, 0)
      assert.equal(findAll(tree, node => node.type === 'div' && node.props.className === 'mcNote mcNoteWarn').length, 0)
      assert.equal(rowModels(tree).length, 4)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: Chinese copy for the search shortcut and the orphan group', async () => {
    // Wide catalog + zh copy: the search shortcut text is localized.
    const searchUi = makeUiForm([])
    const searchRuntime = await mountCrew(searchUi.form, { remote: searchRemote, t: makeT(zh) })
    try {
      const tree = searchRuntime.tree
      const input = searchInputOf(tree)
      assert.equal(input.props.title, '按 / 开始找')
      assert.equal(input.props['aria-description'], '按 / 开始找')
      assert.equal(input.props['aria-keyshortcuts'], '/')
      const event = rootKey(searchRuntime, '/', { target: rowByModel(tree, 'deepseek-v4-pro') })
      assert.equal(event.preventCount, 1)
      assert.equal(input.focusCount, 1)
    } finally {
      searchRuntime.unmount()
    }
    // Orphans only: zh group name, hint, row labels, count and chief line.
    const ui = makeUiForm([S('s1', [
      M('deepseek-account', 'qwen3-embedding:latest'),
      M('google', 'gemini-4-hydrogen'),
    ])])
    const runtime = await mountCrew(ui.form, { t: makeT(zh) })
    try {
      const tree = runtime.tree
      const block = orphanBlock(tree)
      assert.ok(block !== undefined)
      assert.deepEqual(findAll(block, node => node.type === 'span' && node.props.className === 'mcGroupName').map(textOf), ['找不到的模型'])
      assert.equal(findAll(block, node => node.type === 'p' && node.props.className === 'mcNote mcOrphanHint').map(textOf)[0], zh.orphanHint)
      assert.deepEqual(orphanRows(tree).map(node => node.props['data-model-id']), ['qwen3-embedding:latest', 'gemini-4-hydrogen'])
      assert.equal(orphanRowByModel(tree, 'qwen3-embedding:latest').props['aria-label'], '移出：qwen3-embedding:latest')
      assert.equal(orphanRowByModel(tree, 'qwen3-embedding:latest').props.title, 'qwen3-embedding:latest · 点一下移出')
      assert.equal(orphanRowByModel(tree, 'gemini-4-hydrogen').props['aria-label'], '移出：gemini-4-hydrogen')
      // Gemini 4 Hydrogen (rank 2) is the chief, and it is an orphan row.
      assert.equal(findAll(tree, node => node.props.className === 'mcChiefLine').map(textOf)[0], '现在由 gemini-4-hydrogen 主回答')
      assert.equal(findAll(tree, node => node.props.className === 'mcHelpersLine').map(textOf)[0], '还有 1 个模型帮忙')
      assert.equal(findAll(orphanRowByModel(tree, 'gemini-4-hydrogen'), node => node.props.className === 'mcChief').length, 1)
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: the slot-provided accountFace feeds the balance even on a traced remote', async () => {
    const accountCalls = []
    const accountService = {
      async getBalance(options) {
        accountCalls.push(options)
        return { ok: true, value: { status: 'ready', value: [{ balance: 7.25, currency: 'CNY' }] } }
      },
    }
    const tracedRemote = {
      models: { catalog: async () => ({ ok: true, value: { groups: UI_GROUPS, failures: [] } }) },
    }
    // Reading remote.account would throw on the traced Cordis proxy; the component must
    // use the lazy accountFace prop from the slot inject instead.
    Object.defineProperty(tracedRemote, 'account', {
      get() { throw new Error('cannot get property "remote.account" without inject') },
    })
    const tracedCatalog = internals.catalogStoreFor(tracedRemote)
    await tracedCatalog.ensure()
    const tracedBalance = internals.balanceStoreFor(tracedRemote)
    const accountFace = () => accountService
    await tracedBalance.ensure(tracedCatalog.getSnapshot().groups, { locale: 'zh-CN', accountFace })
    assert.equal(accountCalls.length, 1)
    assert.equal(tracedBalance.getSnapshot().account, '¥7.25')

    const ui = makeUiForm([])
    const runtime = await mountCrew(ui.form, { remote: tracedRemote, accountFace })
    try {
      const tree = runtime.tree
      const balances = findAll(tree, node => node.type === 'span' && node.props.className === 'mcBalance').map(textOf)
      assert.deepEqual(balances, ['¥7.25', '¥8.50', '$1.25'], 'account balance comes through accountFace; relay balances still load')
      assert.equal(accountCalls.length, 1, 'the prewarmed balance store is reused within the TTL')
      assert.equal(accountCalls[0].locale, 'zh-CN')
      assert.equal(accountCalls[0].version, '1')
    } finally {
      runtime.unmount()
    }
  })

  await checkAsync('component: with the family-picker API the roster mirrors its family order/display and row balances', async () => {
    const find = (groups, providerId, modelId) => {
      const group = groups.find(candidate => candidate.id === providerId)
      const model = group?.models?.find(candidate => candidate.id === modelId)
      if (group === undefined || model === undefined) throw new Error(`missing fixture ${providerId}/${modelId}`)
      return { group, model }
    }
    const api = {
      version: 1,
      orderGroups(groups) {
        return [
          {
            family: 'DeepSeek',
            choices: [
              { ...find(groups, 'deepseek-account', 'deepseek-flash'), display: 'DeepSeek Flash - DeepSeek 账号' },
              { ...find(groups, 'deepseek-account', 'deepseek-v4-pro'), display: 'DeepSeek V4 Pro - DeepSeek 账号' },
            ],
          },
          {
            family: 'Kimi',
            choices: [{ ...find(groups, 'cephalon', 'kimi-k3.1-pro'), display: 'Kimi K3.1 Pro - Cephalon' }],
          },
          {
            family: 'Gemini',
            choices: [{ ...find(groups, 'google', 'gemini-4-neon'), display: 'Gemini 4 Neon - Google' }],
          },
        ]
      },
    }
    const had = Object.prototype.hasOwnProperty.call(globalThis.window, '__dshModelFamilyPicker')
    const previous = globalThis.window.__dshModelFamilyPicker
    const ui = makeUiForm([S('s1', [M('deepseek-account', 'deepseek-flash')])])
    let runtime
    try {
      globalThis.window.__dshModelFamilyPicker = api
      runtime = await mountCrew(ui.form, { remote: searchRemote })
      let tree = runtime.tree
      const families = findAll(tree, node => node.type === 'div' && node.props['data-family'] !== undefined).map(node => node.props['data-family'])
      assert.deepEqual(families, ['DeepSeek', 'Kimi', 'Gemini'], 'family order comes from the picker API')
      const flash = rowByModel(tree, 'deepseek-flash')
      assert.match(textOf(flash), /DeepSeek Flash - DeepSeek 账号/, 'row label is the picker display name')
      assert.equal(flash.props['aria-checked'], true)
      assert.equal(findAll(flash, node => node.type === 'span' && node.props.className === 'mcRowBalance').map(textOf)[0], '¥12.50', 'provider balance is shown on the row')
      assert.equal(findAll(flash, node => node.type === 'span' && node.props.className === 'mcChief').length, 1)
      const chiefLines = findAll(tree, node => node.type === 'p' && node.props.className === 'mcChiefLine').map(textOf)
      assert.deepEqual(chiefLines, ['Now answering: DeepSeek Flash - DeepSeek 账号'], 'chief line uses the same display name')
      assert.deepEqual(
        findAll(tree, node => node.type === 'span' && node.props.className === 'mcRowBalance').map(textOf),
        ['¥12.50', '¥12.50', '¥8.50', '$1.25'],
      )
      // Search filters inside the family view and keeps its order.
      searchInputOf(tree).props.onChange({ target: { value: 'kimi' } })
      await settle(runtime)
      tree = runtime.tree
      assert.deepEqual(findAll(tree, node => node.type === 'div' && node.props['data-family'] !== undefined).map(node => node.props['data-family']), ['Kimi'])
      assert.deepEqual(findAll(tree, node => node.type === 'button' && node.props.role === 'switch').map(node => node.props['data-model-id']), ['kimi-k3.1-pro'])
      searchInputOf(tree).props.onChange({ target: { value: '端脑云' } })
      await settle(runtime)
      assert.deepEqual(findAll(runtime.tree, node => node.type === 'div' && node.props['data-family'] !== undefined).map(node => node.props['data-family']), ['Kimi'])
      searchInputOf(runtime.tree).props.onChange({ target: { value: 'no-such-model' } })
      await settle(runtime)
      assert.equal(findAll(runtime.tree, node => node.type === 'button' && node.props.role === 'switch').length, 0)
      assert.ok(findAll(runtime.tree, node => node.type === 'p' && node.props.className === 'mcNote').some(node => textOf(node) === 'No model found.'))
    } finally {
      if (runtime !== undefined) runtime.unmount()
      if (had) globalThis.window.__dshModelFamilyPicker = previous
      else delete globalThis.window.__dshModelFamilyPicker
    }

    // A throwing API falls back to the provider-grouped view (no crash).
    let fallback
    try {
      globalThis.window.__dshModelFamilyPicker = { version: 1, orderGroups() { throw new Error('stale api') } }
      fallback = await mountCrew(makeUiForm([]).form, { remote: searchRemote })
      const tree = fallback.tree
      assert.equal(findAll(tree, node => node.type === 'div' && node.props['data-family'] !== undefined).length, 0)
      assert.ok(findAll(tree, node => node.type === 'div' && node.props.className === 'mcGroup').length > 0, 'provider groups still render')
      assert.ok(rowByModel(tree, 'deepseek-flash'))
    } finally {
      if (fallback !== undefined) fallback.unmount()
      if (had) globalThis.window.__dshModelFamilyPicker = previous
      else delete globalThis.window.__dshModelFamilyPicker
    }
  })

  check('component: EffortSelect fallback is a native select that only stops arrow key propagation', () => {
    const changes = []
    const element = internals.EffortSelect({
      stops: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      activeId: 'high',
      disabled: false,
      label: 'DeepSeek V4 Pro: how hard to think',
      onChange: value => changes.push(value),
    })
    assert.equal(element.type, 'select')
    assert.equal(element.props.className, 'mcSelect')
    assert.equal(element.props.value, 'high')
    assert.equal(element.props.disabled, false)
    assert.equal(element.props['aria-label'], 'DeepSeek V4 Pro: how hard to think')
    const options = findAll(element, node => node.type === 'option')
    assert.deepEqual(options.map(option => option.props.value), ['low', 'high'])
    assert.deepEqual(options.map(textOf), ['Low', 'High'])
    element.props.onChange({ target: { value: 'low' } })
    assert.deepEqual(changes, ['low'])
    for (const key of ['ArrowUp', 'ArrowDown']) {
      const event = makeKeyEvent(key)
      element.props.onKeyDown(event)
      assert.equal(event.stopCount, 1, `${key} must not leak to the host menu`)
      assert.equal(event.preventCount, 0, `${key} keeps the native select behaviour`)
    }
    for (const key of ['ArrowLeft', 'ArrowRight', 'Escape', 'Tab', 'Enter']) {
      const event = makeKeyEvent(key)
      element.props.onKeyDown(event)
      assert.equal(event.stopCount, 0, `${key} must pass through the fallback select`)
      assert.equal(event.preventCount, 0)
    }
    // Disabled fallback is disabled; no stops -> empty options.
    const empty = internals.EffortSelect({ stops: [], activeId: '', disabled: true, label: 'x', onChange: () => {} })
    assert.equal(empty.props.disabled, true)
    assert.equal(findAll(empty, node => node.type === 'option').length, 0)
  })
} finally {
  globalThis.fetch = realFetch
  if (previousDocument === undefined) delete globalThis.document
  else globalThis.document = previousDocument
}

// ---------------------------------------------------------------------------
// Adaptive provider routing: naming, variants, settings writes
// ---------------------------------------------------------------------------

check('routing naming matches the host router for every model family', () => {
  for (const [id, name] of [
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash ×4.34'],
    ['deepseek-flash', 'DeepSeek V4.1 Flash (1214)'],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ['gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['claude-fable-5-2', 'Claude Fable 5.2'],
    ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview'],
    ['glm-5.4', 'GLM-5.4'],
    ['kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed'],
    ['minimax-m3', 'MiniMax M3'],
    ['qwen-3.1-flash', 'Qwen 3.1 Flash'],
    ['grok-4.7', 'Grok 4.7'],
    ['llama-4-scout', 'llama-4-scout'],
  ]) {
    assert.equal(internals.officialModelName(id, name), routing.officialModelName(id, name), `name mismatch for ${id}`)
    assert.equal(internals.variantKeyOfName(internals.officialModelName(id, name)), routing.variantKeyOfName(routing.officialModelName(id, name)), `key mismatch for ${id}`)
  }
})

check('variantRows collapses provider catalogs into model variants and skips pseudo/non-chat rows', () => {
  const rows = internals.variantRows(CATALOG)
  const names = rows.map(row => row.name)
  assert.ok(names.includes('DeepSeek-V4-Pro'))
  assert.ok(names.includes('Kimi-K3.1-Pro') || names.includes('Kimi K3.1 Pro'), `rows: ${names.join(', ')}`)
  assert.equal(rows.some(row => row.key === 'mixed'), false, 'the mixed pseudo model is not a variant')
  assert.equal(rows.some(row => /embedding/i.test(row.name)), false, 'non-chat models are skipped')
  const flash = rows.find(row => row.key === 'deepseek-flash')
  assert.equal(flash.providers.length, 1)
  assert.equal(flash.providers[0].provider, 'deepseek-account')
  const pro = rows.find(row => row.key === 'deepseek-v4-pro')
  assert.notEqual(flash.key, pro.key, 'flash and pro are separate variants')
})

check('variantRows merges the same model type across providers and respects the hidden-model set', () => {
  const groups = [
    { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash (1214)' }] },
    { id: 'workbuddy', name: 'WorkBuddy', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash ×4.34' }] },
  ]
  const rows = internals.variantRows(groups)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'DeepSeek-V4.1-Flash')
  assert.deepEqual(rows[0].providers.map(entry => entry.provider), ['deepseek-account', 'workbuddy'])
  const hidden = internals.variantRows(groups, new Set(['deepseek-account/deepseek-flash']))
  assert.deepEqual(hidden[0].providers.map(entry => entry.provider), ['workbuddy'])
  const allHidden = internals.variantRows(groups, new Set(['deepseek-account/deepseek-flash', 'workbuddy/deepseek-v4.1-flash']))
  assert.equal(allHidden.length, 0)
})

check('effectiveOrder applies the arranged order first and keeps the remaining providers as fallback', () => {
  const row = {
    key: 'deepseek-v4-1-flash',
    name: 'DeepSeek-V4.1-Flash',
    providers: [
      { provider: 'deepseek-account' },
      { provider: 'workbuddy' },
      { provider: 'cephalon' },
    ],
  }
  assert.deepEqual(internals.effectiveOrder(row, []).map(entry => entry.provider), ['deepseek-account', 'workbuddy', 'cephalon'])
  const routes = [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }]
  assert.deepEqual(internals.effectiveOrder(row, routes).map(entry => entry.provider), ['workbuddy', 'deepseek-account', 'cephalon'])
  const stale = [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['removed-provider', 'cephalon'] }]
  assert.deepEqual(internals.effectiveOrder(row, stale).map(entry => entry.provider), ['cephalon', 'deepseek-account', 'workbuddy'])
})

check('reorderRoute moves a dragged provider to the drop target and leaves the source routes intact', () => {
  const row = {
    key: 'deepseek-v4-1-flash',
    name: 'DeepSeek-V4.1-Flash',
    providers: [
      { provider: 'deepseek-account' },
      { provider: 'workbuddy' },
      { provider: 'cephalon' },
    ],
  }
  const routes = [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }]
  const movedToFront = internals.reorderRoute(routes, row, 'cephalon', 'workbuddy')
  assert.deepEqual(movedToFront, [{
    variant: 'deepseek-v4-1-flash',
    name: 'DeepSeek-V4.1-Flash',
    providers: ['cephalon', 'workbuddy', 'deepseek-account'],
  }])
  const movedToEnd = internals.reorderRoute(routes, row, 'workbuddy', 'cephalon')
  assert.deepEqual(movedToEnd, [{
    variant: 'deepseek-v4-1-flash',
    name: 'DeepSeek-V4.1-Flash',
    providers: ['deepseek-account', 'cephalon', 'workbuddy'],
  }])
  assert.deepEqual(routes[0].providers, ['workbuddy', 'deepseek-account'], 'the source route list is not mutated')
  assert.equal(internals.reorderRoute(routes, row, 'workbuddy', 'workbuddy'), null)
  assert.equal(internals.reorderRoute(routes, row, 'missing', 'workbuddy'), null)
  assert.equal(internals.reorderRoute(routes, row, 'workbuddy', 'missing'), null)
})

check('normalizeRoutes drops malformed entries, de-duplicates variants/providers and lowercases keys', () => {
  const routes = internals.normalizeRoutes([
    null,
    { variant: ' DeepSeek-V4.1-Flash ', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'workbuddy', ' deepseek-account ', 7] },
    { variant: 'deepseek-v4.1-flash', name: 'dup', providers: ['other'] },
    { variant: '', providers: ['x'] },
    { variant: 'deepseek-v4-pro', providers: 'nope' },
  ])
  assert.deepEqual(routes, [
    { variant: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] },
    { variant: 'deepseek-v4-pro', name: '', providers: [] },
  ])
})

checkAsync('writeRouting sends one atomic config operation set with the current revision', async () => {
  const calls = []
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { sessions: [], routingEnabled: true, routes: [] }, revision: 7 }),
    async mutate(ops, revision) {
      calls.push({ ops, revision })
      return true
    },
  }
  const accepted = await internals.writeRouting(form, {
    routingEnabled: false,
    routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }],
  })
  assert.equal(accepted, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 7)
  assert.deepEqual(calls[0].ops, [
    { op: 'set', path: ['routingEnabled'], value: false },
    { op: 'set', path: ['routes'], value: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }] },
  ])
  const rejectedForm = {
    getSnapshot: () => ({ status: 'ready', value: {}, revision: 1 }),
    async mutate() { return false },
  }
  assert.equal(await internals.writeRouting(rejectedForm, { routingEnabled: true }), false)
})

check('filterHiddenGroups drops hidden models/groups and variantKeyOfRoute resolves versionless ids', () => {
  const visible = internals.filterHiddenGroups(CATALOG, new Set(['deepseek-account/deepseek-flash', 'cephalon/kimi-k3.1-pro']))
  assert.deepEqual(idsOf(visible), ['deepseek-account', 'google'])
  assert.deepEqual(visible[0].models.map(model => model.id), ['deepseek-v4-pro'])
  const groups = [
    { id: 'deepseek-account', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash (1214)' }] },
    { id: 'workbuddy', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash ×4.34' }] },
  ]
  assert.equal(internals.variantKeyOfRoute(groups, 'deepseek-account', 'deepseek-flash'), 'deepseek-v4-1-flash')
  assert.equal(internals.variantKeyOfRoute(groups, 'workbuddy', 'deepseek-v4.1-flash'), 'deepseek-v4-1-flash')
})

check('apply publishes the live routing config bridge read by the family picker', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis.window, '__dshModelCrewRoutingConfig')
  const previous = globalThis.window.__dshModelCrewRoutingConfig
  try {
    plugin.apply(applyFixture.ctx)
    assert.equal(typeof globalThis.window.__dshModelCrewRoutingConfig, 'function')
    const snapshot = globalThis.window.__dshModelCrewRoutingConfig()
    assert.deepEqual(snapshot, applyFixture.form.getSnapshot())
  } finally {
    if (had) globalThis.window.__dshModelCrewRoutingConfig = previous
    else delete globalThis.window.__dshModelCrewRoutingConfig
  }
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`client checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
