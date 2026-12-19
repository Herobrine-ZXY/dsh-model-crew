// End-to-end seam for Model Crew: what the browser writer puts into the config
// form must be exactly what the host reads back as the conversation's mix, and
// the host tools / prompt section must route to the same chief the panel shows.
//
// Both halves are loaded in one process without a running Host:
//   - client.js through the fake ModuleLoader + fake React (no rendering here),
//   - index.js with a minimal mock Host context (tools/systemPrompt/subagents/llm).
//
// Run: node test/integration.test.mjs   (or `node test/run-all.mjs`)
//
// Sections:
//   1. priority table parity (client mirror vs host)
//   2. writer -> Config -> host mixOf -> crew_list / crew_ask / crew_spawn / prompt
//   3. cancel pro -> chief becomes flash; cancel the last model -> empty roster
//   4. multi-session isolation
//   5. prompt/crew_list Chinese copy (MESSAGES + stable keywords, not whole sentences)

import assert from 'node:assert/strict'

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
const clone = value => structuredClone(value)
const M = (provider, model, effort = '') => ({ provider, model, effort })
const S = (sessionId, models) => ({ sessionId, models })

// ---------------------------------------------------------------------------
// Load both halves
// ---------------------------------------------------------------------------

let registration
const hooks = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'Fragment',
  useCallback: fn => fn,
  useEffect: () => {},
  useId: () => 'r0',
  useMemo: fn => fn(),
  useRef: value => ({ current: value }),
  useState: value => [value, () => {}],
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}

await import('../client.js')
const client = registration.factory(specifier => {
  if (specifier === 'react') return hooks
  throw new Error(`unexpected require(${JSON.stringify(specifier)})`)
})
const internals = client.internals
const host = await import('../index.js')

const EFFORTS = {
  'deepseek-v4-pro': ['low', 'high', 'max'],
  'deepseek-flash': ['low', 'high'],
  'kimi-k3.1-pro': ['low', 'high'],
  'gemini-4-neon': ['high'],
  'gemini-4-carbon': ['high'],
  'gemini-4-hydrogen': ['high'],
  'grok-5': ['high'],
  'grok-4': ['high'],
  'deepseek-v4.1-pro': ['low', 'high', 'max'],
}

// ---------------------------------------------------------------------------
// Minimal mock Host context (same contract the host tests mirror)
// ---------------------------------------------------------------------------

function makeHostCtx(options = {}) {
  const tools = []
  const sections = []
  const started = []
  const streamed = []
  const adapters = []
  const effects = []
  const toolsGet = options.toolsGet

  const llm = {
    listProviders: () => [
      { id: 'deepseek-account', name: 'DeepSeek' },
      { id: 'model-crew', name: '混合模型' },
      { id: 'cephalon', name: 'Cephalon' },
      { id: 'google', name: 'Google' },
    ],
    async listModels(provider) {
      if (provider === 'model-crew') return [{ provider, id: 'mixed', name: '混合模型' }]
      return Object.keys(EFFORTS)
        .filter(model => model !== 'gemini-4-carbon' && model !== 'gemini-4-hydrogen' && model !== 'grok-4' && model !== 'grok-5')
        .map(model => ({ provider, id: model, name: model }))
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'model-crew') {
        return { id: model, provider, name: '混合模型', context: { contextWindow: 1048576 } }
      }
      const efforts = EFFORTS[model]
      if (efforts === undefined) throw new Error(`unknown model ${provider}/${model}`)
      return {
        id: model,
        provider,
        name: model,
        context: { contextWindow: 262144 },
        reasoning: { efforts: efforts.map(id => ({ id, name: id })), defaultEffort: efforts[0] },
      }
    },
    registerAdapter(providers, adapter) {
      adapters.push({ providers, adapter })
      return () => {}
    },
    async *stream(forwarded) {
      streamed.push(forwarded)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const subagents = {
    resolveMaxDepth: () => 4,
    async startActivation(request) {
      started.push(request)
      const effort = request.agentOptions.reasoningEffort
      return {
        name: request.name === undefined ? 'crew-child' : request.name,
        childId: 'child-1',
        result: Promise.resolve({
          output: [{
            type: 'text',
            text: `ran on ${request.agentOptions.provider}/${request.agentOptions.model}${effort === undefined ? '' : `@${effort}`}`,
          }],
          stopReason: 'completed',
        }),
        dispose: async () => {},
      }
    },
  }

  const ctx = {
    effect(fn, label) {
      effects.push(label)
      const cleanup = fn()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    get(service) {
      if (service === 'llm') return llm
      if (service === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }) }
      }
      return undefined
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
      get(name, scope) {
        if (typeof toolsGet === 'function') return toolsGet(name, scope, tools)
        return tools.find(definition => definition.name === name)
      },
    },
    systemPrompt: {
      getSectionOrder: () => 2800,
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    },
    subagents,
  }
  return { ctx, tools, sections, started, streamed, adapters, llm, effects }
}

/** A mock exec context for one conversation; optional origin / model selection. */
function execAt(sessionId, options = {}) {
  const session = { id: sessionId }
  if (options.origin !== undefined) session.header = { origin: options.origin }
  const agent = { session }
  if (options.selection !== undefined) {
    const selection = options.selection
    agent.model = { current: () => selection, select() {} }
  }
  return { agent, signal: { aborted: false, throwIfAborted() {} } }
}

const toolOf = (state, name) => {
  const tool = state.tools.find(definition => definition.name === name)
  if (tool === undefined) throw new Error(`tool ${name} was not registered`)
  return tool
}

const promptSectionOf = state => {
  const section = state.sections.find(definition => definition.name === 'tool:crew')
  if (section === undefined) throw new Error('prompt section tool:crew was not registered')
  return section
}

const promptTextFor = (state, sessionId, options = {}) => {
  const section = promptSectionOf(state)
  return section.text({ agent: execAt(sessionId, options).agent, scope: {} })
}

// ---------------------------------------------------------------------------
// Fake config form + client writer (auto-accepting, like a healthy Host)
// ---------------------------------------------------------------------------

function makeWriterForm(initialSessions = []) {
  let snapshot = {
    status: 'ready',
    value: { sessions: clone(initialSessions) },
    revision: 1,
    writable: true,
  }
  const calls = []
  const form = {
    getSnapshot: () => snapshot,
    mutate: (ops, revision) => {
      calls.push({ ops: clone(ops), revision })
      snapshot = {
        ...snapshot,
        value: { sessions: clone(ops[0].value) },
        revision: snapshot.revision + 1,
      }
      return Promise.resolve(true)
    },
  }
  return { form, calls, snapshot: () => snapshot }
}

/** One panel click: a pure action over the current sessions, drained to idle. */
async function writeModel(writer, sessionId, entry, selected = true) {
  const changed = writer.dispatch(sessions => internals.withModel(sessions, sessionId, entry, selected))
  assert.equal(changed, true, `writeModel(${sessionId}, ${entry.model || entry.provider}, selected=${selected}) should change the mix`)
  await writer.whenIdle()
}

// ---------------------------------------------------------------------------
// 1. Priority table parity
// ---------------------------------------------------------------------------

const PRIORITY_IDS = [
  'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.1-pro-preview',
  'grok-5', 'grok-4',
  'deepseek-v4-pro', 'deepseek-v4.1-pro', 'deepseek-flash',
  'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6', 'gpt-5',
  'claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'claude-fable-5.1', 'claude-opus-5',
  'kimi-k3.1-pro', 'kimi-k3', 'kimi-k2',
  'qwen-3.6-max', 'qwen-3.6', 'qwen-3',
  'glm-5.3-flashx', 'glm-5.3', 'glm-5.2',
  'o3', 'o4-mini', 'gpt-4o', 'some-unknown-model', '',
]

check('priority: client mirror ranks every sampled model exactly like the host', () => {
  assert.equal(typeof host.priorityOf, 'function')
  for (const id of PRIORITY_IDS) {
    assert.equal(internals.priorityOf(id), host.priorityOf(id), `priorityOf(${JSON.stringify(id)})`)
  }
  // The client table length equals the host table's length, which is the rank of
  // an unranked model (the host does not export the array itself).
  assert.equal(internals.PRIORITY_ORDER.length, host.priorityOf('__definitely_unranked__'))
  assert.ok(internals.PRIORITY_ORDER.length >= 25)
})

const CHIEF_ROSTERS = [
  { models: ['gemini-4-neon', 'grok-5', 'deepseek-v4-pro'], expect: 'gemini-4-neon' },
  { models: ['deepseek-v4-pro', 'gemini-4-carbon'], expect: 'gemini-4-carbon' },
  { models: ['deepseek-flash', 'deepseek-v4-pro'], expect: 'deepseek-v4-pro' },
  { models: ['deepseek-v4.1-pro', 'deepseek-v4-pro'], expect: 'deepseek-v4.1-pro' }, // tie keeps tick order
  { models: ['deepseek-v4-pro', 'deepseek-v4.1-pro'], expect: 'deepseek-v4-pro' },
  { models: ['grok-5', 'grok-4', 'deepseek-v4-pro'], expect: 'grok-5' },
  { models: ['kimi-k3.1-pro', 'qwen-3.6-max', 'glm-5.3-flashx'], expect: 'kimi-k3.1-pro' },
  { models: ['claude-opus-5.5', 'gpt-6.2-astra', 'grok-4'], expect: 'grok-4' },
  { models: ['unknown-a', 'unknown-b'], expect: 'unknown-a' }, // both unranked: tick order
  { models: ['unknown-a', 'deepseek-flash'], expect: 'deepseek-flash' },
  { models: ['o3', 'o4-mini', 'gpt-5.6'], expect: 'gpt-5.6' },
  { models: ['some-model', 'kimi-k3.1-pro'], expect: 'kimi-k3.1-pro' },
]

check('priority: host pickChief and client chiefOf agree on every roster (ties, unranked, gemini first)', () => {
  for (const roster of CHIEF_ROSTERS) {
    const entries = roster.models.map(model => M('deepseek-account', model))
    const config = { sessions: [S('s1', entries)] }
    const hostMix = host.mixOf(config, 's1')
    const clientMix = internals.mixOfEntries([S('s1', entries)], 's1')
    const hostChief = host.pickChief(hostMix)
    const clientChief = internals.chiefOf(clientMix)
    assert.ok(hostChief !== undefined, `host pickChief returned undefined for ${roster.models.join(', ')}`)
    assert.ok(clientChief !== undefined, `client chiefOf returned undefined for ${roster.models.join(', ')}`)
    assert.equal(hostChief.model, roster.expect, `host chief for ${roster.models.join(', ')}`)
    assert.equal(clientChief.model, roster.expect, `client chief for ${roster.models.join(', ')}`)
    assert.equal(clientChief.provider, hostChief.provider)
  }
  // Empty rosters both answer "no chief".
  assert.equal(host.pickChief(host.mixOf({ sessions: [S('s1', [])] }, 's1')), undefined)
  assert.equal(internals.chiefOf(internals.mixOfEntries([S('s1', [])], 's1')), undefined)
  assert.equal(internals.chiefOf([]), undefined)
})

// ---------------------------------------------------------------------------
// 2. Main flow: writer -> sessions -> Config -> host tools / prompt
// ---------------------------------------------------------------------------

const mainForm = makeWriterForm([])
const mainWriter = internals.createMixWriter({ form: mainForm.form })

// Two clicks (flash then pro) plus the two right-arrow effort steps.
await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-flash'))
await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-flash', 'high'))
await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-v4-pro'))
await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-v4-pro', 'max'))

const writtenSessions = mainForm.snapshot().value.sessions
const mainConfig = { sessions: writtenSessions }
const main = makeHostCtx()
host.apply(main.ctx, mainConfig)

check('integration: the writer wrote each gesture and the final sessions are valid host Config', () => {
  assert.equal(mainForm.calls.length, 4)
  assert.deepEqual(mainForm.calls.map(call => call.revision), [1, 2, 3, 4])
  assert.deepEqual(mainForm.calls[0].ops[0].value, [S('s1', [M('deepseek-account', 'deepseek-flash')])])
  assert.deepEqual(mainForm.calls[1].ops[0].value, [S('s1', [M('deepseek-account', 'deepseek-flash', 'high')])])
  assert.deepEqual(mainForm.calls[2].ops[0].value, [
    S('s1', [M('deepseek-account', 'deepseek-flash', 'high'), M('deepseek-account', 'deepseek-v4-pro')]),
  ])
  const expected = [S('s1', [
    M('deepseek-account', 'deepseek-flash', 'high'),
    M('deepseek-account', 'deepseek-v4-pro', 'max'),
  ])]
  assert.deepEqual(writtenSessions, expected)
  assert.deepEqual(mainForm.calls[3].ops, [{ op: 'set', path: ['sessions'], value: expected }])

  // Host Config accepts the exact value the writer stored (schemastery parse).
  const parsed = host.Config({ sessions: writtenSessions })
  assert.deepEqual(parsed.sessions.get(), expected)
  assert.deepEqual(host.Config({ sessions: [] }).sessions.get(), [])
  // The host mixOf reads the smoke data from either the parsed or the plain config.
  assert.deepEqual(host.mixOf(parsed, 's1'), host.mixOf(mainConfig, 's1'))
  assert.deepEqual(host.mixOf(mainConfig, 's1').map(({ provider, model, effort }) => ({ provider, model, effort })), [
    M('deepseek-account', 'deepseek-flash', 'high'),
    M('deepseek-account', 'deepseek-v4-pro', 'max'),
  ])
  // Client and host normalize the same stored data to the same {provider, model, effort} list.
  const clientMix = internals.mixOfEntries(writtenSessions, 's1')
  assert.deepEqual(clientMix, [
    M('deepseek-account', 'deepseek-flash', 'high'),
    M('deepseek-account', 'deepseek-v4-pro', 'max'),
  ])
  assert.deepEqual(
    host.mixOf(mainConfig, 's1').map(({ provider, model, effort }) => ({ provider, model, effort })),
    clientMix,
  )
  assert.deepEqual(internals.mixOfEntries(writtenSessions, 's2'), [])
  assert.deepEqual(host.mixOf(mainConfig, 's2'), [])
})

check('integration: the host registered the three crew tools and the prompt section', () => {
  assert.deepEqual(main.tools.map(tool => tool.name), ['crew_list', 'crew_ask', 'crew_spawn'])
  for (const tool of main.tools) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20)
  }
  const section = promptSectionOf(main)
  assert.equal(typeof section.text, 'function')
  assert.equal(section.order, 2810)
  assert.equal(section.interpolate, false)
})

await checkAsync('integration: route naming falls back to 混合模型 and image capability is advertised', async () => {
  // The user asked for the selected row itself to read 混合模型: provider, model,
  // menu hint and the trigger display all share that name now.
  assert.equal(host.PROVIDER_TITLE, '混合模型')
  assert.equal(host.MODEL_TITLE, '混合模型')
  assert.equal(host.MENU_HINT, '模型下拉 → 混合模型')
  assert.ok(host.MESSAGES.emptyMix.includes('模型下拉 → 混合模型'))
  assert.ok(!host.MESSAGES.emptyMix.includes('自定义'))

  const adapterEntry = main.adapters.find(entry => entry.providers.includes('model-crew'))
  assert.ok(adapterEntry !== undefined, 'the mixed route adapter must be registered')
  const adapter = adapterEntry.adapter
  assert.deepEqual(adapter.providerInfo('model-crew'), { id: 'model-crew', name: '混合模型' })
  assert.deepEqual(await adapter.listModels('model-crew'), [{ provider: 'model-crew', id: 'mixed', name: '混合模型' }])
  const resolved = await adapter.resolveModel('model-crew', 'mixed')
  assert.equal(resolved.id, 'mixed')
  assert.equal(resolved.name, '混合模型')
  assert.deepEqual(resolved.inputModalities, ['text', 'image'], 'the route must admit images for read_image/office/CUA gates')
  assert.equal('reasoning' in resolved, false, 'effort stays with the per-model sliders')
  assert.ok(resolved.context.contextWindow > 0)
})

await checkAsync('integration: crew_list names the chief the client shows and the roster the client stored', async () => {
  const list = toolOf(main, 'crew_list')
  const hostMix = host.mixOf(mainConfig, 's1')
  const roster = host.rosterText(hostMix)
  const text = await list.execute({}, execAt('s1'))
  assert.ok(typeof text === 'string')
  assert.ok(text.includes('混合名单（2 个模型'), 'crew_list must report the mix size in Chinese')
  assert.ok(text.includes('主回答模型：deepseek-v4-pro'), 'chief must be DeepSeek Pro')
  assert.ok(text.includes('deepseek-flash'), 'every ticked model must be listed')
  assert.ok(text.includes(roster), 'crew_list must embed the shared roster block')
  assert.ok(text.includes('主回答模型（orchestrator）'), 'the chief role label must be present')
  assert.ok(!text.includes('当前主模型'), 'no current-model note when the agent exposes no selection')

  // The current-model note appears when the agent exposes its selection.
  const withSelection = await list.execute({}, execAt('s1', {
    selection: { provider: 'model-crew', model: 'mixed' },
  }))
  assert.ok(withSelection.includes('当前主模型：混合模型'), 'the mixed route display name must read 混合模型 (no 自定义 suffix)')
  assert.ok(!withSelection.includes('自定义'), 'the old 自定义 label must be gone from the current-model note')

  // A child agent never sees the crew roster.
  assert.equal(await list.execute({}, execAt('s1', { origin: 'subagent' })), host.MESSAGES.subagentOnly)
  // Another conversation has no mix.
  assert.equal(await list.execute({}, execAt('s2')), host.MESSAGES.emptyMix)
})

await checkAsync('integration: crew_ask routes to the chief/seat with the per-seat effort', async () => {
  const ask = toolOf(main, 'crew_ask')
  const startedBefore = main.started.length

  const proAnswer = await ask.execute({ model: 'deepseek-v4-pro', prompt: 'hi' }, execAt('s1'))
  assert.equal(main.started.length, startedBefore + 1)
  const proRequest = main.started[startedBefore]
  assert.equal(proRequest.provider, 'spawn')
  assert.equal(proRequest.delivery, 'caller')
  assert.deepEqual(proRequest.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  }, 'the pro seat effort (max) must reach the child activation')
  assert.deepEqual(proRequest.prompt, [{ type: 'text', text: 'hi' }])
  assert.ok(proAnswer.includes('[deepseek-v4-pro · deepseek-account/deepseek-v4-pro @ max]'), proAnswer)
  assert.ok(proAnswer.includes('ran on deepseek-account/deepseek-v4-pro@max'), proAnswer)

  // A non-chief seat keeps its own effort (flash: high), not the chief's max.
  const flashAnswer = await ask.execute({ model: 'deepseek-account/deepseek-flash', prompt: 'hi' }, execAt('s1'))
  const flashRequest = main.started[startedBefore + 1]
  assert.deepEqual(flashRequest.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  assert.ok(flashAnswer.includes('[deepseek-flash · deepseek-account/deepseek-flash @ high]'), flashAnswer)
  assert.ok(flashAnswer.includes('ran on deepseek-account/deepseek-flash@high'), flashAnswer)

  // A model that is not in this conversation's mix is rejected in Chinese, without starting a child.
  const beforeReject = main.started.length
  await assert.rejects(
    () => ask.execute({ model: 'kimi-k3.1-pro', prompt: 'hi' }, execAt('s1')),
    /混合名单里没有名为/,
  )
  assert.equal(main.started.length, beforeReject, 'an unknown model must not start a child')
  await assert.rejects(() => ask.execute({ model: 'deepseek-v4-pro', prompt: '   ' }, execAt('s1')), /prompt 不能为空/)
  await assert.rejects(
    () => ask.execute({ model: 'deepseek-v4-pro', prompt: 'hi' }, execAt('s1', { origin: 'subagent' })),
    error => error.message === host.MESSAGES.subagentOnly,
  )
})

await checkAsync('integration: crew_spawn uses the seat route and reports the child in Chinese', async () => {
  const spawn = toolOf(main, 'crew_spawn')
  const startedBefore = main.started.length
  const text = await spawn.execute({
    model: 'deepseek-v4-pro',
    prompt: 'do the work',
    description: 'Work item',
    name: 'worker',
  }, execAt('s1'))
  assert.equal(main.started.length, startedBefore + 1)
  const request = main.started[startedBefore]
  assert.equal(request.provider, 'spawn')
  assert.equal(request.delivery, 'parent')
  assert.equal(request.name, 'worker')
  assert.equal(request.label, 'Work item')
  assert.deepEqual(request.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  })
  assert.ok(text.includes('已启动子代理 worker'), text)
  assert.ok(text.includes('子代理会话：child-1'), text)
  assert.ok(text.includes('运行在 deepseek-v4-pro（deepseek-account/deepseek-v4-pro @ max）'), text)
})

await checkAsync('integration: the prompt section names the same chief for mixed and real selections', async () => {
  const hostMix = host.mixOf(mainConfig, 's1')
  const roster = host.rosterText(hostMix)

  const mixedText = promptTextFor(main, 's1', { selection: { provider: 'model-crew', model: 'mixed' } })
  assert.ok(mixedText.includes('Model Crew'), 'prompt must identify the crew section')
  assert.ok(mixedText.includes('用户在模型下拉的「混合模型」分组里勾选了'), 'mixed prompt must point at the 混合模型 menu group')
  assert.ok(!mixedText.includes('自定义'), 'the old 自定义 menu path must be gone from the mixed prompt')
  assert.ok(mixedText.includes('主回答模型（orchestrator）是 deepseek-v4-pro'), 'mixed prompt must name the chief the panel badges')
  assert.ok(mixedText.includes('也就是你自己'), 'mixed prompt must tell the chief it runs this turn')
  assert.ok(mixedText.includes('Gemini → Grok → DeepSeek Pro → DeepSeek Flash'), 'priority hint stays in the prompt')
  assert.ok(mixedText.includes(roster), 'prompt embeds the shared roster block')
  assert.ok(mixedText.includes('crew_ask') && mixedText.includes('crew_spawn'))
  assert.ok(mixedText.includes('名单外的模型不可用'))

  const realText = promptTextFor(main, 's1', { selection: { provider: 'deepseek-account', model: 'deepseek-flash' } })
  assert.ok(realText.includes('不是混合模型路由'), 'non-mixed prompt must explain who runs the turn')
  assert.ok(realText.includes('当前会话主模型是 deepseek-account/deepseek-flash'), 'non-mixed prompt names the current main model')
  assert.ok(realText.includes('名单里的主回答模型是 deepseek-v4-pro'), 'non-mixed prompt still names the crew chief')
  assert.ok(realText.includes(roster))
  assert.ok(!realText.includes('自定义'), 'the old 自定义 label must be gone from the non-mixed prompt')

  const noSelectionText = promptTextFor(main, 's1')
  assert.ok(noSelectionText.includes('主回答模型（orchestrator）是 deepseek-v4-pro'))
  assert.ok(noSelectionText.includes('当会话走「混合模型」路由时由它执行主请求'))

  // Children and conversations without a mix get no crew prompt at all.
  assert.equal(promptTextFor(main, 's1', { origin: 'subagent' }), '')
  assert.equal(promptTextFor(main, 's2'), '')
  assert.equal(promptSectionOf(main).text({ agent: undefined, scope: {} }), '')
  assert.equal(promptSectionOf(main).text({ scope: {} }), '')

  // The prompt section is only shown when the agent may call crew_ask.
  const restricted = makeHostCtx({ toolsGet: () => undefined })
  host.apply(restricted.ctx, { sessions: writtenSessions })
  const restrictedSection = promptSectionOf(restricted)
  assert.equal(restrictedSection.text({ agent: execAt('s1').agent, scope: {} }), '')
})

await checkAsync('integration: fixable errors point at the new 模型下拉 → 混合模型 menu hint', async () => {
  // A seat effort the model does not advertise is rejected before any child starts, and
  // the message must point at the renamed menu path (no stale 自定义 suffix).
  const state = makeHostCtx()
  host.apply(state.ctx, { sessions: [S('s1', [M('deepseek-account', 'deepseek-flash', 'max')])] })
  const ask = toolOf(state, 'crew_ask')
  await assert.rejects(
    () => ask.execute({ model: 'deepseek-flash', prompt: 'hi' }, execAt('s1')),
    error => {
      assert.ok(error.message.includes('不在它支持的档位里'), error.message)
      assert.ok(error.message.includes('模型下拉 → 混合模型'), error.message)
      assert.ok(error.message.includes(host.MENU_HINT), error.message)
      assert.ok(!error.message.includes('自定义'), error.message)
      return true
    },
  )
  assert.equal(state.started.length, 0, 'an invalid seat effort must not start a child')

  // A missing model is still reported in Chinese with the available roster.
  const known = makeHostCtx()
  host.apply(known.ctx, mainConfig)
  await assert.rejects(
    () => toolOf(known, 'crew_ask').execute({ model: 'not-a-model', prompt: 'hi' }, execAt('s1')),
    error => {
      assert.ok(error.message.includes('混合名单里没有名为'), error.message)
      assert.ok(error.message.includes('deepseek-v4-pro'), error.message)
      return true
    },
  )
  assert.equal(known.started.length, 0)
})

// ---------------------------------------------------------------------------
// 3. Cancel pro -> flash becomes chief; cancel the last model -> empty roster
// ---------------------------------------------------------------------------

await checkAsync('integration: unticking pro makes flash the chief, and removing the last model empties the roster', async () => {
  const list = toolOf(main, 'crew_list')
  const ask = toolOf(main, 'crew_ask')

  // Untick pro through the same writer the panel uses.
  await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-v4-pro'), false)
  const afterCancel = mainWriter.getState().sessions
  assert.deepEqual(afterCancel, [S('s1', [M('deepseek-account', 'deepseek-flash', 'high')])])
  assert.equal(mainForm.calls.length, 5)
  // The live config now carries the new sessions (the Host reloads the value).
  mainConfig.sessions = afterCancel
  assert.deepEqual(host.Config({ sessions: afterCancel }).sessions.get(), afterCancel)
  assert.deepEqual(host.mixOf(mainConfig, 's1').map(target => target.model), ['deepseek-flash'])

  const listText = await list.execute({}, execAt('s1'))
  assert.ok(listText.includes('混合名单（1 个模型'), listText)
  assert.ok(listText.includes('主回答模型：deepseek-flash'), 'flash becomes chief after pro is unticked')
  assert.ok(!listText.includes('主回答模型：deepseek-v4-pro'), 'the old chief must be gone')
  assert.ok(!listText.includes('deepseek-v4-pro'), 'the cancelled seat must not be listed')

  // crew_ask now routes to flash and refuses pro.
  const startedBefore = main.started.length
  const flashAnswer = await ask.execute({ model: 'deepseek-flash', prompt: 'again' }, execAt('s1'))
  const flashRequest = main.started[startedBefore]
  assert.deepEqual(flashRequest.agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  assert.ok(flashAnswer.includes('ran on deepseek-account/deepseek-flash@high'), flashAnswer)
  await assert.rejects(() => ask.execute({ model: 'deepseek-v4-pro', prompt: 'x' }, execAt('s1')), /混合名单里没有名为/)

  // The prompt names flash as chief for the mixed route.
  const promptText = promptTextFor(main, 's1', { selection: { provider: 'model-crew', model: 'mixed' } })
  assert.ok(promptText.includes('主回答模型（orchestrator）是 deepseek-flash'), promptText)
  assert.ok(!promptText.includes('主回答模型（orchestrator）是 deepseek-v4-pro'))

  // Untick the last remaining model: the writer drops the conversation entry.
  await writeModel(mainWriter, 's1', M('deepseek-account', 'deepseek-flash'), false)
  const emptySessions = mainWriter.getState().sessions
  assert.deepEqual(emptySessions, [])
  assert.equal(mainForm.calls.length, 6)
  mainConfig.sessions = emptySessions

  assert.deepEqual(host.mixOf(mainConfig, 's1'), [])
  assert.deepEqual(internals.mixOfEntries(emptySessions, 's1'), [])
  assert.deepEqual(host.Config({ sessions: emptySessions }).sessions.get(), [])
  assert.equal(await list.execute({}, execAt('s1')), host.MESSAGES.emptyMix, 'empty roster must answer with the exported empty-mix message')
  await assert.rejects(
    () => ask.execute({ model: 'deepseek-flash', prompt: 'x' }, execAt('s1')),
    error => {
      assert.equal(error.message, host.MESSAGES.emptyMix)
      return true
    },
  )
  // The prompt section disappears for an empty mix.
  assert.equal(promptTextFor(main, 's1', { selection: { provider: 'model-crew', model: 'mixed' } }), '')
})

// ---------------------------------------------------------------------------
// 4. Multi-session isolation
// ---------------------------------------------------------------------------

await checkAsync('integration: each conversation keeps its own mix, chief and routing', async () => {
  const wf = makeWriterForm([])
  const writer = internals.createMixWriter({ form: wf.form })
  const write = async (sessionId, provider, model, effort = '') => {
    assert.equal(writer.dispatch(sessions => internals.withModel(sessions, sessionId, { provider, model, effort }, true)), true)
    await writer.whenIdle()
  }
  await write('s1', 'deepseek-account', 'deepseek-flash')
  await write('s2', 'google', 'gemini-4-neon')
  await write('s2', 'cephalon', 'kimi-k3.1-pro')
  await write('s1', 'deepseek-account', 'deepseek-v4-pro', 'max')
  const sessions = wf.snapshot().value.sessions
  assert.deepEqual(sessions, [
    S('s1', [M('deepseek-account', 'deepseek-flash'), M('deepseek-account', 'deepseek-v4-pro', 'max')]),
    S('s2', [M('google', 'gemini-4-neon'), M('cephalon', 'kimi-k3.1-pro')]),
  ])

  const parsed = host.Config({ sessions })
  assert.equal(parsed.sessions.get().length, 2)
  const state = makeHostCtx()
  host.apply(state.ctx, { sessions })
  const list = toolOf(state, 'crew_list')
  const ask = toolOf(state, 'crew_ask')

  const s1Text = await list.execute({}, execAt('s1'))
  const s2Text = await list.execute({}, execAt('s2'))
  assert.ok(s1Text.includes('混合名单（2 个模型') && s1Text.includes('主回答模型：deepseek-v4-pro'), s1Text)
  assert.ok(s2Text.includes('混合名单（2 个模型') && s2Text.includes('主回答模型：gemini-4-neon'), s2Text)
  assert.ok(!s1Text.includes('kimi-k3.1-pro') && !s1Text.includes('gemini-4-neon'), 's1 must not list s2 models')
  assert.ok(!s2Text.includes('deepseek-v4-pro') && !s2Text.includes('deepseek-flash'), 's2 must not list s1 models')

  // Roster text per session.
  const rosterS1 = host.rosterText(host.mixOf({ sessions }, 's1'))
  const rosterS2 = host.rosterText(host.mixOf({ sessions }, 's2'))
  assert.ok(s1Text.includes(rosterS1) && s2Text.includes(rosterS2))
  assert.notEqual(rosterS1, rosterS2)

  // Routing follows the calling conversation, not the other one.
  const startedBefore = state.started.length
  const s2Answer = await ask.execute({ model: 'gemini-4-neon', prompt: 'hi' }, execAt('s2'))
  assert.equal(state.started.length, startedBefore + 1)
  assert.deepEqual(state.started[startedBefore].agentOptions, { provider: 'google', model: 'gemini-4-neon' })
  assert.ok(s2Answer.includes('ran on google/gemini-4-neon'), s2Answer)

  const s1Answer = await ask.execute({ model: 'deepseek-v4-pro', prompt: 'hi' }, execAt('s1'))
  assert.deepEqual(state.started[startedBefore + 1].agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'max',
  })
  assert.ok(s1Answer.includes('ran on deepseek-account/deepseek-v4-pro@max'), s1Answer)

  // Cross-session models are rejected on both sides.
  await assert.rejects(() => ask.execute({ model: 'gemini-4-neon', prompt: 'hi' }, execAt('s1')), /混合名单里没有名为/)
  await assert.rejects(() => ask.execute({ model: 'deepseek-v4-pro', prompt: 'hi' }, execAt('s2')), /混合名单里没有名为/)

  // A third conversation has no mix at all.
  assert.equal(await list.execute({}, execAt('s3')), host.MESSAGES.emptyMix)

  // Prompt section follows the calling session too.
  const s1Prompt = promptTextFor(state, 's1', { selection: { provider: 'model-crew', model: 'mixed' } })
  const s2Prompt = promptTextFor(state, 's2', { selection: { provider: 'model-crew', model: 'mixed' } })
  assert.ok(s1Prompt.includes('主回答模型（orchestrator）是 deepseek-v4-pro'), s1Prompt)
  assert.ok(s2Prompt.includes('主回答模型（orchestrator）是 gemini-4-neon'), s2Prompt)
  assert.ok(!s1Prompt.includes('主回答模型（orchestrator）是 gemini-4-neon'))
  assert.ok(!s2Prompt.includes('主回答模型（orchestrator）是 deepseek-v4-pro'))

  // Client and host read the same per-session data back.
  for (const sessionId of ['s1', 's2', 's3']) {
    assert.deepEqual(
      internals.mixOfEntries(sessions, sessionId),
      host.mixOf({ sessions }, sessionId).map(({ provider, model, effort }) => ({ provider, model, effort })),
      `client/host mix disagreement for ${sessionId}`,
    )
  }
  assert.deepEqual(internals.mixOfEntries(sessions, 's3'), [])
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`integration checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
