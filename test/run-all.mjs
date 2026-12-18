// Run every offline test file of Model Crew in sequence and aggregate the result.
//
//   test/
//     host.test.mjs          host half (index.js): tools, priority, adapter, prompt, messages
//     client.test.mjs        browser half (client.js): registration, pure helpers, writer/caches, UI rows
//     integration.test.mjs   client writer -> sessions -> host Config/tools/prompt seam
//     codex-api.test.mjs     installed dsh-codex-effort-slider inline-mount API (skips if absent)
//
// Usage:
//   node test/run-all.mjs                       (real Node on PATH, from the plugin root or anywhere)
//   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE test/run-all.mjs
//   (machines without a standalone `node`, e.g. the Electron-as-node DSH install)
//
// The runner anchors discovery to its own directory, so it can be started from any
// working directory (e.g. `node D:\...\dsh-model-crew\test\run-all.mjs`).
//
// Each child is started with `process.execPath` and `ELECTRON_RUN_AS_NODE=1` in its
// environment (harmless for real Node; required when the executable is the Electron
// GUI binary). If `process.execPath` cannot run a script, the runner falls back to
// `DSH_NODE_EXECUTABLE` and then to `node` on PATH.
//
// Exit code: 0 only when every discovered suite exits 0 and prints its summary line;
// 1 if any suite fails, a required suite is missing, or a suite prints no summary.

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const SELF = path.basename(fileURLToPath(import.meta.url))
const REQUIRED = ['client.test.mjs', 'codex-api.test.mjs', 'host.test.mjs', 'integration.test.mjs']
const PER_FILE_TIMEOUT_MS = 300000

/** Executables to try, in order; the first one that can actually run the suite wins. */
function executableCandidates() {
  const list = []
  const add = value => {
    if (typeof value === 'string' && value.trim() !== '' && !list.includes(value)) list.push(value)
  }
  add(process.execPath)
  add(process.env.DSH_NODE_EXECUTABLE)
  add('node')
  return list
}

const CANDIDATES = executableCandidates()

function discover() {
  const files = readdirSync(HERE, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs') && entry.name !== SELF)
    .map(entry => entry.name)
    .sort()
  return files
}

function runSuite(file) {
  const full = path.join(HERE, file)
  let last = null
  for (const executable of CANDIDATES) {
    const result = spawnSync(executable, [full], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: PER_FILE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    })
    last = { executable, result }
    // `status === null` means the executable never produced an exit code (missing
    // binary, spawn error, timeout). Try the next candidate; a real exit code wins.
    if (result.error === undefined && result.status !== null) break
    if (result.status !== null) break
  }
  const { executable, result } = last
  return {
    file,
    executable,
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  }
}

function indent(text) {
  const body = String(text).replace(/\r\n/g, '\n').replace(/\n+$/, '')
  if (body === '') return ''
  return body.split('\n').map(line => `    ${line}`).join('\n')
}

function parseSummary(stdout) {
  const match = /checks:\s*(\d+)\s+failures:\s*(\d+)/.exec(stdout || '')
  if (match === null) return null
  return {
    checks: Number(match[1]),
    failures: Number(match[2]),
    skipped: /\(skipped\)/.test(stdout || ''),
  }
}

const discovered = discover()
const rows = []
const problems = []

console.log('Model Crew offline test suites')
console.log(`  test dir : ${HERE}`)
console.log(`  runtime  : ${process.execPath}${process.versions.electron === undefined ? '' : ` (Electron ${process.versions.electron})`}`)
console.log(`  exec try : ${CANDIDATES.join(' -> ')}`)
console.log(`  files    : ${discovered.join(', ') || '(none)'}`)

const missingRequired = REQUIRED.filter(name => !discovered.includes(name))
for (const name of missingRequired) {
  problems.push(`required suite is missing: ${name}`)
  rows.push({ file: name, status: null, checks: null, failures: null, skipped: false, missing: true })
}
for (const extra of discovered.filter(name => !REQUIRED.includes(name))) {
  console.log(`  note     : running additional suite ${extra}`)
}

for (const file of discovered) {
  const startedAt = Date.now()
  const outcome = runSuite(file)
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  const summary = parseSummary(outcome.stdout)
  const status = outcome.status === null ? null : outcome.status
  const exitText = status === null
    ? `no exit code${outcome.error !== undefined ? ` (${outcome.error.code || outcome.error.message})` : ''}`
    : `exit ${status}`
  console.log('')
  console.log(`--- ${file}  [${outcome.executable}]`)
  if (outcome.stdout.trim() !== '') console.log(indent(outcome.stdout))
  if (outcome.stderr.trim() !== '') console.log(indent(`[stderr]\n${outcome.stderr}`))
  console.log(`--- ${file}: ${exitText}, checks ${summary === null ? 'n/a' : summary.checks}, failures ${summary === null ? 'n/a' : summary.failures}${summary !== null && summary.skipped ? ' (skipped)' : ''}, ${elapsed}s`)

  if (status === null) problems.push(`${file} produced no exit code (${outcome.executable})`)
  else if (status !== 0) problems.push(`${file} exited ${status}`)
  else if (summary === null) problems.push(`${file} exited 0 but printed no "checks: N failures: N" summary`)
  else if (summary.failures > 0) problems.push(`${file} reported ${summary.failures} failure(s) despite exit 0`)

  rows.push({
    file,
    status,
    checks: summary === null ? null : summary.checks,
    failures: summary === null ? null : summary.failures,
    skipped: summary !== null && summary.skipped,
    missing: false,
  })
}

// A row passes only with exit 0, a parsed summary and zero reported failures;
// an exit-0 suite that printed no summary (or claimed failures) is a failure.
const failed = rows.filter(row => row.missing || row.status !== 0
  || row.checks === null || row.failures === null || row.failures > 0).length
const passed = rows.length - failed
const totalChecks = rows.reduce((sum, row) => sum + (row.checks === null ? 0 : row.checks), 0)
const totalFailures = rows.reduce((sum, row) => sum + (row.failures === null ? 0 : row.failures), 0)

console.log('')
console.log('=== summary ===')
for (const row of rows) {
  const label = row.missing ? 'MISSING' : row.status === 0 ? 'PASS' : 'FAIL'
  const exit = row.missing ? 'n/a' : row.status === null ? 'null' : String(row.status)
  const details = row.missing
    ? 'not found'
    : `checks ${row.checks === null ? 'n/a' : row.checks}  failures ${row.failures === null ? 'n/a' : row.failures}${row.skipped ? '  (skipped)' : ''}`
  console.log(`  ${label.padEnd(7)} ${row.file.padEnd(24)} exit ${exit.padEnd(4)} ${details}`)
}
console.log(`  files: ${rows.length}  passed: ${passed}  failed: ${failed}  checks: ${totalChecks}  failures: ${totalFailures}`)
if (problems.length > 0) {
  console.log('  problems:')
  for (const problem of problems) console.log(`    - ${problem}`)
}
const ok = failed === 0 && problems.length === 0
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL')
process.exit(ok ? 0 : 1)
