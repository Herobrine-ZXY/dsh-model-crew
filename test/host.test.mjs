// Host-half behavioral tests for Model Crew.
//
// Everything here runs against the exported index.js with a mock Host context:
// no network, no filesystem, no running Host. The runtime contracts the mock
// mirrors were read from the installed DSH build:
//   - `ctx.effect(fn, label)` is a bound Cordis accessor (safe to detach).
//   - `ctx.inject(['llm'], scope => ...)` hands the callback a child context.
//   - `tools.get(name, scope?)`, `systemPrompt.getSectionOrder('TOOL_SUBAGENT')`,
//     `systemPrompt.section({ name, order, text, interpolate })`.
//   - `agentDefaultModel.currentSelection()` returns a ModelSelection. Selecting
//     the mixed route saves it as the default too, so a real default is remembered
//     per context and an empty mix falls back to a catalog model when needed.
//   - `agent.model.current()` / `agent.model.select()` back the stale mixed+effort
//     selection normalization; `ctx.on('agent/created', ({ agent }) => ...)` and
//     `ctx.get('agents').list()` are the two normalization entry points.
//   - `llm.listProviders()` returns `{ id, name }` providers and `llm.listModels()`
//     returns model catalog rows; `agentDefaultModel` and the `agents` service are
//     read through optional `ctx.get` / `ctx.on`, never injected.
//   - `subagents.startActivation(request)` returns `{ name, childId?, result, dispose? }`.
//   - LlmAdapter: `registerAdapter`, `listModels`, `resolveModelInfo`,
//     `imageRequestTarget` -> `{ width, height, maxImageBytes, imageTargetBytes }`,
//     `imageRequestPricing`, `providerRetryPolicy`, `prepareCall`, `stream`.
//     The mixed adapter advertises `{ provider, id, name: '混合模型', context:
//     { contextWindow }, inputModalities: ['text', 'image'] }`; `reasoning`,
//     `defaultMaxTokens`, `systemPromptUpdate` and `toolUpdate` stay absent, and
//     the fixed image modalities are what read_image / office / CUA gate on.
//   - Provider group and selectable row are both named 混合模型 (`PROVIDER_TITLE`
//     and `MODEL_TITLE`), so the trigger shows `混合模型` and menu hints read
//     `模型下拉 → 混合模型`.
//   - Hand-built targets may omit `effort`; route display, route validation,
//     child options and stream effort resolution all treat a missing/non-string
//     effort as unset.
//   - When the stored default is the mixed route, `apply` warms one catalog
//     fallback lookup; concurrent callers share that in-flight probe.

import assert from 'node:assert/strict'
import {
  apply,
  name,
  inject,
  MESSAGES,
  MENU_HINT,
  PSEUDO_PROVIDER,
  PSEUDO_MODEL,
  PROVIDER_TITLE,
  MODEL_TITLE,
  Config,
  MixModel,
  MixEntry,
  isMixedSelection,
  normalizeMixedSelection,
  mixOf,
  routeOf,
  deploymentTarget,
  primaryTarget,
  createCrewAdapter,
  resolveTarget,
  CAPABILITY_DIMENSIONS,
  MODEL_PROFILES,
  scoreAt,
  priorityOf,
  pickChief,
  rosterText,
} from '../index.js'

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

// --- helpers ---------------------------------------------------------------

const picked = (provider, model, effort = '') => ({ provider, model, effort })
const mixConfig = (sessionId, models) => ({ sessions: [{ sessionId, models }] })
const DEFAULT_MODELS = [
  picked('deepseek-account', 'deepseek-v4-pro', 'max'),
  picked('deepseek-account', 'deepseek-flash'),
]

const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out')
    await flush(1)
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function sessionAgent(id, extras = {}) {
  return { session: { id, header: { origin: 'user' } }, ...extras }
}

function execWith(agent, signal) {
  return signal === undefined ? { agent } : { agent, signal }
}

function execAt(id = 's1', signal = new AbortController().signal) {
  return { agent: sessionAgent(id), signal }
}

function agentWithCurrent(id, selection) {
  return { session: { id, header: { origin: 'user' } }, model: { current: () => selection } }
}

// `mixOf()` normalizes every entry to `{key, provider, model, effort: string}`, so a
// raw target object without an `effort` property cannot reach the private
// `assertRoute` / `childAgentOptions` / `stream` helpers through the exported API.
// This scoped shim makes the normalizer itself yield `effort: undefined` for one
// sentinel entry, so those `effortOf()` tolerance branches are exercised for real:
// every other string still goes through the original `String.prototype.trim`, and
// the patch is always restored in `finally`.
const EFFORTLESS = '__crew_effortless_effort__'

async function withEffortlessEffort(fn) {
  const originalTrim = String.prototype.trim
  String.prototype.trim = function (...args) {
    if (String(this) === EFFORTLESS) return undefined
    return originalTrim.apply(this, args)
  }
  try {
    return await fn()
  } finally {
    String.prototype.trim = originalTrim
  }
}

const defaultEfforts = () => ({
  'deepseek-v4-pro': ['low', 'high', 'max'],
  'deepseek-flash': ['low', 'high'],
  'gemini-3.1-pro-preview': ['off', 'low', 'medium', 'high', 'max', 'xhigh'],
  'kimi-k3.1-pro': ['low', 'high'],
})

const defaultMeta = () => ({
  context: { contextWindow: 1048576 },
  defaultMaxTokens: 32768,
  inputModalities: ['text', 'image'],
  systemPromptUpdate: 'in-history',
  toolUpdate: 'addition-only',
})

const defaultSelectionValue = () => ({
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  reasoningEffort: 'high',
})

/**
 * Minimal Host context mirroring only the surfaces index.js touches, plus
 * call recorders and knobs for the edge cases each section exercises.
 */
function makeCtx(options = {}) {
  const {
    efforts = defaultEfforts(),
    allowedProviders = ['deepseek-account', 'cephalon', 'google'],
    resolveModelInfo: customResolveModelInfo,
    llmOverrides = {},
    lateLlm = false,
    noLlm = false,
    noInject = false,
    injectThrows = false,
    loggerKind = 'factory',
    noLogger = false,
    toolsGet,
    noSectionOrder = false,
    sectionOrder = 2800,
    sectionOrderThrows = false,
    noMaxDepth = false,
    maxDepthThrows = false,
    noResolveMaxDepth = false,
    startError,
    pendingResult,
    result: resultOption,
    activationName,
    childId = 'child-1',
    noChildId = false,
    noDispose = false,
    disposeError = false,
    dispose: disposeOption,
    adapterHandleThrows = false,
    services = {},
    start,
    scope: scopeOption,
    catalog,
    agents,
    noOn = false,
    onThrows = false,
    onReturnsUndefined = false,
  } = options

  const calls = {
    registerAdapter: [],
    stream: [],
    imageTarget: [],
    imagePricing: [],
    listModels: [],
    resolveModelInfo: [],
    listProviders: 0,
    adapterHandle: 0,
    dispose: [],
    effects: [],
    toolDisposed: [],
    sectionDisposed: 0,
    loggerNames: [],
    inject: [],
    get: [],
    scopeGet: [],
    maxDepth: [],
    toolGet: [],
    sectionOrder: [],
    scopeEffect: 0,
    startAttempts: 0,
    on: [],
    off: [],
  }
  const logs = { info: [], warn: [] }
  const tools = []
  const sections = []
  const started = []
  const adapters = []

  const baseMeta = 'meta' in options ? options.meta : defaultMeta()
  const resolvedDefaultSelection = 'defaultSelection' in options ? options.defaultSelection : defaultSelectionValue()
  const resolvedAgentDefaultModel = 'agentDefaultModel' in options
    ? options.agentDefaultModel
    : { currentSelection: () => resolvedDefaultSelection }
  const resolvedCatalog = catalog === undefined
    ? {
      'deepseek-account': [
        { provider: 'deepseek-account', id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        { provider: 'deepseek-account', id: 'deepseek-flash', name: 'DeepSeek Flash' },
      ],
    }
    : catalog

  async function resolveModelInfo(provider, model, signal) {
    calls.resolveModelInfo.push({ provider, model, signal })
    if (typeof customResolveModelInfo === 'function') return customResolveModelInfo(provider, model, signal)
    // Simulate the runtime resolving this plugin's own mixed route through the
    // adapter, so the startup self-check succeeds unless a test overrides it.
    if (provider === PSEUDO_PROVIDER) {
      if (model !== PSEUDO_MODEL) throw new Error(`unknown model ${model}`)
      return { id: model, provider, name: MODEL_TITLE, context: { contextWindow: 1048576 } }
    }
    if (!allowedProviders.includes(provider)) throw new Error(`unknown provider ${provider}`)
    const spec = efforts[model]
    if (spec === undefined) throw new Error(`unknown model ${model}`)
    const ids = Array.isArray(spec) ? spec : (Array.isArray(spec.ids) ? spec.ids : [])
    const defaultEffort = Array.isArray(spec) ? ids[0] : spec.defaultEffort
    return {
      id: model,
      ...(baseMeta === null || baseMeta === undefined ? {} : baseMeta),
      reasoning: { efforts: ids.map(id => ({ id, name: id })), defaultEffort },
    }
  }

  const llm = {
    resolveModelInfo,
    listModels(provider) {
      calls.listModels.push(provider)
      if (provider === PSEUDO_PROVIDER) return [{ provider, id: PSEUDO_MODEL, name: MODEL_TITLE }]
      const models = resolvedCatalog !== null && typeof resolvedCatalog === 'object'
        ? resolvedCatalog[provider]
        : undefined
      return Array.isArray(models) ? models : []
    },
    registerAdapter(providers, adapter) {
      const entry = { providers, adapter }
      adapters.push(entry)
      calls.registerAdapter.push(entry)
      return () => {
        calls.adapterHandle += 1
        if (adapterHandleThrows) throw new Error('release failed')
      }
    },
    async *stream(forwarded) {
      calls.stream.push(forwarded)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    imageRequestTarget(provider, model, image) {
      calls.imageTarget.push({ provider, model, image })
      return { width: 100, height: 50, maxImageBytes: 7, imageTargetBytes: 6, provider, model }
    },
    imageRequestPricing(provider, model) {
      calls.imagePricing.push({ provider, model })
      return { provider, model, kind: 'priced' }
    },
    listProviders() {
      calls.listProviders += 1
      return [
        { id: PSEUDO_PROVIDER, name: PROVIDER_TITLE },
        ...Object.keys(resolvedCatalog !== null && typeof resolvedCatalog === 'object' ? resolvedCatalog : {})
          .map(id => ({ id, name: id })),
      ]
    },
    ...llmOverrides,
  }

  function getService(service) {
    if (Object.prototype.hasOwnProperty.call(services, service)) return services[service]
    if (service === 'llm') return noLlm ? undefined : llm
    if (service === 'agentDefaultModel') return resolvedAgentDefaultModel
    if (service === 'agents') return agents
    return undefined
  }

  const subagents = {
    resolveMaxDepth(...args) {
      calls.maxDepth.push({ args, self: this })
      if (maxDepthThrows) throw new Error('maxDepth exploded')
      if (noMaxDepth) return undefined
      return 'maxDepth' in options ? options.maxDepth : 4
    },
    async startActivation(request) {
      started.push(request)
      calls.startAttempts += 1
      if (typeof start === 'function') return await start(request, { calls, started })
      if (startError !== undefined) {
        const value = typeof startError === 'function' ? startError(request) : startError
        throw value instanceof Error ? value : new Error(String(value))
      }
      let resultValue
      if (pendingResult !== undefined && pendingResult !== null) {
        resultValue = new Promise((resolve, reject) => {
          pendingResult.resolve = resolve
          pendingResult.reject = reject
        })
      } else if ('result' in options) {
        resultValue = typeof resultOption === 'function' ? resultOption(request) : resultOption
      } else {
        const effort = request.agentOptions.reasoningEffort
        resultValue = Promise.resolve({
          output: [{
            type: 'text',
            text: `answer from ${request.agentOptions.provider}/${request.agentOptions.model}${effort === undefined ? '' : `@${effort}`}`,
          }],
          stopReason: 'completed',
        })
      }
      const activation = {
        name: activationName ?? request.name ?? 'crew-child',
        result: resultValue,
      }
      if (!noChildId && childId !== undefined) activation.childId = childId
      if (!noDispose) {
        activation.dispose = async () => {
          calls.dispose.push(request)
          if (disposeError) throw new Error('dispose failed')
          if (typeof disposeOption === 'function') await disposeOption(request)
        }
      }
      return activation
    },
  }

  const toolsService = {
    register(definition) {
      tools.push(definition)
      return () => { calls.toolDisposed.push(definition.name) }
    },
    get(toolName, scope) {
      calls.toolGet.push({ name: toolName, scope })
      if (typeof toolsGet === 'function') return toolsGet(toolName, scope, tools)
      return tools.find(definition => definition.name === toolName)
    },
  }
  if (noResolveMaxDepth) delete subagents.resolveMaxDepth

  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => { calls.sectionDisposed += 1 }
    },
  }
  if (!noSectionOrder) {
    systemPrompt.getSectionOrder = sectionName => {
      calls.sectionOrder.push(sectionName)
      if (sectionOrderThrows) throw new Error('section order failed')
      return sectionOrder
    }
  }

  const effect = (fn, label) => {
    const entry = { label, cleanup: undefined }
    calls.effects.push(entry)
    const result = fn()
    const cleanup = typeof result === 'function' ? result : () => {}
    entry.cleanup = cleanup
    return cleanup
  }

  const defaultScope = {
    get(service) {
      calls.scopeGet.push(service)
      return getService(service)
    },
    effect(fn, label) {
      calls.scopeEffect += 1
      return effect(fn, label)
    },
  }
  const scope = 'scope' in options ? options.scope : defaultScope

  let fireInjected
  const injectFn = (deps, callback) => {
    calls.inject.push(Array.isArray(deps) ? [...deps] : deps)
    if (injectThrows) throw new Error('inject failed')
    if (lateLlm) {
      fireInjected = overrideScope => callback(overrideScope === undefined ? scope : overrideScope)
      return () => {}
    }
    const wanted = Array.isArray(deps) ? deps.includes('llm') : deps === 'llm'
    if (wanted && !noLlm) callback(scope)
    return () => {}
  }

  function get(service) {
    calls.get.push(service)
    return getService(service)
  }

  const loggerSink = {
    info: message => { logs.info.push(String(message)) },
    warn: message => { logs.warn.push(String(message)) },
  }

  const ctx = {
    effect,
    get,
    tools: toolsService,
    systemPrompt,
    subagents,
    ...(noInject ? {} : { inject: injectFn }),
  }
  if (!noOn) {
    ctx.on = (event, handler) => {
      calls.on.push({ event, handler })
      if (onThrows) throw new Error('on failed')
      if (onReturnsUndefined) return undefined
      return () => { calls.off.push(event) }
    }
  }
  if (!noLogger) {
    ctx.logger = loggerKind === 'object'
      ? loggerSink
      : tag => {
        calls.loggerNames.push(tag)
        return loggerSink
      }
  }

  return {
    ctx,
    tools,
    sections,
    started,
    adapters,
    calls,
    logs,
    llm,
    scope,
    fireInjected(overrideScope) {
      if (typeof fireInjected !== 'function') throw new Error('ctx.inject callback was never registered')
      fireInjected(overrideScope)
    },
  }
}

/** Apply the plugin and expose the registered tools by name. */
function setup(options = {}) {
  const { models, config, ...ctxOptions } = options
  const state = makeCtx(ctxOptions)
  const resolvedConfig = config !== undefined
    ? config
    : mixConfig('s1', models !== undefined ? models : DEFAULT_MODELS)
  apply(state.ctx, resolvedConfig)
  const findTool = definitionName => state.tools.find(definition => definition.name === definitionName)
  return {
    ...state,
    config: resolvedConfig,
    tool: findTool,
    list: findTool('crew_list'),
    ask: findTool('crew_ask'),
    spawn: findTool('crew_spawn'),
  }
}

/** Build the adapter directly (no apply/registration) for unit-level checks. */
function adapterState(options = {}) {
  const { models, config, ...ctxOptions } = options
  const state = makeCtx(ctxOptions)
  const resolvedConfig = config !== undefined
    ? config
    : mixConfig('s1', models !== undefined ? models : DEFAULT_MODELS)
  return { ...state, config: resolvedConfig, adapter: createCrewAdapter(state.ctx, resolvedConfig) }
}

// ── 1. Registration surface and Config schema ──────────────────────────────

check('plugin name is model-crew', () => assert.equal(name, 'model-crew'))

check('inject declares hard services and no client slot service', () => {
  assert.ok(Array.isArray(inject))
  assert.deepEqual(inject, ['tools', 'subagents', 'systemPrompt'])
  assert.equal(inject.includes('slots'), false)
})

check('user-facing naming uses 混合模型 for the provider, the row and the menu hint', () => {
  assert.equal(PROVIDER_TITLE, '混合模型')
  assert.equal(MODEL_TITLE, '混合模型')
  assert.equal(MENU_HINT, '模型下拉 → 混合模型')
  assert.ok(MESSAGES.emptyMix.includes('「模型下拉 → 混合模型」'))
  assert.ok(MESSAGES.noTarget.includes('「模型下拉 → 混合模型」'))
  for (const message of [MESSAGES.emptyMix, MESSAGES.noTarget, MESSAGES.noLlm]) {
    assert.equal(message.includes('自定义'), false, message)
    assert.equal(message.includes('混合模型 → 混合模型'), false, message)
  }
  assert.equal(MESSAGES.noLlm, '混合模型需要 LLM 服务来转发请求。')
})

{
  const state = setup()

  check('apply registers exactly the three crew tools in order', () => {
    assert.deepEqual(state.tools.map(definition => definition.name), ['crew_list', 'crew_ask', 'crew_spawn'])
  })

  check('apply registers one prompt section named tool:crew', () => {
    assert.equal(state.sections.length, 1)
    assert.equal(state.sections[0].name, 'tool:crew')
    assert.equal(state.sections[0].interpolate, false)
  })

  check('prompt section order is TOOL_SUBAGENT + 10', () => {
    assert.deepEqual(state.calls.sectionOrder, ['TOOL_SUBAGENT'])
    assert.equal(state.sections[0].order, 2810)
  })

  check('each tool has a description, parameter schema, output and concurrency flag', () => {
    for (const definition of state.tools) {
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.description.length > 20)
      assert.equal(definition.parameters.type, 'object')
      assert.equal(typeof definition.parameters.properties, 'object')
      assert.deepEqual(definition.output.schema, { type: 'string' })
      assert.equal(typeof definition.output.render, 'function')
      assert.deepEqual(definition.output.render({}, 'hello'), [{ type: 'text', text: 'hello' }])
      assert.equal(typeof definition.isConcurrencySafe, 'function')
      assert.equal(definition.isConcurrencySafe({}), true)
      assert.equal(typeof definition.execute, 'function')
    }
  })

  check('tool parameter requirements match the documented arguments', () => {
    const byName = new Map(state.tools.map(definition => [definition.name, definition]))
    assert.deepEqual(byName.get('crew_list').parameters.required ?? [], [])
    assert.deepEqual(byName.get('crew_ask').parameters.required, ['model', 'prompt'])
    assert.deepEqual(byName.get('crew_spawn').parameters.required, ['model', 'prompt', 'description'])
    assert.deepEqual(Object.keys(byName.get('crew_ask').parameters.properties).sort(), ['description', 'model', 'prompt'])
    assert.deepEqual(Object.keys(byName.get('crew_spawn').parameters.properties).sort(), ['cwd', 'description', 'model', 'name', 'prompt'])
  })

  check('tools render non-string values as text', () => {
    for (const definition of state.tools) {
      assert.deepEqual(definition.output.render({}, 42), [{ type: 'text', text: '42' }])
      assert.deepEqual(definition.output.render({}, null), [{ type: 'text', text: 'null' }])
    }
  })

  check('apply is independent of client slots', () => {
    assert.equal('slots' in state.ctx, false)
    assert.equal(state.tools.length, 3)
    assert.equal(state.sections.length, 1)
    assert.equal(state.adapters.length, 1)
  })
}

check('prompt section order falls back to 2810 when getSectionOrder throws', () => {
  const state = makeCtx({ sectionOrderThrows: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.sections[0].order, 2810)
  assert.deepEqual(state.calls.sectionOrder, ['TOOL_SUBAGENT'])
})

check('prompt section order falls back to 2810 when getSectionOrder is missing', () => {
  const state = makeCtx({ noSectionOrder: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.sections[0].order, 2810)
})

await checkAsync('apply without an explicit config registers tools and reports the empty mix', async () => {
  const state = makeCtx()
  apply(state.ctx)
  assert.equal(state.tools.length, 3)
  const list = state.tools.find(definition => definition.name === 'crew_list')
  const text = await list.execute({}, execAt('s1'))
  assert.equal(text, MESSAGES.emptyMix)
})

check('Config parses the legacy sessions shape and defaults MixModel.effort to empty', () => {
  const parsed = Config({
    sessions: [{ sessionId: 's1', models: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro' }] }],
  })
  assert.deepEqual(parsed.sessions.get(), [{
    sessionId: 's1',
    models: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: '' }],
  }])
})

check('MixModel and MixEntry defaults are empty strings and an empty list', () => {
  assert.deepEqual(MixModel({}), { provider: '', model: '', effort: '' })
  assert.deepEqual(MixEntry({}), { sessionId: '', models: [] })
  assert.deepEqual(MixModel({ provider: 'p', model: 'm', effort: 'high' }), { provider: 'p', model: 'm', effort: 'high' })
})

check('Config accepts unknown fields without failing', () => {
  const parsed = Config({
    junk: true,
    sessions: [{ sessionId: 's1', extra: 1, models: [{ provider: 'p', model: 'm', legacy: 'x' }] }],
  })
  const sessions = parsed.sessions.get()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].models[0].effort, '')
  assert.equal(sessions[0].models[0].legacy, 'x')
  assert.equal(sessions[0].extra, 1)
  assert.equal(parsed.junk, true)
})

check('Config exposes sessions as a volatile getter', () => {
  const parsed = Config({ sessions: [{ sessionId: 's1', models: [{ provider: 'p', model: 'm' }] }] })
  assert.equal(Array.isArray(parsed.sessions), false)
  assert.equal(typeof parsed.sessions.get, 'function')
  assert.equal(parsed.sessions.get().length, 1)
})

// ── 2. Chief priority, priorityOf, pickChief, rosterText, scoreAt ───────────

const PRIORITY_CHAIN = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-3.1-pro-preview',
  'grok-5',
  'grok-4',
  'deepseek-v4-pro',
  'deepseek-flash',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'claude-opus-5.5',
  'claude-fable-5.1',
  'claude-opus-5',
  'claude-sonnet-5.5',
  'claude-haiku-5.5',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2',
  'qwen-3.6-max',
  'qwen-3.6',
  'qwen-3',
  'glm-5.3-flashx',
  'glm-5.3',
  'glm-5.2',
  'gpt-5.6',
  'gpt-5',
  'o3',
  'o4-mini',
]

check('priority follows Gemini 4/3 → Grok → DeepSeek Pro/Flash → GPT → Claude → Kimi → Qwen → GLM', () => {
  const ranks = PRIORITY_CHAIN.map(priorityOf)
  assert.deepEqual(ranks, [...Array(PRIORITY_CHAIN.length).keys()])
  assert.ok(priorityOf('gemini-3.1-pro-preview') < priorityOf('grok-5'))
  assert.ok(priorityOf('grok-4') < priorityOf('deepseek-v4-pro'))
  assert.ok(priorityOf('deepseek-v4-pro') < priorityOf('deepseek-flash'))
  assert.ok(priorityOf('deepseek-flash') < priorityOf('gpt-6.2-astra'))
  assert.ok(priorityOf('gpt-6.2-astra') < priorityOf('claude-opus-5.5'))
  assert.ok(priorityOf('claude-haiku-5.5') < priorityOf('kimi-k3.1-pro'))
  assert.ok(priorityOf('kimi-k2') < priorityOf('qwen-3.6-max'))
  assert.ok(priorityOf('qwen-3') < priorityOf('glm-5.3-flashx'))
  assert.ok(priorityOf('glm-5.2') < priorityOf('gpt-5.6'))
  assert.ok(priorityOf('gpt-5') < priorityOf('some-unranked-model'))
  assert.ok(priorityOf('gemini-4-neon') < priorityOf('gemini-4-carbon'))
  assert.ok(priorityOf('gemini-4-hydrogen') < priorityOf('gemini-3.1-pro-preview'))
  assert.ok(priorityOf('gpt-6.2-astra') < priorityOf('gpt-5.6'))
  assert.ok(priorityOf('gpt-6-sol') < priorityOf('claude-fable-5.1'))
  assert.ok(priorityOf('glm-5.3-flashx') < priorityOf('gpt-5.6'))
  assert.ok(priorityOf('o3') < priorityOf('o4-mini'))
})

check('priorityOf is case-insensitive and recognizes family variants', () => {
  assert.equal(priorityOf('GEMINI-4-NEON'), priorityOf('gemini-4-neon'))
  assert.equal(priorityOf('gemini-4-neon-preview'), 0)
  assert.equal(priorityOf('deepseek-v4.1-pro'), priorityOf('deepseek-v4-pro'))
  assert.equal(priorityOf('o3-mini'), priorityOf('o3'))
  assert.equal(priorityOf('o4-mini-high'), priorityOf('o4-mini'))
  assert.equal(priorityOf('gemini-3.5-pro'), priorityOf('gemini-3.1-pro-preview'))
})

check('models outside the table tie at the end', () => {
  const rank = priorityOf('mystery-a')
  assert.equal(rank, priorityOf('mystery-b'))
  assert.equal(rank, priorityOf(''))
  assert.equal(rank, priorityOf(undefined))
  assert.equal(rank, priorityOf(null))
  assert.ok(PRIORITY_CHAIN.every(id => priorityOf(id) < rank))
})

check('pickChief returns undefined for an empty or missing mix', () => {
  assert.equal(pickChief([]), undefined)
  assert.equal(pickChief(undefined), undefined)
  assert.equal(pickChief(null), undefined)
})

check('pickChief prefers priority over tick order', () => {
  assert.equal(pickChief([picked('p', 'deepseek-flash'), picked('p', 'deepseek-v4-pro')]).model, 'deepseek-v4-pro')
  assert.equal(pickChief([picked('p', 'deepseek-v4-pro'), picked('p', 'grok-4')]).model, 'grok-4')
  assert.equal(pickChief([picked('p', 'grok-5'), picked('p', 'gemini-3.1-pro-preview')]).model, 'gemini-3.1-pro-preview')
  assert.equal(pickChief([picked('p', 'gemini-4-carbon'), picked('p', 'gemini-4-neon')]).model, 'gemini-4-neon')
})

check('pickChief keeps tick order for ties and returns the entry itself', () => {
  const first = picked('p', 'mystery-a')
  const second = picked('p', 'mystery-b')
  const mix = [first, second]
  assert.equal(pickChief(mix), first)
  const sameRankA = picked('p', 'gemini-3.1-pro-preview')
  const sameRankB = picked('p', 'gemini-3.5-pro')
  assert.equal(pickChief([sameRankA, sameRankB]), sameRankA)
  assert.deepEqual(mix, [first, second])
})

check('pickChief accepts entries without an effort field', () => {
  assert.equal(pickChief([{ provider: 'p', model: 'deepseek-flash' }]).model, 'deepseek-flash')
})

check('rosterText puts the chief first and labels chief and members', () => {
  const mix = [picked('deepseek-account', 'deepseek-flash'), picked('deepseek-account', 'deepseek-v4-pro', 'max')]
  const lines = rosterText(mix).split('\n')
  assert.ok(lines[0].startsWith('- deepseek-v4-pro → deepseek-account/deepseek-v4-pro @ max | 总理（orchestrator） | 强项：'))
  assert.ok(lines[1].startsWith('- deepseek-flash → deepseek-account/deepseek-flash | 成员 | 强项：'))
})

check('rosterText includes strengths, weaknesses and routes', () => {
  const mix = [picked('deepseek-account', 'deepseek-v4-pro', 'max'), picked('deepseek-account', 'deepseek-flash')]
  const text = rosterText(mix)
  assert.match(text, /总理（orchestrator）/)
  assert.match(text, /强项：语言理解、数学推理/)
  assert.match(text, /弱项：多模态/)
  assert.match(text, /强项：语言理解、代码生成、工具调用/)
  assert.match(text, /deepseek-account\/deepseek-v4-pro @ max/)
})

check('rosterText routes every capability dimension to the best model in the mix', () => {
  const mix = [picked('deepseek-account', 'deepseek-v4-pro'), picked('deepseek-account', 'deepseek-flash')]
  const text = rosterText(mix)
  assert.match(text, /能力路由（按维度选当前名单里最强的一个）：/)
  for (const dimension of CAPABILITY_DIMENSIONS) {
    assert.ok(text.includes(`- ${dimension} → `), `missing routing line for ${dimension}`)
  }
  assert.ok(text.includes('- 数学推理 → deepseek-v4-pro'))
  assert.ok(text.includes('- 代码生成 → deepseek-flash'))
  assert.ok(text.includes('- 工具调用 → deepseek-flash'))
  assert.ok(text.includes('- 语言理解 → deepseek-v4-pro'))
  assert.ok(text.includes('- 多模态 → 当前名单无合适模型'))
})

check('rosterText handles models outside the profile table', () => {
  const text = rosterText([picked('p', 'unknown-x'), picked('p', 'mystery-y')])
  const lines = text.split('\n')
  assert.ok(lines[0].startsWith('- unknown-x → p/unknown-x | 总理（orchestrator） | 强项：无突出强项'))
  assert.ok(lines[1].startsWith('- mystery-y → p/mystery-y | 成员 | 强项：无突出强项'))
  assert.equal(text.includes('弱项：'), false)
  assert.ok(text.includes('- 多模态 → unknown-x'))
})

check('rosterText does not mutate the mix order', () => {
  const mix = [picked('deepseek-account', 'deepseek-flash'), picked('deepseek-account', 'deepseek-v4-pro')]
  const snapshot = mix.map(target => target.model)
  rosterText(mix)
  assert.deepEqual(mix.map(target => target.model), snapshot)
})

check('scoreAt moves with effort around the high baseline and clamps to 1-5', () => {
  const pro = MODEL_PROFILES.find(profile => profile.match.test('deepseek-v4-pro'))
  assert.ok(pro)
  assert.equal(scoreAt(pro, '代码生成', 'high'), 4)
  assert.equal(scoreAt(pro, '代码生成', 'low'), 3.7)
  assert.equal(scoreAt(pro, '代码生成', 'off'), 3.3)
  assert.equal(scoreAt(pro, '代码生成', 'max'), 4.4)
  assert.equal(scoreAt(pro, '数学推理', 'high'), 5)
  assert.equal(scoreAt(pro, '数学推理', 'max'), 5)
  assert.equal(scoreAt(pro, '多模态', 'off'), 1.3)
  assert.equal(scoreAt({ scores: { x: 1 }, effortGain: 1 }, 'x', 'off'), 1)
  assert.equal(scoreAt({ scores: { x: 5 }, effortGain: 1 }, 'x', 'max'), 5)
  assert.equal(scoreAt({ scores: { x: 3 } }, 'x', 'high'), 3)
})

check('scoreAt treats unknown efforts like max and missing dimensions like 3', () => {
  const profile = { scores: { x: 4 }, effortGain: 0.35 }
  assert.equal(scoreAt(profile, 'x', 'weird'), scoreAt(profile, 'x', 'max'))
  assert.equal(scoreAt({ scores: {} }, 'not-there', 'high'), 3)
})

check('capability dimensions and model profiles are well formed', () => {
  assert.equal(CAPABILITY_DIMENSIONS.length, 12)
  assert.ok(MODEL_PROFILES.length >= 30)
  for (const profile of MODEL_PROFILES) {
    assert.equal(typeof profile.priority, 'number')
    assert.equal(typeof profile.evidence, 'string')
    for (const dimension of CAPABILITY_DIMENSIONS) {
      const score = profile.scores[dimension]
      assert.ok(Number.isFinite(score) && score >= 1 && score <= 5, `${profile.match} ${dimension}`)
    }
  }
})

// ── 3. mixOf ────────────────────────────────────────────────────────────────

check('mixOf reads only the requested session', () => {
  const config = {
    sessions: [
      { sessionId: 's1', models: [picked('p1', 'm1')] },
      { sessionId: 's2', models: [picked('p2', 'm2')] },
    ],
  }
  assert.deepEqual(mixOf(config, 's1').map(target => target.model), ['m1'])
  assert.deepEqual(mixOf(config, 's2').map(target => target.model), ['m2'])
  assert.deepEqual(mixOf(config, 's3'), [])
})

check('mixOf unwraps a volatile config reference through .get()', () => {
  const config = { sessions: { get: () => [{ sessionId: 's1', models: [picked('p', 'm')] }] } }
  assert.deepEqual(mixOf(config, 's1'), [{ key: 'p/m', provider: 'p', model: 'm', effort: '' }])
})

check('mixOf reads a Config-parsed volatile wrapper', () => {
  const parsed = Config({ sessions: [{ sessionId: 's1', models: [{ provider: 'p', model: 'm' }] }] })
  assert.deepEqual(mixOf(parsed, 's1'), [{ key: 'p/m', provider: 'p', model: 'm', effort: '' }])
})

check('mixOf skips malformed entries and trims provider, model and effort', () => {
  const config = mixConfig('s1', [
    null,
    5,
    'text',
    { provider: '', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p', model: '   ' },
    { provider: 123, model: 'm' },
    { provider: 'p', model: 42 },
    { provider: ' p ', model: ' m ', effort: ' high ' },
  ])
  assert.deepEqual(mixOf(config, 's1'), [{ key: 'p/m', provider: 'p', model: 'm', effort: 'high' }])
})

check('mixOf deduplicates routes and the first entry wins', () => {
  const config = mixConfig('s1', [
    { provider: 'p', model: 'm1', effort: 'low' },
    { provider: 'p', model: 'm1', effort: 'max' },
    { provider: 'p', model: 'm2', effort: 'high' },
  ])
  assert.deepEqual(mixOf(config, 's1').map(target => [target.model, target.effort]), [['m1', 'low'], ['m2', 'high']])
})

check('mixOf deduplicates after trimming and treats non-string effort as unset', () => {
  const config = mixConfig('s1', [
    { provider: ' p ', model: ' m ', effort: 9 },
    { provider: 'p', model: 'm', effort: 'high' },
  ])
  assert.deepEqual(mixOf(config, 's1'), [{ key: 'p/m', provider: 'p', model: 'm', effort: '' }])
})

check('mixOf rejects non-string and empty session ids', () => {
  const config = mixConfig('s1', [picked('p', 'm')])
  for (const sessionId of [undefined, null, '', 123, {}, []]) {
    assert.deepEqual(mixOf(config, sessionId), [], `sessionId ${String(sessionId)}`)
  }
})

check('mixOf tolerates missing or malformed config shapes', () => {
  for (const config of [undefined, null, {}, { sessions: null }, { sessions: 'nope' }, { sessions: { get: () => 'nope' } }]) {
    assert.deepEqual(mixOf(config, 's1'), [])
  }
  assert.deepEqual(mixOf({ sessions: [{ sessionId: 's1', models: 'nope' }] }, 's1'), [])
  assert.deepEqual(mixOf({ sessions: [{ sessionId: 's1', models: null }] }, 's1'), [])
})

check('mixOf skips non-object session entries and uses the first matching session entry', () => {
  const config = {
    sessions: [
      null,
      42,
      { sessionId: 's0', models: [] },
      { sessionId: 's1', models: [picked('p', 'm1')] },
      { sessionId: 's1', models: [picked('p', 'm2')] },
    ],
  }
  assert.deepEqual(mixOf(config, 's1').map(target => target.model), ['m1'])
})

check('mixOf returns detached entries carrying a route key', () => {
  const config = mixConfig('s1', [picked('p', 'm', 'high')])
  const first = mixOf(config, 's1')
  assert.deepEqual(first, [{ key: 'p/m', provider: 'p', model: 'm', effort: 'high' }])
  first[0].model = 'mutated'
  assert.deepEqual(mixOf(config, 's1')[0].model, 'm')
})

// ── 4. deploymentTarget and primaryTarget ──────────────────────────────────

check('deploymentTarget reads the deployment default selection', () => {
  const { ctx } = makeCtx()
  assert.deepEqual(deploymentTarget(ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' })
})

check('deploymentTarget trims the selection and its reasoning effort', () => {
  const { ctx } = makeCtx({
    defaultSelection: { provider: ' deepseek-account ', model: ' deepseek-flash ', reasoningEffort: ' high ' },
  })
  assert.deepEqual(deploymentTarget(ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' })
})

check('deploymentTarget ignores missing or non-string reasoning effort', () => {
  for (const selection of [
    { provider: 'deepseek-account', model: 'deepseek-flash' },
    { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 5 },
    { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '   ' },
  ]) {
    const { ctx } = makeCtx({ defaultSelection: selection })
    assert.equal(deploymentTarget(ctx).effort, '')
  }
})

check('deploymentTarget rejects incomplete selections', () => {
  for (const selection of [
    {},
    { provider: 'p' },
    { model: 'm' },
    { provider: '', model: 'm' },
    { provider: 'p', model: '   ' },
    null,
    undefined,
  ]) {
    const { ctx } = makeCtx({ defaultSelection: selection })
    assert.equal(deploymentTarget(ctx), undefined)
  }
})

check('deploymentTarget ignores the mixed route as a deployment default', () => {
  for (const selection of [
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'high' },
    { provider: PSEUDO_PROVIDER, model: 'something-else' },
  ]) {
    const { ctx } = makeCtx({ defaultSelection: selection })
    assert.equal(deploymentTarget(ctx), undefined)
  }
})

check('deploymentTarget survives a throwing or missing currentSelection', () => {
  const throwing = makeCtx({ agentDefaultModel: { currentSelection() { throw new Error('no default') } } })
  assert.equal(deploymentTarget(throwing.ctx), undefined)
  const missingFn = makeCtx({ agentDefaultModel: {} })
  assert.equal(deploymentTarget(missingFn.ctx), undefined)
  const noService = makeCtx({ agentDefaultModel: undefined })
  assert.equal(deploymentTarget(noService.ctx), undefined)
})

check('deploymentTarget returns undefined without a context or a default model service', () => {
  assert.equal(deploymentTarget(undefined), undefined)
  assert.equal(deploymentTarget(null), undefined)
  assert.equal(deploymentTarget({}), undefined)
})

check('primaryTarget uses the chief instead of the deployment default', () => {
  const { ctx } = makeCtx()
  const config = mixConfig('s1', [picked('deepseek-account', 'deepseek-flash'), picked('deepseek-account', 'deepseek-v4-pro', 'max')])
  const target = primaryTarget(ctx, config, 's1')
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-v4-pro')
  assert.equal(target.effort, 'max')
  assert.equal(target.key, 'deepseek-account/deepseek-v4-pro')
})

check('primaryTarget keeps the chief effort rather than the deployment effort', () => {
  const { ctx } = makeCtx()
  const config = mixConfig('s1', [picked('deepseek-account', 'deepseek-flash')])
  const target = primaryTarget(ctx, config, 's1')
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-flash')
  assert.equal(target.effort, '')
})

check('primaryTarget uses the deployment default when the session has no mix', () => {
  const { ctx } = makeCtx({ defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'medium' } })
  const expected = { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'medium' }
  assert.deepEqual(primaryTarget(ctx, { sessions: [] }, 's1'), expected)
  assert.deepEqual(primaryTarget(ctx, mixConfig('s1', [picked('deepseek-account', 'deepseek-v4-pro')]), 's2'), expected)
  assert.deepEqual(primaryTarget(ctx, mixConfig('s1', [picked('deepseek-account', 'deepseek-v4-pro')]), undefined), expected)
})

check('primaryTarget returns undefined when neither mix nor deployment default exists', () => {
  const none = makeCtx({ agentDefaultModel: undefined })
  assert.equal(primaryTarget(none.ctx, { sessions: [] }, 's1'), undefined)
  const mixedDefault = makeCtx({ defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL } })
  assert.equal(primaryTarget(mixedDefault.ctx, { sessions: [] }, 's1'), undefined)
})

check('primaryTarget reads the mix from a Config-parsed volatile wrapper', () => {
  const { ctx } = makeCtx()
  const parsed = Config({
    sessions: [{ sessionId: 's1', models: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' }] }],
  })
  const target = primaryTarget(ctx, parsed, 's1')
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-v4-pro')
  assert.equal(target.effort, 'high')
})

check('deploymentTarget remembers the last real default when the stored selection becomes the mixed route', () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = makeCtx({ agentDefaultModel: { currentSelection: () => selection } })
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' })
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' })
  selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: ' low ' }
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'low' })
})

check('deploymentTarget keeps using the remembered default when the default service later throws', () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  let broken = false
  const state = makeCtx({
    agentDefaultModel: {
      currentSelection() {
        if (broken) throw new Error('default service down')
        return selection
      },
    },
  })
  assert.equal(deploymentTarget(state.ctx).model, 'deepseek-v4-pro')
  broken = true
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' })
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  broken = false
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' })
})

check('a fresh context with a mixed default has no remembered real default', () => {
  const state = makeCtx({ defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL } })
  assert.equal(deploymentTarget(state.ctx), undefined)
  assert.equal(primaryTarget(state.ctx, { sessions: [] }, 's1'), undefined)
})

check('primaryTarget returns the remembered real default when the stored default is the mixed route', () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = makeCtx({ agentDefaultModel: { currentSelection: () => selection } })
  deploymentTarget(state.ctx)
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const target = primaryTarget(state.ctx, { sessions: [] }, 's1')
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-v4-pro')
  assert.equal(target.effort, 'high')
  assert.equal(target.key, undefined)
})

check('primaryTarget prefers a non-empty mix over a remembered real default', () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const state = makeCtx({ agentDefaultModel: { currentSelection: () => selection } })
  deploymentTarget(state.ctx)
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const target = primaryTarget(state.ctx, mixConfig('s1', [picked('deepseek-account', 'deepseek-v4-pro', 'max')]), 's1')
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-v4-pro')
  assert.equal(target.effort, 'max')
  assert.equal(target.key, 'deepseek-account/deepseek-v4-pro')
})

check('isMixedSelection only accepts the exact model-crew/mixed pair', () => {
  assert.equal(isMixedSelection({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }), true)
  assert.equal(isMixedSelection({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' }), true)
  assert.equal(isMixedSelection({ provider: PSEUDO_PROVIDER, model: 'other' }), false)
  assert.equal(isMixedSelection({ provider: 'other', model: PSEUDO_MODEL }), false)
  assert.equal(isMixedSelection(undefined), false)
  assert.equal(isMixedSelection(null), false)
})

function mixedAgent(selection, options = {}) {
  let current = selection
  const selects = []
  const agent = {
    model: {
      current: () => {
        if (options.currentThrows) throw new Error('current failed')
        return current
      },
      select: next => {
        if (options.selectThrows) throw new Error('select failed')
        selects.push(next)
        current = next
      },
    },
  }
  return { agent, selects }
}

check('normalizeMixedSelection strips a stale effort from a mixed selection', () => {
  const { agent, selects } = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' })
  assert.equal(normalizeMixedSelection(agent), true)
  assert.deepEqual(selects, [{ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }])
  assert.equal('reasoningEffort' in selects[0], false)
})

check('normalizeMixedSelection leaves selections without a stale effort alone', () => {
  for (const selection of [
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: '' },
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 5 },
    { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
    null,
    undefined,
  ]) {
    const { agent, selects } = mixedAgent(selection)
    assert.equal(normalizeMixedSelection(agent), false, JSON.stringify(selection))
    assert.equal(selects.length, 0)
  }
})

check('normalizeMixedSelection tolerates missing or throwing agent APIs', () => {
  assert.equal(normalizeMixedSelection(undefined), false)
  assert.equal(normalizeMixedSelection(null), false)
  assert.equal(normalizeMixedSelection({}), false)
  assert.equal(normalizeMixedSelection({
    model: { current: () => ({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' }) },
  }), false)
  assert.equal(normalizeMixedSelection({ model: { select: () => {} } }), false)
  const throwingCurrent = mixedAgent(
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' },
    { currentThrows: true },
  )
  assert.equal(normalizeMixedSelection(throwingCurrent.agent), false)
  const throwingSelect = mixedAgent(
    { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' },
    { selectThrows: true },
  )
  assert.equal(normalizeMixedSelection(throwingSelect.agent), false)
})

// ── 5. resolveTarget ────────────────────────────────────────────────────────

const targetMix = [
  picked('deepseek-account', 'deepseek-v4-pro', 'max'),
  picked('deepseek-account', 'deepseek-flash'),
  picked('cephalon', 'kimi-k3.1-pro'),
  picked('google', 'gemini-3.1-pro-preview', 'high'),
]

check('resolveTarget matches an exact model id case-insensitively', () => {
  assert.equal(resolveTarget(targetMix, 'deepseek-v4-pro').model, 'deepseek-v4-pro')
  assert.equal(resolveTarget(targetMix, 'DEEPSEEK-V4-PRO').model, 'deepseek-v4-pro')
  assert.equal(resolveTarget(targetMix, '  kimi-k3.1-pro  ').model, 'kimi-k3.1-pro')
})

check('resolveTarget matches a provider/model route case-insensitively', () => {
  assert.equal(resolveTarget(targetMix, 'deepseek-account/deepseek-flash').model, 'deepseek-flash')
  assert.equal(resolveTarget(targetMix, 'DEEPSEEK-ACCOUNT/DEEPSEEK-V4-PRO').model, 'deepseek-v4-pro')
  assert.equal(resolveTarget(targetMix, ' deepseek-account/deepseek-flash ').model, 'deepseek-flash')
})

check('resolveTarget accepts a unique model or route fragment', () => {
  assert.equal(resolveTarget(targetMix, 'v4-pro').model, 'deepseek-v4-pro')
  assert.equal(resolveTarget(targetMix, 'kimi').model, 'kimi-k3.1-pro')
  assert.equal(resolveTarget(targetMix, 'KIMI').model, 'kimi-k3.1-pro')
  assert.equal(resolveTarget(targetMix, 'gemini-3.1').model, 'gemini-3.1-pro-preview')
  assert.equal(resolveTarget(targetMix, 'flash').model, 'deepseek-flash')
})

check('resolveTarget accepts a unique provider name', () => {
  assert.equal(resolveTarget(targetMix, 'cephalon').model, 'kimi-k3.1-pro')
  assert.equal(resolveTarget(targetMix, 'google').model, 'gemini-3.1-pro-preview')
})

check('resolveTarget works on hand-built entries without a route key or effort', () => {
  const handBuilt = [{ provider: 'p', model: 'm' }]
  assert.equal(resolveTarget(handBuilt, 'p/m'), handBuilt[0])
  assert.equal(resolveTarget(handBuilt, 'm'), handBuilt[0])
  assert.equal(resolveTarget(handBuilt, 'p'), handBuilt[0])
  const withEffort = [{ provider: 'p', model: 'm', effort: 'high' }]
  assert.equal(resolveTarget(withEffort, 'p/m'), withEffort[0])
})

check('hand-built entries without effort never render as "@ undefined" in route lists', () => {
  const mixed = [{ provider: 'p1', model: 'm' }, { provider: 'p2', model: 'm' }]
  assert.throws(() => resolveTarget(mixed, 'm'), error => {
    assert.match(error.message, /"m" 在混合名单里匹配到多个模型/)
    assert.match(error.message, /m（p1\/m）/)
    assert.match(error.message, /m（p2\/m）/)
    assert.equal(error.message.includes('@ undefined'), false)
    return true
  })
  const single = [{ provider: 'p', model: 'm' }]
  assert.throws(() => resolveTarget(single, 'nope'), error => {
    assert.match(error.message, /可用：m（p\/m）/)
    assert.equal(error.message.includes('@ undefined'), false)
    return true
  })
})

check('resolveTarget prefers an exact route when the model id is ambiguous', () => {
  const mix = [
    { key: 'p1/m', provider: 'p1', model: 'm' },
    { key: 'p2/m', provider: 'p2', model: 'm' },
  ]
  assert.equal(resolveTarget(mix, 'p1/m').provider, 'p1')
  assert.equal(resolveTarget(mix, 'p2/m').provider, 'p2')
  assert.throws(() => resolveTarget(mix, 'm'), error => {
    assert.match(error.message, /"m" 在混合名单里匹配到多个模型/)
    assert.match(error.message, /m（p1\/m）/)
    assert.match(error.message, /m（p2\/m）/)
    assert.match(error.message, /provider\/model/)
    return true
  })
})

check('resolveTarget rejects a duplicated exact route as ambiguous', () => {
  const mix = [{ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }]
  assert.throws(() => resolveTarget(mix, 'p/m'), error => {
    assert.match(error.message, /匹配到多个模型/)
    assert.match(error.message, /m（p\/m）/)
    return true
  })
})

check('resolveTarget reports every candidate when a fragment is ambiguous', () => {
  assert.throws(() => resolveTarget(targetMix, 'deepseek'), error => {
    assert.match(error.message, /"deepseek" 在混合名单里匹配到多个模型/)
    assert.match(error.message, /deepseek-v4-pro（deepseek-account\/deepseek-v4-pro @ max）/)
    assert.match(error.message, /deepseek-flash（deepseek-account\/deepseek-flash）/)
    assert.match(error.message, /provider\/model/)
    return true
  })
  assert.throws(() => resolveTarget(targetMix, 'pro'), error => {
    assert.match(error.message, /匹配到多个模型/)
    assert.match(error.message, /deepseek-v4-pro/)
    assert.match(error.message, /gemini-3\.1-pro-preview/)
    return true
  })
})

check('resolveTarget reports ambiguity when a provider has several models', () => {
  const mix = [picked('cephalon', 'kimi-k3.1-pro'), picked('cephalon', 'glm-5.3')]
  assert.throws(() => resolveTarget(mix, 'cephalon'), error => {
    assert.match(error.message, /"cephalon" 在混合名单里匹配到多个模型/)
    assert.match(error.message, /kimi-k3\.1-pro（cephalon\/kimi-k3\.1-pro）/)
    assert.match(error.message, /glm-5\.3（cephalon\/glm-5\.3）/)
    return true
  })
})

check('resolveTarget lists the available models when nothing matches', () => {
  assert.throws(() => resolveTarget(targetMix, 'nope'), error => {
    assert.match(error.message, /混合名单里没有名为 "nope" 的模型/)
    assert.match(error.message, /可用：/)
    assert.match(error.message, /deepseek-v4-pro（deepseek-account\/deepseek-v4-pro @ max）/)
    assert.match(error.message, /deepseek-flash（deepseek-account\/deepseek-flash）/)
    assert.match(error.message, /kimi-k3\.1-pro（cephalon\/kimi-k3\.1-pro）/)
    assert.match(error.message, /可调用 crew_list 查看完整名单/)
    return true
  })
})

check('resolveTarget asks for a model when the reference is empty', () => {
  for (const requested of ['', '   ', undefined, null, 42]) {
    assert.throws(() => resolveTarget(targetMix, requested), error => {
      assert.match(error.message, /crew 需要 model 参数/)
      assert.match(error.message, /可用：/)
      assert.match(error.message, /deepseek-v4-pro/)
      return true
    })
  }
})

check('resolveTarget reports emptyMix for an empty or invalid mix', () => {
  for (const mix of [[], null, undefined, 'not-an-array']) {
    assert.throws(() => resolveTarget(mix, 'm'), error => {
      assert.equal(error.message, MESSAGES.emptyMix)
      return true
    })
  }
})

check('resolveTarget filters malformed mix entries before matching', () => {
  const mix = [null, { provider: 1, model: 'bad' }, { provider: 'p', model: 'm' }, { provider: 'p', model: 7 }]
  assert.equal(resolveTarget(mix, 'p/m').model, 'm')
  assert.throws(() => resolveTarget(mix, 'bad'), error => {
    assert.match(error.message, /没有名为 "bad"/)
    assert.match(error.message, /m（p\/m）/)
    assert.equal(error.message.includes('bad（'), false)
    return true
  })
})

check('routeOf formats effort only when it is a non-empty string', () => {
  assert.equal(routeOf({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: undefined }), 'p/m')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: '' }), 'p/m')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: null }), 'p/m')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: 5 }), 'p/m')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: 'high' }), 'p/m @ high')
  assert.equal(routeOf({ provider: 'p', model: 'm', effort: 'max' }), 'p/m @ max')
})

// ── 6. Mixed-route adapter metadata ────────────────────────────────────────

function ctxWithoutLlm(selection = { provider: 'deepseek-account', model: 'deepseek-flash' }) {
  return {
    get(service) {
      if (service === 'agentDefaultModel') return { currentSelection: () => selection }
      return undefined
    },
  }
}

{
  const state = adapterState()
  const { adapter } = state

  check('providerInfo advertises the Chinese provider title', () => {
    assert.equal(PROVIDER_TITLE, '混合模型')
    assert.deepEqual(adapter.providerInfo(PSEUDO_PROVIDER), { id: PSEUDO_PROVIDER, name: '混合模型' })
    assert.deepEqual(adapter.providerInfo('other'), { id: 'other', name: '混合模型' })
  })

  await checkAsync('listModels advertises the single mixed model named 混合模型', async () => {
    assert.equal(PSEUDO_PROVIDER, 'model-crew')
    assert.equal(PSEUDO_MODEL, 'mixed')
    assert.equal(MODEL_TITLE, '混合模型')
    assert.deepEqual(await adapter.listModels(PSEUDO_PROVIDER), [
      { provider: PSEUDO_PROVIDER, id: PSEUDO_MODEL, name: '混合模型' },
    ])
    assert.deepEqual(await adapter.listModels('echoed'), [
      { provider: 'echoed', id: 'mixed', name: '混合模型' },
    ])
  })

  check('providerRetryPolicy declares no provider-specific retry policy', () => {
    assert.equal(typeof adapter.providerRetryPolicy, 'function')
    assert.equal(adapter.providerRetryPolicy(PSEUDO_PROVIDER), undefined)
    assert.equal(adapter.providerRetryPolicy('x', 'y'), undefined)
  })

  await checkAsync('resolveModel advertises model-crew/mixed with identity, context and image modalities', async () => {
    const resolved = await adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
    assert.equal(resolved.provider, PSEUDO_PROVIDER)
    assert.equal(resolved.id, PSEUDO_MODEL)
    assert.equal(resolved.name, '混合模型')
    assert.deepEqual(resolved.context, { contextWindow: 1048576 })
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.deepEqual(Object.keys(resolved).sort(), ['context', 'id', 'inputModalities', 'name', 'provider'])
    assert.equal('defaultMaxTokens' in resolved, false)
    assert.equal('reasoning' in resolved, false)
    assert.equal('systemPromptUpdate' in resolved, false)
    assert.equal('toolUpdate' in resolved, false)
  })
}

await checkAsync('resolveModel borrows the context window from the deployment default rather than the chief', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro')],
    resolveModelInfo: async (_provider, model) => model === 'deepseek-flash'
      ? { context: { contextWindow: 111 }, defaultMaxTokens: 222, inputModalities: ['text'] }
      : { context: { contextWindow: 999 }, defaultMaxTokens: 888, inputModalities: ['text', 'image'] },
  })
  const resolved = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 111)
  assert.deepEqual(Object.keys(resolved).sort(), ['context', 'id', 'inputModalities', 'name', 'provider'])
  assert.equal('defaultMaxTokens' in resolved, false)
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.name, '混合模型')
  assert.deepEqual(state.calls.resolveModelInfo, [{ provider: 'deepseek-account', model: 'deepseek-flash', signal: undefined }])
})

await checkAsync('resolveModel forwards the abort signal to resolveModelInfo', async () => {
  const signal = new AbortController().signal
  const state = adapterState()
  await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL, signal)
  assert.equal(state.calls.resolveModelInfo[0].signal, signal)
})

await checkAsync('resolveModel falls back to 262144 when context metadata is invalid or missing', async () => {
  const invalidMetas = [
    undefined,
    null,
    {},
    { context: null },
    { context: {} },
    { context: { contextWindow: 0 } },
    { context: { contextWindow: -1 } },
    { context: { contextWindow: 2.5 } },
    { context: { contextWindow: '1048576' } },
    { context: { contextWindow: Number.NaN } },
  ]
  for (const meta of invalidMetas) {
    const state = adapterState({ meta })
    const resolved = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
    assert.equal(resolved.context.contextWindow, 262144, `meta ${JSON.stringify(meta)}`)
  }
  const throwing = adapterState({ resolveModelInfo: async () => { throw new Error('lookup offline') } })
  assert.equal((await throwing.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)).context.contextWindow, 262144)
  const fallbackWithoutContext = adapterState({
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    resolveModelInfo: async (_provider, model) => ({ id: model }),
  })
  assert.equal((await fallbackWithoutContext.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)).context.contextWindow, 262144)
  assert.equal(fallbackWithoutContext.calls.listProviders, 1)
})

await checkAsync('resolveModel treats a null deployment-default context as missing and keeps normal contexts', async () => {
  const nullContext = adapterState({ meta: { context: null } })
  const fallback = await nullContext.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(fallback.context.contextWindow, 262144)
  assert.deepEqual(fallback.inputModalities, ['text', 'image'])
  assert.deepEqual(Object.keys(fallback).sort(), ['context', 'id', 'inputModalities', 'name', 'provider'])
  assert.equal(nullContext.calls.resolveModelInfo.length, 1)
  const normalContext = adapterState({ meta: { context: { contextWindow: 777 } } })
  const normal = await normalContext.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(normal.context.contextWindow, 777)
})

await checkAsync('resolveModel advertises fixed image modalities while omitting defaultMaxTokens and protocol capabilities', async () => {
  const state = adapterState({
    meta: {
      context: { contextWindow: 1048576 },
      defaultMaxTokens: 4096,
      // The deployment default says text-only; the mixed route still admits images.
      inputModalities: ['text'],
      systemPromptUpdate: 'in-history',
      toolUpdate: 'addition-only',
      reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' },
    },
  })
  const resolved = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.deepEqual(resolved, {
    provider: PSEUDO_PROVIDER,
    id: PSEUDO_MODEL,
    name: '混合模型',
    context: { contextWindow: 1048576 },
    inputModalities: ['text', 'image'],
  })
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  for (const field of ['defaultMaxTokens', 'systemPromptUpdate', 'toolUpdate', 'reasoning']) {
    assert.equal(field in resolved, false, field)
  }
})

await checkAsync('resolveModel takes its context window from the catalog fallback when the default is the mixed route', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro')],
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    resolveModelInfo: async (_provider, model) => model === 'deepseek-flash'
      ? { context: { contextWindow: 111 } }
      : { context: { contextWindow: 999 } },
  })
  const resolved = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 111)
  assert.deepEqual(state.calls.resolveModelInfo, [{ provider: 'deepseek-account', model: 'deepseek-flash', signal: undefined }])
  assert.deepEqual(state.calls.listModels, ['deepseek-account'])
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: '' })
})

await checkAsync('concurrent catalog fallback lookups share one provider probe', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro')],
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
  })
  const [first, second] = await Promise.all([
    state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL),
    state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL),
  ])
  assert.equal(first.context.contextWindow, 1048576)
  assert.equal(second.context.contextWindow, 1048576)
  assert.deepEqual(first.inputModalities, ['text', 'image'])
  assert.equal(state.calls.listProviders, 1)
  assert.deepEqual(state.calls.listModels, ['deepseek-account'])
  assert.deepEqual(state.calls.resolveModelInfo.map(call => call.model), ['deepseek-flash', 'deepseek-flash'])
})

await checkAsync('resolveModel falls back to 262144 when the mixed default has no catalog fallback either', async () => {
  const state = adapterState({
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {},
  })
  const resolved = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 262144)
  assert.equal(state.calls.listProviders, 1)
  assert.equal(state.calls.listModels.length, 0)
})

await checkAsync('resolveModel uses the remembered real default after the stored default switches to the mixed route', async () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = adapterState({
    agentDefaultModel: { currentSelection: () => selection },
    resolveModelInfo: async (_provider, model) => model === 'deepseek-v4-pro'
      ? { context: { contextWindow: 333 } }
      : { context: { contextWindow: 999 } },
  })
  const first = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(first.context.contextWindow, 333)
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const second = await state.adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(second.context.contextWindow, 333)
  assert.deepEqual(state.calls.resolveModelInfo.map(call => call.model), ['deepseek-v4-pro', 'deepseek-v4-pro'])
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('prepareCall resolves the model metadata and binds stream to the adapter', async () => {
  const signal = new AbortController().signal
  const state = adapterState()
  const prepared = await state.adapter.prepareCall(PSEUDO_PROVIDER, PSEUDO_MODEL, signal)
  assert.equal(prepared.model.provider, PSEUDO_PROVIDER)
  assert.equal(prepared.model.id, PSEUDO_MODEL)
  assert.equal(prepared.model.name, '混合模型')
  assert.deepEqual(prepared.model.context, { contextWindow: 1048576 })
  assert.deepEqual(prepared.model.inputModalities, ['text', 'image'])
  assert.equal(typeof prepared.stream, 'function')
  assert.equal(state.calls.resolveModelInfo[0].signal, signal)
  const chunks = await collect(prepared.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(chunks.length, 1)
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'max')
})

await checkAsync('imageRequestTarget delegates to the deployment default and keeps both byte budgets', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')] })
  const image = { width: 10, height: 20, bytes: 5 }
  const target = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.deepEqual(target, {
    width: 100,
    height: 50,
    maxImageBytes: 7,
    imageTargetBytes: 6,
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.equal(target.maxImageBytes, 7)
  assert.equal(target.imageTargetBytes, 6)
  assert.equal('maxBytes' in target, false)
  assert.deepEqual(state.calls.imageTarget, [{ provider: 'deepseek-account', model: 'deepseek-flash', image }])
})

check('imageRequestTarget falls back to an identity projection when delegation is missing', () => {
  const state = adapterState({ llmOverrides: { imageRequestTarget: undefined } })
  const target = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, { width: 10, height: 20, bytes: 5 })
  assert.deepEqual(target, { width: 10, height: 20, maxImageBytes: 5, imageTargetBytes: 5 })
  assert.equal('maxBytes' in target, false)
})

check('imageRequestTarget falls back to the identity projection when delegation throws', () => {
  const state = adapterState({ llmOverrides: { imageRequestTarget() { throw new Error('no projection') } } })
  const target = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, { width: 10, height: 20, bytes: 5 })
  assert.deepEqual(target, { width: 10, height: 20, maxImageBytes: 5, imageTargetBytes: 5 })
  assert.equal('maxBytes' in target, false)
})

check('imageRequestTarget falls back without calling the LLM when there is no deployment default', () => {
  const state = adapterState({ agentDefaultModel: undefined })
  const target = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, { width: 10, height: 20, bytes: 5 })
  assert.deepEqual(target, { width: 10, height: 20, maxImageBytes: 5, imageTargetBytes: 5 })
  assert.equal(state.calls.imageTarget.length, 0)
})

check('imageRequestTarget falls back to the identity projection without an LLM service', () => {
  const adapter = createCrewAdapter(ctxWithoutLlm(), { sessions: [] })
  const target = adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, { width: 10, height: 20, bytes: 5 })
  assert.deepEqual(target, { width: 10, height: 20, maxImageBytes: 5, imageTargetBytes: 5 })
})

check('imageRequestTarget identity fallback sanitizes missing or invalid image refs', () => {
  const state = adapterState({ llmOverrides: { imageRequestTarget: undefined } })
  const fallback = image => state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.deepEqual(fallback(undefined), { width: 1, height: 1, maxImageBytes: 0, imageTargetBytes: 0 })
  assert.deepEqual(fallback({}), { width: 1, height: 1, maxImageBytes: 0, imageTargetBytes: 0 })
  assert.deepEqual(fallback({ width: 0, height: -3, bytes: -1 }), { width: 1, height: 1, maxImageBytes: 0, imageTargetBytes: 0 })
  assert.deepEqual(fallback({ width: '10', height: Number.NaN, bytes: Number.POSITIVE_INFINITY }), { width: 1, height: 1, maxImageBytes: 0, imageTargetBytes: 0 })
  assert.deepEqual(fallback({ width: 10, height: 20, bytes: 0 }), { width: 10, height: 20, maxImageBytes: 0, imageTargetBytes: 0 })
  assert.deepEqual(Object.keys(fallback({ width: 10, height: 20, bytes: 5 })).sort(), ['height', 'imageTargetBytes', 'maxImageBytes', 'width'])
})

check('imageRequestTarget uses the identity projection when the default is the mixed route and nothing is remembered', () => {
  const state = adapterState({ defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL } })
  const image = { width: 10, height: 20, bytes: 5 }
  const target = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.deepEqual(target, { width: 10, height: 20, maxImageBytes: 5, imageTargetBytes: 5 })
  assert.equal(state.calls.imageTarget.length, 0)
  assert.equal(state.calls.listProviders, 0)
  assert.equal(state.calls.listModels.length, 0)
})

check('imageRequestTarget and pricing keep delegating to the remembered real default after a switch to the mixed route', () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-flash')],
    agentDefaultModel: { currentSelection: () => selection },
  })
  const image = { width: 10, height: 20, bytes: 5 }
  const first = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.equal(first.provider, 'deepseek-account')
  assert.equal(first.model, 'deepseek-v4-pro')
  assert.deepEqual(state.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    kind: 'priced',
  })
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const second = state.adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.equal(second.model, 'deepseek-v4-pro')
  assert.deepEqual(state.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    kind: 'priced',
  })
  assert.equal(state.calls.imageTarget.length, 2)
  assert.equal(state.calls.imagePricing.length, 2)
  assert.equal(state.calls.listProviders, 0)
})

check('imageRequestPricing delegates to the deployment default', () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-v4-pro')] })
  assert.deepEqual(state.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    kind: 'priced',
  })
  assert.deepEqual(state.calls.imagePricing, [{ provider: 'deepseek-account', model: 'deepseek-flash' }])
})

check('imageRequestPricing returns undefined when delegation is missing, throws or has no target', () => {
  const missing = adapterState({ llmOverrides: { imageRequestPricing: undefined } })
  assert.equal(missing.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), undefined)
  const throwing = adapterState({ llmOverrides: { imageRequestPricing() { throw new Error('no pricing') } } })
  assert.equal(throwing.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), undefined)
  const noDefault = adapterState({ agentDefaultModel: undefined })
  assert.equal(noDefault.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), undefined)
  assert.equal(noDefault.calls.imagePricing.length, 0)
  const mixedDefault = adapterState({ defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL } })
  assert.equal(mixedDefault.adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), undefined)
  assert.equal(mixedDefault.calls.imagePricing.length, 0)
  assert.equal(mixedDefault.calls.listProviders, 0)
  const bare = createCrewAdapter(ctxWithoutLlm(), { sessions: [] })
  assert.equal(bare.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL), undefined)
})

// ── 7. Mixed-route stream behavior ─────────────────────────────────────────

await checkAsync('stream gives the seat effort priority over the request effort and routes to the chief', async () => {
  const state = adapterState()
  const signal = new AbortController().signal
  const messages = [{ role: 'user', content: 'hi' }]
  const chunks = await collect(state.adapter.stream({
    provider: PSEUDO_PROVIDER,
    model: PSEUDO_MODEL,
    sessionId: 's1',
    messages,
    signal,
    reasoningEffort: 'low',
    temperature: 0.2,
  }))
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
  assert.equal(state.calls.stream.length, 1)
  const forwarded = state.calls.stream[0]
  assert.equal(forwarded.provider, 'deepseek-account')
  assert.equal(forwarded.model, 'deepseek-v4-pro')
  assert.equal(forwarded.reasoningEffort, 'max')
  assert.equal(forwarded.sessionId, 's1')
  assert.equal(forwarded.messages, messages)
  assert.equal(forwarded.signal, signal)
  assert.equal(forwarded.temperature, 0.2)
})

await checkAsync('stream routes to the chief even when it was ticked after another model', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-flash'), picked('deepseek-account', 'deepseek-v4-pro', 'max')],
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'max')
})

await checkAsync('stream applies a valid seat effort when the request carries none', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-flash', 'high')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'high')
})

await checkAsync('stream uses the request effort when the seat has none', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-flash')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream degrades an unsupported request effort to the model default', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-flash')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'medium' }))
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream degrades an unsupported seat effort to the model default', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-v4-pro', 'medium')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream drops the effort when neither the requested level nor the default is offered', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    resolveModelInfo: async (_provider, model) => ({
      id: model,
      reasoning: { efforts: [{ id: 'low' }], defaultEffort: 'not-offered' },
    }),
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal('reasoningEffort' in state.calls.stream[0], false)
})

await checkAsync('stream drops the effort when the target model publishes no reasoning levels', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    efforts: { 'deepseek-v4-pro': [] },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  const forwarded = state.calls.stream[0]
  assert.equal(forwarded.provider, 'deepseek-account')
  assert.equal(forwarded.model, 'deepseek-v4-pro')
  assert.equal('reasoningEffort' in forwarded, false)
})

await checkAsync('stream never leaks the request effort when the target reports no reasoning block', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    resolveModelInfo: async (_provider, model) => ({ id: model }),
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  const forwarded = state.calls.stream[0]
  assert.equal(forwarded.model, 'deepseek-v4-pro')
  assert.equal('reasoningEffort' in forwarded, false)
})

await checkAsync('stream ignores malformed effort rows when validating the level', async () => {
  const state = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    resolveModelInfo: async (_provider, model) => ({
      id: model,
      reasoning: { efforts: [null, { id: '' }, { id: 7 }, {}, { id: 'low' }], defaultEffort: 'low' },
    }),
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream keeps the requested effort when resolveModelInfo throws', async () => {
  const seatState = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    resolveModelInfo: async () => { throw new Error('lookup offline') },
  })
  await collect(seatState.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(seatState.calls.stream[0].reasoningEffort, 'max')
  assert.equal(seatState.calls.resolveModelInfo.length, 1)
  const requestState = adapterState({
    models: [picked('deepseek-account', 'deepseek-flash')],
    resolveModelInfo: async () => { throw new Error('lookup offline') },
  })
  await collect(requestState.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'high' }))
  assert.equal(requestState.calls.stream[0].reasoningEffort, 'high')
})

await checkAsync('stream keeps the requested effort when resolveModelInfo is unavailable', async () => {
  const seatState = adapterState({
    models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')],
    llmOverrides: { resolveModelInfo: undefined },
  })
  await collect(seatState.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(seatState.calls.stream[0].reasoningEffort, 'max')
  const requestState = adapterState({
    models: [picked('deepseek-account', 'deepseek-flash')],
    llmOverrides: { resolveModelInfo: undefined },
  })
  await collect(requestState.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(requestState.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream falls back to the deployment default when the session has no mix', async () => {
  const state = adapterState({ config: { sessions: [] } })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'high')
})

await checkAsync('stream falls back to the deployment default for another session or a missing session id', async () => {
  const state = adapterState()
  await collect(state.adapter.stream({ sessionId: 's2', messages: [] }))
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'high')
  await collect(state.adapter.stream({ messages: [] }))
  assert.equal(state.calls.stream[1].model, 'deepseek-flash')
  assert.equal(state.calls.stream[1].reasoningEffort, 'high')
})

await checkAsync('stream uses the request effort on the deployment default when it has no effort', async () => {
  const state = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream degrades an unsupported deployment-default effort to the model default', async () => {
  const state = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'medium' },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream refuses with MESSAGES.noTarget when the mix is empty and no real catalog fallback exists', async () => {
  const pseudoEmpty = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {},
  })
  await assert.rejects(collect(pseudoEmpty.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  assert.equal(pseudoEmpty.calls.stream.length, 0)
  assert.equal(pseudoEmpty.calls.listProviders, 1)
  const noDefaultEmpty = adapterState({ config: { sessions: [] }, agentDefaultModel: undefined, catalog: {} })
  await assert.rejects(collect(noDefaultEmpty.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  assert.equal(noDefaultEmpty.calls.stream.length, 0)
  const emptyProviders = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    llmOverrides: { listProviders: async () => [] },
  })
  await assert.rejects(collect(emptyProviders.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  const brokenCatalog = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    llmOverrides: { listProviders: async () => { throw new Error('catalog down') } },
  })
  await assert.rejects(collect(brokenCatalog.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  const allModelsEmpty = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: { 'deepseek-account': [], openai: [] },
  })
  await assert.rejects(collect(allModelsEmpty.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  assert.deepEqual(allModelsEmpty.calls.listModels, ['deepseek-account', 'openai'])
  const allCatalogsThrow = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    llmOverrides: { listModels: async () => { throw new Error('catalog down') } },
  })
  await assert.rejects(collect(allCatalogsThrow.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  assert.match(MESSAGES.noTarget, /还没有可用的转发目标/)
  assert.ok(MESSAGES.noTarget.includes(MENU_HINT))
})

await checkAsync('stream falls back to a real catalog model when the default is the mixed route', async () => {
  const state = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal('reasoningEffort' in state.calls.stream[0], false)
  assert.equal(state.calls.listProviders, 1)
  assert.deepEqual(state.calls.listModels, ['deepseek-account'])
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: '' })
})

await checkAsync('stream fallback prefers deepseek-account and the deepseek-flash model', async () => {
  const state = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      openai: [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT' }],
      'deepseek-account': [
        { provider: 'deepseek-account', id: 'deepseek-v4-pro', name: 'Pro' },
        { provider: 'deepseek-account', id: 'deepseek-flash', name: 'Flash' },
      ],
    },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.deepEqual(state.calls.listModels, ['deepseek-account'])
  const official = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      openai: [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT' }],
      'deepseek-official': [{ provider: 'deepseek-official', id: 'deepseek-flash', name: 'Flash' }],
    },
  })
  await collect(official.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(official.calls.stream[0].provider, 'deepseek-official')
  assert.equal(official.calls.stream[0].model, 'deepseek-flash')
})

await checkAsync('stream fallback accepts any flash model or the first model in a provider catalog', async () => {
  const flashState = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      'deepseek-account': [
        { provider: 'deepseek-account', id: 'custom-pro', name: 'Pro' },
        { provider: 'deepseek-account', id: 'custom-flash-1', name: 'Flash' },
      ],
    },
  })
  await collect(flashState.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(flashState.calls.stream[0].model, 'custom-flash-1')
  const firstState = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      'deepseek-account': [
        { provider: 'deepseek-account', id: 'alpha', name: 'Alpha' },
        { provider: 'deepseek-account', id: 'beta', name: 'Beta' },
      ],
    },
  })
  await collect(firstState.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(firstState.calls.stream[0].model, 'alpha')
})

await checkAsync('stream fallback tries the next provider when the preferred catalog is empty or throws', async () => {
  const emptyPreferred = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      'deepseek-account': [],
      openai: [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT' }],
    },
  })
  await collect(emptyPreferred.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(emptyPreferred.calls.stream[0].provider, 'openai')
  assert.equal(emptyPreferred.calls.stream[0].model, 'gpt-6-sol')
  const throwingPreferred = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {
      'deepseek-account': [],
      openai: [{ provider: 'openai', id: 'gpt-6-sol', name: 'GPT' }],
    },
    llmOverrides: {
      listModels(provider) {
        if (provider === 'deepseek-account') throw new Error('catalog down')
        return [{ provider, id: 'gpt-6-sol', name: 'GPT' }]
      },
    },
  })
  await collect(throwingPreferred.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(throwingPreferred.calls.stream[0].provider, 'openai')
  assert.equal(throwingPreferred.calls.stream[0].model, 'gpt-6-sol')
})

await checkAsync('stream fallback applies the request effort to the chosen real model', async () => {
  const state = adapterState({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
  })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.equal(state.calls.stream[0].reasoningEffort, 'low')
})

await checkAsync('stream returns to the remembered real default after apply seeds it and the stored default switches to mixed', async () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = setup({
    config: { sessions: [] },
    agentDefaultModel: { currentSelection: () => selection },
  })
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const adapter = state.adapters[0].adapter
  await collect(adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream.length, 1)
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'high')
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('stream routes a non-empty mix to its chief regardless of the default or remembered model', async () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const state = setup({
    agentDefaultModel: { currentSelection: () => selection },
  })
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const adapter = state.adapters[0].adapter
  await collect(adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low' }))
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'max')
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('stream refuses with MESSAGES.noLlm when the LLM service is missing or cannot stream', async () => {
  const noStream = adapterState({ llmOverrides: { stream: undefined } })
  await assert.rejects(collect(noStream.adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noLlm)
    return true
  })
  const bareAdapter = createCrewAdapter(ctxWithoutLlm(), { sessions: [] })
  await assert.rejects(collect(bareAdapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noLlm)
    return true
  })
  assert.equal(MESSAGES.noLlm, '混合模型需要 LLM 服务来转发请求。')
})

await checkAsync('stream forwards every non-route option untouched and overrides provider/model', async () => {
  const state = adapterState()
  const signal = new AbortController().signal
  const messages = [{ role: 'user', content: 'hello' }]
  const tools = [{ name: 't', description: 'd', parameters: {} }]
  const options = {
    provider: PSEUDO_PROVIDER,
    model: PSEUDO_MODEL,
    sessionId: 's1',
    messages,
    signal,
    system: 'sys',
    tools,
    temperature: 0.7,
    maxTokens: 123,
    stop: ['END'],
    purpose: 'translation',
    reasoningEffort: 'low',
    customField: { nested: true },
  }
  await collect(state.adapter.stream(options))
  const forwarded = state.calls.stream[0]
  assert.equal(forwarded.provider, 'deepseek-account')
  assert.equal(forwarded.model, 'deepseek-v4-pro')
  assert.equal(forwarded.reasoningEffort, 'max')
  assert.equal(forwarded.sessionId, 's1')
  assert.equal(forwarded.messages, messages)
  assert.equal(forwarded.signal, signal)
  assert.equal(forwarded.system, 'sys')
  assert.equal(forwarded.tools, tools)
  assert.equal(forwarded.temperature, 0.7)
  assert.equal(forwarded.maxTokens, 123)
  assert.deepEqual(forwarded.stop, ['END'])
  assert.equal(forwarded.purpose, 'translation')
  assert.deepEqual(forwarded.customField, { nested: true })
  assert.equal(options.provider, PSEUDO_PROVIDER)
  assert.equal(options.model, PSEUDO_MODEL)
  assert.equal(options.reasoningEffort, 'low')
})

await checkAsync('stream strips empty or non-string request efforts and skips model resolution', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-flash')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: '' }))
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 5 }))
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: null }))
  assert.equal(state.calls.stream.length, 3)
  for (const forwarded of state.calls.stream) {
    assert.equal('reasoningEffort' in forwarded, false)
    assert.equal(forwarded.model, 'deepseek-flash')
  }
  assert.equal(state.calls.resolveModelInfo.length, 0)
})

await checkAsync('stream adds no effort and resolves no effort info when neither seat nor request sets one', async () => {
  const state = adapterState({ models: [picked('deepseek-account', 'deepseek-v4-pro')] })
  await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal('reasoningEffort' in state.calls.stream[0], false)
  assert.equal(state.calls.resolveModelInfo.length, 0)
})

await checkAsync('an effort-less target is not treated as a seat effort by stream and renders no @ undefined', async () => {
  const state = setup({
    config: {
      sessions: [{
        sessionId: 's1',
        models: [{ provider: 'deepseek-account', model: 'deepseek-flash', effort: EFFORTLESS }],
      }],
    },
  })
  const adapter = state.adapters[0].adapter
  await withEffortlessEffort(async () => {
    await collect(adapter.stream({ sessionId: 's1', messages: [] }))
    await collect(adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'high' }))
  })
  const [plain, requested] = state.calls.stream
  assert.equal(plain.provider, 'deepseek-account')
  assert.equal(plain.model, 'deepseek-flash')
  assert.equal('reasoningEffort' in plain, false)
  assert.equal(Object.values(plain).some(value => value === undefined), false)
  assert.equal(requested.reasoningEffort, 'high')
  // No effort validation for the absent seat; the request-level level is what resolves.
  const flashCalls = state.calls.resolveModelInfo.filter(call => call.provider === 'deepseek-account' && call.model === 'deepseek-flash')
  assert.equal(flashCalls.length, 1)
  await flush()
})

await checkAsync('stream yields downstream chunks unchanged', async () => {
  const frames = [
    { type: 'text', text: 'hi' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const seen = []
  const state = adapterState({
    llmOverrides: {
      async *stream(forwarded) {
        seen.push(forwarded)
        for (const frame of frames) yield frame
      },
    },
  })
  const chunks = await collect(state.adapter.stream({ sessionId: 's1', messages: [] }))
  assert.deepEqual(chunks, frames)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'deepseek-account')
  assert.equal(seen[0].model, 'deepseek-v4-pro')
})

await checkAsync('stream handles a missing options object by using the deployment default', async () => {
  const state = adapterState()
  await collect(state.adapter.stream())
  await collect(state.adapter.stream(null))
  assert.equal(state.calls.stream.length, 2)
  for (const forwarded of state.calls.stream) {
    assert.equal(forwarded.provider, 'deepseek-account')
    assert.equal(forwarded.model, 'deepseek-flash')
    assert.equal(forwarded.reasoningEffort, 'high')
  }
})

await checkAsync('stream consults resolveModelInfo for the target route with the request signal', async () => {
  const signal = new AbortController().signal
  const state = adapterState()
  await collect(state.adapter.stream({ sessionId: 's1', messages: [], reasoningEffort: 'low', signal }))
  const infoCall = state.calls.resolveModelInfo.find(call => call.provider !== PSEUDO_PROVIDER)
  assert.deepEqual(infoCall, { provider: 'deepseek-account', model: 'deepseek-v4-pro', signal })
})

// ── 8. assertRoute, exercised through the crew tools ───────────────────────

await checkAsync('assertRoute rejects an unresolvable route before starting a child', async () => {
  const state = setup({ models: [picked('ghost', 'deepseek-flash')] })
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), error => {
    assert.match(error.message, /混合名单指向 ghost\/deepseek-flash/)
    assert.match(error.message, /解析不了它/)
    assert.match(error.message, /unknown provider ghost/)
    assert.ok(error.message.includes(MENU_HINT))
    assert.match(error.message, /请回到「模型下拉 → 混合模型」重新勾选/)
    assert.equal(error.message.includes('自定义'), false)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute also rejects an unresolvable route for crew_spawn', async () => {
  const state = setup({ models: [picked('ghost', 'deepseek-flash')] })
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' }, execAt('s1')),
    error => {
      assert.match(error.message, /混合名单指向 ghost\/deepseek-flash/)
      assert.match(error.message, /解析不了它/)
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute rejects an effort the model does not offer and lists the supported levels', async () => {
  const state = setup({ models: [picked('deepseek-account', 'deepseek-flash', 'ultra')] })
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), error => {
    assert.match(error.message, /名单给 deepseek-account\/deepseek-flash 设的推理等级 "ultra"/)
    assert.match(error.message, /不在它公布的档位里/)
    assert.match(error.message, /支持的档位：low, high/)
    assert.ok(error.message.includes(MENU_HINT))
    assert.match(error.message, /请回到「模型下拉 → 混合模型」重新选档/)
    assert.equal(error.message.includes('自定义'), false)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute rejects an effort when the model publishes no reasoning levels', async () => {
  const state = setup({
    models: [picked('deepseek-account', 'deepseek-flash', 'max')],
    efforts: { 'deepseek-flash': [] },
  })
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' }, execAt('s1')),
    error => {
      assert.match(error.message, /名单给 deepseek-account\/deepseek-flash 设了推理等级 "max"/)
      assert.match(error.message, /没有公布可用的推理档位/)
      assert.equal(error.message.includes('支持的档位：'), false)
      assert.ok(error.message.includes(MENU_HINT))
      assert.match(error.message, /请回到「模型下拉 → 混合模型」重新选档（或选「默认」）/)
      assert.equal(error.message.includes('自定义'), false)
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute treats malformed effort rows as no published levels', async () => {
  const state = setup({
    models: [picked('deepseek-account', 'deepseek-flash', 'max')],
    resolveModelInfo: async (_provider, model) => ({
      id: model,
      reasoning: { efforts: [null, { id: '' }, { id: 5 }], defaultEffort: 'low' },
    }),
  })
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), /没有公布可用的推理档位/)
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute skips effort validation when the seat has no effort', async () => {
  const state = setup({
    models: [picked('deepseek-account', 'deepseek-flash')],
    efforts: { 'deepseek-flash': [] },
  })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\n/)
  assert.equal(state.started.length, 1)
})

await checkAsync('assertRoute resolves the route with the caller signal even when no effort is set', async () => {
  const state = setup()
  const signal = new AbortController().signal
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1', signal))
  const routeCall = state.calls.resolveModelInfo.find(call => call.provider === 'deepseek-account' && call.model === 'deepseek-flash')
  assert.equal(routeCall.signal, signal)
  assert.equal(state.started.length, 1)
})

await checkAsync('assertRoute accepts a supported effort and passes it to the child', async () => {
  const state = setup({ models: [picked('deepseek-account', 'deepseek-flash', 'high')] })
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.deepEqual(state.started[0].agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
})

await checkAsync('assertRoute is skipped when no LLM service is available', async () => {
  const state = setup({ noLlm: true })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /answer from deepseek-account\/deepseek-flash/)
  assert.equal(state.started.length, 1)
})

await checkAsync('assertRoute is skipped when the LLM service has no resolveModelInfo', async () => {
  const state = setup({ llmOverrides: { resolveModelInfo: undefined } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /answer from deepseek-account\/deepseek-flash/)
  assert.equal(state.started.length, 1)
})

await checkAsync('assertRoute renders a non-Error resolver failure in the route message', async () => {
  const state = setup({
    models: [picked('deepseek-account', 'deepseek-flash', 'max')],
    resolveModelInfo: async () => { throw 'raw failure' },
  })
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), error => {
    assert.match(error.message, /解析不了它（raw failure）/)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('assertRoute surfaces a caller abort while resolving the route instead of a stale-mix error', async () => {
  const controller = new AbortController()
  const state = setup({
    resolveModelInfo: async (provider, model) => {
      if (provider === PSEUDO_PROVIDER) return { id: model, context: { contextWindow: 1048576 } }
      controller.abort(new Error('user stopped'))
      throw new Error('aborted by provider')
    },
  })
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execWith(sessionAgent('s1'), controller.signal)),
    error => {
      assert.equal(error.message, 'user stopped')
      assert.equal(/重新勾选|解析不了|混合名单指向/.test(error.message), false)
      return true
    },
  )
  assert.equal(state.started.length, 0)
  assert.equal(state.calls.dispose.length, 0)
  await flush()
})

await checkAsync('assertRoute surfaces a caller abort for crew_spawn as well', async () => {
  const controller = new AbortController()
  const state = setup({
    resolveModelInfo: async (provider, model) => {
      if (provider === PSEUDO_PROVIDER) return { id: model, context: { contextWindow: 1048576 } }
      controller.abort(new Error('user stopped'))
      throw new Error('aborted by provider')
    },
  })
  await assert.rejects(
    state.spawn.execute(
      { model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' },
      execWith(sessionAgent('s1'), controller.signal),
    ),
    error => {
      assert.equal(error.message, 'user stopped')
      assert.equal(/重新勾选|解析不了|混合名单指向/.test(error.message), false)
      return true
    },
  )
  assert.equal(state.started.length, 0)
  await flush()
})

await checkAsync('an effort-less target skips assertRoute effort validation and childAgentOptions omits reasoningEffort', async () => {
  const state = setup({
    config: {
      sessions: [{
        sessionId: 's1',
        models: [{ provider: 'deepseek-account', model: 'deepseek-flash', effort: EFFORTLESS }],
      }],
    },
  })
  const answer = await withEffortlessEffort(() => state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1')))
  assert.equal(answer, '[deepseek-flash · deepseek-account/deepseek-flash]\nanswer from deepseek-account/deepseek-flash')
  assert.equal(state.started.length, 1)
  const request = state.started[0]
  assert.deepEqual(request.agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal('reasoningEffort' in request.agentOptions, false)
  assert.equal(request.label, 'crew deepseek-flash')
  assert.equal(request.delivery, 'caller')
  assert.equal(state.calls.dispose.length, 1)
  // Only the route lookup ran; the absent effort never entered validation.
  assert.equal(state.calls.resolveModelInfo.filter(call => call.provider === 'deepseek-account' && call.model === 'deepseek-flash').length, 1)
  await flush()
})

// ── 9. crew_ask ────────────────────────────────────────────────────────────

await checkAsync('crew_ask returns [model · provider/model @ effort] plus the child text', async () => {
  const state = setup()
  const answer = await state.ask.execute({ model: 'deepseek-v4-pro', prompt: ' summarize this ' }, execAt('s1'))
  assert.equal(answer, '[deepseek-v4-pro · deepseek-account/deepseek-v4-pro @ max]\nanswer from deepseek-account/deepseek-v4-pro@max')
  assert.equal(state.started.length, 1)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('crew_ask starts a caller-delivered child on the picked route', async () => {
  const state = setup()
  const exec = execAt('s1')
  await state.ask.execute({ model: 'deepseek-v4-pro', prompt: ' summarize this ' }, exec)
  const request = state.started[0]
  assert.equal(request.provider, 'spawn')
  assert.equal(request.delivery, 'caller')
  assert.equal(request.parent, exec.agent)
  assert.equal(request.signal, exec.signal)
  assert.equal(request.label, 'crew deepseek-v4-pro')
  assert.deepEqual(request.prompt, [{ type: 'text', text: 'summarize this' }])
  assert.deepEqual(request.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  })
  assert.equal(request.maxDepth, 4)
  assert.equal('name' in request, false)
  assert.equal('cwd' in request, false)
})

await checkAsync('crew_ask omits reasoningEffort when the seat leaves it on default', async () => {
  const state = setup()
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(answer, '[deepseek-flash · deepseek-account/deepseek-flash]\nanswer from deepseek-account/deepseek-flash')
  assert.equal('reasoningEffort' in state.started[0].agentOptions, false)
})

await checkAsync('crew_ask resolves provider/model, exact ids and fragments through the same mix', async () => {
  const state = setup()
  await state.ask.execute({ model: 'deepseek-account/deepseek-flash', prompt: 'a' }, execAt('s1'))
  await state.ask.execute({ model: 'v4-pro', prompt: 'b' }, execAt('s1'))
  await state.ask.execute({ model: '  deepseek-flash  ', prompt: 'c' }, execAt('s1'))
  assert.deepEqual(state.started.map(request => request.agentOptions.model), ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-flash'])
})

await checkAsync('crew_ask derives the child label from description with a model fallback', async () => {
  const state = setup()
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'a' }, execAt('s1'))
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'b', description: '  build   it  ' }, execAt('s1'))
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'c', description: '   ' }, execAt('s1'))
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'd', description: 42 }, execAt('s1'))
  assert.deepEqual(state.started.map(request => request.label), [
    'crew deepseek-flash',
    'build it',
    'crew deepseek-flash',
    'crew deepseek-flash',
  ])
})

await checkAsync('crew_ask caps a long description label at 120 characters', async () => {
  const state = setup()
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'a', description: 'x'.repeat(121) }, execAt('s1'))
  assert.equal(state.started[0].label.length, 120)
  assert.equal(state.started[0].label, `${'x'.repeat(117)}...`)
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'b', description: 'y'.repeat(120) }, execAt('s1'))
  assert.equal(state.started[1].label, 'y'.repeat(120))
})

await checkAsync('crew_ask forwards resolveMaxDepth as the child recursion cap', async () => {
  const state = setup({ maxDepth: 3 })
  await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(state.started[0].maxDepth, 3)
  assert.equal(state.calls.maxDepth.length, 1)
  assert.deepEqual(state.calls.maxDepth[0].args, [undefined])
  assert.equal(state.calls.maxDepth[0].self, state.ctx.subagents)
})

await checkAsync('crew_ask omits maxDepth when the policy does not provide one', async () => {
  for (const options of [{ noMaxDepth: true }, { maxDepth: undefined }, { maxDepthThrows: true }, { noResolveMaxDepth: true }]) {
    const state = setup(options)
    await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
    assert.equal('maxDepth' in state.started[0], false, JSON.stringify(options))
  }
})

await checkAsync('crew_ask works when the activation has no childId and no dispose callback', async () => {
  const state = setup({ noChildId: true, noDispose: true })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\nanswer from /)
  assert.equal(state.started.length, 1)
  assert.equal(state.calls.dispose.length, 0)
})

await checkAsync('crew_ask marks a non-completed stop reason alongside the text', async () => {
  const state = setup({ result: { output: [{ type: 'text', text: 'partial answer' }], stopReason: 'max_tokens' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]（停止原因：max_tokens）\npartial answer$/)
})

await checkAsync('crew_ask appends the diagnostic for a non-completed child', async () => {
  const state = setup({ result: { output: [{ type: 'text', text: 'partial' }], stopReason: 'error', diagnostic: 'child crashed' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /（停止原因：error）/)
  assert.match(answer, /partial/)
  assert.match(answer, /child crashed/)
  assert.equal(answer.endsWith('child crashed'), true)
})

await checkAsync('crew_ask reports the stop reason and diagnostic when the child returns no text', async () => {
  const state = setup({ result: { output: [], stopReason: 'error', diagnostic: 'child failed' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(answer, '[deepseek-flash · deepseek-account/deepseek-flash] 没有返回最终文本（停止原因：error）。\nchild failed')
})

await checkAsync('crew_ask treats whitespace-only or missing output blocks as no text', async () => {
  const cases = [
    { output: [{ type: 'text', text: '   ' }], stopReason: 'completed' },
    { output: 'nope' },
    { output: [{ type: 'thinking', text: 'hidden' }], stopReason: 'completed' },
  ]
  for (const result of cases) {
    const state = setup({ result })
    const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
    assert.match(answer, /没有返回最终文本/)
    assert.match(answer, new RegExp(`停止原因：${String(result.stopReason)}`))
  }
})

await checkAsync('crew_ask tolerates a child result that is undefined or null', async () => {
  for (const result of [undefined, null]) {
    const state = setup({ result })
    const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
    assert.match(answer, /没有返回最终文本（停止原因：undefined）/)
    assert.equal(state.calls.dispose.length, 1)
  }
})

await checkAsync('crew_ask joins text blocks, ignores non-text blocks and trims the result', async () => {
  const state = setup({
    result: {
      output: [
        { type: 'text', text: '  first line ' },
        { type: 'thinking', text: 'hidden' },
        { type: 'text', text: ' second line  ' },
      ],
      stopReason: 'completed',
    },
  })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(answer, '[deepseek-flash · deepseek-account/deepseek-flash]\nfirst line \n second line')
})

await checkAsync('crew_ask does not truncate an answer at exactly 24000 characters', async () => {
  const body = 'a'.repeat(24000)
  const state = setup({ result: { output: [{ type: 'text', text: body }], stopReason: 'completed' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(answer, `[deepseek-flash · deepseek-account/deepseek-flash]\n${body}`)
  assert.equal(answer.includes('已截断'), false)
})

await checkAsync('crew_ask truncates an answer past 24000 characters with the remaining count', async () => {
  const body = 'b'.repeat(24001)
  const state = setup({ result: { output: [{ type: 'text', text: body }], stopReason: 'completed' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.equal(
    answer,
    `[deepseek-flash · deepseek-account/deepseek-flash]\n${'b'.repeat(24000)}\n\n[已截断：还有 1 个字符未显示]`,
  )
})

await checkAsync('crew_ask reports the exact truncated character count on non-completed results too', async () => {
  const body = 'c'.repeat(24050)
  const state = setup({ result: { output: [{ type: 'text', text: body }], stopReason: 'length' } })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /（停止原因：length）/)
  assert.ok(answer.includes('c'.repeat(24000)))
  assert.ok(answer.includes('[已截断：还有 50 个字符未显示]'))
  assert.equal(answer.includes('c'.repeat(24001)), false)
})

await checkAsync('crew_ask rejects a blank or non-string prompt with a Chinese message', async () => {
  const state = setup()
  for (const prompt of ['', '   ', '\n\t', undefined, null, 42, ['x']]) {
    await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt }, execAt('s1')), error => {
      assert.equal(error.message, 'crew_ask 的 prompt 不能为空。')
      return true
    })
  }
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask requires a calling agent', async () => {
  const state = setup()
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, { signal: new AbortController().signal }),
    error => {
      assert.equal(error.message, 'crew_ask 需要调用它的智能体。')
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask refuses a subagent caller', async () => {
  const state = setup()
  const childAgent = { session: { id: 's1', header: { origin: 'subagent' } } }
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execWith(childAgent)), error => {
    assert.equal(error.message, MESSAGES.subagentOnly)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask reports the empty mix when this session has no models', async () => {
  const empty = setup({ config: { sessions: [] } })
  await assert.rejects(empty.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), error => {
    assert.equal(error.message, MESSAGES.emptyMix)
    return true
  })
  const other = setup()
  await assert.rejects(other.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s2')), error => {
    assert.equal(error.message, MESSAGES.emptyMix)
    return true
  })
  assert.equal(empty.started.length + other.started.length, 0)
})

await checkAsync('crew_ask asks for a model when none is given', async () => {
  const state = setup()
  for (const model of [undefined, '', '   ', 42]) {
    await assert.rejects(state.ask.execute({ model, prompt: 'x' }, execAt('s1')), error => {
      assert.match(error.message, /crew 需要 model 参数/)
      assert.match(error.message, /可用：/)
      return true
    })
  }
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask reports available models for an unknown model', async () => {
  const state = setup()
  await assert.rejects(state.ask.execute({ model: 'nope', prompt: 'x' }, execAt('s1')), error => {
    assert.match(error.message, /混合名单里没有名为 "nope" 的模型/)
    assert.match(error.message, /deepseek-v4-pro（deepseek-account\/deepseek-v4-pro @ max）/)
    assert.match(error.message, /deepseek-flash（deepseek-account\/deepseek-flash）/)
    assert.match(error.message, /crew_list/)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask reports ambiguous fragments with both candidates', async () => {
  const state = setup()
  await assert.rejects(state.ask.execute({ model: 'deepseek', prompt: 'x' }, execAt('s1')), error => {
    assert.match(error.message, /匹配到多个模型/)
    assert.match(error.message, /deepseek-v4-pro/)
    assert.match(error.message, /deepseek-flash/)
    assert.match(error.message, /provider\/model/)
    return true
  })
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask rejects a pre-aborted signal before starting a child', async () => {
  const state = setup()
  const controller = new AbortController()
  controller.abort(new Error('pre aborted'))
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execWith(sessionAgent('s1'), controller.signal)),
    /pre aborted/,
  )
  assert.equal(state.started.length, 0)
  assert.equal(state.calls.dispose.length, 0)
})

await checkAsync('crew_ask maps an aborted signal without throwIfAborted to MESSAGES.cancelled', async () => {
  const state = setup()
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, { agent: sessionAgent('s1'), signal: { aborted: true } }),
    error => {
      assert.equal(error.message, MESSAGES.cancelled)
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_ask aborts while waiting, rejects with the abort reason and disposes the activation', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const controller = new AbortController()
  const run = state.ask.execute(
    { model: 'deepseek-v4-pro', prompt: 'wait' },
    execWith(sessionAgent('s1'), controller.signal),
  )
  await waitFor(() => state.started.length === 1)
  controller.abort(new Error('user stopped'))
  await assert.rejects(run, error => {
    assert.equal(error.message, 'user stopped')
    return true
  })
  await flush(5)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('crew_ask wraps a non-Error abort reason into an Error', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const controller = new AbortController()
  const run = state.ask.execute(
    { model: 'deepseek-flash', prompt: 'wait' },
    execWith(sessionAgent('s1'), controller.signal),
  )
  await waitFor(() => state.started.length === 1)
  controller.abort('stop now')
  await assert.rejects(run, error => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'stop now')
    return true
  })
  await flush(5)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('a late child result after cancellation never becomes an unhandled rejection', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const controller = new AbortController()
  const unhandled = []
  const onUnhandled = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const run = state.ask.execute(
      { model: 'deepseek-flash', prompt: 'wait' },
      execWith(sessionAgent('s1'), controller.signal),
    )
    await waitFor(() => state.started.length === 1)
    controller.abort(new Error('user stopped'))
    await assert.rejects(run, /user stopped/)
    pending.reject(new Error('late child failure'))
    await flush(30)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.equal(unhandled.length, 0)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('crew_ask propagates a rejected child result and still disposes', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const run = state.ask.execute({ model: 'deepseek-flash', prompt: 'wait' }, execAt('s1'))
  await waitFor(() => state.started.length === 1)
  pending.reject(new Error('child exploded'))
  await assert.rejects(run, /child exploded/)
  await flush(5)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('a result that arrives before the abort is returned normally and disposes once', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const controller = new AbortController()
  const run = state.ask.execute(
    { model: 'deepseek-flash', prompt: 'hi' },
    execWith(sessionAgent('s1'), controller.signal),
  )
  await waitFor(() => state.started.length === 1)
  pending.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  const answer = await run
  assert.equal(answer, '[deepseek-flash · deepseek-account/deepseek-flash]\ndone')
  controller.abort(new Error('too late'))
  await flush(5)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('a failing dispose does not replace a captured child result', async () => {
  const state = setup({ disposeError: true })
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\nanswer from /)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('crew_ask works when the execution carries no abort signal', async () => {
  const state = setup()
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, { agent: sessionAgent('s1') })
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\n/)
  assert.equal('signal' in state.started[0], true)
  assert.equal(state.started[0].signal, undefined)
  assert.equal(state.calls.dispose.length, 1)
})

await checkAsync('crew_ask reads the session id from session.header when session.id is absent', async () => {
  const state = setup()
  const agent = { session: { header: { id: 's1', origin: 'user' } } }
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execWith(agent))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\n/)
  assert.equal(state.started.length, 1)
})

await checkAsync('crew_ask wraps a start failure in a Chinese route message', async () => {
  const state = setup({ startError: 'capacity full' })
  await assert.rejects(state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')), error => {
    assert.equal(error.message, '无法在 deepseek-account/deepseek-flash 上启动子代理：capacity full')
    return true
  })
  assert.equal(state.started.length, 1)
  assert.equal(state.calls.dispose.length, 0)
})

await checkAsync('crew_ask renders a non-Error start failure in the wrapper message', async () => {
  const state = setup({ start: async () => { throw 'raw failure' } })
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')),
    /无法在 deepseek-account\/deepseek-flash 上启动子代理：raw failure/,
  )
})

await checkAsync('an abort that lands while starting is not wrapped as a start failure', async () => {
  const controller = new AbortController()
  const state = setup({
    start: async () => {
      controller.abort(new Error('user stopped'))
      throw new Error('capacity full')
    },
  })
  await assert.rejects(
    state.ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execWith(sessionAgent('s1'), controller.signal)),
    error => {
      assert.equal(error.message, 'user stopped')
      assert.equal(error.message.includes('无法在'), false)
      return true
    },
  )
  assert.equal(state.started.length, 1)
})

// ── 10. crew_spawn ─────────────────────────────────────────────────────────

await checkAsync('crew_spawn starts a parent-delivered child on the picked route', async () => {
  const state = setup()
  const exec = execAt('s1')
  const output = await state.spawn.execute(
    {
      model: 'deepseek-v4-pro',
      prompt: '  build it  ',
      description: '  build   it  ',
      name: 'coder',
      cwd: '  D:/work  ',
    },
    exec,
  )
  const request = state.started[0]
  assert.equal(request.provider, 'spawn')
  assert.equal(request.delivery, 'parent')
  assert.equal(request.parent, exec.agent)
  assert.equal(request.signal, exec.signal)
  assert.equal(request.label, 'build it')
  assert.deepEqual(request.prompt, [{ type: 'text', text: 'build it' }])
  assert.deepEqual(request.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  })
  assert.equal(request.maxDepth, 4)
  assert.equal(request.name, 'coder')
  assert.equal(request.cwd, 'D:/work')
  assert.equal(
    output,
    '已启动子代理 coder（子代理会话：child-1），运行在 deepseek-v4-pro（deepseek-account/deepseek-v4-pro @ max）。',
  )
  assert.equal(state.calls.dispose.length, 0)
})

await checkAsync('crew_spawn output includes the child name and childId only when present', async () => {
  const withChild = setup({ activationName: 'worker-7', childId: 'child-42' })
  const output1 = await withChild.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execAt('s1'))
  assert.equal(
    output1,
    '已启动子代理 worker-7（子代理会话：child-42），运行在 deepseek-flash（deepseek-account/deepseek-flash）。',
  )
  const noChild = setup({ noChildId: true })
  const output2 = await noChild.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execAt('s1'))
  assert.equal(output2, '已启动子代理 crew-child，运行在 deepseek-flash（deepseek-account/deepseek-flash）。')
  const emptyChild = setup({ childId: '' })
  const output3 = await emptyChild.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execAt('s1'))
  assert.equal(output3, '已启动子代理 crew-child，运行在 deepseek-flash（deepseek-account/deepseek-flash）。')
})

await checkAsync('crew_spawn returns immediately without waiting for the child result', async () => {
  const pending = {}
  const state = setup({ pendingResult: pending })
  const output = await state.spawn.execute(
    { model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' },
    execAt('s1'),
  )
  assert.match(output, /^已启动子代理 coder（子代理会话：child-1）/)
  assert.equal(state.started.length, 1)
  assert.equal(state.calls.dispose.length, 0)
  assert.equal(typeof pending.resolve, 'function')
  pending.resolve({ output: [{ type: 'text', text: 'late' }], stopReason: 'completed' })
  await flush(5)
  assert.equal(state.calls.dispose.length, 0)
})

await checkAsync('crew_spawn only forwards a name or cwd when they are non-empty', async () => {
  const state = setup()
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'a', description: 'x' }, execAt('s1'))
  assert.equal('name' in state.started[0], false)
  assert.equal('cwd' in state.started[0], false)
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'b', description: 'x', name: '', cwd: '   ' }, execAt('s1'))
  assert.equal('name' in state.started[1], false)
  assert.equal('cwd' in state.started[1], false)
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'c', description: 'x', name: undefined, cwd: undefined }, execAt('s1'))
  assert.equal('name' in state.started[2], false)
  assert.equal('cwd' in state.started[2], false)
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'd', description: 'x', cwd: 42 }, execAt('s1'))
  assert.equal('cwd' in state.started[3], false)
})

await checkAsync('crew_spawn accepts valid child names up to 32 characters', async () => {
  const state = setup()
  const valid = ['coder', 'a', 'agent-1', 'lead2', 'a-b-c', 'a'.repeat(32)]
  for (const childName of valid) {
    await state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x', name: childName }, execAt('s1'))
  }
  assert.deepEqual(state.started.map(request => request.name), valid)
})

async function expectInvalidName(childName) {
  const state = setup()
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x', name: childName }, execAt('s1')),
    error => {
      assert.match(error.message, /子代理名字/)
      assert.match(error.message, /不合法/)
      assert.match(error.message, /以小写字母开头/)
      assert.match(error.message, /只含小写字母、数字、连字符/)
      assert.match(error.message, /不能是 "lead"/)
      assert.ok(error.message.includes(`"${childName}"`), error.message)
      return true
    },
  )
  assert.equal(state.started.length, 0)
  await flush()
}

await checkAsync('crew_spawn rejects an uppercase child name', async () => {
  await expectInvalidName('Coder')
})

await checkAsync('crew_spawn rejects an underscore in a child name', async () => {
  await expectInvalidName('bad_name')
})

await checkAsync('crew_spawn rejects the reserved child name lead', async () => {
  await expectInvalidName('lead')
})

await checkAsync('crew_spawn rejects child names longer than 32 characters', async () => {
  await expectInvalidName('a'.repeat(33))
  await expectInvalidName('a'.repeat(40))
})

await checkAsync('crew_spawn rejects a child name that starts with a digit', async () => {
  await expectInvalidName('1coder')
})

await checkAsync('crew_spawn rejects other malformed child name shapes', async () => {
  for (const childName of ['-coder', 'crew agent', ' coder ', '名字']) {
    await expectInvalidName(childName)
  }
})

await checkAsync('crew_spawn rejects a blank or non-string prompt with a Chinese message', async () => {
  const state = setup()
  for (const prompt of ['', '   ', '\n', undefined, null, 42]) {
    await assert.rejects(
      state.spawn.execute({ model: 'deepseek-flash', prompt, description: 'x' }, execAt('s1')),
      error => {
        assert.equal(error.message, 'crew_spawn 的 prompt 不能为空。')
        return true
      },
    )
  }
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_spawn requires a calling agent', async () => {
  const state = setup()
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, { signal: new AbortController().signal }),
    error => {
      assert.equal(error.message, 'crew_spawn 需要调用它的智能体。')
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_spawn refuses a subagent caller', async () => {
  const state = setup()
  const childAgent = { session: { id: 's1', header: { origin: 'subagent' } } }
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execWith(childAgent)),
    error => {
      assert.equal(error.message, MESSAGES.subagentOnly)
      return true
    },
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_spawn wraps a start failure in a Chinese route message', async () => {
  const state = setup({ startError: 'capacity full' })
  await assert.rejects(
    state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' }, execAt('s1')),
    error => {
      assert.equal(error.message, '无法在 deepseek-account/deepseek-flash 上启动子代理：capacity full')
      return true
    },
  )
  assert.equal(state.started.length, 1)
})

await checkAsync('crew_spawn does not wrap an abort that lands during startup as a start failure', async () => {
  const controller = new AbortController()
  const state = setup({
    start: async () => {
      controller.abort(new Error('user stopped'))
      throw new Error('capacity full')
    },
  })
  await assert.rejects(
    state.spawn.execute(
      { model: 'deepseek-flash', prompt: 'x', description: 'x', name: 'coder' },
      execWith(sessionAgent('s1'), controller.signal),
    ),
    error => {
      assert.equal(error.message, 'user stopped')
      assert.equal(error.message.includes('无法在'), false)
      return true
    },
  )
  assert.equal(state.started.length, 1)
})

await checkAsync('crew_spawn rejects a pre-aborted signal before starting a child', async () => {
  const state = setup()
  const controller = new AbortController()
  controller.abort(new Error('pre aborted'))
  await assert.rejects(
    state.spawn.execute(
      { model: 'deepseek-flash', prompt: 'x', description: 'x' },
      execWith(sessionAgent('s1'), controller.signal),
    ),
    /pre aborted/,
  )
  assert.equal(state.started.length, 0)
})

await checkAsync('crew_spawn derives the label from description with a model fallback and a 120-character cap', async () => {
  const state = setup()
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'a', description: '  build   it  ' }, execAt('s1'))
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'b', description: '   ' }, execAt('s1'))
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'c', description: 'z'.repeat(130) }, execAt('s1'))
  assert.deepEqual(state.started.map(request => request.label), [
    'build it',
    'crew deepseek-flash',
    `${'z'.repeat(117)}...`,
  ])
})

await checkAsync('crew_spawn forwards resolveMaxDepth as the child recursion cap', async () => {
  const state = setup({ maxDepth: 2 })
  await state.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execAt('s1'))
  assert.equal(state.started[0].maxDepth, 2)
  assert.deepEqual(state.calls.maxDepth[0].args, [undefined])
})

await checkAsync('crew_spawn resolves model fragments and provider/model routes', async () => {
  const state = setup()
  await state.spawn.execute({ model: 'flash', prompt: 'a', description: 'x' }, execAt('s1'))
  await state.spawn.execute({ model: 'deepseek-account/deepseek-v4-pro', prompt: 'b', description: 'x' }, execAt('s1'))
  assert.deepEqual(state.started.map(request => request.agentOptions.model), ['deepseek-flash', 'deepseek-v4-pro'])
})

await checkAsync('crew_spawn reports the empty mix or unknown model like crew_ask', async () => {
  const empty = setup({ config: { sessions: [] } })
  await assert.rejects(
    empty.spawn.execute({ model: 'deepseek-flash', prompt: 'x', description: 'x' }, execAt('s1')),
    error => {
      assert.equal(error.message, MESSAGES.emptyMix)
      return true
    },
  )
  const state = setup()
  await assert.rejects(
    state.spawn.execute({ model: 'nope', prompt: 'x', description: 'x' }, execAt('s1')),
    /没有名为 "nope"/,
  )
  assert.equal(empty.started.length + state.started.length, 0)
})

// ── 11. Prompt section and crew_list ───────────────────────────────────────

{
  const state = setup()
  const section = state.sections[0]
  const mixedCurrent = {
    session: { id: 's1', header: { origin: 'user' } },
    model: { current: () => ({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }) },
  }
  const realCurrent = {
    session: { id: 's1', header: { origin: 'user' } },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
  }

  check('prompt section tells the mixed-route chief that it is the orchestrator', () => {
    const text = section.text({ agent: mixedCurrent, scope: 'root' })
    assert.match(text, /Model Crew — 这是一场多模型协作/)
    assert.match(text, /用户在模型下拉的「混合模型」分组里勾选了下面这些模型/)
    assert.match(text, /总理（orchestrator）是 deepseek-v4-pro，也就是你自己/)
    assert.match(text, /本次请求由你执行，其他模型由你分派/)
    assert.match(text, /能力路由/)
    assert.match(text, /拆解/)
    assert.match(text, /并行发起多个 `crew_spawn`/)
    assert.match(text, /流式回复用户/)
    assert.match(text, /名单外的模型不可用/)
    assert.equal(text.includes('当前会话主模型是'), false)
    assert.equal(text.includes('自定义'), false)
    assert.equal(text.includes('混合模型 →'), false)
  })

  check('prompt section names the current real model without claiming the chief is the caller', () => {
    const text = section.text({ agent: realCurrent, scope: 'root' })
    assert.match(text, /当前会话主模型是 deepseek-account\/deepseek-flash/)
    assert.match(text, /（不是混合模型路由）/)
    assert.match(text, /名单里的总理是 deepseek-v4-pro/)
    assert.match(text, /本次主回复由当前主模型完成/)
    assert.match(text, /能力路由/)
    assert.equal(text.includes('也就是你自己'), false)
    assert.equal(text.includes('自定义'), false)
  })

  check('prompt section treats a stale mixed+effort selection as the mixed route', () => {
    const staleCurrent = {
      session: { id: 's1', header: { origin: 'user' } },
      model: { current: () => ({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' }) },
    }
    const text = section.text({ agent: staleCurrent, scope: 'root' })
    assert.match(text, /也就是你自己/)
    assert.equal(text.includes('当前会话主模型是'), false)
  })

  check('prompt section uses neutral wording when the current model is unknown', () => {
    const agent = { session: { id: 's1', header: { origin: 'user' } } }
    const text = section.text({ agent, scope: 'root' })
    assert.match(text, /总理（orchestrator）是 deepseek-v4-pro/)
    assert.match(text, /当会话走「混合模型」路由时由它执行主请求并统筹分派/)
    assert.match(text, /否则由当前主模型统筹/)
    assert.equal(text.includes('也就是你自己'), false)
    assert.equal(text.includes('当前会话主模型是'), false)
    assert.equal(text.includes('自定义'), false)
  })

  check('prompt section treats a throwing or malformed model probe as unknown', () => {
    const throwing = {
      session: { id: 's1', header: { origin: 'user' } },
      model: { current() { throw new Error('probe failed') } },
    }
    const throwingText = section.text({ agent: throwing, scope: 'root' })
    assert.match(throwingText, /总理（orchestrator）是 deepseek-v4-pro/)
    assert.equal(throwingText.includes('也就是你自己'), false)
    assert.equal(throwingText.includes('当前会话主模型是'), false)
    const malformed = {
      session: { id: 's1', header: { origin: 'user' } },
      model: { current: () => ({ provider: 'deepseek-account' }) },
    }
    const malformedText = section.text({ agent: malformed, scope: 'root' })
    assert.equal(malformedText.includes('也就是你自己'), false)
    assert.equal(malformedText.includes('当前会话主模型是'), false)
  })

  check('prompt section is empty for subagents and detached contexts', () => {
    const subagent = { session: { id: 's1', header: { origin: 'subagent' } } }
    assert.equal(section.text({ agent: subagent, scope: 'root' }), '')
    assert.equal(section.text({
      agent: {
        session: { id: 's1', header: { origin: 'subagent' } },
        model: { current: () => ({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }) },
      },
      scope: 'root',
    }), '')
    assert.equal(section.text(undefined), '')
    assert.equal(section.text({}), '')
    assert.equal(section.text({ agent: {} }), '')
  })

  check('prompt section is empty for another conversation or an empty mix', () => {
    assert.equal(section.text({ agent: { session: { id: 's2', header: { origin: 'user' } } }, scope: 'root' }), '')
    const empty = setup({ config: { sessions: [] } })
    assert.equal(empty.sections[0].text({ agent: mixedCurrent, scope: 'root' }), '')
    const noSessions = setup({ config: {} })
    assert.equal(noSessions.sections[0].text({ agent: mixedCurrent, scope: 'root' }), '')
  })

  check('prompt section is empty when the agent cannot call crew_ask', () => {
    const restricted = setup({ toolsGet: () => undefined })
    const text = restricted.sections[0].text({ agent: mixedCurrent, scope: 'root' })
    assert.equal(text, '')
    assert.deepEqual(restricted.calls.toolGet, [{ name: 'crew_ask', scope: 'root' }])
  })

  check('a throwing tools.get does not break prompt assembly', () => {
    const throwing = setup({ toolsGet: () => { throw new Error('lookup failed') } })
    const text = throwing.sections[0].text({ agent: mixedCurrent, scope: 'root' })
    assert.match(text, /Model Crew/)
    assert.match(text, /总理（orchestrator）是 deepseek-v4-pro/)
  })

  check('prompt section carries roster, strengths, routing and working method', () => {
    const text = section.text({ agent: mixedCurrent, scope: 'root' })
    assert.ok(text.includes('- deepseek-v4-pro → deepseek-account/deepseek-v4-pro @ max | 总理（orchestrator） | 强项：语言理解、数学推理 | 弱项：多模态'))
    assert.ok(text.includes('- deepseek-flash → deepseek-account/deepseek-flash | 成员 | 强项：语言理解、代码生成、工具调用'))
    assert.ok(text.includes('能力路由（按维度选当前名单里最强的一个）：'))
    for (const dimension of CAPABILITY_DIMENSIONS) {
      assert.ok(text.includes(`- ${dimension} → `), `missing routing line for ${dimension}`)
    }
    assert.match(text, /工作方式：/)
    assert.match(text, /并行发起多个 `crew_spawn`/)
    assert.match(text, /需要一次性答案用 `crew_ask`，需要动手或多步用 `crew_spawn`/)
  })

  check('prompt section includes single-model guidance', () => {
    const single = setup({ models: [picked('deepseek-account', 'deepseek-flash')] })
    const text = single.sections[0].text({ agent: mixedCurrent, scope: 'root' })
    assert.match(text, /名单里只有一个模型时/)
    assert.match(text, /直接自己完成/)
  })

  check('prompt section treats a session without an origin as user-facing', () => {
    const agent = { session: { id: 's1' } }
    const text = section.text({ agent, scope: 'root' })
    assert.match(text, /Model Crew/)
    assert.match(text, /总理（orchestrator）是 deepseek-v4-pro/)
  })
}

await checkAsync('crew_list lists the mix, its chief and the current mixed route', async () => {
  const state = setup()
  const agent = agentWithCurrent('s1', { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' })
  const text = await state.list.execute({}, execWith(agent))
  assert.ok(text.startsWith('本会话混合名单（2 个模型；总理：deepseek-v4-pro；当前主模型：混合模型）：\n'))
  assert.ok(text.includes('- deepseek-v4-pro → deepseek-account/deepseek-v4-pro @ max | 总理（orchestrator）'))
  assert.ok(text.includes('- deepseek-flash → deepseek-account/deepseek-flash | 成员'))
  assert.ok(text.includes('能力路由'))
  assert.equal(text.includes('自定义'), false)
  assert.equal(text.includes('混合模型 →'), false)
})

await checkAsync('crew_list shows the current real model when the conversation is not on the mixed route', async () => {
  const state = setup()
  const agent = agentWithCurrent('s1', { provider: 'deepseek-account', model: 'deepseek-flash' })
  const text = await state.list.execute({}, execWith(agent))
  assert.ok(text.startsWith('本会话混合名单（2 个模型；总理：deepseek-v4-pro；当前主模型：deepseek-account/deepseek-flash）：\n'))
})

await checkAsync('crew_list omits the current model note when the route cannot be probed', async () => {
  const state = setup()
  const plain = await state.list.execute({}, execWith(sessionAgent('s1')))
  assert.ok(plain.startsWith('本会话混合名单（2 个模型；总理：deepseek-v4-pro）：\n'))
  const throwing = {
    session: { id: 's1', header: { origin: 'user' } },
    model: { current() { throw new Error('probe failed') } },
  }
  const probed = await state.list.execute({}, execWith(throwing))
  assert.ok(probed.startsWith('本会话混合名单（2 个模型；总理：deepseek-v4-pro）：\n'))
  assert.equal(probed.includes('当前主模型'), false)
})

await checkAsync('crew_list reports the empty mix for another session, a detached agent and an empty config', async () => {
  const state = setup()
  assert.equal(await state.list.execute({}, execAt('s2')), MESSAGES.emptyMix)
  assert.equal(await state.list.execute({}, execWith({})), MESSAGES.emptyMix)
  const empty = setup({ config: { sessions: [] } })
  assert.equal(await empty.list.execute({}, execAt('s1')), MESSAGES.emptyMix)
})

await checkAsync('crew_list refuses a subagent with the shared subagentOnly message', async () => {
  const state = setup()
  const child = { session: { id: 's1', header: { origin: 'subagent' } } }
  assert.equal(await state.list.execute({}, execWith(child)), MESSAGES.subagentOnly)
})

await checkAsync('crew_list reads the session id from session.header when session.id is absent', async () => {
  const state = setup()
  const agent = { session: { header: { id: 's1', origin: 'user' } } }
  const text = await state.list.execute({}, execWith(agent))
  assert.ok(text.startsWith('本会话混合名单（2 个模型；总理：deepseek-v4-pro）：\n'))
  assert.ok(text.includes('deepseek-v4-pro'))
})

await checkAsync('prompt and crew_list inject balances and prices for selected providers only', async () => {
  const models = [
    picked('deepseek-account', 'deepseek-v4-pro'),
    picked('cephalon', 'kimi-k3.1-pro'),
    picked('tokens-anywhere-deepseek', 'deepseek-flash'),
  ]
  const routes = {
    '/api/dsh-account-balance-rows/balances': {
      balances: {
        cephalon: { status: 'ok', amount: 0.32, currency: 'CNY' },
        google: { status: 'ok', amount: 99, currency: 'CNY' },
      },
    },
    '/api/tokens-anywhere/state': {
      state: { balance: { available: 0.04 }, money: { currency: 'USD', cnyRate: 8 } },
    },
    '/api/tokens-anywhere/pricing': {
      currency: 'CNY',
      models: [
        { id: 'deepseek-v4-pro', input: 4.5, cacheRead: 0.15, output: 13.5, variable: true },
        { id: 'deepseek-flash', input: 1, cacheRead: 0.02, output: 4 },
        { id: 'unselected-model', input: 0.01, output: 0.01 },
      ],
    },
  }
  const connection = {
    browserPeer: { principal: { kind: 'owner' } },
    createSharedFetchHandler() {
      return {
        async fetch(request) {
          const path = new URL(request.url).pathname
          return new Response(JSON.stringify(routes[path] ?? {}), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      }
    },
  }
  const deepseekAccount = {
    async getBalance() {
      return { status: 'ready', value: [{ currency: 'CNY', balance: '5.02' }], bonusWallets: [] }
    },
  }
  const state = setup({ config: mixConfig('s1', models), services: { connection, deepseekAccount } })
  const list = await state.list.execute({}, execAt('s1'))
  assert.ok(list.includes('deepseek-account/deepseek-v4-pro') && list.includes('余额：¥5.02'))
  assert.ok(list.includes('cephalon/kimi-k3.1-pro') && list.includes('余额：¥0.32'))
  assert.ok(list.includes('tokens-anywhere-deepseek/deepseek-flash') && list.includes('余额：¥0.32'))
  assert.ok(list.includes('输入 ¥4.5 / 缓存 ¥0.15 / 输出 ¥13.5'))
  assert.ok(list.includes('输入 ¥1 / 缓存 ¥0.02 / 输出 ¥4'))
  assert.equal(list.includes('unselected-model'), false)
  assert.equal(list.includes('¥99.00'), false)
  const mixedAgent = {
    session: { id: 's1', header: { origin: 'user' } },
    model: { current: () => ({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }) },
  }
  const prompt = state.sections[0].text({ agent: mixedAgent, scope: 'root' })
  assert.ok(prompt.includes('已勾选的提供商：deepseek-account、cephalon、tokens-anywhere-deepseek'))
  assert.ok(prompt.includes('余额：¥5.02'))
  assert.ok(prompt.includes('结合上面各成员的余额与价格选择具体模型'))
  assert.ok(prompt.includes('需要最新数据时先调用 `crew_list`'))
})

// ── 12. apply, LLM lifecycle and effects ───────────────────────────────────

const effectLabels = state => state.calls.effects.map(entry => entry.label)

await checkAsync('apply registers normalization, tools, route and prompt section effects', async () => {
  const state = setup()
  assert.deepEqual(effectLabels(state), [
    'model-crew: normalize mixed selection',
    'model-crew: tools',
    'model-crew: mixed route',
    'model-crew: prompt section',
  ])
  assert.deepEqual(state.calls.on.map(entry => entry.event), ['agent/created'])
  assert.deepEqual(state.calls.inject, [['llm']])
  assert.equal(state.adapters.length, 1)
  await flush()
})

await checkAsync('the agent/created listener strips a stale effort from live mixed selections', async () => {
  const state = setup()
  const handler = state.calls.on[0].handler
  assert.equal(typeof handler, 'function')
  const stale = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' })
  handler({ agent: stale.agent })
  assert.deepEqual(stale.selects, [{ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }])
  assert.deepEqual(stale.agent.model.current(), { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL })
  const clean = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL })
  handler({ agent: clean.agent })
  assert.equal(clean.selects.length, 0)
  const real = mixedAgent({ provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' })
  handler({ agent: real.agent })
  assert.equal(real.selects.length, 0)
  await flush()
})

await checkAsync('apply normalizes agents that are already live when it activates', async () => {
  const stale = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' })
  const clean = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL })
  const real = mixedAgent({ provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' })
  let listCalls = 0
  const state = setup({
    agents: {
      list() {
        listCalls += 1
        return [stale.agent, clean.agent, real.agent]
      },
    },
  })
  assert.equal(listCalls, 1)
  assert.deepEqual(stale.selects, [{ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }])
  assert.equal(clean.selects.length, 0)
  assert.equal(real.selects.length, 0)
  await flush()
})

await checkAsync('apply normalizes live agents even when ctx.on is unavailable', async () => {
  const stale = mixedAgent({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL, reasoningEffort: 'max' })
  const state = setup({ noOn: true, agents: { list: () => [stale.agent] } })
  assert.deepEqual(stale.selects, [{ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }])
  assert.deepEqual(state.calls.on, [])
  assert.deepEqual(effectLabels(state), ['model-crew: tools', 'model-crew: mixed route', 'model-crew: prompt section'])
  await flush()
})

check('apply tolerates a context without ctx.on or an agents service', () => {
  const state = makeCtx({ noOn: true })
  assert.doesNotThrow(() => apply(state.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.deepEqual(state.calls.on, [])
  assert.deepEqual(effectLabels(state), ['model-crew: tools', 'model-crew: mixed route', 'model-crew: prompt section'])
  assert.equal(state.tools.length, 3)
})

check('apply tolerates an agents service without list() and a throwing list()', () => {
  const withoutList = makeCtx({ agents: {} })
  assert.doesNotThrow(() => apply(withoutList.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.equal(withoutList.tools.length, 3)
  const throwingList = makeCtx({ agents: { list() { throw new Error('list failed') } } })
  assert.doesNotThrow(() => apply(throwingList.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.equal(throwingList.tools.length, 3)
})

check('apply warns and continues when ctx.on throws', () => {
  const state = makeCtx({ onThrows: true })
  assert.doesNotThrow(() => apply(state.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.ok(state.logs.warn.includes('无法监听 agent/created：on failed'))
  assert.equal(state.calls.on.length, 1)
  assert.deepEqual(effectLabels(state), ['model-crew: tools', 'model-crew: mixed route', 'model-crew: prompt section'])
  assert.equal(state.tools.length, 3)
  assert.equal(state.sections.length, 1)
})

check('apply skips the normalization effect when ctx.on returns no disposer', () => {
  const state = makeCtx({ onReturnsUndefined: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.deepEqual(effectLabels(state), ['model-crew: tools', 'model-crew: mixed route', 'model-crew: prompt section'])
  assert.equal(state.tools.length, 3)
})

check('effect cleanups release the listener, tools, route and section', () => {
  const state = makeCtx()
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  const byLabel = label => state.calls.effects.find(entry => entry.label === label)
  byLabel('model-crew: normalize mixed selection').cleanup()
  assert.deepEqual(state.calls.off, ['agent/created'])
  byLabel('model-crew: tools').cleanup()
  assert.deepEqual(state.calls.toolDisposed, ['crew_list', 'crew_ask', 'crew_spawn'])
  byLabel('model-crew: mixed route').cleanup()
  assert.equal(state.calls.adapterHandle, 1)
  byLabel('model-crew: prompt section').cleanup()
  assert.equal(state.calls.sectionDisposed, 1)
})

check('adapter cleanup swallows a failing release handle', () => {
  const state = makeCtx({ adapterHandleThrows: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  const routeEffect = state.calls.effects.find(entry => entry.label === 'model-crew: mixed route')
  assert.doesNotThrow(() => routeEffect.cleanup())
  assert.equal(state.calls.adapterHandle, 1)
})

await checkAsync('the mixed route registers when the LLM service arrives after apply', async () => {
  const state = makeCtx({ lateLlm: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.adapters.length, 0)
  assert.equal(state.tools.length, 3)
  assert.equal(state.sections.length, 1)
  assert.deepEqual(effectLabels(state), ['model-crew: normalize mixed selection', 'model-crew: tools', 'model-crew: prompt section'])
  state.fireInjected()
  assert.equal(state.adapters.length, 1)
  assert.equal(state.adapters[0].adapter.providerInfo(PSEUDO_PROVIDER).name, '混合模型')
  assert.ok(effectLabels(state).includes('model-crew: mixed route'))
  await flush()
  assert.ok(state.logs.info.includes('混合模型路由已就绪：model-crew/mixed（混合模型）'))
})

await checkAsync('a late LLM callback registers its adapter effect on the injected scope', async () => {
  const scopeEffects = []
  const scope = {
    llm: undefined,
    effect(fn, label) {
      const entry = { label, cleanup: undefined }
      scopeEffects.push(entry)
      entry.cleanup = fn()
      return entry.cleanup
    },
  }
  const state = makeCtx({ lateLlm: true, scope })
  scope.llm = state.llm
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  state.fireInjected()
  assert.deepEqual(scopeEffects.map(entry => entry.label), ['model-crew: mixed route'])
  assert.equal(state.adapters.length, 1)
  assert.equal(state.calls.effects.some(entry => entry.label === 'model-crew: mixed route'), false)
  scopeEffects[0].cleanup()
  assert.equal(state.calls.adapterHandle, 1)
  await flush()
})

await checkAsync('a late LLM scope without effect falls back to the plugin context effect', async () => {
  const holder = {}
  const scope = { get: service => service === 'llm' ? holder.llm : undefined }
  const state = makeCtx({ lateLlm: true, scope })
  holder.llm = state.llm
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  state.fireInjected()
  assert.equal(state.adapters.length, 1)
  assert.ok(effectLabels(state).includes('model-crew: mixed route'))
  await flush()
})

await checkAsync('apply without an LLM service still registers tools and the prompt section', async () => {
  const state = makeCtx({ noLlm: true })
  assert.doesNotThrow(() => apply(state.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.equal(state.adapters.length, 0)
  assert.equal(state.tools.length, 3)
  assert.equal(state.sections.length, 1)
  assert.deepEqual(effectLabels(state), ['model-crew: normalize mixed selection', 'model-crew: tools', 'model-crew: prompt section'])
  await flush()
  assert.equal(state.calls.listModels.length, 0)
  assert.equal(state.calls.resolveModelInfo.length, 0)
  assert.equal(state.calls.listProviders, 0)
  assert.deepEqual(state.logs.warn, [])
})

await checkAsync('when ctx.inject is unavailable the plugin falls back to ctx.get for the LLM', async () => {
  const state = makeCtx({ noInject: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.adapters.length, 1)
  assert.equal(state.calls.inject.length, 0)
  assert.deepEqual(effectLabels(state), ['model-crew: normalize mixed selection', 'model-crew: tools', 'model-crew: mixed route', 'model-crew: prompt section'])
  await flush()
})

check('apply without ctx.inject and without an LLM service does not crash', () => {
  const state = makeCtx({ noInject: true, noLlm: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.adapters.length, 0)
  assert.equal(state.tools.length, 3)
  assert.equal(state.sections.length, 1)
})

check('when ctx.inject throws the plugin warns and still registers the route through ctx.get', () => {
  const state = makeCtx({ injectThrows: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.calls.inject.length, 1)
  assert.ok(state.logs.warn.includes('无法等待 LLM 服务：inject failed'))
  assert.equal(state.adapters.length, 1)
  assert.equal(state.tools.length, 3)
})

check('when ctx.inject throws and no LLM exists the plugin only warns', () => {
  const state = makeCtx({ injectThrows: true, noLlm: true })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.ok(state.logs.warn.includes('无法等待 LLM 服务：inject failed'))
  assert.equal(state.adapters.length, 0)
  assert.equal(state.tools.length, 3)
})

check('a taken route id only warns and leaves the rest of the plugin alive', () => {
  const state = makeCtx({ llmOverrides: { registerAdapter() { throw new Error('route taken') } } })
  assert.doesNotThrow(() => apply(state.ctx, mixConfig('s1', DEFAULT_MODELS)))
  assert.ok(state.logs.warn.includes('无法注册混合模型路由 model-crew：route taken'))
  assert.equal(state.adapters.length, 0)
  assert.equal(state.tools.length, 3)
  assert.equal(state.sections.length, 1)
  const routeEffect = state.calls.effects.find(entry => entry.label === 'model-crew: mixed route')
  assert.equal(typeof routeEffect.cleanup, 'function')
  assert.doesNotThrow(() => routeEffect.cleanup())
  assert.equal(state.calls.listModels.length, 0)
})

check('the plugin logger object sink receives warnings', () => {
  const state = makeCtx({
    loggerKind: 'object',
    llmOverrides: { registerAdapter() { throw new Error('route taken') } },
  })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.ok(state.logs.warn.includes('无法注册混合模型路由 model-crew：route taken'))
  assert.equal(state.calls.loggerNames.length, 0)
})

check('warnings fall back to console.warn when no logger is provided', () => {
  const originalWarn = console.warn
  const captured = []
  console.warn = message => { captured.push(String(message)) }
  try {
    const state = makeCtx({
      noLogger: true,
      llmOverrides: { registerAdapter() { throw new Error('route taken') } },
    })
    apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  } finally {
    console.warn = originalWarn
  }
  assert.ok(captured.includes('[model-crew] 无法注册混合模型路由 model-crew：route taken'))
})

await checkAsync('the logger factory is tagged with model-crew and the self-check logs readiness', async () => {
  const state = setup()
  await flush()
  assert.ok(state.calls.loggerNames.includes('model-crew'))
  assert.ok(state.logs.info.includes('混合模型路由已就绪：model-crew/mixed（混合模型）'))
  assert.deepEqual(state.calls.listModels, ['model-crew'])
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('a failing listModels self-check only warns', async () => {
  const state = makeCtx({ llmOverrides: { listModels: async () => { throw new Error('catalog exploded') } } })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  assert.equal(state.adapters.length, 1)
  await flush()
  assert.ok(state.logs.warn.includes('混合模型路由自检失败：catalog exploded'))
  assert.equal(state.logs.info.some(message => message.startsWith('混合模型路由已就绪')), false)
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('a failing resolveModelInfo self-check only warns', async () => {
  const state = makeCtx({
    llmOverrides: {
      resolveModelInfo: async (provider, model) => {
        if (provider === PSEUDO_PROVIDER) throw new Error('pseudo model rejected')
        return { id: model }
      },
    },
  })
  apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
  await flush()
  assert.ok(state.logs.warn.includes('混合模型路由自检失败：pseudo model rejected'))
  assert.equal(state.logs.info.some(message => message.startsWith('混合模型路由已就绪')), false)
})

await checkAsync('the self-check is skipped when listModels or resolveModelInfo is unavailable', async () => {
  for (const llmOverrides of [{ listModels: undefined }, { resolveModelInfo: undefined }]) {
    const state = makeCtx({ llmOverrides })
    apply(state.ctx, mixConfig('s1', DEFAULT_MODELS))
    await flush()
    assert.ok(state.logs.info.includes('混合模型路由已就绪：model-crew/mixed'), JSON.stringify(llmOverrides))
    assert.equal(state.calls.listModels.length, 0)
    assert.equal(state.calls.listProviders, 0)
  }
})

await checkAsync('startup never enumerates providers', async () => {
  const state = setup()
  await flush()
  assert.equal(state.calls.listProviders, 0)
  assert.deepEqual(state.calls.listModels, ['model-crew'])
  assert.deepEqual(
    state.calls.resolveModelInfo.map(call => [call.provider, call.model]),
    [['model-crew', 'mixed']],
  )
})

await checkAsync('apply can be called independently for different contexts and configs', async () => {
  const first = setup({ models: [picked('deepseek-account', 'deepseek-v4-pro', 'max')] })
  const second = setup({ models: [picked('deepseek-account', 'deepseek-flash', 'high')] })
  const firstText = await first.list.execute({}, execAt('s1'))
  const secondText = await second.list.execute({}, execAt('s1'))
  assert.ok(firstText.startsWith('本会话混合名单（1 个模型；总理：deepseek-v4-pro）：\n'))
  assert.equal(firstText.includes('deepseek-flash'), false)
  assert.ok(secondText.startsWith('本会话混合名单（1 个模型；总理：deepseek-flash）：\n'))
  assert.equal(secondText.includes('deepseek-v4-pro'), false)
  assert.equal(first.adapters.length, 1)
  assert.equal(second.adapters.length, 1)
  assert.notStrictEqual(first.adapters[0].adapter, second.adapters[0].adapter)
  await flush()
  assert.equal(first.calls.listModels.length, 1)
  assert.equal(second.calls.listModels.length, 1)
})

await checkAsync('a real default observed at apply survives a later switch to the mixed route', async () => {
  let selection = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
  const state = setup({
    config: { sessions: [] },
    agentDefaultModel: { currentSelection: () => selection },
    resolveModelInfo: async (_provider, model) => ({
      context: { contextWindow: model === 'deepseek-v4-pro' ? 333 : 999 },
      reasoning: { efforts: [{ id: 'high' }, { id: 'max' }], defaultEffort: 'high' },
    }),
  })
  assert.ok(state.calls.get.includes('agentDefaultModel'))
  selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'high' })
  const adapter = state.adapters[0].adapter
  await collect(adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream.length, 1)
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-v4-pro')
  assert.equal(state.calls.stream[0].reasoningEffort, 'high')
  const resolved = await adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 333)
  const image = { width: 10, height: 20, bytes: 5 }
  const imageTarget = adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.equal(imageTarget.provider, 'deepseek-account')
  assert.equal(imageTarget.model, 'deepseek-v4-pro')
  const pricing = adapter.imageRequestPricing(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(pricing.provider, 'deepseek-account')
  assert.equal(pricing.model, 'deepseek-v4-pro')
  assert.equal(state.calls.listProviders, 0)
})

await checkAsync('a mixed default at activation resolves through the catalog and remembers the chosen model', async () => {
  const selection = { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL }
  const state = setup({
    config: { sessions: [] },
    agentDefaultModel: { currentSelection: () => selection },
    resolveModelInfo: async (_provider, model) => ({
      context: { contextWindow: model === 'deepseek-flash' ? 111 : 999 },
      reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' },
    }),
  })
  assert.equal(deploymentTarget(state.ctx), undefined)
  const adapter = state.adapters[0].adapter
  await collect(adapter.stream({ sessionId: 's1', messages: [] }))
  assert.equal(state.calls.stream[0].provider, 'deepseek-account')
  assert.equal(state.calls.stream[0].model, 'deepseek-flash')
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: '' })
  const resolved = await adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 111)
  assert.equal(state.calls.listProviders, 1)
  assert.equal(state.calls.listModels.filter(provider => provider === 'deepseek-account').length, 1)
})

await checkAsync('apply warms the catalog fallback when the stored default is the mixed route', async () => {
  const state = setup({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
  })
  assert.equal(deploymentTarget(state.ctx), undefined)
  await waitFor(() => deploymentTarget(state.ctx) !== undefined)
  assert.deepEqual(deploymentTarget(state.ctx), { provider: 'deepseek-account', model: 'deepseek-flash', effort: '' })
  assert.equal(state.calls.listProviders, 1)
  assert.equal(state.calls.listModels.filter(provider => provider === 'deepseek-account').length, 1)
  const adapter = state.adapters[0].adapter
  const image = { width: 10, height: 20, bytes: 5 }
  const target = adapter.imageRequestTarget(PSEUDO_PROVIDER, PSEUDO_MODEL, image)
  assert.equal(target.provider, 'deepseek-account')
  assert.equal(target.model, 'deepseek-flash')
  assert.equal(target.maxImageBytes, 7)
  assert.equal(target.imageTargetBytes, 6)
  const resolved = await adapter.resolveModel(PSEUDO_PROVIDER, PSEUDO_MODEL)
  assert.equal(resolved.context.contextWindow, 1048576)
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(state.calls.listProviders, 1)
  await flush()
})

await checkAsync('a mixed default with an empty catalog reports noTarget and remembers nothing', async () => {
  const state = setup({
    config: { sessions: [] },
    defaultSelection: { provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL },
    catalog: {},
  })
  const adapter = state.adapters[0].adapter
  await assert.rejects(collect(adapter.stream({ sessionId: 's1', messages: [] })), error => {
    assert.equal(error.message, MESSAGES.noTarget)
    return true
  })
  assert.equal(deploymentTarget(state.ctx), undefined)
  assert.equal(state.calls.listProviders, 1)
  await flush()
})

// ── 13. Config compatibility end to end ───────────────────────────────────

await checkAsync('a legacy config entry without effort works end to end', async () => {
  const legacy = {
    legacyTop: 1,
    sessions: [{
      sessionId: 's1',
      legacyEntry: true,
      models: [{ provider: 'deepseek-account', model: 'deepseek-flash', legacyModel: 'x' }],
    }],
  }
  const state = setup({ config: legacy })
  const list = await state.list.execute({}, execAt('s1'))
  assert.ok(list.startsWith('本会话混合名单（1 个模型；总理：deepseek-flash）：\n'))
  assert.ok(list.includes('- deepseek-flash → deepseek-account/deepseek-flash | 总理（orchestrator） | 强项：语言理解、代码生成、工具调用'))
  assert.equal(list.includes('@ undefined'), false)
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash\]\n/)
  assert.deepEqual(state.started[0].agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(state.started[0].label, 'crew deepseek-flash')
  await flush()
})

await checkAsync('apply accepts a Config-parsed volatile config object', async () => {
  const parsed = Config({
    sessions: [{
      sessionId: 's1',
      models: [{ provider: 'deepseek-account', model: 'deepseek-v4-pro', effort: 'max' }],
    }],
  })
  const state = setup({ config: parsed })
  const list = await state.list.execute({}, execAt('s1'))
  assert.ok(list.startsWith('本会话混合名单（1 个模型；总理：deepseek-v4-pro）：\n'))
  assert.ok(list.includes('deepseek-account/deepseek-v4-pro @ max'))
  const answer = await state.ask.execute({ model: 'deepseek-v4-pro', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-v4-pro · deepseek-account\/deepseek-v4-pro @ max\]\n/)
  assert.deepEqual(state.started[0].agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  })
  await flush()
})

await checkAsync('legacy config entries with explicit efforts keep their effort in the route output', async () => {
  const state = setup({
    models: [
      picked('deepseek-account', 'deepseek-v4-pro', 'max'),
      picked('deepseek-account', 'deepseek-flash', 'high'),
    ],
  })
  const list = await state.list.execute({}, execAt('s1'))
  assert.ok(list.includes('deepseek-account/deepseek-v4-pro @ max'))
  assert.ok(list.includes('deepseek-account/deepseek-flash @ high'))
  const answer = await state.ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1'))
  assert.match(answer, /^\[deepseek-flash · deepseek-account\/deepseek-flash @ high\]\nanswer from deepseek-account\/deepseek-flash@high$/)
  await flush()
})

// __END__

console.log(`checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
