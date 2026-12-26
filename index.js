/**
 * Model Crew — host half.
 *
 * Per conversation, the user picks a set of models in the composer's model menu
 * (session-scoped, keyed by Session id). The split is left to the agent: heavy
 * work goes to the strongest model in the set, light work to the fastest.
 *
 * This half exposes the mix to the agent as one prompt section and three tools
 * (`crew_list`, `crew_ask`, `crew_spawn`). Delegation runs through
 * `ctx.subagents.startActivation` on the in-process `spawn` backend, with the
 * picked model's provider, model and reasoning effort.
 *
 * The mix lives in this entry's Config as a `volatile` array of
 * `{ sessionId, models }` entries, so a write from the model picker updates the
 * live `config` reference without remounting, and every tool call reads the
 * current value.
 *
 * The request route runs on the conversation's chief ("总理"): the ticked model
 * with the highest priority in PRIORITY_ORDER, falling back to the deployment
 * default when the mix is empty. The same chief is what the prompt section and
 * the model menu show, so "who answers me" never depends on tick order alone.
 */

import z from '@deepseek-ai/schemastery'

export const name = 'model-crew'

/** Services this plugin cannot run without. `llm` is optional and awaited via `ctx.inject`. */
export const inject = ['tools', 'subagents', 'systemPrompt']

/** Provider name of the in-process spawn backend used for every delegation. */
const SPAWN_PROVIDER = 'spawn'

/**
 * The selectable "mixed" route. Registering this provider puts a real,
 * selectable row in the composer's model list; every request it receives is
 * forwarded to the conversation's chief.
 */
export const PSEUDO_PROVIDER = 'model-crew'
export const PSEUDO_MODEL = 'mixed'

/**
 * Display labels of the mixed route as they appear in the model picker. The
 * user asked for the selected row itself to read "混合模型" (2026-12-13:
 * "这个选好模型的叫混合模型"), so the provider group and its selectable row
 * share that name; the trigger then shows "混合模型" instead of a bare "自定义".
 */
export const PROVIDER_TITLE = '混合模型'
export const MODEL_TITLE = '混合模型'

/** The menu path every fixable message points the user at. */
export const MENU_HINT = '模型下拉 → 混合模型'

/** Messages shared by the tools and the route adapter. */
export const MESSAGES = {
  emptyMix: `本会话还没有混合名单。请在「${MENU_HINT}」里勾选要参与的模型。`,
  noTarget: `混合模型还没有可用的转发目标：请在「${MENU_HINT}」里勾选模型，或先设置一个部署默认模型。`,
  noLlm: '混合模型需要 LLM 服务来转发请求。',
  cancelled: 'crew_ask 已取消。',
  subagentOnly: '子代理不参与混合分派：请直接完成你的任务，或把需要协作的部分交给父智能体。',
}

/** One model inside a conversation's mix. Empty strings mean "not chosen". */
export const MixModel = z.object({
  provider: z.string().default(''),
  model: z.string().default(''),
  /** Reasoning effort id; empty uses the model's own default. */
  effort: z.string().default(''),
})

/** One conversation's mix: the models the user ticked for that Session. */
export const MixEntry = z.object({
  sessionId: z.string().default(''),
  models: z.array(MixModel).default([]),
})

/** Plugin configuration. `sessions` is volatile: the picker rewrites it atomically. */
export const Config = z.object({
  sessions: z.array(MixEntry).default([]).volatile(),
})

/** Write one diagnostic line to the Host log when one is available. */
function emitLog(ctx, level, message) {
  try {
    const factory = ctx === undefined || ctx === null ? undefined : ctx.logger
    const sink = typeof factory === 'function' ? factory('model-crew') : factory
    if (sink !== undefined && sink !== null && typeof sink[level] === 'function') {
      sink[level](message)
      return
    }
    if (level === 'warn' && typeof console !== 'undefined') console.warn(`[model-crew] ${message}`)
  } catch {
    // Logging must never throw.
  }
}

/** Report a non-fatal plugin problem. */
function warn(ctx, message) {
  emitLog(ctx, 'warn', message)
}

/** Report a normal lifecycle fact. */
function info(ctx, message) {
  emitLog(ctx, 'info', message)
}

/** Render an unknown thrown value for a model-facing message. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'unknown error'
}

/** Read a Config field the loader may hand over as a live volatile reference. */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/** The Session id of an agent, or an empty string for a detached agent. */
function sessionIdOf(agent) {
  const session = agent === undefined || agent === null ? undefined : agent.session
  if (session === undefined || session === null) return ''
  if (typeof session.id === 'string') return session.id
  const header = session.header
  return header !== undefined && header !== null && typeof header.id === 'string' ? header.id : ''
}

/** The agent's current model selection, when the runtime exposes it. */
function currentRouteOf(agent) {
  try {
    const model = agent === undefined || agent === null ? undefined : agent.model
    const selection = model !== undefined && model !== null && typeof model.current === 'function'
      ? model.current()
      : undefined
    if (selection !== null && selection !== undefined
      && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return selection
    }
  } catch {
    // A probing failure must never break prompt or tool output.
  }
  return undefined
}

/** Whether an agent is a delegated child rather than a user-facing conversation. */
function isSubagentAgent(agent) {
  const header = agent === undefined || agent === null ? undefined : agent.session?.header
  return header !== undefined && header !== null && header.origin === 'subagent'
}

/** Whether one model selection points at this plugin's mixed route. */
export function isMixedSelection(selection) {
  return selection !== null && selection !== undefined
    && selection.provider === PSEUDO_PROVIDER && selection.model === PSEUDO_MODEL
}

/**
 * Strip an effort from a stale mixed-route selection. The pseudo model
 * advertises no reasoning levels, so a selection saved while an earlier build
 * advertised a shared global level would fail the runtime's outer request
 * validation; per-model efforts live in the mix instead.
 * @param {object} agent - live agent exposing `model.current()` and `model.select()`.
 * @returns {boolean} whether a selection was normalized.
 */
export function normalizeMixedSelection(agent) {
  try {
    const model = agent === undefined || agent === null ? undefined : agent.model
    if (model === undefined || model === null
      || typeof model.current !== 'function' || typeof model.select !== 'function') return false
    const selection = model.current()
    if (!isMixedSelection(selection)) return false
    if (typeof selection.reasoningEffort !== 'string' || selection.reasoningEffort === '') return false
    model.select({ provider: PSEUDO_PROVIDER, model: PSEUDO_MODEL })
    return true
  } catch {
    return false
  }
}

/** Human-readable route label for the mixed route or a real provider/model pair. */
function displayRouteOf(selection) {
  if (isMixedSelection(selection)) return PROVIDER_TITLE
  return `${selection.provider}/${selection.model}`
}

/**
 * The conversation's mix, normalized and detached from the config reference.
 * Duplicate provider/model entries are ignored; the first one wins.
 * @param {typeof Config} config - live plugin configuration.
 * @param {string} sessionId - Session the mix belongs to.
 * @returns {Array<{key: string, provider: string, model: string, effort: string}>}
 */
export function mixOf(config, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return []
  const raw = unwrap(config === undefined || config === null ? undefined : config.sessions)
  if (!Array.isArray(raw)) return []
  const entry = raw.find(candidate => candidate !== null && typeof candidate === 'object' && candidate.sessionId === sessionId)
  if (entry === undefined || !Array.isArray(entry.models)) return []
  const mix = []
  const seen = new Set()
  for (const item of entry.models) {
    if (item === null || typeof item !== 'object') continue
    const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    if (provider === '' || model === '') continue
    if (provider === PSEUDO_PROVIDER) continue
    const key = `${provider}/${model}`
    if (seen.has(key)) continue
    seen.add(key)
    mix.push({
      key,
      provider,
      model,
      effort: typeof item.effort === 'string' ? item.effort.trim() : '',
    })
  }
  return mix
}

/** The chosen effort of one target, tolerating hand-built entries without one. */
function effortOf(target) {
  return target !== null && target !== undefined && typeof target.effort === 'string'
    ? target.effort.trim()
    : ''
}

/** The exact route of one mix entry, for display. */
export function routeOf(target) {
  const effort = effortOf(target)
  return `${target.provider}/${target.model}${effort === '' ? '' : ` @ ${effort}`}`
}

/**
 * Real defaults remembered per plugin context. Selecting any non-default model
 * in the composer (including this plugin's mixed route) makes the session
 * controller save that selection as the deployment default too. When the stored
 * default points at the mixed route it is not a runnable target, so an empty mix
 * falls back to the last real default this plugin observed, and finally to a
 * real catalog model.
 */
const rememberedDefaults = new WeakMap()

/** One in-flight catalog fallback lookup per plugin context. */
const fallbackFlights = new WeakMap()

/** Remember one runnable real route for this plugin context. */
function rememberRealDefault(ctx, target) {
  if (ctx === undefined || ctx === null || typeof ctx !== 'object') return
  if (target === undefined || target === null || typeof target !== 'object') return
  try {
    rememberedDefaults.set(ctx, {
      provider: String(target.provider),
      model: String(target.model),
      effort: typeof target.effort === 'string' ? target.effort : '',
    })
  } catch {
    // A non-object context cannot be a WeakMap key; nothing to remember.
  }
}

/** The last real route remembered for this plugin context, if any. */
function rememberedDefault(ctx) {
  if (ctx === undefined || ctx === null || typeof ctx !== 'object') return undefined
  try {
    return rememberedDefaults.get(ctx)
  } catch {
    return undefined
  }
}

/**
 * The deployment default route, used when a conversation's mix picks nobody.
 * A stored default that is this plugin's own mixed route is ignored in favour
 * of the last real default, so selecting the mixed route never makes an
 * empty mix unrunnable.
 * @param {object} ctx - plugin context.
 * @returns {{provider: string, model: string, effort: string}|undefined}
 */
export function deploymentTarget(ctx) {
  try {
    const defaults = ctx === undefined || ctx === null ? undefined : ctx.get('agentDefaultModel')
    const selection = defaults !== undefined && defaults !== null && typeof defaults.currentSelection === 'function'
      ? defaults.currentSelection()
      : undefined
    if (selection !== undefined && selection !== null) {
      const provider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
      const model = typeof selection.model === 'string' ? selection.model.trim() : ''
      if (provider !== '' && model !== '' && provider !== PSEUDO_PROVIDER) {
        const target = {
          provider,
          model,
          effort: typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : '',
        }
        rememberRealDefault(ctx, target)
        return target
      }
    }
  } catch {
    // Fall through to the remembered default.
  }
  return rememberedDefault(ctx)
}

/** Provider preference for a real fallback when no default was ever observed. */
function fallbackProviderRank(id) {
  if (id === 'deepseek-account') return 0
  if (id === 'deepseek-official') return 1
  return 2
}

/** Model preference for a real fallback: the fast DeepSeek default, then any flash, then the first. */
function chooseFallbackModel(models) {
  const list = Array.isArray(models)
    ? models.filter(model => model !== null && model !== undefined
      && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
    : []
  return list.find(model => model.id === 'deepseek-flash')
    ?? list.find(model => /flash/i.test(model.id))
    ?? list[0]
}

/**
 * Resolve a runnable real model when the stored default is the mixed route and
 * no real default was remembered yet (for example right after a restart).
 * Picks the first catalog model of the preferred provider and caches it.
 * Concurrent callers (the startup warm-up and the first request) share one
 * lookup, so a pseudo default costs at most one provider-catalog probe.
 * @param {object} ctx - plugin context.
 * @returns {Promise<{provider: string, model: string, effort: string}|undefined>}
 */
async function fallbackRealTarget(ctx) {
  const remembered = deploymentTarget(ctx)
  if (remembered !== undefined) return remembered
  const key = ctx !== null && ctx !== undefined && typeof ctx === 'object' ? ctx : undefined
  if (key !== undefined) {
    const flight = fallbackFlights.get(key)
    if (flight !== undefined) return flight
  }
  const operation = (async () => {
    try {
      const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
      if (llm === undefined || llm === null
        || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
        return undefined
      }
      const providers = await llm.listProviders()
      const ordered = (Array.isArray(providers) ? [...providers] : [])
        .filter(provider => provider !== null && provider !== undefined && typeof provider.id === 'string'
          && provider.id !== '' && provider.id !== PSEUDO_PROVIDER)
        .sort((left, right) => fallbackProviderRank(left.id) - fallbackProviderRank(right.id))
      for (const provider of ordered) {
        try {
          const chosen = chooseFallbackModel(await llm.listModels(provider.id))
          if (chosen !== undefined) {
            const target = { provider: provider.id, model: chosen.id, effort: '' }
            rememberRealDefault(ctx, target)
            return target
          }
        } catch {
          // Try the next provider.
        }
      }
    } catch {
      // No catalog fallback is available; the caller reports the fixable error.
    }
    return undefined
  })()
  if (key !== undefined) {
    fallbackFlights.set(key, operation)
    const clear = () => { if (fallbackFlights.get(key) === operation) fallbackFlights.delete(key) }
    void operation.then(clear, clear)
  }
  return operation
}

/**
 * The model a mixed-route request runs on: the conversation's chief (highest
 * priority among the ticked models), else the deployment default.
 * @param {object} ctx - plugin context.
 * @param {typeof Config} config - live plugin configuration.
 * @param {string} [sessionId] - conversation the request belongs to.
 * @returns {{provider: string, model: string, effort: string}|undefined}
 */
export function primaryTarget(ctx, config, sessionId) {
  const mix = mixOf(config, typeof sessionId === 'string' ? sessionId : '')
  return pickChief(mix) ?? deploymentTarget(ctx)
}

/** Default context window when the deployment default cannot be resolved. */
const FALLBACK_CONTEXT_WINDOW = 262144

/**
 * Context window and capabilities the mixed route advertises. The route
 * forwards to a real model, but the composer, compaction and image paths read
 * the pseudo model's own metadata; borrow it from the deployment default
 * because exact-model resolution has no Session id to know the chief by.
 */
async function defaultModelMeta(ctx, signal) {
  try {
    const target = deploymentTarget(ctx) ?? await fallbackRealTarget(ctx)
    const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
    if (target !== undefined && llm !== undefined && typeof llm.resolveModelInfo === 'function') {
      return await llm.resolveModelInfo(target.provider, target.model, signal)
    }
  } catch {
    // Fall through to the conservative defaults.
  }
  return undefined
}

/** The reasoning levels a resolved model advertises, with malformed rows dropped. */
function offeredEfforts(info) {
  const efforts = info !== undefined && info !== null && info.reasoning !== undefined
    && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
  return efforts.filter(effort => effort !== null && typeof effort === 'object'
    && typeof effort.id === 'string' && effort.id !== '')
}

/**
 * Adapter behind the selectable mixed route. It advertises one model so the
 * composer lists it, and forwards every request to the conversation's chief
 * with that model's reasoning effort.
 *
 * No `reasoning` is advertised on purpose: the composer's own effort control
 * then stays out of the way, because the only effort controls that matter are
 * the per-model sliders in this plugin's model menu. The effort stored on a seat
 * is applied when the request is forwarded, where the target model's own
 * registry entry validates it.
 * @param {object} ctx - plugin context.
 * @param {typeof Config} config - live plugin configuration.
 * @returns {object} the adapter handed to `ctx.llm.registerAdapter`.
 */
export function createCrewAdapter(ctx, config) {
  const display = { id: PSEUDO_MODEL, name: MODEL_TITLE }
  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_TITLE }
    },
    /** Routes registered here carry no provider-specific retry policy. */
    providerRetryPolicy() {
      return undefined
    },
    /** Borrow the deployment default's image pricing; it is the route we fall back to. */
    imageRequestPricing() {
      const target = deploymentTarget(ctx)
      const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
      if (target !== undefined && llm !== undefined && typeof llm.imageRequestPricing === 'function') {
        try {
          return llm.imageRequestPricing(target.provider, target.model)
        } catch {
          // Fall through to "no provider-side pricing".
        }
      }
      return undefined
    },
    /** Borrow the deployment default's image projection; keep every required budget field. */
    imageRequestTarget(_provider, _model, image) {
      const target = deploymentTarget(ctx)
      const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
      if (target !== undefined && llm !== undefined && typeof llm.imageRequestTarget === 'function') {
        try {
          return llm.imageRequestTarget(target.provider, target.model, image)
        } catch {
          // Fall through to the identity projection.
        }
      }
      const ref = image !== null && typeof image === 'object' ? image : {}
      const width = Number.isFinite(ref.width) && ref.width > 0 ? ref.width : 1
      const height = Number.isFinite(ref.height) && ref.height > 0 ? ref.height : 1
      const bytes = Number.isFinite(ref.bytes) && ref.bytes >= 0 ? ref.bytes : 0
      return { width, height, maxImageBytes: bytes, imageTargetBytes: bytes }
    },
    async listModels(provider) {
      // The runtime validates every entry: provider must equal the route, and the
      // id and name must be non-empty, or the whole provider is dropped.
      return [{ provider, id: display.id, name: display.name }]
    },
    async resolveModel(provider, model, signal) {
      const meta = await defaultModelMeta(ctx, signal)
      const metaContext = meta !== undefined && meta !== null && meta.context !== undefined && meta.context !== null
        ? meta.context.contextWindow : undefined
      const contextWindow = Number.isInteger(metaContext) && metaContext > 0
        ? metaContext
        : FALLBACK_CONTEXT_WINDOW
      const resolved = {
        provider,
        id: model,
        name: display.name,
        context: { contextWindow },
        // The route may forward to any ticked chief, including image-capable
        // ones, and read_image / office rendering / CUA gate on this field of
        // the route's resolved model. Admit images here; when the actual chief
        // is text-only, the inner target stream projects them to placeholders
        // with the target's own model facts. Deliberately no `reasoning` (the
        // per-model sliders own effort), no `defaultMaxTokens`,
        // `systemPromptUpdate` or `toolUpdate`: those belong to the exact target
        // and copying them from the deployment default would leak wrong caps or
        // protocol modes to a different chief.
        inputModalities: ['text', 'image'],
      }
      return resolved
    },
    /** Bind metadata and dispatch to one adapter generation, as the runtime requires. */
    async prepareCall(provider, model, signal) {
      return {
        model: await adapter.resolveModel(provider, model, signal),
        stream: options => adapter.stream(options),
      }
    },
    async *stream(options) {
      const request = options === null || options === undefined ? {} : options
      let target = primaryTarget(ctx, config, request.sessionId)
      // The stored default may itself be the mixed route (selecting it saves the
      // selection as the default): resolve a real fallback instead of failing.
      if (target === undefined) target = await fallbackRealTarget(ctx)
      if (target === undefined) throw new Error(MESSAGES.noTarget)
      const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
      if (llm === undefined || typeof llm.stream !== 'function') throw new Error(MESSAGES.noLlm)
      // The per-model slider in the model menu is the source of truth for the
      // effort; a request-level effort only fills in when the seat has none.
      // Strip the caller's effort from the forwarded request: it was selected
      // for the pseudo model and must not leak past our own resolution.
      const { reasoningEffort: requestEffort, ...forwarded } = request
      const seatEffort = effortOf(target)
      const requested = seatEffort !== ''
        ? seatEffort
        : (typeof requestEffort === 'string' && requestEffort !== '' ? requestEffort : '')
      let effort
      if (requested !== '') {
        effort = requested
        // A level the forwarded model does not offer must degrade to its default
        // instead of failing the turn; a model with no levels gets none at all.
        if (typeof llm.resolveModelInfo === 'function') {
          try {
            const info = await llm.resolveModelInfo(target.provider, target.model, request.signal)
            const offered = offeredEfforts(info)
            if (offered.length === 0) {
              effort = undefined
            } else if (!offered.some(candidate => candidate.id === requested)) {
              const fallback = info !== undefined && info !== null && info.reasoning !== undefined
                ? info.reasoning.defaultEffort : undefined
              effort = typeof fallback === 'string' && offered.some(candidate => candidate.id === fallback)
                ? fallback
                : undefined
            }
          } catch {
            // Keep the requested effort when the exact model cannot be resolved here.
          }
        }
      }
      yield* llm.stream({
        ...forwarded,
        provider: target.provider,
        model: target.model,
        ...effort === undefined ? {} : { reasoningEffort: effort },
      })
    },
  }
  return adapter
}

/**
 * Validate a target's route against the live LLM registry before a child starts,
 * so a stale mix fails with a fixable message instead of a child crash.
 */
async function assertRoute(ctx, target, signal) {
  const llm = ctx === undefined || ctx === null ? undefined : ctx.get('llm')
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return
  let info
  try {
    info = await llm.resolveModelInfo(target.provider, target.model, signal)
  } catch (error) {
    // A caller abort while the registry resolves the route is a cancellation,
    // not a stale mix; never wrap it into a "re-pick the model" message.
    if (signal !== undefined && signal !== null && signal.aborted === true) throw abortError(signal)
    throw new Error(
      `混合名单指向 ${target.provider}/${target.model}，但当前 LLM 注册表解析不了它（${messageOf(error)}）。`
      + `请回到「${MENU_HINT}」重新勾选。`,
    )
  }
  const requestedEffort = effortOf(target)
  if (requestedEffort === '') return
  const offered = offeredEfforts(info)
  if (offered.length === 0) {
    throw new Error(
      `名单给 ${target.provider}/${target.model} 设了推理等级 "${requestedEffort}"，但该型号没有公布可用的推理档位。`
      + `请回到「${MENU_HINT}」重新选档（或选「默认」）。`,
    )
  }
  if (offered.some(effort => effort.id === requestedEffort)) return
  throw new Error(
    `名单给 ${target.provider}/${target.model} 设的推理等级 "${requestedEffort}" 不在它公布的档位里。`
    + `支持的档位：${offered.map(effort => effort.id).join(', ')}。请回到「${MENU_HINT}」重新选档。`,
  )
}

/** Child agent options for one target: the exact route, effort only when chosen. */
function childAgentOptions(target) {
  const options = { provider: target.provider, model: target.model }
  const effort = effortOf(target)
  if (effort !== '') options.reasoningEffort = effort
  return options
}

/** Recursion cap for children started here, read from the Host subagent policy. */
function maxDepthOf(ctx) {
  const resolve = ctx === undefined || ctx.subagents === undefined ? undefined : ctx.subagents.resolveMaxDepth
  if (typeof resolve !== 'function') return undefined
  try {
    return resolve.call(ctx.subagents, undefined)
  } catch {
    return undefined
  }
}

/** Join a child's final assistant blocks into finished text. */
function outputText(result) {
  const blocks = result !== null && typeof result === 'object' && Array.isArray(result.output) ? result.output : []
  return blocks
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** Keep one answer inside a bounded result. */
const ANSWER_LIMIT = 24000

/** A bounded child label: descriptions are free text, catalog labels stay short. */
function shortLabel(text, fallback) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (value === '') return fallback
  return value.length > 120 ? `${value.slice(0, 117)}...` : value
}

/** Validate an optional child name before asking the runtime. */
function validChildName(name) {
  if (typeof name !== 'string' || name === '') return undefined
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead') {
    throw new Error(
      `子代理名字 "${name}" 不合法：需 1–32 个字符，以小写字母开头，只含小写字母、数字、连字符，且不能是 "lead"。`,
    )
  }
  return name
}

/** The error to throw when a caller aborts while waiting for a child. */
function abortError(signal) {
  if (signal !== undefined && signal !== null && signal.reason !== undefined) {
    return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason))
  }
  return new Error(MESSAGES.cancelled)
}

/** Throw the caller's abort reason without assuming the signal API shape. */
function throwIfAborted(signal) {
  if (signal === undefined || signal === null) return
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted()
    return
  }
  if (signal.aborted === true) throw abortError(signal)
}

/**
 * Wait for one caller-delivered activation while honoring the caller's abort
 * signal, and always release the activation when the wait settles. A losing
 * result promise must never surface as an unhandled rejection.
 */
async function waitForActivation(started, signal) {
  let removeAbort = () => {}
  const aborted = new Promise((_, reject) => {
    if (signal === undefined || signal === null) return
    if (signal.aborted) {
      reject(abortError(signal))
      return
    }
    const onAbort = () => { reject(abortError(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbort = () => { signal.removeEventListener('abort', onAbort) }
  })
  const result = Promise.resolve(started.result)
  result.catch(() => {})
  aborted.catch(() => {})
  try {
    return await Promise.race([result, aborted])
  } finally {
    removeAbort()
    try {
      if (typeof started.dispose === 'function') await started.dispose()
    } catch {
      // Natural settlement already released the activation; a teardown error
      // must not replace the captured result.
    }
  }
}

/** Start one managed child on the target's route. */
async function startOnTarget(ctx, options) {
  const maxDepth = maxDepthOf(ctx)
  const request = {
    provider: SPAWN_PROVIDER,
    label: options.label,
    prompt: [{ type: 'text', text: options.text }],
    parent: options.parent,
    agentOptions: childAgentOptions(options.target),
    signal: options.signal,
    delivery: options.delivery,
    ...maxDepth === undefined ? {} : { maxDepth },
    ...options.name === undefined || options.name === '' ? {} : { name: options.name },
    ...options.cwd === undefined || options.cwd === '' ? {} : { cwd: options.cwd },
  }
  try {
    return await ctx.subagents.startActivation(request)
  } catch (error) {
    if (options.signal !== undefined && options.signal !== null && options.signal.aborted) {
      throw abortError(options.signal)
    }
    throw new Error(`无法在 ${routeOf(options.target)} 上启动子代理：${messageOf(error)}`)
  }
}

/** Format the candidate list used by "unknown model" errors. */
function availableModels(mix) {
  return mix.map(target => `${target.model}（${routeOf(target)}）`).join('；')
}

/** The route key of one mix entry, tolerating hand-built entries in tests. */
function keyOf(target) {
  return typeof target.key === 'string' ? target.key : `${target.provider}/${target.model}`
}

/** Error for a fragment that matched more than one ticked model. */
function ambiguousModelError(requested, matches) {
  return new Error(
    `"${requested}" 在混合名单里匹配到多个模型：${matches.map(target => `${target.model}（${routeOf(target)}）`).join('；')}。`
    + '请写完整型号或 provider/model。',
  )
}

/**
 * Resolve one model reference written by the agent against the conversation's mix.
 * Accepts a full `provider/model`, an exact model id, or a unique id/provider fragment.
 * @param {ReturnType<typeof mixOf>} mix - this conversation's models.
 * @param {string} requested - model id, provider/model, or a unique fragment.
 */
export function resolveTarget(mix, requested) {
  if (!Array.isArray(mix) || mix.length === 0) throw new Error(MESSAGES.emptyMix)
  const entries = mix.filter(target => target !== null && typeof target === 'object'
    && typeof target.provider === 'string' && typeof target.model === 'string')
  const available = availableModels(entries)
  const raw = typeof requested === 'string' ? requested.trim() : ''
  const key = raw.toLowerCase()
  if (key === '') {
    throw new Error(`crew 需要 model 参数：写 crew_list 里的型号 id 或 provider/model。可用：${available}。`)
  }
  const exactRoute = entries.filter(target => keyOf(target).toLowerCase() === key)
  if (exactRoute.length === 1) return exactRoute[0]
  if (exactRoute.length > 1) throw ambiguousModelError(raw, exactRoute)
  const exactModel = entries.filter(target => target.model.toLowerCase() === key)
  if (exactModel.length === 1) return exactModel[0]
  if (exactModel.length > 1) throw ambiguousModelError(raw, exactModel)
  const fragments = entries.filter(target => target.model.toLowerCase().includes(key)
    || keyOf(target).toLowerCase().includes(key)
    || target.provider.toLowerCase() === key)
  if (fragments.length === 1) return fragments[0]
  if (fragments.length > 1) throw ambiguousModelError(raw, fragments)
  throw new Error(`混合名单里没有名为 "${raw}" 的模型。可用：${available}。可调用 crew_list 查看完整名单。`)
}

/**
 * Capability dimensions used to describe each model, following the standard
 * benchmark taxonomy (12-dimension evaluation framework): language, math,
 * code generation, science, common sense, long context, multimodal, instruction
 * following, tool use, creative writing, factual accuracy, safety alignment.
 */
export const CAPABILITY_DIMENSIONS = [
  '语言理解', '数学推理', '代码生成', '科学知识', '常识推理', '长上下文',
  '多模态', '指令遵循', '工具调用', '创意写作', '事实准确性', '安全对齐',
]

/**
 * Build one model profile: tier defaults first, then per-model overrides.
 * Tier 1 = frontier flagship, 2 = mainline, 3 = light/fast.
 *
 * `effortGain` is how much one reasoning-effort notch is worth on this model,
 * in score points (1-5 scale). Observed on DeepSeek's own SWE Pro table
 * (V4-Flash non-think 49.1 → high 52.3 → max 52.6; V4-Pro 52.1 → 54.4 → 55.4):
 * about 3 points out of 100 from off to max, i.e. ~0.35 on a 1-5 scale for a
 * frontier model. Small/fast models are more sensitive, so they get a larger gain.
 */
function makeProfile(match, priority, tier, overrides, evidence, effortGain) {
  const base = tier === 1 ? 4 : tier === 2 ? 3 : 2
  const scores = {}
  for (const name of CAPABILITY_DIMENSIONS) scores[name] = base
  if (tier === 1) {
    scores['语言理解'] = 5
    scores['数学推理'] = 5
    scores['代码生成'] = 5
    scores['工具调用'] = 5
  }
  return {
    match,
    priority,
    tier,
    evidence,
    effortGain: typeof effortGain === 'number' ? effortGain : (tier === 1 ? 0.35 : tier === 2 ? 0.3 : 0.45),
    scores: { ...scores, ...overrides },
  }
}

/**
 * One model's score on one dimension at a given reasoning effort.
 * `off` costs two notches, `low` one, `high` is the baseline, `max` adds one.
 * @param {object} profile - a MODEL_PROFILES entry.
 * @param {string} dimension - one CAPABILITY_DIMENSIONS name.
 * @param {string} effort - 'off' | 'low' | 'high' | 'max'.
 */
export function scoreAt(profile, dimension, effort) {
  const base = profile.scores[dimension] ?? 3
  const gain = typeof profile.effortGain === 'number' ? profile.effortGain : 0.3
  const offset = effort === 'off' ? -2 : effort === 'low' ? -1 : effort === 'high' ? 0 : 1
  return Math.max(1, Math.min(5, Math.round((base + offset * gain) * 10) / 10))
}

/**
 * Per-model capability profiles (1-5 per dimension), covering the DeepSeek,
 * OpenAI, Anthropic, Google, Qwen, xAI, Moonshot and Zhipu families the user
 * asked for. `priority` is the orchestrator order (Pro, then Flash, then the
 * rest); `evidence` names the public benchmark the estimate leans on.
 *
 * Sources (Nov-Dec 2026): benchlm.ai (AGIEval, DSBench-Hard, Codeforces,
 * FrontierCS 2, FrontierRSI), benchgecko.ai, api-docs.deepseek.com,
 * artificialanalysis.ai, qazinform, fireworks.ai, morphllm.com/claude-benchmarks,
 * openrouter.ai (Gemini 4 Hydrogen/Neon), plotly.com, scihorizon.cn,
 * llm-stats.com, respan.ai, evals.report.
 */
export const MODEL_PROFILES = [
  // ── DeepSeek ────────────────────────────────────────────────────────────
  makeProfile(/deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?pro/i, 0, 1,
    { 代码生成: 4, 工具调用: 3, 多模态: 2, 创意写作: 3, 事实准确性: 3, 安全对齐: 3 },
    'LiveBench Reasoning 78.6 / Coding 54.1；AGIEval 83.1%；DSBench-Hard 67.2%；Codeforces 3206'),
  makeProfile(/deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?flash/i, 1, 1,
    { 数学推理: 4, 代码生成: 5, 工具调用: 5, 多模态: 2, 创意写作: 4, 事实准确性: 3, 安全对齐: 3 },
    'Codeforces 3471（超 Pro 3206）；DeepSWE 1.1 / Terminal-Bench 4.0；RULER 77.83；SimpleQA 34.1%；EQ-Bench 1556'),
  // ── OpenAI ──────────────────────────────────────────────────────────────
  makeProfile(/gpt[-_ ]?6\.2[-_ ]?astra/i, 2, 1,
    { 科学知识: 5, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'FrontierCS 2 66.7%（第一）；FrontierRSI 18.1%；Coding Agent Index 62'),
  makeProfile(/gpt[-_ ]?6\.2[-_ ]?sol/i, 3, 1,
    { 科学知识: 4, 多模态: 3, 事实准确性: 4, 安全对齐: 4 },
    'GPT-6 系旗舰推理型号；TomoBench 系 agentic 强'),
  makeProfile(/gpt[-_ ]?6\.1[-_ ]?sol/i, 4, 1,
    { 科学知识: 4, 多模态: 3, 事实准确性: 4, 安全对齐: 4 },
    'TomoBench 87.1%（第一）；PQCImplement-Bench 加接口说明后 100%'),
  makeProfile(/gpt[-_ ]?6[-_ ]?astra/i, 5, 1,
    { 科学知识: 5, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'Terminal-Bench 4.0 57.9%；GPQA 96%；Coding Agent Index 62；MMMU-Pro 87%'),
  makeProfile(/gpt[-_ ]?6[-_ ]?sol/i, 6, 1,
    { 科学知识: 4, 多模态: 3, 事实准确性: 4, 安全对齐: 4 },
    'GPT-6 Sol：长链条推理 / agentic'),
  makeProfile(/gpt[-_ ]?5\.6/i, 7, 2,
    { 代码生成: 4, 工具调用: 4, 多模态: 3, 事实准确性: 4, 安全对齐: 4 },
    'GPT-5.6 Sol：Terminal-Bench 4.0 37.3%；Coding Agent Index 55'),
  makeProfile(/gpt[-_ ]?5/i, 8, 2,
    { 代码生成: 4, 工具调用: 4, 多模态: 3, 事实准确性: 4, 安全对齐: 4 },
    'GPT-5 代通用旗舰'),
  makeProfile(/^o3/i, 9, 2,
    { 数学推理: 5, 代码生成: 3, 多模态: 1, 工具调用: 3, 创意写作: 2 },
    'o3：纯推理 / 数学'),
  makeProfile(/^o4[-_ ]?mini/i, 10, 3,
    { 数学推理: 4, 代码生成: 3, 多模态: 1, 工具调用: 3, 创意写作: 2 },
    'o4-mini：轻量推理'),
  // ── Anthropic ───────────────────────────────────────────────────────────
  makeProfile(/claude[-_ ]?opus[-_ ]?5\.5/i, 11, 1,
    { 代码生成: 5, 科学知识: 5, 多模态: 5, 事实准确性: 5, 安全对齐: 5 },
    'SWE-bench Verified 66.4%（xhigh）；MMMU-Pro 88%；12/12 单基准胜 Sonnet 5'),
  makeProfile(/claude[-_ ]?sonnet[-_ ]?5\.5/i, 12, 2,
    { 代码生成: 5, 科学知识: 4, 多模态: 4, 事实准确性: 4, 安全对齐: 5 },
    'Sonnet 5.5：均衡主力，性价比高'),
  makeProfile(/claude[-_ ]?haiku[-_ ]?5\.5/i, 13, 3,
    { 代码生成: 4, 科学知识: 3, 多模态: 3, 事实准确性: 3, 安全对齐: 4 },
    'Haiku 5.5：轻量快速'),
  makeProfile(/claude[-_ ]?fable[-_ ]?5\.1/i, 14, 1,
    { 代码生成: 5, 科学知识: 4, 多模态: 4, 事实准确性: 4, 安全对齐: 4 },
    'Coding Agent Index 62（并列第一）'),
  makeProfile(/claude[-_ ]?opus[-_ ]?5/i, 15, 1,
    { 代码生成: 5, 科学知识: 4, 多模态: 4, 事实准确性: 4, 安全对齐: 5 },
    'Coding Agent Index 60；Opus 5 代旗舰'),
  // ── Google ──────────────────────────────────────────────────────────────
  makeProfile(/gemini[-_ ]?4[-_ ]?neon/i, 16, 1,
    { 代码生成: 5, 科学知识: 5, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'Gemini 4 Neon：前沿多模态旗舰；Vibe Code Bench 58.1'),
  makeProfile(/gemini[-_ ]?4[-_ ]?carbon/i, 17, 1,
    { 代码生成: 5, 科学知识: 4, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'FrontierRSI 27.3%（第 4）'),
  makeProfile(/gemini[-_ ]?4[-_ ]?hydrogen/i, 18, 2,
    { 代码生成: 4, 科学知识: 4, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'Gemini 4 Hydrogen：约为 Neon 三分之一成本'),
  makeProfile(/gemini[-_ ]?3/i, 19, 2,
    { 代码生成: 4, 科学知识: 4, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    'Gemini 3 代'),
  // ── Qwen ────────────────────────────────────────────────────────────────
  makeProfile(/qwen[-_ ]?3\.6[-_ ]?max/i, 20, 1,
    { 代码生成: 5, 数学推理: 5, 多模态: 4, 长上下文: 5, 事实准确性: 4 },
    'Qwen 3.6 Max：RULER 128K 95.2%；256K 上下文'),
  makeProfile(/qwen[-_ ]?3\.6/i, 21, 1,
    { 代码生成: 4, 数学推理: 4, 多模态: 4, 长上下文: 5, 事实准确性: 4 },
    'RULER 128K 95.2%；原生 512K 上下文'),
  makeProfile(/qwen[-_ ]?3/i, 22, 2,
    { 代码生成: 4, 数学推理: 4, 多模态: 4, 长上下文: 4 },
    'Qwen 3 代'),
  // ── xAI ─────────────────────────────────────────────────────────────────
  makeProfile(/grok[-_ ]?5/i, 23, 1,
    { 代码生成: 4, 数学推理: 5, 多模态: 4, 事实准确性: 4, 安全对齐: 3 },
    'Grok 5：推理 / 实时信息强'),
  makeProfile(/grok[-_ ]?4/i, 24, 2,
    { 代码生成: 3, 数学推理: 4, 多模态: 3, 事实准确性: 3, 安全对齐: 3 },
    'Grok 4 代'),
  // ── Moonshot ────────────────────────────────────────────────────────────
  makeProfile(/kimi[-_ ]?k3\.1[-_ ]?pro/i, 25, 1,
    { 代码生成: 4, 科学知识: 5, 数学推理: 5, 多模态: 5, 事实准确性: 4 },
    '科学领域榜综合 79.94（第 1）：知识 73.12 / 理解 87.2 / 推理 92.27 / 多模态 87.81'),
  makeProfile(/kimi[-_ ]?k3/i, 26, 1,
    { 代码生成: 4, 科学知识: 4, 数学推理: 4, 多模态: 4, 事实准确性: 4 },
    'Kimi K3：Respan Index 50.6；代码/表格理解强'),
  makeProfile(/kimi[-_ ]?k2/i, 27, 2,
    { 代码生成: 3, 科学知识: 3, 多模态: 3, 事实准确性: 3 },
    'Kimi K2 代'),
  // ── Zhipu ───────────────────────────────────────────────────────────────
  makeProfile(/glm[-_ ]?5\.3[-_ ]?flashx/i, 28, 2,
    { 代码生成: 3, 数学推理: 3, 多模态: 3, 事实准确性: 3 },
    'GLM-5.3-FlashX：轻量快跑'),
  makeProfile(/glm[-_ ]?5\.3/i, 29, 1,
    { 代码生成: 4, 数学推理: 4, 多模态: 4, 事实准确性: 4 },
    'QualsBench 1337（第 10）；GLM-5.3 旗舰'),
  makeProfile(/glm[-_ ]?5\.2/i, 30, 2,
    { 代码生成: 4, 数学推理: 4, 多模态: 3, 事实准确性: 3 },
    'GLM-5.2 代'),
  // ── 端脑云（Cephalon Cloud，OpenAI 兼容聚合）常见型号 ────────────────
  makeProfile(/claude[-_ ]?opus[-_ ]?4/i, 31, 1,
    { 代码生成: 5, 科学知识: 4, 多模态: 4, 事实准确性: 4, 安全对齐: 5 },
    '端脑云接入的 Claude Opus 4.x'),
  makeProfile(/gemini[-_ ]?3\.5/i, 32, 2,
    { 代码生成: 4, 科学知识: 4, 多模态: 5, 事实准确性: 4, 安全对齐: 4 },
    '端脑云接入的 Gemini 3.5'),
  makeProfile(/glm[-_ ]?5\.1/i, 33, 2,
    { 代码生成: 4, 数学推理: 4, 多模态: 3, 事实准确性: 3 },
    '端脑云接入的 GLM-5.1'),
  makeProfile(/minimax/i, 34, 2,
    { 代码生成: 3, 数学推理: 3, 多模态: 3, 事实准确性: 3 },
    '端脑云接入的 MiniMax'),
]

/** Neutral profile for models the table does not know: visible, but unranked. */
const DEFAULT_PROFILE = {
  priority: 50,
  evidence: '未收录公开评测',
  scores: Object.fromEntries(CAPABILITY_DIMENSIONS.map(name => [name, 3])),
}

/** Profile of one model id. */
function profileOf(modelId) {
  const id = String(modelId === undefined || modelId === null ? '' : modelId)
  for (const entry of MODEL_PROFILES) {
    if (entry.match.test(id)) return entry
  }
  return DEFAULT_PROFILE
}

/**
 * Chief ("总理") / routing priority order the user asked for: Gemini first,
 * then Grok, then DeepSeek Pro, DeepSeek Flash and the rest of the table.
 * Lower index wins; models outside the table rank last and keep tick order.
 *
 * This exact list is mirrored in client.js (for the "总理" badge) and the
 * integration test asserts both copies agree — keep the two in sync.
 */
const PRIORITY_ORDER = [
  /gemini[-_ ]?4[-_ ]?neon/i,
  /gemini[-_ ]?4[-_ ]?carbon/i,
  /gemini[-_ ]?4[-_ ]?hydrogen/i,
  /gemini[-_ ]?3/i,
  /grok[-_ ]?5/i,
  /grok[-_ ]?4/i,
  /deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?pro/i,
  /deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?flash/i,
  /gpt[-_ ]?6\.2[-_ ]?astra/i,
  /gpt[-_ ]?6\.2[-_ ]?sol/i,
  /gpt[-_ ]?6\.1[-_ ]?sol/i,
  /gpt[-_ ]?6[-_ ]?astra/i,
  /gpt[-_ ]?6[-_ ]?sol/i,
  /claude[-_ ]?opus[-_ ]?5\.5/i,
  /claude[-_ ]?fable[-_ ]?5\.1/i,
  /claude[-_ ]?opus[-_ ]?5/i,
  /claude[-_ ]?sonnet[-_ ]?5\.5/i,
  /claude[-_ ]?haiku[-_ ]?5\.5/i,
  /kimi[-_ ]?k3\.1[-_ ]?pro/i,
  /kimi[-_ ]?k3/i,
  /kimi[-_ ]?k2/i,
  /qwen[-_ ]?3\.6[-_ ]?max/i,
  /qwen[-_ ]?3\.6/i,
  /qwen[-_ ]?3/i,
  /glm[-_ ]?5\.3[-_ ]?flashx/i,
  /glm[-_ ]?5\.3/i,
  /glm[-_ ]?5\.2/i,
  /gpt[-_ ]?5\.6/i,
  /gpt[-_ ]?5/i,
  /^o3/i,
  /^o4[-_ ]?mini/i,
]

/** Index of one model in PRIORITY_ORDER (lower = preferred). */
export function priorityOf(modelId) {
  const id = String(modelId === undefined || modelId === null ? '' : modelId)
  for (let index = 0; index < PRIORITY_ORDER.length; index += 1) {
    if (PRIORITY_ORDER[index].test(id)) return index
  }
  return PRIORITY_ORDER.length
}

/** Dimensions a model is strong at (score >= 5). */
function strengthsOf(profile) {
  return CAPABILITY_DIMENSIONS.filter(name => profile.scores[name] >= 5)
}

/** Dimensions a model is weak at (score <= 2). */
function weaknessesOf(profile) {
  return CAPABILITY_DIMENSIONS.filter(name => profile.scores[name] <= 2)
}

/** The best model in the mix for one dimension, or undefined when nobody scores >= 3. */
function bestFor(mix, dimension) {
  let best
  let bestScore = 0
  for (const target of mix) {
    const score = profileOf(target.model).scores[dimension] ?? 0
    if (score > bestScore) {
      best = target
      bestScore = score
    }
  }
  return bestScore >= 3 ? best : undefined
}

/**
 * The orchestrator ("总理") of one mix: the highest-priority ticked model in
 * PRIORITY_ORDER; ties keep the order the user ticked them in.
 * @param {ReturnType<typeof mixOf>} mix - this conversation's ticked models.
 * @returns {ReturnType<typeof mixOf>[number]|undefined} the chief, if any.
 */
export function pickChief(mix) {
  if (!Array.isArray(mix) || mix.length === 0) return undefined
  let best = mix[0]
  let bestPriority = priorityOf(best.model)
  for (const target of mix.slice(1)) {
    const priority = priorityOf(target.model)
    if (priority < bestPriority) {
      best = target
      bestPriority = priority
    }
  }
  return best
}

/**
 * The mix as model-facing text: the orchestrator first, then every member's
 * strengths/weaknesses, then a routing table that maps capability dimensions to
 * the best model in this mix for that dimension.
 * @param {ReturnType<typeof mixOf>} mix - this conversation's ticked models.
 * @returns {string} the roster block shared by the prompt section and crew_list.
 */
export function rosterText(mix, finance) {
  const chief = pickChief(mix)
  const ranked = mix
    .map((target, index) => ({ target, index, profile: profileOf(target.model) }))
    .sort((left, right) => {
      const leftChief = left.target === chief ? 0 : 1
      const rightChief = right.target === chief ? 0 : 1
      return leftChief - rightChief
        || priorityOf(left.target.model) - priorityOf(right.target.model)
        || left.index - right.index
    })
  const lines = ranked.map(entry => {
    const role = entry.target === chief ? '总理（orchestrator）' : '成员'
    const strong = strengthsOf(entry.profile).join('、') || '无突出强项'
    const weak = weaknessesOf(entry.profile).join('、')
    return `- ${entry.target.model} → ${routeOf(entry.target)} | ${role}`
      + ` | 强项：${strong}` + (weak === '' ? '' : ` | 弱项：${weak}`)
      + (finance === undefined ? '' : financeSuffixOf(entry.target, finance))
  })
  lines.push('能力路由（按维度选当前名单里最强的一个）：')
  for (const dimension of CAPABILITY_DIMENSIONS) {
    const best = bestFor(mix, dimension)
    lines.push(`- ${dimension} → ${best === undefined ? '当前名单无合适模型' : best.model}`)
  }
  return lines.join('\n')
}

/**
 * Format a model's live balance and price as prompt-friendly text.
 * Data is a cached snapshot from the optional balance/pricing routes; missing
 * providers are reported as unavailable instead of being guessed.
 */
function financeSuffixOf(target, finance) {
  const provider = typeof target?.provider === 'string' ? target.provider : ''
  const balance = finance?.balances !== null && finance?.balances !== undefined
    && typeof finance.balances === 'object'
    ? finance.balances[provider]
    : undefined
  const price = priceTextOf(target?.model, finance?.pricing)
  const balanceText = balance === undefined || balance === null || balance === '' ? '' : String(balance)
  if (balanceText === '' && price === '') return ''
  return ` | 余额：${balanceText === '' ? '暂不可用' : balanceText}`
    + ` | 价格：${price === '' ? '暂不可用' : price}`
}

function formatMoney(value, currency) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return undefined
  const sym = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency ?? ''} `
  return `${sym}${amount.toFixed(2)}`
}

function formatBalanceEntry(id, entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object' || entry.status !== 'ok') return undefined
  if (id === 'openai-codex') {
    const primary = Number(entry.primaryRemaining)
    if (Number.isFinite(primary)) return `~${Number.isInteger(primary) ? primary : primary.toFixed(1)}%`
    const match = /^5h:\s*([0-9.]+)%/.exec(typeof entry.text === 'string' ? entry.text : '')
    if (match !== null) return `~${match[1]}%`
  }
  const amount = Number(entry.amount)
  if (!Number.isFinite(amount)) return typeof entry.text === 'string' && entry.text !== '' ? entry.text : undefined
  const currency = typeof entry.currency === 'string' && entry.currency !== '' ? entry.currency : 'CNY'
  if (currency === 'CREDITS') return `${Number.isInteger(amount) ? amount : amount.toFixed(2)} 积分`
  if (currency === 'USD') {
    const rate = Number(entry.usdCnyRate)
    if (Number.isFinite(rate) && rate > 0) {
      const cny = formatMoney(amount * rate, 'CNY')
      if (cny !== undefined) return cny
    }
  }
  return formatMoney(amount, currency) ?? (typeof entry.text === 'string' ? entry.text : undefined)
}

function priceTextOf(modelId, pricing) {
  const id = typeof modelId === 'string' ? modelId.toLowerCase() : ''
  const entry = id === '' ? undefined : pricing?.byId?.get(id)
  if (entry === undefined || entry === null) return ''
  const currency = pricing.currency
  const money = value => {
    const n = Number(value)
    return Number.isFinite(n) ? `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency ?? ''} `}${n}` : String(value)
  }
  const pieces = []
  if (entry.input !== undefined) pieces.push(`输入 ${money(entry.input)}`)
  if (entry.cacheRead !== undefined) pieces.push(`缓存 ${money(entry.cacheRead)}`)
  if (entry.output !== undefined) pieces.push(`输出 ${money(entry.output)}`)
  const unit = `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : currency ?? ''}/百万 token`
  return pieces.length === 0 ? '' : `${pieces.join(' / ')}（${unit}${entry.variable === true ? '，随档位或时段变化' : ''}）`
}

const FINANCE_TTL_MS = 60000
const PRICING_TTL_MS = 5 * 60 * 1000
const PRICING_FAIL_TTL_MS = 30000
const financeSnapshots = new WeakMap()
const pricingSnapshots = new WeakMap()

function financeStoreFor(ctx) {
  let store = financeSnapshots.get(ctx)
  if (store === undefined) {
    store = new Map()
    financeSnapshots.set(ctx, store)
  }
  return store
}

function pricingStoreFor(ctx) {
  let store = pricingSnapshots.get(ctx)
  if (store === undefined) {
    store = { at: 0, data: undefined, pending: null }
    pricingSnapshots.set(ctx, store)
  }
  return store
}

function providersOfMix(mix) {
  return [...new Set((Array.isArray(mix) ? mix : [])
    .map(target => typeof target?.provider === 'string' ? target.provider : '')
    .filter(provider => provider !== '' && provider !== PSEUDO_PROVIDER))]
}

function financeKeyOf(providers) {
  return [...new Set(providers)].sort().join('\u0000')
}

/** Call an optional local Host route through the trusted in-process peer. */
async function internalJson(ctx, pathname) {
  try {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (connection === undefined || connection === null
      || typeof connection.createSharedFetchHandler !== 'function'
      || connection.browserPeer === undefined || connection.browserPeer === null) return undefined
    const handler = connection.createSharedFetchHandler('/api')
    if (handler === undefined || handler === null || typeof handler.fetch !== 'function') return undefined
    const request = new Request(`http://dsh.local${pathname}`, { headers: { accept: 'application/json' } })
    const response = await handler.fetch(request, connection.browserPeer)
    if (response === undefined || response === null || response.ok !== true) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

async function readAccountBalance(ctx) {
  try {
    const account = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined
    if (account === undefined || account === null || typeof account.getBalance !== 'function') return undefined
    const raw = await account.getBalance({
      version: '1',
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    })
    const payload = raw !== null && typeof raw === 'object' && raw.ok === true && raw.value !== undefined
      ? raw.value
      : raw
    if (payload === null || payload === undefined || typeof payload !== 'object' || payload.status !== 'ready') return undefined
    const wallets = Array.isArray(payload.value) ? payload.value : []
    const texts = []
    for (const wallet of wallets) {
      if (wallet === null || wallet === undefined || typeof wallet !== 'object') continue
      const text = formatMoney(wallet.balance, wallet.currency)
      if (text !== undefined) texts.push(text)
    }
    return texts.length === 0 ? undefined : texts.join(' / ')
  } catch {
    return undefined
  }
}

function tokensAnywhereBalanceText(body) {
  const state = body !== null && typeof body === 'object' ? body.state : undefined
  const balance = state !== null && typeof state === 'object' ? state.balance : undefined
  const amount = Number(balance?.available)
  if (!Number.isFinite(amount)) return undefined
  const money = state?.money !== null && typeof state?.money === 'object' ? state.money : {}
  const currency = typeof money.currency === 'string' && money.currency !== '' ? money.currency : 'USD'
  if (currency === 'USD') {
    const rate = Number(money.cnyRate)
    if (Number.isFinite(rate) && rate > 0) {
      const cny = formatMoney(amount * rate, 'CNY')
      if (cny !== undefined) return cny
    }
  }
  return formatMoney(amount, currency)
}

async function readTokensAnywhereBalance(ctx) {
  const body = await internalJson(ctx, '/api/tokens-anywhere/state')
  return tokensAnywhereBalanceText(body)
}

async function readProviderBalances(ctx, providers) {
  if (providers.length === 0) return {}
  const route = `/api/dsh-account-balance-rows/balances?providers=${encodeURIComponent(providers.join(','))}`
  const body = await internalJson(ctx, route)
  const balances = body !== null && typeof body === 'object' && body.balances !== null
    && typeof body.balances === 'object' ? body.balances : {}
  const result = {}
  for (const id of providers) {
    const text = formatBalanceEntry(id, balances[id])
    if (text !== undefined) result[id] = text
  }
  return result
}

function readPricing(ctx) {
  const snapshot = pricingStoreFor(ctx)
  const now = Date.now()
  if (snapshot.at !== 0
    && now - snapshot.at < (snapshot.data === undefined ? PRICING_FAIL_TTL_MS : PRICING_TTL_MS)) {
    return Promise.resolve(snapshot.data)
  }
  if (snapshot.pending !== null) return snapshot.pending
  const pending = internalJson(ctx, '/api/tokens-anywhere/pricing')
    .then((body) => {
      if (body === null || body === undefined || typeof body !== 'object' || !Array.isArray(body.models)) {
        return undefined
      }
      const byId = new Map()
      for (const model of body.models) {
        if (model === null || model === undefined || typeof model !== 'object' || typeof model.id !== 'string') continue
        const key = model.id.toLowerCase()
        if (!byId.has(key)) byId.set(key, model)
      }
      return {
        currency: typeof body.currency === 'string' && body.currency !== '' ? body.currency : 'USD',
        byId,
      }
    })
    .catch(() => undefined)
    .then((data) => {
      snapshot.at = Date.now()
      snapshot.data = data
      snapshot.pending = null
      return data
    })
  snapshot.pending = pending
  return pending
}

async function readFinance(ctx, providers) {
  const selected = [...new Set(providers)]
  const special = new Set()
  const relayIds = []
  let wantsAccount = false
  let wantsTokensAnywhere = false
  for (const id of selected) {
    if (id === 'deepseek-account') { wantsAccount = true; special.add(id); continue }
    if (id === 'tokens-anywhere' || id.startsWith('tokens-anywhere-')) {
      wantsTokensAnywhere = true
      special.add(id)
      continue
    }
    relayIds.push(id)
  }
  const [relay, account, tokensAnywhere, pricing] = await Promise.all([
    readProviderBalances(ctx, relayIds),
    wantsAccount ? readAccountBalance(ctx) : Promise.resolve(undefined),
    wantsTokensAnywhere ? readTokensAnywhereBalance(ctx) : Promise.resolve(undefined),
    readPricing(ctx),
  ])
  const balances = { ...relay }
  if (wantsAccount && account !== undefined) balances['deepseek-account'] = account
  if (wantsTokensAnywhere && tokensAnywhere !== undefined) {
    for (const id of special) {
      if (id === 'tokens-anywhere' || id.startsWith('tokens-anywhere-')) balances[id] = tokensAnywhere
    }
  }
  return { balances, pricing }
}

/** Fetch and cache balance/price data for exactly the providers in one mix. */
function ensureFinance(ctx, mix) {
  const providers = providersOfMix(mix)
  if (providers.length === 0) return Promise.resolve(undefined)
  const key = financeKeyOf(providers)
  const store = financeStoreFor(ctx)
  const hit = store.get(key)
  if (hit !== undefined && Date.now() - hit.at < FINANCE_TTL_MS) return Promise.resolve(hit.data)
  if (hit?.pending !== undefined && hit.pending !== null) return hit.pending
  const pending = readFinance(ctx, providers)
    .then((data) => {
      store.set(key, { at: Date.now(), data })
      return data
    })
    .catch(() => hit?.data)
    .finally(() => {
      const latest = store.get(key)
      if (latest?.pending === pending) store.set(key, { at: latest.at, data: latest.data })
    })
  store.set(key, { at: hit?.at ?? 0, data: hit?.data, pending })
  return pending
}

/** Sync snapshot for prompt assembly; refreshing starts in the background when stale. */
function financeForMix(ctx, mix) {
  const providers = providersOfMix(mix)
  if (providers.length === 0) return undefined
  const key = financeKeyOf(providers)
  const hit = financeStoreFor(ctx).get(key)
  if (hit === undefined || Date.now() - hit.at >= FINANCE_TTL_MS) {
    void ensureFinance(ctx, mix).catch(() => undefined)
  }
  return hit?.data
}

/** Warm each configured session's finance cache before the next prompt step. */
function warmFinances(ctx, config) {
  try {
    const sessions = unwrap(config?.sessions)
    if (!Array.isArray(sessions)) return
    for (const entry of sessions) {
      if (entry === null || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue
      const mix = mixOf(config, entry.sessionId)
      if (mix.length > 0) void ensureFinance(ctx, mix).catch(() => undefined)
    }
  } catch {
    // Financial hints are best-effort and must never prevent plugin startup.
  }
}

/** Tool definitions, registered once per plugin fiber. */
function buildTools(ctx, config) {
  const describeModel = 'Model id from crew_list (e.g. "deepseek-v4-pro"), or its provider/model pair.'
  const textOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
  return [
    {
      name: 'crew_list',
      description:
        'List the models this conversation may split work across, and which one is the chief that runs the conversation. '
        + 'The user ticked them in the model menu; call this before delegating when unsure which models are available, '
        + 'or after the user says they changed the mix.',
      parameters: { type: 'object', properties: {} },
      output: textOutput,
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        if (isSubagentAgent(exec.agent)) return MESSAGES.subagentOnly
        const mix = mixOf(config, sessionIdOf(exec.agent))
        if (mix.length === 0) return MESSAGES.emptyMix
        const chief = pickChief(mix)
        const current = currentRouteOf(exec.agent)
        const currentNote = current === undefined ? '' : `；当前主模型：${displayRouteOf(current)}`
        const finance = await ensureFinance(ctx, mix).catch(() => undefined)
        return `本会话混合名单（${mix.length} 个模型；总理：${chief.model}${currentNote}）：\n${rosterText(mix, finance)}`
          + (finance === undefined ? '\n余额/价格暂不可用；只会从上面的已勾选模型中选择。' : '\n余额与价格为当前快照，可能滞后；选择具体模型时先满足能力要求，再优先余额充足且价格较低的成员。')
      },
    },
    {
      name: 'crew_ask',
      description:
        'Ask one model from this conversation\'s mix a question and return its answer in this tool result. The model answers '
        + 'with its own provider, model and reasoning effort; this call waits. Suits summarizing, translation, review, second '
        + 'opinions, or any one-shot request the model should answer rather than act on. For work that needs tools, files, or '
        + 'many steps, use crew_spawn.',
      parameters: {
        type: 'object',
        properties: {
          model: { type: 'string', description: describeModel },
          prompt: { type: 'string', description: 'The complete question or task, including any text it must work on.' },
          description: { type: 'string', description: 'A short 3-5 word label shown while the model works.' },
        },
        required: ['model', 'prompt'],
      },
      output: textOutput,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (parent === undefined) throw new Error('crew_ask 需要调用它的智能体。')
        if (isSubagentAgent(parent)) throw new Error(MESSAGES.subagentOnly)
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (prompt === '') throw new Error('crew_ask 的 prompt 不能为空。')
        const target = resolveTarget(mixOf(config, sessionIdOf(parent)), args.model)
        await assertRoute(ctx, target, exec.signal)
        throwIfAborted(exec.signal)
        const started = await startOnTarget(ctx, {
          target,
          parent,
          label: shortLabel(args.description, `crew ${target.model}`),
          text: prompt,
          signal: exec.signal,
          delivery: 'caller',
        })
        const result = await waitForActivation(started, exec.signal)
        const header = `[${target.model} · ${routeOf(target)}]`
        const text = outputText(result)
        const diagnostic = result !== null && typeof result === 'object'
          && typeof result.diagnostic === 'string' && result.diagnostic !== '' ? `\n${result.diagnostic}` : ''
        const stopReason = result !== null && typeof result === 'object' ? result.stopReason : undefined
        if (text === '') return `${header} 没有返回最终文本（停止原因：${String(stopReason)}）。${diagnostic}`
        const truncated = text.length > ANSWER_LIMIT
          ? `${text.slice(0, ANSWER_LIMIT)}\n\n[已截断：还有 ${text.length - ANSWER_LIMIT} 个字符未显示]`
          : text
        return stopReason === 'completed'
          ? `${header}\n${truncated}`
          : `${header}（停止原因：${String(stopReason)}）\n${truncated}${diagnostic}`
      },
    },
    {
      name: 'crew_spawn',
      description:
        'Start a background subagent on one model from this conversation\'s mix, so self-contained work (implementation, '
        + 'refactoring, research) runs on that model\'s provider, model and reasoning effort. Returns immediately with the '
        + 'child name; the runtime delivers the completion notice, and send_message can steer the child. Use crew_ask instead '
        + 'when you want the answer in this turn.',
      parameters: {
        type: 'object',
        properties: {
          model: { type: 'string', description: describeModel },
          prompt: { type: 'string', description: 'The complete, self-contained task. The child does not see this conversation.' },
          description: { type: 'string', description: 'A short 3-5 word label for the child, shown in the UI.' },
          name: { type: 'string', description: 'Optional child name: lower-case letters, digits, hyphens; 1-32 characters, starting with a letter.' },
          cwd: { type: 'string', description: 'Optional child working directory; omitted inherits the current directory.' },
        },
        required: ['model', 'prompt', 'description'],
      },
      output: textOutput,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (parent === undefined) throw new Error('crew_spawn 需要调用它的智能体。')
        if (isSubagentAgent(parent)) throw new Error(MESSAGES.subagentOnly)
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (prompt === '') throw new Error('crew_spawn 的 prompt 不能为空。')
        const target = resolveTarget(mixOf(config, sessionIdOf(parent)), args.model)
        await assertRoute(ctx, target, exec.signal)
        throwIfAborted(exec.signal)
        const name = validChildName(args.name)
        const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : ''
        const started = await startOnTarget(ctx, {
          target,
          parent,
          label: shortLabel(args.description, `crew ${target.model}`),
          text: prompt,
          signal: exec.signal,
          delivery: 'parent',
          ...name === undefined ? {} : { name },
          ...cwd === '' ? {} : { cwd },
        })
        const child = typeof started.childId === 'string' && started.childId !== ''
          ? `（子代理会话：${started.childId}）`
          : ''
        return `已启动子代理 ${started.name}${child}，运行在 ${target.model}（${routeOf(target)}）。`
      },
    },
  ]
}

/**
 * Run `callback` once the optional LLM service is available. `llm` is not a hard
 * dependency of this plugin, so a plugin that activates before the LLM service
 * would otherwise silently lose its selectable route.
 */
function whenLlm(ctx, callback) {
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], scope => {
        const llm = typeof scope.get === 'function' ? scope.get('llm') : scope.llm
        callback(scope, llm)
      })
      return
    } catch (error) {
      warn(ctx, `无法等待 LLM 服务：${messageOf(error)}`)
    }
  }
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (llm !== undefined) callback(ctx, llm)
}

/** Install the mix tools and the prompt section that advertises this conversation's mix. */
export function apply(ctx, config = {}) {
  // Remember the real default before a later model selection overwrites it with
  // the mixed route (selecting any model in the composer saves it as the default).
  try {
    deploymentTarget(ctx)
  } catch {
    // Seeding the remembered default is best-effort.
  }

  // Normalize stale mixed+effort selections (older builds advertised a shared
  // global effort on the pseudo route). New and resumed agents get a fresh
  // selection before their first step; agents already live when this plugin
  // reactivates are normalized here as well.
  try {
    if (typeof ctx.on === 'function') {
      const off = ctx.on('agent/created', ({ agent }) => { normalizeMixedSelection(agent) })
      if (typeof off === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => off, 'model-crew: normalize mixed selection')
      }
    }
  } catch (error) {
    warn(ctx, `无法监听 agent/created：${messageOf(error)}`)
  }
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (agents !== undefined && agents !== null && typeof agents.list === 'function') {
      for (const agent of agents.list()) normalizeMixedSelection(agent)
    }
  } catch {
    // Normalizing already-live agents is best-effort.
  }

  const tools = buildTools(ctx, config)
  ctx.effect(() => {
    const disposers = tools.map(definition => ctx.tools.register(definition))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'model-crew: tools')

  // Make the mixed route a real, selectable row in the composer's model list.
  whenLlm(ctx, (scope, llm) => {
    if (llm === undefined || llm === null || typeof llm.registerAdapter !== 'function') return
    // If the stored default is the mixed route (selected in an earlier run) and
    // this process never saw a real default, warm the catalog fallback once so
    // metadata/image delegation works before the first request.
    if (deploymentTarget(ctx) === undefined) void fallbackRealTarget(ctx)
    const effect = typeof scope.effect === 'function' ? scope.effect : ctx.effect
    effect(() => {
      let handle
      try {
        handle = llm.registerAdapter([PSEUDO_PROVIDER], createCrewAdapter(ctx, config))
      } catch (error) {
        // A taken route id must never break the rest of the plugin, but it must be
        // visible: without this route the mixed model cannot be selected.
        warn(ctx, `无法注册混合模型路由 ${PSEUDO_PROVIDER}：${messageOf(error)}`)
        return () => {}
      }
      // Prove the route survives the runtime's catalog validation; otherwise the
      // model list silently omits the whole group. Only our own route is checked:
      // enumerating every provider's catalog at startup adds latency and noise.
      if (typeof llm.listModels === 'function' && typeof llm.resolveModelInfo === 'function') {
        void (async () => {
          try {
            const models = await llm.listModels(PSEUDO_PROVIDER)
            await llm.resolveModelInfo(PSEUDO_PROVIDER, PSEUDO_MODEL)
            const label = models.map(model => `${model.provider}/${model.id}（${model.name}）`).join(', ') || '(none)'
            info(ctx, `混合模型路由已就绪：${label}`)
          } catch (error) {
            warn(ctx, `混合模型路由自检失败：${messageOf(error)}`)
          }
        })()
      } else {
        info(ctx, `混合模型路由已就绪：${PSEUDO_PROVIDER}/${PSEUDO_MODEL}`)
      }
      return () => {
        try {
          handle()
        } catch {
          // Already released.
        }
      }
    }, 'model-crew: mixed route')
  })

  // The mix is per conversation, so the section text is computed at assembly time
  // from the calling agent's Session id. Child agents do not need it.
  const sectionOrder = (() => {
    try {
      return ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 10
    } catch {
      return 2810
    }
  })()
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool:crew',
    order: sectionOrder,
    // Model ids are user data: literal `{{…}}` must not be interpolated.
    interpolate: false,
    text: (context) => {
      const agent = context === undefined ? undefined : context.agent
      if (agent === undefined) return ''
      const origin = agent.session === undefined || agent.session === null ? undefined : agent.session.header?.origin
      if (origin === 'subagent') return ''
      // A restricted agent that cannot call the tool must not be told to use it.
      try {
        if (ctx.tools.get('crew_ask', context.scope) === undefined) return ''
      } catch {
        // A tool lookup failure must never break prompt assembly.
      }
      const mix = mixOf(config, sessionIdOf(agent))
      if (mix.length === 0) return ''
      const chief = pickChief(mix)
      const current = currentRouteOf(agent)
      const finance = financeForMix(ctx, mix)
      const providers = providersOfMix(mix)
      const priorityHint = 'Gemini → Grok → DeepSeek Pro → DeepSeek Flash → 其他'
      const lead = isMixedSelection(current)
        ? 'Model Crew — 这是一场多模型协作。用户在模型下拉的「混合模型」分组里勾选了下面这些模型；'
          + `按优先级（${priorityHint}）选出的总理（orchestrator）是 ${chief.model}，也就是你自己：`
          + '本次请求由你执行，其他模型由你分派。\n'
        : current === undefined
          ? 'Model Crew — 这是一场多模型协作。用户勾选的混合名单如下；'
            + `按优先级（${priorityHint}）选出的总理（orchestrator）是 ${chief.model}。`
            + '当会话走「混合模型」路由时由它执行主请求并统筹分派；否则由当前主模型统筹，'
            + '用 `crew_ask` / `crew_spawn` 把子任务分给名单里的模型。\n'
          : `Model Crew — 当前会话主模型是 ${displayRouteOf(current)}（不是混合模型路由），下面的名单用于分派子任务；`
            + `名单里的总理是 ${chief.model}（当会话切回混合路由时由它执行主请求）。`
            + '你可以用 `crew_ask` / `crew_spawn` 把适合的子任务交给名单里的模型，但本次主回复由当前主模型完成。\n'
      return lead
        + `已勾选的提供商：${providers.join('、')}。分派与调用只能使用这些提供商和下面名单内的模型。\n`
        + `${rosterText(mix, finance)}\n`
        + '工作方式：\n'
        + '1) 拆解：把用户需求拆成可独立执行的任务；\n'
        + '2) 分派：按上面的能力表把每块交给最合适的模型，能并行的就在同一条消息里并行发起多个 `crew_spawn`；\n'
        + '3) 收口：子代理完成后会向你汇报，你校核、合并，再统一用流式回复用户；\n'
        + '4) 一句话能答完的简单请求不要为了分派而分派；名单里只有一个模型时，除确实需要并行或第二意见外，直接自己完成。\n'
        + '重活（架构、复杂推理、代码实现与评审）给最强的；轻活（摘要、提取、翻译、批量小任务）给最快的。'
        + '在满足能力要求的基础上，结合上面各成员的余额与价格选择具体模型：首选能胜任且余额充足、价格较低的模型；'
        + '高成本模型只用于确实需要其优势的任务；余额低、额度受限或不可用时，改用名单内仍能胜任且更便宜的模型，'
        + '不要为了省钱牺牲正确性，也不要调用未勾选提供商或名单外的模型。'
        + '余额和价格为快照、可能滞后；需要最新数据时先调用 `crew_list`。'
        + '需要一次性答案用 `crew_ask`，需要动手或多步用 `crew_spawn`。汇报时说明哪个模型做了哪部分。'
        + '名单外的模型不可用；名单变化后用 `crew_list` 重读。'
    },
  }), 'model-crew: prompt section')
  warmFinances(ctx, config)
}
