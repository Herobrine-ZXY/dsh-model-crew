// Static checks for the `dsh-codex-effort-slider` inline-mount API that the
// mixed-model menu reuses to render the real slider below each ticked model.
//
// The codex plugin is installed outside this package, so both installed copies
// are inspected as plain text: no Host, no React renderer, no module imports.
//
// Run: node test/codex-api.test.mjs
//
// Copies checked:
//   - local-packages: the source copy that the profile's package.json points at
//     with file: (a profile reinstall replaces the profile copy from here);
//   - profile: the copy the running DSH profile actually loads (client HMR).
// When the codex plugin is not installed at all (both copies missing) the test
// prints `skip` and exits 0 instead of failing for an unrelated environment.
// If exactly one copy exists, that is a real persistence break (for example a
// reinstall replaced the profile copy from an unpatched local-packages copy),
// so it fails loudly instead of skipping.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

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

/** Small assertion helpers: `assert.match` would dump the whole 150 KB bundle on failure. */
function expect(condition, message) {
  if (!condition) throw new Error(message)
}

function expectMatch(source, pattern, message) {
  if (!pattern.test(source)) throw new Error(message)
}

function expectNoMatch(source, pattern, message) {
  if (pattern.test(source)) throw new Error(message)
}

// Paths are derived from the user's home directory (the same place DSH uses
// for its home) so the test works from any working directory.
const home = process.env.USERPROFILE || homedir()
const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
const localClient = path.join(dshHome, 'local-packages', 'dsh-codex-effort-slider', 'lib', 'client.js')
const profileDir = process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', 'desktop')
const profileClient = path.join(profileDir, 'node_modules', 'dsh-codex-effort-slider', 'lib', 'client.js')

const missing = [localClient, profileClient].filter(file => !existsSync(file))
if (missing.length === 2) {
  console.log(`skip: codex effort slider client not installed: ${missing.join(', ')}`)
  console.log('codex api checks: 0  failures: 0  (skipped)')
  process.exit(0)
}
if (missing.length === 1) {
  console.log(`FAIL codex slider patch persistence: only one copy exists; missing ${missing[0]}`)
  console.log('codex api checks: 1  failures: 1')
  process.exit(1)
}

const localBytes = readFileSync(localClient)
const profileBytes = readFileSync(profileClient)
const localSource = localBytes.toString('utf8')
const profileSource = profileBytes.toString('utf8')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Comments may mention behaviour the code does not have; inspect code only. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

check('both installed codex client copies exist', () => {
  expect(existsSync(localClient), `missing ${localClient}`)
  expect(existsSync(profileClient), `missing ${profileClient}`)
})

check('local-packages and profile copies are byte-identical', () => {
  const localHash = sha256(localBytes)
  const profileHash = sha256(profileBytes)
  expect(localHash === profileHash, `sha256 differs: local-packages ${localHash} vs profile ${profileHash}`)
  expect(localBytes.equals(profileBytes), 'byte content differs')
})

const copies = [
  ['local-packages', localSource],
  ['profile', profileSource],
]

for (const [where, source] of copies) {
  check(`[${where}] publishes window.__dshCodexEffortSlider with version/mount/CodexEffortSlider`, () => {
    expectMatch(source, /window\.__dshCodexEffortSlider\s*=\s*\{/, 'window.__dshCodexEffortSlider assignment missing')
    expectMatch(source, /window\.__dshCodexEffortSlider\s*=\s*\{[^}]*\bversion:\s*SLIDER_VERSION\b/, 'API object lost `version`')
    expectMatch(source, /window\.__dshCodexEffortSlider\s*=\s*\{[^}]*\bmount:\s*mountInlineEffort\b/, 'API object lost `.mount`')
    expectMatch(source, /window\.__dshCodexEffortSlider\s*=\s*\{[^}]*\bCodexEffortSlider:\s*CodexEffortSlider\b/, 'API object lost `CodexEffortSlider`')
    // The documented caller entry point is `api.mount(container, options)`.
    expectMatch(source, /api\.mount\s*\(/, 'documented caller entry point `api.mount(...)` missing')
  })

  check(`[${where}] defines mountInlineEffort(container, options)`, () => {
    expectMatch(source, /function mountInlineEffort\(container, options\) \{/, 'mountInlineEffort(container, options) definition missing')
    expectMatch(source, /window\.__dshCodexEffortSlider\s*=\s*\{[^}]*\bmount:\s*mountInlineEffort\b/, 'mountInlineEffort is not exposed as `.mount`')
  })

  check(`[${where}] forwards options.label through __inline into CodexEffortSlider`, () => {
    expectMatch(
      source,
      /__inline:\s*\{\s*container:\s*container,\s*label:\s*opts\.label,?\s*\}/,
      'mount does not pass `{ container, label: opts.label }` as __inline',
    )
    expectMatch(
      source,
      /var inlineSpec = props\.__inline !== undefined && props\.__inline !== null \? props\.__inline : null;/,
      'CodexEffortSlider no longer reads props.__inline',
    )
    expectMatch(source, /typeof inlineSpec\.label === "string"/, 'inline label is not read from __inline.label')
    expectMatch(source, /var inlineLabel = "推理等级";/, 'inline label fallback `推理等级` missing')
    expectMatch(source, /"aria-label": inlineLabel,/, 'inline aria-label does not use inlineLabel')
  })

  check(`[${where}] inline title uses the label and hides model-switch/wheel hints`, () => {
    expectMatch(
      source,
      /var trackTitle = inlineLabel \+ \(shownLevel !== null \? "：" \+ shownLevel\.name : ""\);/,
      'trackTitle no longer starts from inlineLabel + current level name',
    )
    const start = source.indexOf('var trackTitle = inlineLabel')
    const end = source.indexOf('trackTitle += " · v"', start)
    expect(start >= 0 && end > start, 'trackTitle block not found')
    const block = source.slice(start, end)
    const branches = /if \(inlineSpec !== null\) \{([\s\S]*?)\} else \{([\s\S]*?)\}/.exec(block)
    expect(branches !== null, 'inline/main title branches not found')
    const inlineCode = stripComments(branches[1])
    const mainCode = stripComments(branches[2])
    expectNoMatch(inlineCode, /↑\/↓/, 'inline title still mentions ↑/↓ model switching')
    expectNoMatch(inlineCode, /滚轮/, 'inline title still mentions wheel adjustment')
    expectMatch(inlineCode, /←\/→ 调档位/, 'inline title lost the ←/→ hint')
    expectMatch(mainCode, /↑\/↓ 切 Flash\/Pro/, 'main title lost the ↑/↓ model-switch hint')
    expectMatch(mainCode, /滚轮调档位/, 'main title lost the wheel hint')
    expectMatch(source, /if \(reducedMotion\) trackTitle \+= "；系统「减少动态效果」已开启：粒子已放缓";/, 'reduced-motion hint missing from title')
    expectMatch(source, /trackTitle \+= " · v" \+ SLIDER_VERSION;/, 'version suffix missing from title')
  })

  check(`[${where}] mount still root.render()s and dispose.update only notifies the store`, () => {
    expectMatch(source, /var dispose = function \(\) \{/, 'dispose function missing')
    expectMatch(source, /dispose\.update = function \(next\) \{/, 'dispose.update missing')
    expectMatch(source, /return dispose;/, 'mountInlineEffort no longer returns dispose')
    expectMatch(
      source,
      /record\.root\.render\(React\.createElement\(CodexEffortSlider, \{/,
      'mount no longer calls root.render(...)',
    )
    const update = /dispose\.update = function \(next\) \{([\s\S]*?)\n      \};/.exec(source)
    expect(update !== null, 'dispose.update body not found')
    expectMatch(update[1], /current\.cell\.state = next === undefined \? null : next;/, 'dispose.update no longer updates cell.state')
    expectNoMatch(update[1], /\.render\(/, 'dispose.update must not call root.render')
  })

  check(`[${where}] inline-mode bridge/wheel guards and hook deps are intact`, () => {
    expectMatch(source, /if \(inlineSpec\.container\) setHost\(\{ container: inlineSpec\.container \}\);/, 'inline mode no longer hands its container to setHost')
    expectMatch(source, /if \(inlineSpec !== null\) return false;/, 'inline mode no longer bypasses wheel handling')
    expectMatch(source, /\}, \[ctx, sessionId, inlineSpec\]\);/, 'bridge effect deps lost inlineSpec')
  })

  check(`[${where}] main-mode wiring survives`, () => {
    expectMatch(source, /window\.__ModuleLoader__\.load\(\{/, '__ModuleLoader__.load missing')
    expectMatch(source, /id: "dsh-codex-effort-slider"/, 'plugin id missing')
    expectMatch(source, /var SLOT_NAME = "conversation\.input\.right";/, 'conversation.input.right slot missing')
    expectMatch(source, /exports\.apply = apply;/, 'exports.apply missing')
    expectMatch(source, /exports\.inject = inject;/, 'exports.inject missing')
  })
}

console.log(`codex api checks: ${checks}  failures: ${failures.length}`)
for (const failure of failures) console.log(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
