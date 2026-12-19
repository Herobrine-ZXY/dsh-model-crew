// Runtime checks for the optional `dsh-model-family-picker` browser bundle's
// variant collapse / naming helpers. Skips cleanly when the picker is not
// installed in the active profile.
//
// Run: node test/family-picker-runtime.test.mjs

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { officialModelName as hostOfficialName, variantKeyOfName as hostVariantKey } from '../routing.js'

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

const home = process.env.USERPROFILE || homedir()
const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
const profileDir = process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', 'desktop')
const pickerClient = path.join(profileDir, 'node_modules', 'dsh-model-family-picker', 'lib', 'client.js')

if (!existsSync(pickerClient)) {
  console.log(`skip: dsh-model-family-picker not installed: ${pickerClient}`)
  console.log('family-picker runtime checks: 0  failures: 0  (skipped)')
  process.exit(0)
}

let registration
globalThis.window = globalThis.window ?? {}
globalThis.window.__ModuleLoader__ = {
  load(entry) {
    registration = entry
  },
}
const fakeReact = {
  Component: class FakeComponent {
    constructor(props) { this.props = props; this.state = {} }
    setState() {}
  },
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'Fragment',
  useCallback: fn => fn,
  useId: () => 'r0',
  useLayoutEffect: () => {},
  useMemo: fn => fn(),
  useRef: value => ({ current: value }),
  useState: value => [value, () => {}],
  useEffect: () => {},
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}
const fakeReactDOM = { createPortal: node => node }
await import(pathToFileURL(pickerClient).href)
const picker = registration.factory(specifier => {
  if (specifier === 'react') return fakeReact
  if (specifier === 'react-dom') return fakeReactDOM
  throw new Error(`unexpected require(${JSON.stringify(specifier)})`)
})
const internals = picker.internals
assert.ok(internals !== undefined, 'family picker must expose internals for offline tests')

const GROUP_ACCOUNT = {
  id: 'deepseek-account',
  name: 'DeepSeek Account',
  models: [
    { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash (1214)', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  ],
}
const GROUP_WORKBUDDY = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  models: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash ×4.34' },
    { id: 'glm-5.4', name: 'GLM-5.4' },
  ],
}
const GROUPS = [GROUP_ACCOUNT, GROUP_WORKBUDDY]
const GROUPS_WITH_MIXED = [...GROUPS, { id: 'model-crew', name: '混合模型', models: [{ id: 'mixed', name: '混合模型' }] }]
const ROUTING = {
  enabled: true,
  routes: new Map([['deepseek-v4-1-flash', ['workbuddy', 'deepseek-account']]]),
}
const DISABLED = { enabled: false, routes: new Map() }

check('family picker naming matches the host router naming', () => {
  for (const [id, name] of [
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash ×4.34'],
    ['deepseek-flash', 'DeepSeek V4.1 Flash (1214)'],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ['gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['claude-fable-5-2', 'Claude Fable 5.2'],
    ['glm-5.4', 'GLM-5.4'],
    ['kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed'],
    ['minimax-m3', 'MiniMax M3'],
    ['qwen-3.1-flash', 'Qwen 3.1 Flash'],
    ['grok-4.7', 'Grok 4.7'],
    ['llama-4-scout', 'llama-4-scout'],
  ]) {
    assert.equal(internals.officialModelName(id, name), hostOfficialName(id, name), `name mismatch for ${id}`)
    assert.equal(internals.variantKeyOfName(internals.officialModelName(id, name)), hostVariantKey(hostOfficialName(id, name)), `key mismatch for ${id}`)
  }
})

check('routing disabled: the picker keeps one row per provider with provider suffix', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), DISABLED)
  assert.equal(choices.length, 4)
  const flash = choices.filter(choice => choice.selection.provider.includes('deepseek') || choice.selection.provider === 'workbuddy')
  assert.ok(flash.length >= 2)
  const rows = choices.map(choice => internals.choiceDisplay(choice, 'DeepSeek Account'))
  assert.ok(rows.includes('DeepSeek-V4.1-Flash - WorkBuddy'), `rows: ${rows.join(', ')}`)
})

check('routing enabled: same model type collapses across providers and keeps the flash/pro variants apart', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), ROUTING)
  assert.equal(choices.length, 3, 'flash, pro, glm')
  const flash = choices.find(choice => choice.variantKey === 'deepseek-v4-1-flash')
  assert.ok(flash !== undefined)
  assert.equal(flash.display, 'DeepSeek-V4.1-Flash')
  assert.equal(flash.selection.provider, 'workbuddy', 'configured order decides the selected provider')
  assert.deepEqual(flash.providers, ['workbuddy', 'deepseek-account'])
  assert.equal(flash.routed, true)
  const pro = choices.find(choice => choice.variantKey === 'deepseek-v4-pro')
  assert.equal(pro.selection.provider, 'deepseek-account')
  assert.notEqual(flash.variantKey, pro.variantKey)
})

check('routing enabled: no configured order falls back to the default provider order', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), { enabled: true, routes: new Map() })
  const flash = choices.find(choice => choice.variantKey === 'deepseek-v4-1-flash')
  assert.equal(flash.selection.provider, 'deepseek-account', 'DeepSeek account is the default first provider')
  assert.deepEqual(flash.providers, ['deepseek-account', 'workbuddy'])
})

check('routing enabled: a routed row matches the current selection from any provider of the variant', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), ROUTING)
  const flash = choices.find(choice => choice.variantKey === 'deepseek-v4-1-flash')
  for (const selection of [
    { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    { provider: 'deepseek-account', model: 'deepseek-flash' },
  ]) {
    assert.equal(internals.choiceCarries(flash, selection, ROUTING), true, `must match ${selection.provider}/${selection.model}`)
    assert.equal(internals.choiceForSelection(choices, selection, ROUTING), flash)
  }
  assert.equal(internals.choiceCarries(flash, { provider: 'deepseek-account', model: 'deepseek-v4-pro' }, ROUTING), false)
})

check('routing enabled: trigger label is the model type only, never provider/model', () => {
  const state = {
    current: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    groups: GROUPS,
  }
  const copy = { account: 'DeepSeek Account', loading: 'Loading', fallback: 'Select', providerDefault: 'Default' }
  assert.equal(internals.modelLabel(state, copy, ROUTING), 'DeepSeek-V4.1-Flash')
  assert.equal(internals.modelLabel(state, copy, DISABLED), 'WorkBuddy/DeepSeek-V4.1-Flash')
})

check('routing enabled: orderGroups collapses and respects the hidden-model list', () => {
  const previousHidden = globalThis.localStorage
  const previousRouting = globalThis.__dshModelCrewRoutingConfig
  try {
    globalThis.__dshModelCrewRoutingConfig = { value: { routingEnabled: true, routes: [{ variant: 'deepseek-v4-1-flash', name: 'DeepSeek-V4.1-Flash', providers: ['workbuddy', 'deepseek-account'] }] } }
    globalThis.localStorage = { getItem: key => key === 'dsh-model-picker.hidden.v1' ? JSON.stringify(['deepseek-account/deepseek-flash']) : null }
    const groups = internals.orderGroups(GROUPS)
    const families = groups.map(entry => entry.family)
    assert.ok(families.includes('DeepSeek'))
    const ds = groups.find(entry => entry.family === 'DeepSeek')
    const flash = ds.choices.find(choice => choice.variantKey === 'deepseek-v4-1-flash')
    assert.ok(flash !== undefined, 'flash row exists')
    assert.equal(flash.display, 'DeepSeek-V4.1-Flash')
    assert.deepEqual(flash.providers, ['workbuddy'], 'hidden provider is not offered')
    assert.equal(flash.routed, true)
  } finally {
    globalThis.localStorage = previousHidden
    if (previousRouting === undefined) delete globalThis.__dshModelCrewRoutingConfig
    else globalThis.__dshModelCrewRoutingConfig = previousRouting
  }
})

check('routing enabled: family stays correct when the primary provider is not the model brand', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), ROUTING)
  const flash = choices.find(choice => choice.variantKey === 'deepseek-v4-1-flash')
  const owner = internals.familiesOf([flash])
  assert.deepEqual(owner.map(entry => entry.family), ['DeepSeek'])
})

check('routing enabled: the mixed pseudo route stays in its own family and is never collapsed with a real variant', () => {
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS_WITH_MIXED), ROUTING)
  const mixed = choices.find(choice => choice.selection.provider === 'model-crew')
  assert.ok(mixed !== undefined, 'the mixed route must remain a row')
  assert.equal(mixed.routed, false)
  assert.deepEqual(internals.familiesOf(choices).map(entry => entry.family), ['DeepSeek', 'GLM', '混合模型'])
})

check('without a routing config the picker keeps the provider-level list (no collapse)', () => {
  const routing = internals.routingConfigOf(undefined)
  assert.equal(routing.enabled, false)
  const choices = internals.collapseChoices(internals.modelChoices(GROUPS), routing)
  assert.equal(choices.length, 4)
  assert.equal(choices.some(choice => choice.routed === true), false)
})

check('mixed route selection is detected for the keep-menu-open flow', () => {
  assert.equal(typeof internals.isCrewSelection, 'function', 'family picker must expose the mixed-selection check')
  assert.equal(internals.isCrewSelection({ provider: 'model-crew', model: 'mixed' }), true)
  assert.equal(internals.isCrewSelection({ provider: 'deepseek-account', model: 'deepseek-flash' }), false)
  assert.equal(internals.isCrewSelection(null), false)
  assert.equal(internals.isCrewSelection(undefined), false)
})

console.log(`family-picker runtime checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
