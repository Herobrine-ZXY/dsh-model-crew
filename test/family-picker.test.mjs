// Compatibility checks for the optional `dsh-model-family-picker` plugin.
//
// That plugin replaces `conversation.input.model` with a family-grouped picker.
// Slot declarations are exclusive, so a replacement cannot render the shipped
// `conversation.input.model.options` slot. The family picker therefore declares
// its own `dsh-model-family-picker.options` / `.pane` child slots, and
// dsh-model-crew registers its roster panel into both options slots. These
// static checks guard that contract; when the family picker is not installed
// the suite prints `skip` and exits 0 (it is an optional extra suite).
//
// Run: node test/family-picker.test.mjs

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

function expectMatch(source, pattern, message) {
  if (!pattern.test(source)) throw new Error(message)
}

function expectNoMatch(source, pattern, message) {
  if (pattern.test(source)) throw new Error(message)
}

const home = process.env.USERPROFILE || homedir()
const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
const profileDir = process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', 'desktop')
const pickerClient = path.join(profileDir, 'node_modules', 'dsh-model-family-picker', 'lib', 'client.js')
const crewClient = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

if (!existsSync(pickerClient)) {
  console.log(`skip: dsh-model-family-picker not installed: ${pickerClient}`)
  console.log('family-picker checks: 0  failures: 0  (skipped)')
  process.exit(0)
}
if (!existsSync(crewClient)) {
  console.log(`FAIL dsh-model-crew client.js not found: ${crewClient}`)
  console.log('family-picker checks: 1  failures: 1')
  process.exit(1)
}

const picker = readFileSync(pickerClient, 'utf8')
const crew = readFileSync(crewClient, 'utf8')

check('family picker declares and renders its own options / pane child slots', () => {
  expectMatch(picker, /'dsh-model-family-picker\.options'\s*:\s*\{\s*kind:\s*`list`/, 'missing dsh-model-family-picker.options child declaration')
  expectMatch(picker, /'dsh-model-family-picker\.pane'\s*:\s*\{\s*kind:\s*`keyed`/, 'missing dsh-model-family-picker.pane child declaration')
  expectMatch(picker, /renderSlot\(`dsh-model-family-picker\.options`,/, 'root menu does not render dsh-model-family-picker.options')
  expectMatch(picker, /renderSlot\(`dsh-model-family-picker\.pane`,/, 'detail pane does not render dsh-model-family-picker.pane')
  // The shipped child slots are declared exclusively by the bundled model seat;
  // re-declaring them makes the family picker throw at load time.
  expectNoMatch(picker, /children:\s*\{[^}]*'conversation\.input\.model\.options'/, 'must not re-declare conversation.input.model.options')
})

check('family picker places the mixed route in its own bottom family and shows a clean 混合模型 label', () => {
  expectMatch(picker, /const MODEL_CREW_PROVIDER = `model-crew`/, 'missing model-crew provider constant')
  expectMatch(picker, /choice\?\.selection\?\.provider === MODEL_CREW_PROVIDER\) return `混合模型`/, 'mixed route is not assigned its own 混合模型 family')
  expectMatch(picker, /\[`DeepSeek`,`Claude`,`GPT`,`Gemini`,`MiniMax`,`GLM`,`Kimi`,`Qwen`,`其他`,`混合模型`\]/, '混合模型 family is not ordered last')
  expectMatch(picker, /if \(id === MODEL_CREW_PROVIDER\) return ``/, 'mixed route still gets a provider suffix')
  expectMatch(picker, /if \(choice\.selection\.provider === MODEL_CREW_PROVIDER\) return officialModelName\(choice\.selection\?\.model, choice\.model\?\.name\)/, 'trigger label is not reduced to 混合模型')
})

check('family picker keyboard focus walks plugin rows (switch/menuitem) and activates them with Tab', () => {
  expectMatch(picker, /button\[role="switch"\]:not\(\[disabled\]\)/, 'moveFocus does not include plugin switch rows')
  expectMatch(picker, /\[`menuitem`, `menuitemradio`, `switch`\]\.includes\(focused\.getAttribute\(`role`\)\)/, 'Tab activation does not include plugin switch rows')
  expectMatch(picker, /renderSlot: props\.renderSlot/, 'Seat does not forward renderSlot to the picker')
})

check('family picker publishes the ordering API consumed by the mixed-model panel', () => {
  expectMatch(picker, /const FAMILY_ORDER = \[`DeepSeek`,`Claude`,`GPT`,`Gemini`,`MiniMax`,`GLM`,`Kimi`,`Qwen`,`其他`,`混合模型`\]/, 'FAMILY_ORDER must stay a single source of truth')
  expectMatch(picker, /function familiesOf\(choices\)/, 'missing familiesOf helper')
  expectMatch(picker, /function orderGroups\(rawGroups\)/, 'missing orderGroups API')
  expectMatch(picker, /const groups = visibleGroups\(rawGroups, hiddenSet\)[\s\S]{0,400}collapseChoices\(modelChoices\(groups\), routing\)/, 'orderGroups must order the visible collapsed model choices')
  expectMatch(picker, /const api = \{ version: 1, orderGroups \}/, 'API object shape changed')
  expectMatch(picker, /window\.__dshModelFamilyPicker = api/, 'API is not published on window')
  expectMatch(picker, /delete window\.__dshModelFamilyPicker/, 'API is not removed when the plugin is disposed')
})

check('family picker collapses provider duplicates into model-variant rows when adaptive routing is on', () => {
  expectMatch(picker, /function routingConfigOf\(snapshot\)/, 'missing routing config reader')
  expectMatch(picker, /function collapseChoices\(choices, routing\)/, 'missing variant collapse helper')
  expectMatch(picker, /function variantKeyOfName\(name\)/, 'missing variant key helper')
  expectMatch(picker, /dsh-model-crew-routing-changed/, 'picker does not listen for routing settings changes')
  expectMatch(picker, /globalThis\.__dshModelCrewRoutingConfig|props\.routingConfig/, 'routing config is not read from the crew plugin bridge')
  expectMatch(picker, /choice\.routed === true\) return choice\.display/, 'trigger label is not reduced to the model variant name')
  expectMatch(picker, /function choiceCarries\(choice, selection, routing\)/, 'routed rows do not match the current selection by variant')
  expectMatch(picker, /function choiceForSelection\(choices, selection, routing\)/, 'routed rows do not resolve the current selection')
  expectMatch(picker, /function visibleGroups\(rawGroups, hiddenSet\)/, 'orderGroups does not respect hidden models')
})

check('mixed-model panel follows the family-picker API and shows balances on the synced rows', () => {
  expectMatch(crew, /function familyViewOf\(groups\)/, 'missing familyViewOf helper')
  expectMatch(crew, /window\.__dshModelFamilyPicker/, 'panel does not read the family-picker API')
  expectMatch(crew, /function filterFamilies\(families, query\)/, 'missing filterFamilies helper')
  expectMatch(crew, /familyView !== null \? filterFamilies\(familyView, activeQuery\) : null/, 'panel does not filter the family view')
  expectMatch(crew, /filteredFamilies !== null[\s\S]{0,800}mcGroupBlock/, 'panel does not render the family view')
  expectMatch(crew, /className: 'mcRowBalance'/, 'family view rows do not show the provider balance')
})

check('dsh-model-crew registers the same panel in the shipped and family-picker options slots', () => {
  expectMatch(crew, /registerPanel\('conversation\.input\.model\.options'\)/, 'missing shipped options slot registration')
  expectMatch(crew, /registerPanel\('dsh-model-family-picker\.options'\)/, 'missing family-picker options slot registration')
  expectMatch(crew, /ctx\.slots\.register\(\{\s*name,\s*id: 'model-crew',/, 'panel registration must keep id model-crew')
  expectMatch(crew, /order: 100,/, 'panel registration must keep order 100')
})

check('selecting the mixed route keeps the menu open and returns to the roster panel', () => {
  expectMatch(picker, /const isCrewSelection = \(selection\) =>/, 'missing mixed-selection detector')
  expectMatch(picker, /if \(isCrewSelection\(selection\)\) \{ showCrewPanel\(\); return \}/, 'selecting the mixed route must return to the roster panel instead of closing')
  expectMatch(picker, /const showCrewPanel = React\.useCallback\(\(\) => \{[\s\S]*?setPane\(`root`\)/, 'showCrewPanel must return to the root menu')
})

check('family picker integration has no debug logging and keeps the model-crew special case local', () => {
  expectNoMatch(picker, /dsh-model-family-picker\] debug/, 'debug logging left behind')
  expectNoMatch(picker, /conversation\.input\.model\.pane`\s*,/, 'detail pane still renders the shipped pane slot')
})

if (failures.length > 0) {
  console.log(`family-picker checks: ${checks}  failures: ${failures.length}`)
  for (const failure of failures) console.log(`  FAIL ${failure}`)
  process.exit(1)
}
console.log(`family-picker checks: ${checks}  failures: 0`)
