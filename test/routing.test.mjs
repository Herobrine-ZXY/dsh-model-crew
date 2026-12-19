// Adaptive provider routing tests (host half): variant naming, catalog
// projection, failover policy, provider health and the llm/stream router.
//
// Run: node test/routing.test.mjs   (or `node test/run-all.mjs` for all suites)

import assert from 'node:assert/strict'
import {
  ModelRouter,
  ModelCatalog,
  FailoverPolicy,
  ProviderHealth,
  officialModelName,
  describeVariant,
  variantKeyOfName,
  normalizeFailure,
  ResponseGuard,
  detectProviderGarbage,
  ROUTED_MARK,
} from '../routing.js'
import {
  apply,
  createModelRouter,
  Config,
  RouteEntry,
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

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 1. Variant naming
// ---------------------------------------------------------------------------

check('variant naming: official names match the family picker', () => {
  assert.equal(officialModelName('deepseek-v4.1-flash'), 'DeepSeek-V4.1-Flash')
  assert.equal(officialModelName('deepseek-v4-pro'), 'DeepSeek-V4-Pro')
  assert.equal(officialModelName('deepseek-flash', 'DeepSeek V4.1 Flash (1214)'), 'DeepSeek-V4.1-Flash')
  assert.equal(officialModelName('gpt-6.3-astra'), 'GPT-6.3 Astra')
  assert.equal(officialModelName('claude-fable-5-2'), 'Claude Fable 5.2')
  assert.equal(officialModelName('gemini-3.1-pro-preview'), 'Gemini 3.1 Pro Preview')
  assert.equal(officialModelName('kimi-k3.1-pro-highspeed'), 'Kimi K3.1 Pro Highspeed')
  assert.equal(officialModelName('minimax-m3'), 'MiniMax-M3')
  assert.equal(officialModelName('qwen3-embedding:latest'), 'Qwen3-Embedding')
  assert.equal(officialModelName('grok-4.7'), 'Grok 4.7')
})

check('variant naming: same variant across providers, flash and pro stay apart', () => {
  const accountFlash = describeVariant('deepseek-flash', 'DeepSeek V4.1 Flash (1214)')
  const workbuddyFlash = describeVariant('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash ×4.34')
  const pro = describeVariant('deepseek-v4-pro', 'DeepSeek-V4-Pro')
  assert.equal(accountFlash.name, 'DeepSeek-V4.1-Flash')
  assert.equal(workbuddyFlash.name, 'DeepSeek-V4.1-Flash')
  assert.equal(accountFlash.key, workbuddyFlash.key)
  assert.notEqual(accountFlash.key, pro.key)
  assert.equal(variantKeyOfName('DeepSeek-V4.1-Flash'), 'deepseek-v4-1-flash')
})

check('variant naming: unknown brands still get a readable variant', () => {
  const a = describeVariant('llama-4-scout', 'llama-4-scout')
  assert.equal(a.name, 'Llama-4-Scout')
  assert.equal(a.key, 'llama-4-scout')
})

// ---------------------------------------------------------------------------
// 2. Failover policy
// ---------------------------------------------------------------------------

check('failover policy: quota/auth/rate-limit/server codes fall through', () => {
  const policy = new FailoverPolicy()
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED', 'MODEL_QUOTA_EXCEEDED', 'ACCOUNT_RESTRICTED',
    'AUTH', 'MISSING_CREDENTIAL', 'RATE_LIMIT', 'MODEL_QUEUE', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'MODEL_NOT_FOUND', 'NO_ADAPTER',
    'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'INVALID_RESPONSE']) {
    assert.equal(policy.shouldFailover({ code, message: '' }), true, `code ${code} must fail over`)
  }
  for (const status of [401, 402, 403, 408, 429, 500, 503]) {
    assert.equal(policy.shouldFailover({ code: 'UNKNOWN', status }), true, `status ${status} must fail over`)
  }
})

check('failover policy: request/content/abort failures never fall through', () => {
  const policy = new FailoverPolicy()
  for (const code of ['ABORTED', 'CONTENT_REFUSED', 'CONTENT_POLICY_BLOCKED', 'POLICY_BLOCKED',
    'INVALID_REQUEST', 'INVALID', 'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT', 'IMAGE_OFFLOAD_REQUIRED',
    'INVALID_TOOL_ARGUMENTS', 'UNSUPPORTED_REASONING_EFFORT']) {
    assert.equal(policy.shouldFailover({ code, message: 'quota balance' }), false, `code ${code} must not fail over`)
  }
})

check('failover policy: unclassified codes use the message heuristic', () => {
  const policy = new FailoverPolicy()
  assert.equal(policy.shouldFailover({ code: 'UNKNOWN', message: 'insufficient balance' }), true)
  assert.equal(policy.shouldFailover({ code: 'PI_AI_ERROR', message: '429 too many requests' }), true)
  assert.equal(policy.shouldFailover({ code: 'UNKNOWN', message: '积分不足' }), true)
  assert.equal(policy.shouldFailover({ code: 'UNKNOWN', message: 'some random parse error' }), false)
  // A known non-failover code stays non-failover even when its message mentions balance.
  assert.equal(policy.shouldFailover({ code: 'INVALID_REQUEST', message: 'balance parameter invalid' }), false)
})

check('normalizeFailure reads LlmError, failure chunks and plain errors', () => {
  const fromError = normalizeFailure({ code: 'QUOTA', message: 'no credits', status: 402, providerRetryAfterMs: 5000 })
  assert.deepEqual(fromError, { code: 'QUOTA', message: 'no credits', status: 402, providerRetryAfterMs: 5000 })
  const fromNested = normalizeFailure({ message: 'outer', failure: { code: 'RATE_LIMIT', message: 'slow down' } })
  assert.deepEqual(fromNested, { code: 'RATE_LIMIT', message: 'slow down' })
  assert.deepEqual(normalizeFailure('boom'), { code: 'UNKNOWN', message: 'boom' })
})

// ---------------------------------------------------------------------------
// 3. Provider health
// ---------------------------------------------------------------------------

check('provider health: failure puts a provider in cooldown, success clears it, cooldown expires', () => {
  let now = 1000
  const health = new ProviderHealth({ now: () => now, defaultCooldownMs: 100 })
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'workbuddy'), false)
  const until = health.recordFailure('deepseek-v4-1-flash', 'workbuddy', { code: 'QUOTA', message: 'quota' })
  assert.equal(until, 1100)
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'workbuddy'), true)
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'deepseek-account'), false, 'cooldown is per provider')
  assert.equal(health.isCooling('deepseek-v4-pro', 'workbuddy'), false, 'cooldown is per variant')
  now = 1100
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'workbuddy'), false, 'cooldown expires automatically')
  health.recordFailure('deepseek-v4-1-flash', 'workbuddy', { code: 'QUOTA', message: 'quota' })
  health.recordSuccess('deepseek-v4-1-flash', 'workbuddy')
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'workbuddy'), false)
})

check('provider health: provider retry-after and reset time bound the cooldown', () => {
  let now = Date.parse('2026-12-19T00:00:00Z')
  const health = new ProviderHealth({ now: () => now, defaultCooldownMs: 60000 })
  const until = health.recordFailure('v', 'p', { code: 'QUOTA', message: 'x', providerRetryAfterMs: 5000 })
  assert.equal(until, now + 5000)
  const reset = health.recordFailure('v', 'p2', { code: 'QUOTA', message: 'reset at 2026-12-19T00:10:00Z' })
  assert.equal(reset, now + 10 * 60 * 1000)
  const past = health.recordFailure('v', 'p3', { code: 'QUOTA', message: 'reset at 2026-12-18T00:00:00Z' })
  assert.equal(past, now + 60000, 'a past reset falls back to the default cooldown')
})

check('provider health: WorkBuddy 6004 reset timestamps in the error text bound the cooldown', () => {
  const now = Date.parse('2026-12-19T04:18:00Z')
  const resetAt = Date.parse('2026-12-20T01:46:39.000Z')
  const health = new ProviderHealth({ now: () => now, defaultCooldownMs: 60000 })
  const until = health.recordFailure('deepseek-v4-1-flash', 'workbuddy', {
    code: 'QUOTA_EXCEEDED',
    message: '上游 429（code 6004）：该账号在此模型上已确认不可用（恢复时间 2026-12-20T01:46:39.000Z），本次请求未发往上游',
  })
  assert.equal(until, resetAt)
  assert.equal(health.isCooling('deepseek-v4-1-flash', 'workbuddy'), true)
  assert.equal(health.cooldownUntil('deepseek-v4-1-flash', 'workbuddy'), resetAt)
})

// ---------------------------------------------------------------------------
// 4. Catalog projection
// ---------------------------------------------------------------------------

function makeCatalogLlm(providers) {
  const calls = { listProviders: 0, listModels: [] }
  return {
    calls,
    listProviders() {
      calls.listProviders += 1
      return Object.entries(providers).map(([id, info]) => ({ id, name: info.name ?? id }))
    },
    async listModels(provider) {
      calls.listModels.push(provider)
      const info = providers[provider]
      if (info === undefined || info.fail === true) throw new Error(`catalog failed for ${provider}`)
      return (info.models ?? []).map(model => ({ provider, ...model }))
    },
  }
}

const PROVIDERS = {
  workbuddy: {
    name: 'WorkBuddy',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash ×4.34' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      { id: 'glm-5.4', name: 'GLM-5.4' },
    ],
  },
  'deepseek-account': {
    name: 'DeepSeek Account',
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      { id: 'qwen3-embedding:latest', name: 'Qwen Embedding' },
    ],
  },
  cephalon: {
    name: 'Cephalon',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    ],
  },
  'model-crew': { name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] },
  broken: { name: 'Broken', fail: true },
}

await checkAsync('catalog: groups providers into variants, skips pseudo/non-chat/failed providers, caches within TTL', async () => {
  let now = 1000
  const catalog = new ModelCatalog({ now: () => now, ttlMs: 100 })
  const llm = makeCatalogLlm(PROVIDERS)
  await catalog.ensure(llm)
  assert.deepEqual(catalog.variantList().map(variant => variant.name).sort(), [
    'DeepSeek-V4-Pro', 'DeepSeek-V4.1-Flash', 'GLM-5.4',
  ])
  const flash = catalog.variant('deepseek-v4-1-flash')
  assert.deepEqual(flash.providers.map(entry => `${entry.provider}:${entry.model}`), [
    'deepseek-account:deepseek-flash',
    'workbuddy:deepseek-v4.1-flash',
    'cephalon:deepseek-v4.1-flash',
  ])
  assert.equal(catalog.findByRoute('workbuddy', 'deepseek-v4.1-flash').variantKey, 'deepseek-v4-1-flash')
  assert.equal(catalog.findByRoute('model-crew', 'mixed'), undefined)
  assert.equal(catalog.findByRoute('deepseek-account', 'qwen3-embedding:latest'), undefined)
  // Cached: a second ensure does not re-read the provider catalogs.
  const listCalls = llm.calls.listModels.length
  await catalog.ensure(llm)
  assert.equal(llm.calls.listModels.length, listCalls)
  // Concurrent ensure calls share one refresh.
  now = 2000
  const before = llm.calls.listProviders
  await Promise.all([catalog.ensure(llm), catalog.ensure(llm), catalog.ensure(llm)])
  assert.equal(llm.calls.listProviders, before + 1)
})

await checkAsync('catalog: invalidate() forces the next ensure to re-read', async () => {
  const catalog = new ModelCatalog({ now: () => 1000, ttlMs: 100000 })
  const llm = makeCatalogLlm(PROVIDERS)
  await catalog.ensure(llm)
  const calls = llm.calls.listModels.length
  catalog.invalidate()
  await catalog.ensure(llm)
  assert.ok(llm.calls.listModels.length > calls)
})

// ---------------------------------------------------------------------------
// 5. Router planning and streaming fallback
// ---------------------------------------------------------------------------

function makeRouterContext(options = {}) {
  const streams = []
  const calls = { resolveModelInfo: [], stream: [] }
  const attempts = []
  const llm = {
    listProviders: () => Object.entries(options.providers ?? PROVIDERS).map(([id, info]) => ({ id, name: info.name ?? id })),
    async listModels(provider) {
      const info = (options.providers ?? PROVIDERS)[provider]
      if (info === undefined || info.fail === true) throw new Error(`catalog failed for ${provider}`)
      return (info.models ?? []).map(model => ({ provider, ...model }))
    },
    async resolveModelInfo(provider, model) {
      calls.resolveModelInfo.push({ provider, model })
      return {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' },
      }
    },
    stream(forwarded) {
      calls.stream.push(forwarded)
      const attempt = attempts.shift()
      if (attempt === undefined) {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return attempt(forwarded)
    },
  }
  const state = {
    routingEnabled: true,
    routes: options.routes ?? [
      { variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account', 'cephalon'] },
      { variant: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', providers: ['deepseek-account', 'workbuddy'] },
    ],
  }
  const config = {
    get routingEnabled() { return state.routingEnabled },
    get routes() { return state.routes },
    sessions: [],
  }
  const logs = []
  const router = new ModelRouter({
    getLlm: () => llm,
    getConfig: () => config,
    log: (level, message) => logs.push({ level, message }),
  })
  return { router, llm, config, state, calls, streams, attempts, logs }
}

function failingAttempt(failure) {
  return () => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure } }
  })()
}

function successAttempt(text = 'ok') {
  return () => (async function* () {
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

/** next() stands in for the original prepared route; it consumes one attempt. */
function nextFrom(attempts, fallbackText = 'ok') {
  const attempt = attempts.shift()
  return attempt === undefined
    ? (async function* () {
      yield { type: 'text-delta', index: 0, text: fallbackText }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    : attempt({ provider: 'original', model: 'original' })
}

checkAsync('router: routes DeepSeek-V4.1-Flash through the arranged provider order', async () => {
  const { router, calls } = makeRouterContext()
  // Requested on deepseek-account, but workbuddy is first in the arranged order.
  const chunks = await collect(router.intercept({ provider: 'deepseek-account', model: 'deepseek-flash', messages: [] }, () => {
    throw new Error('next() must not be called for a routed variant')
  }))
  assert.equal(calls.stream.length, 1)
  assert.equal(calls.stream[0].provider, 'workbuddy')
  assert.equal(calls.stream[0].model, 'deepseek-v4.1-flash')
  assert.equal(calls.stream[0][ROUTED_MARK], true)
  assert.equal(Object.getOwnPropertyDescriptor(calls.stream[0], ROUTED_MARK).enumerable, true)
  assert.equal({ ...calls.stream[0] }[ROUTED_MARK], true, 'the marker must survive an adapter options spread')
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'), true)
})

checkAsync('router: a provider that delegates with fresh options does not re-enter routing', async () => {
  // Regression: the vision twin provider calls llm.stream again while serving
  // a request. Without the routed scope, the routing waterfall would route
  // that nested call again, recursing until the Host ran out of memory.
  const { router, calls, attempts } = makeRouterContext()
  let nestedNextCalls = 0
  attempts.push((forwarded) => (async function* () {
    // A fresh object deliberately drops the symbol marker, the way an adapter
    // may rebuild options before delegating to its native provider.
    const inner = { provider: 'deepseek-account', model: forwarded.model, messages: forwarded.messages }
    for await (const chunk of router.intercept(inner, () => {
      nestedNextCalls += 1
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: 'delegated' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    })) yield chunk
  })())
  const chunks = await collect(router.intercept({ provider: 'deepseek-account', model: 'deepseek-flash', messages: [] }, () => {
    throw new Error('the outer request must use the routed workbuddy candidate')
  }))
  assert.equal(nestedNextCalls, 1)
  assert.equal(calls.stream.length, 1, 'only the outer request is routed; the delegated call goes straight through')
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'delegated'), true)
})

checkAsync('router: quota failure on workbuddy falls back to deepseek-account transparently', async () => {
  const { router, calls, attempts, logs } = makeRouterContext()
  attempts.push(failingAttempt({ code: 'QUOTA', message: '积分不足' }), successAttempt('from-account'))
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.deepEqual(calls.stream.map(call => `${call.provider}/${call.model}`), [
    'deepseek-account/deepseek-flash',
  ])
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, 'from-account')
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'), true)
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), true, 'usage from the successful attempt is kept')
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error'), false, 'no error finish leaks')
  assert.ok(logs.some(entry => entry.level === 'warn' && entry.message.includes('workbuddy')))
  // The failed provider is now cooling: the next request starts with deepseek-account.
  assert.equal(router.health.isCooling('deepseek-v4-1-flash', 'workbuddy'), true)
  const before = calls.stream.length
  const second = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream[before].provider, 'deepseek-account')
  assert.equal(second.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'), true)
})

checkAsync('router: all providers failing surfaces the last error finish', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(
    failingAttempt({ code: 'QUOTA', message: 'no quota' }),
    failingAttempt({ code: 'AUTH', message: 'signed out' }),
    failingAttempt({ code: 'SERVER', message: 'down' }),
  )
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  // workbuddy (original) came from next(); the remaining two from llm.stream.
  assert.equal(calls.stream.length, 2)
  const finishes = chunks.filter(chunk => chunk.type === 'finish')
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].reason.kind, 'error')
  assert.equal(finishes[0].reason.failure.code, 'SERVER')
})

checkAsync('router: non-failover failure (content refusal / abort) does not switch providers', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(failingAttempt({ code: 'CONTENT_REFUSED', message: 'policy' }))
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 0, 'content refusal must not try another provider')
  assert.equal(chunks[0].reason.failure.code, 'CONTENT_REFUSED')

  const second = makeRouterContext()
  second.attempts.push(() => (async function* () {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }
  })())
  const aborted = await collect(second.router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(second.attempts)))
  assert.equal(second.calls.stream.length, 0)
  assert.equal(aborted[0].reason.kind, 'aborted')
})

checkAsync('router: a failure after visible output is not retried on another provider', async () => {
  const { router, calls, attempts } = makeRouterContext()
  const partial = 'partial output '.repeat(10)
  attempts.push(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: partial }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'mid-stream' } } }
  })())
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 0)
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), partial)
  assert.equal(chunks[chunks.length - 1].reason.failure.code, 'SERVER')
})

checkAsync('router: disabled routing and unknown models pass straight through', async () => {
  const { router, state, calls } = makeRouterContext()
  state.routingEnabled = false
  let nextCalls = 0
  const next = () => { nextCalls += 1; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })() }
  await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, next))
  assert.equal(nextCalls, 1)
  assert.equal(calls.stream.length, 0)

  state.routingEnabled = true
  nextCalls = 0
  await collect(router.intercept({ provider: 'deepseek-account', model: 'unknown-model', messages: [] }, next))
  assert.equal(nextCalls, 1, 'an unlisted model is not routed')

  nextCalls = 0
  await collect(router.intercept({ provider: 'model-crew', model: 'mixed', messages: [] }, next))
  assert.equal(nextCalls, 1, 'the mixed pseudo route is not routed')
})

checkAsync('router: already-routed requests and single-provider variants are not re-routed', async () => {
  const { router, calls } = makeRouterContext()
  let nextCalls = 0
  const next = () => { nextCalls += 1; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })() }
  const marked = { provider: 'deepseek-account', model: 'deepseek-flash', messages: [] }
  Object.defineProperty(marked, ROUTED_MARK, { value: true, enumerable: false })
  await collect(router.intercept(marked, next))
  assert.equal(nextCalls, 1)
  assert.equal(calls.stream.length, 0)

  // GLM-5.4 is offered by one provider only: no routing, straight to next().
  nextCalls = 0
  await collect(router.intercept({ provider: 'workbuddy', model: 'glm-5.4', messages: [] }, next))
  assert.equal(nextCalls, 1)
  assert.equal(calls.stream.length, 0)
})

checkAsync('router: a variant without a configured route keeps the chosen provider first, then falls back', async () => {
  const { router, calls, attempts } = makeRouterContext({ routes: [] })
  attempts.push(failingAttempt({ code: 'QUOTA', message: 'no quota' }), successAttempt('from-account'))
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.deepEqual(calls.stream.map(call => call.provider), ['deepseek-account'], 'workbuddy (the requested provider) came through next()')
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'from-account'), true)
})

checkAsync('router: an arranged order missing a provider falls back to the remaining providers', async () => {
  const { router, calls } = makeRouterContext({
    routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['nonexistent', 'cephalon'] }],
  })
  await collect(router.intercept({ provider: 'deepseek-account', model: 'deepseek-flash', messages: [] }, () => { throw new Error('no') }))
  assert.deepEqual(calls.stream.map(call => call.provider), ['cephalon'])
})

checkAsync('router: reasoning effort is mapped to what each candidate offers', async () => {
  const { router, calls } = makeRouterContext({
    providers: {
      a: { name: 'A', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }] },
      b: { name: 'B', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }] },
    },
    routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['a', 'b'] }],
  })
  // Requested on b while the arranged order starts with a: candidate a gets
  // the requested effort (it offers max), and the original b is not touched.
  await collect(router.intercept({ provider: 'b', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', messages: [] }, () => { throw new Error('no') }))
  assert.equal(calls.stream[0].provider, 'a')
  assert.equal(calls.stream[0].reasoningEffort, 'max')
})

checkAsync('router: errors thrown while starting a candidate stream also fail over', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(successAttempt('ok'))
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => {
    throw Object.assign(new Error('quota exhausted'), { code: 'QUOTA' })
  }))
  assert.equal(calls.stream.length, 1)
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'), true)
})

checkAsync('router: describeVariants reports catalog providers, default order and arranged order', async () => {
  const { router } = makeRouterContext()
  await router.ensureCatalog()
  const variants = router.describeVariants()
  const flash = variants.find(variant => variant.key === 'deepseek-v4-1-flash')
  assert.deepEqual(flash.providers.map(entry => entry.provider), ['deepseek-account', 'workbuddy', 'cephalon'])
  assert.deepEqual(flash.defaultOrder, ['deepseek-account', 'workbuddy', 'cephalon'])
  assert.deepEqual(flash.order, ['workbuddy', 'deepseek-account', 'cephalon'])
  const glm = variants.find(variant => variant.key === 'glm-5-4')
  assert.equal(glm.order, null)
})

checkAsync('router: replay metadata is dropped only when the request ran on a fallback provider', async () => {
  const replay = { response: { id: 'r-1' } }
  const withReplay = text => () => (async function* () {
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: replay }
  })()
  // Fallback: requested on deepseek-account but workbuddy (configured first) answered.
  const fallback = makeRouterContext()
  fallback.attempts.push(withReplay('from-workbuddy'))
  const fallbackChunks = await collect(fallback.router.intercept({ provider: 'deepseek-account', model: 'deepseek-flash', messages: [] }, () => { throw new Error('no') }))
  const fallbackFinish = fallbackChunks[fallbackChunks.length - 1]
  assert.equal(fallbackFinish.reason.kind, 'stop')
  assert.equal(Object.prototype.hasOwnProperty.call(fallbackFinish, 'replayState'), false, 'fallback finish must not carry another provider replay state')
  // Original provider (workbuddy first in the order): the replay state stays.
  const original = makeRouterContext()
  original.attempts.push(withReplay('from-workbuddy'))
  const originalChunks = await collect(original.router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(original.attempts)))
  const originalFinish = originalChunks[originalChunks.length - 1]
  assert.equal(originalFinish.reason.kind, 'stop')
  assert.equal(originalFinish.replayState, replay)
})

// ---------------------------------------------------------------------------
// 5b. Error replies delivered as normal assistant text
// ---------------------------------------------------------------------------

check('garbage detection: WorkBuddy quota JSON / bridge text delivered as a reply is recognized', () => {
  const bridgeJson = JSON.stringify({
    error: {
      message: 'workbuddy-bridge: upstream 429 (code 6004): usage exceeds frequency limit, reset at 2026-12-20T01:46:39.000Z',
      type: 'insufficient_quota',
      code: 6004,
    },
  })
  const fromJson = detectProviderGarbage(bridgeJson, { complete: true })
  assert.ok(fromJson !== null)
  assert.equal(fromJson.failure.code, 'QUOTA_EXCEEDED')
  const fromText = detectProviderGarbage('workbuddy-bridge: upstream 429 (code 6004): 该账号在此模型上已确认不可用', { complete: true })
  assert.ok(fromText !== null)
  assert.equal(fromText.failure.code, 'QUOTA_EXCEEDED')
  const fromUpstream = detectProviderGarbage('usage exceeds frequency limit, but don\'t worry, your usage will reset at 2026-12-20 09:46:39 UTC+8', { complete: true })
  assert.ok(fromUpstream !== null)
  assert.equal(fromUpstream.failure.code, 'QUOTA_EXCEEDED')
  const fromUnknown = detectProviderGarbage('{"code":6004,"msg":"usage exceeds frequency limit"}', { complete: true })
  assert.equal(fromUnknown.failure.code, 'QUOTA_EXCEEDED')
  const fromBusy = detectProviderGarbage('系统繁忙，请稍后再试', { complete: true })
  assert.ok(fromBusy !== null)
  const fromRateLimit = detectProviderGarbage('Too many requests: rate limit exceeded', { complete: true })
  assert.ok(fromRateLimit !== null)
  assert.equal(fromRateLimit.failure.code, 'RATE_LIMIT')
  const fromCrowded = detectProviderGarbage('当前访问人数过多，请稍后重试', { complete: true })
  assert.ok(fromCrowded !== null)
  const fromRequestLimit = detectProviderGarbage('请求人数过多，请稍后再试', { complete: true })
  assert.ok(fromRequestLimit !== null)
})

check('garbage detection: normal answers that mention quota/429 are not rejected', () => {
  assert.equal(detectProviderGarbage('WorkBuddy 没额度时会返回 6004 usage exceeds frequency limit，所以路由会切换。', { complete: true }), null)
  assert.equal(detectProviderGarbage('可以这样处理：先检查配额，再重试。', { complete: true }), null)
  const longApology = '抱歉，' + '关于这个问题我可以给出一个完整的解释。'.repeat(60) + ' 其中上游可能返回 usage exceeds frequency limit，但正常回答不应因此切换提供商。'
  assert.equal(detectProviderGarbage(longApology, { complete: true }), null)
  assert.equal(detectProviderGarbage('{"code":"ok","msg":"done"}', { complete: true }), null)
})

check('ResponseGuard holds error-style replies until finish and commits normal replies quickly', () => {
  // Normal text commits after the short prefix.
  const normal = new ResponseGuard()
  normal.feed({ type: 'text-delta', index: 0, text: '这是一个正常的回答，' })
  assert.equal(normal.shouldCommit(), false)
  normal.feed({ type: 'text-delta', index: 0, text: '继续输出足够长的内容。'.repeat(12) })
  assert.equal(normal.shouldCommit(), true)
  assert.equal(normal.detect(true), null)
  // A tool call commits immediately.
  const tool = new ResponseGuard()
  tool.feed({ type: 'tool-call-delta', index: 0, id: 't', argumentsDelta: '{}' })
  assert.equal(tool.shouldCommit(), true)
  // JSON and error-like starts are held until finish.
  const json = new ResponseGuard()
  json.feed({ type: 'text-delta', index: 0, text: '{"error":{"message":"workbuddy-bridge: upstream 429 (code 6004): usage exceeds frequency limit"}}' })
  assert.equal(json.shouldCommit(), false)
  const early = json.detect(false)
  assert.ok(early !== null, 'a clear JSON error envelope can be rejected before finish')
  assert.equal(early.failure.code, 'QUOTA_EXCEEDED')
  const busy = new ResponseGuard()
  busy.feed({ type: 'text-delta', index: 0, text: '系统繁忙，请稍后再试' })
  assert.equal(busy.shouldCommit(), false)
  assert.equal(busy.detect(false), null, 'without a finish we keep holding a short suspicious reply')
  assert.ok(busy.detect(true) !== null)
})

checkAsync('router: a provider replying with quota garbage falls over without emitting the garbage', async () => {
  const { router, calls, attempts, logs } = makeRouterContext()
  const junk = JSON.stringify({
    error: {
      message: 'workbuddy-bridge: upstream 429 (code 6004): usage exceeds frequency limit',
      type: 'insufficient_quota',
      code: 6004,
    },
  })
  attempts.push(
    () => (async function* () {
      yield { type: 'text-delta', index: 0, text: junk }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
    successAttempt('from-account'),
  )
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 1)
  assert.equal(calls.stream[0].provider, 'deepseek-account')
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, 'from-account')
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'), true)
  assert.equal(chunks.some(chunk => String(chunk.text ?? '').includes('insufficient_quota')), false)
  assert.ok(logs.some(entry => entry.level === 'warn' && entry.message.includes('错误样式')))
  assert.equal(router.health.isCooling('deepseek-v4-1-flash', 'workbuddy'), true)
})

checkAsync('router: a short busy-text reply at finish also falls over', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(
    () => (async function* () {
      yield { type: 'text-delta', index: 0, text: '系统繁忙，请稍后再试' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
    successAttempt('ok-from-account'),
  )
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 1)
  assert.equal(calls.stream[0].provider, 'deepseek-account')
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok-from-account'), true)
})

checkAsync('router: short normal replies are still emitted correctly', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(() => (async function* () {
    yield { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 0)
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'OK')
  assert.equal(chunks[chunks.length - 1].reason.kind, 'stop')
})

checkAsync('router: when every provider returns garbage, an error finish is yielded instead of the junk', async () => {
  const providers = {
    workbuddy: { name: 'WorkBuddy', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
    'deepseek-account': { name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  }
  const { router, attempts } = makeRouterContext({
    providers,
    routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }],
  })
  const junkText = '上游 429 (code 6004)：该账号在此模型上已确认不可用'
  const junkAttempt = () => (async function* () {
    yield { type: 'text-delta', index: 0, text: junkText }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  attempts.push(junkAttempt(), junkAttempt())
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), false, 'no junk text is shown')
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.ok(finish !== undefined)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'QUOTA_EXCEEDED')
})

checkAsync('router: EMPTY_RESPONSE is failover-eligible', async () => {
  const { router, calls, attempts } = makeRouterContext()
  attempts.push(
    failingAttempt({ code: 'EMPTY_RESPONSE', message: '上游回复结束但没有任何内容' }),
    successAttempt('from-account'),
  )
  const chunks = await collect(router.intercept({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] }, () => nextFrom(attempts)))
  assert.equal(calls.stream.length, 1)
  assert.equal(calls.stream[0].provider, 'deepseek-account')
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'from-account'), true)
})

// ---------------------------------------------------------------------------
// 6. Host wiring (Config schema + apply)
// ---------------------------------------------------------------------------

check('Config exposes routingEnabled and routes as volatile fields with defaults', () => {
  const parsed = Config({})
  assert.equal(parsed.routingEnabled.get(), true)
  assert.deepEqual(parsed.routes.get(), [])
  const configured = Config({
    routingEnabled: false,
    routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }],
    sessions: [],
  })
  assert.equal(configured.routingEnabled.get(), false)
  assert.deepEqual(configured.routes.get(), [{
    variant: 'deepseek-v4-1-flash',
    name: 'DeepSeek-V4.1-Flash',
    providers: ['workbuddy', 'deepseek-account'],
  }])
  assert.deepEqual(RouteEntry({}), { variant: '', name: '', providers: [] })
})

await checkAsync('apply installs the routing waterfall on the injected LLM scope', async () => {
  const listeners = []
  const scopeOn = (event, handler) => {
    listeners.push({ event, handler })
    return () => {}
  }
  const scope = {
    on: scopeOn,
    effect(fn) { return fn() },
    get(service) {
      if (service === 'llm') return {
        listProviders: () => [],
        listModels: async () => [],
        resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
        registerAdapter: () => () => {},
        async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
      }
      return undefined
    },
  }
  const ctx = {
    effect: fn => fn(),
    get: service => (service === 'llm' ? scope.get('llm') : undefined),
    inject(deps, callback) { callback(scope); return () => {} },
    tools: { register: () => () => {}, get: () => undefined },
    systemPrompt: { getSectionOrder: () => 2800, section: () => () => {} },
    subagents: { resolveMaxDepth: () => 4, async startActivation() { throw new Error('unused') } },
  }
  apply(ctx, { sessions: [], routingEnabled: true, routes: [] })
  await flush(5)
  const events = listeners.map(entry => entry.event)
  assert.ok(events.includes('llm/stream'), 'llm/stream listener must be installed')
  assert.ok(events.includes('llm/adapters-updated'), 'catalog invalidation on adapters-updated')
  assert.ok(events.includes('llm/models-updated'), 'catalog invalidation on models-updated')
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`routing checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
