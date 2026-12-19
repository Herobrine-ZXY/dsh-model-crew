/**
 * Adaptive provider routing for model variants (host half).
 *
 * The user picks a *model variant* (for example DeepSeek-V4.1-Flash) once, and
 * the router tries the providers that offer that variant in the order the user
 * arranged. When a provider reports a quota / balance / auth / rate-limit
 * failure before producing any output, the request falls through to the next
 * provider for the same variant.
 *
 * Everything here is derived from the live LLM catalog and the failure facts
 * the adapters report, never from a hard-coded model or provider list:
 *
 *   VariantNaming   normalizes provider-specific ids/names to one official
 *                   variant name and key (deepseek-flash + "DeepSeek V4.1
 *                   Flash (1214)" and deepseek-v4.1-flash are one variant,
 *                   while DeepSeek-V4.1-Flash and DeepSeek-V4-Pro stay apart).
 *   ModelCatalog    projects the live provider catalogs into variants; cached
 *                   with a TTL and single-flight refresh.
 *   FailoverPolicy  decides from failure codes/messages whether switching
 *                   providers is safe (quota, auth, rate limit, server, ...)
 *                   or must not happen (aborted, content refusal, bad
 *                   request, context overflow).
 *   ProviderHealth  remembers recent failures per (variant, provider) with a
 *                   cooldown so subsequent requests skip an exhausted provider
 *                   and return to it automatically once the cooldown passes.
 *   ModelRouter     plans the candidate sequence for one request and streams
 *                   it with transparent fallback before the first chunk.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** The mixed-model pseudo provider; never part of provider routing. */
const PSEUDO_PROVIDER_ID = 'model-crew'

/** Obvious non-chat model ids (embeddings, rerankers, audio, moderation). */
const NON_CHAT_MODEL_PATTERN = /embedding|rerank|moderation|whisper|tts|transcri/i

/** How long a provider catalog snapshot is reused. */
const CATALOG_TTL_MS = 30_000
/** Default cooldown after a failover-eligible provider failure. */
const DEFAULT_COOLDOWN_MS = 60_000
/** Upper bound for a provider-supplied or parsed reset time. */
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000

/** Process-local marker on options that already went through routing. */
export const ROUTED_MARK = Symbol.for('dsh-model-crew.routed')

/**
 * Async context for the stream a routed provider is currently serving.
 * A provider adapter may itself call llm.stream (for example a vision twin
 * delegating to its native provider). Such nested calls must not enter the
 * routing waterfall again, even if the adapter reconstructs its options and
 * drops the marker.
 */
const routedScope = new AsyncLocalStorage()

/** Iterate a provider stream inside the routed scope; nested calls inherit it. */
function scopeRoutedStream(iterable) {
  if (iterable === null || iterable === undefined || typeof iterable[Symbol.asyncIterator] !== 'function') return iterable
  const iterator = iterable[Symbol.asyncIterator]()
  return {
    [Symbol.asyncIterator]() { return this },
    next() { return routedScope.run(true, () => iterator.next()) },
    return(value) {
      if (typeof iterator.return !== 'function') return Promise.resolve({ done: true, value })
      return routedScope.run(true, () => iterator.return(value))
    },
    throw(error) {
      if (typeof iterator.throw !== 'function') return Promise.reject(error)
      return routedScope.run(true, () => iterator.throw(error))
    },
  }
}

const DISPLAY_BRANDS = [
  [/^deepseek(?=[-. ]|$)/i, 'DeepSeek'],
  [/^gemini(?=[-. ]|$)/i, 'Gemini'],
  [/^minimax(?=[-. ]|$)/i, 'MiniMax'],
  [/^glm(?=[-. ]|$)/i, 'GLM'],
  [/^kimi(?=[-. ]|$)/i, 'Kimi'],
  [/^qwen([0-9.]+)(?=[-. :]|$)/i, (_, n) => `Qwen${n}`],
  [/^qwen(?=[-. ]|$)/i, 'Qwen'],
  [/^qwq(?=[-. ]|$)/i, 'QwQ'],
  [/^gpt(?=[-. ]|$)/i, 'GPT'],
  [/^claude(?=[-. ]|$)/i, 'Claude'],
  [/^grok(?=[-. ]|$)/i, 'Grok'],
  [/^mistral(?=[-. ]|$)/i, 'Mistral'],
]

/** Normalize a raw display name without knowing the model family. */
export function normalizeModelDisplayName(rawName) {
  let out = String(rawName || '').trim()
  for (const [pattern, brand] of DISPLAY_BRANDS) {
    if (!pattern.test(out)) continue
    out = out.replace(pattern, brand)
    break
  }
  out = out.replace(/-([a-z])/g, (_, c) => `-${c.toUpperCase()}`)
  return out.replace(/^[a-z]/, c => c.toUpperCase())
}

function officialWord(part) {
  const text = String(part || '')
  return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1)
}

/**
 * Official display name for the model behind an id. Mirrors the family
 * picker's naming so the Settings page, the model list and the router all
 * agree on one variant name. The id is the stable source of truth; a
 * provider-specific fallback name supplies the version for versionless ids
 * such as `deepseek-flash`.
 */
export function officialModelName(id, fallbackName) {
  const rawId = String(id || '').trim()
  const raw = String(fallbackName || rawId || '').trim()
  const key = rawId.toLowerCase()
  if (key === '') return normalizeModelDisplayName(raw)
  if (key === 'mixed' || key === 'model-crew') return normalizeModelDisplayName(raw)
  // A trailing `-free` marker (Our Free Model's free lane) is an offer
  // variant of the same model: drop it before naming so DeepSeek-V4.1-Flash-FREE
  // merges with DeepSeek-V4.1-Flash instead of becoming its own model type.
  if (/-free$/.test(key)) return officialModelName(key.slice(0, -5), raw)
  let match = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const family = officialWord(match[1])
    const version = match[3] !== undefined ? `${match[2]}.${match[3]}` : match[2]
    const extra = match[4] === undefined || match[4] === '' ? '' : ' ' + match[4].split('-').filter(Boolean).map(officialWord).join(' ')
    return `Claude ${family} ${version}${extra}`
  }
  match = /^gpt-(\d+(?:\.\d+)?)(o?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const rest = match[3] || ''
    const date = /(?:^|-)(\d{4}-\d{2}-\d{2})$/.exec(rest)
    let clean = rest
    if (date !== null) clean = rest.slice(0, rest.length - date[0].length)
    const words = clean.split('-').filter(Boolean).map(part => (part === 'mini' || part === 'nano' ? part : officialWord(part)))
    let out = `GPT-${match[1]}${match[2]}`
    if (words.length > 0) out += ' ' + words.join(' ')
    if (date !== null) out += ` (${date[1]})`
    return out
  }
  match = /^o(\d+)(?:-(.*))?$/.exec(key)
  if (match !== null) return `o${match[1]}` + (match[2] ? `-${match[2]}` : '')
  match = /^deepseek-v(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
    return `DeepSeek-V${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
  }
  // Versionless ids (e.g. "deepseek-flash") take their version from the
  // provider-supplied display name when one is available.
  match = /^deepseek-(.+)$/.exec(key)
  if (match !== null) {
    const fromName = /deepseek[\s\-_]*v?(\d+(?:\.\d+)?)/i.exec(raw)
    const version = fromName !== null ? fromName[1] : ''
    const words = match[1].split('-').filter(Boolean).map(officialWord)
    return `DeepSeek${version !== '' ? `-V${version}` : ''}` + (words.length > 0 ? '-' + words.join('-') : '')
  }
  match = /^gemini-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
    return `Gemini ${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
  }
  match = /^minimax-(.+)$/.exec(key)
  if (match !== null) {
    const words = match[1].split('-').filter(Boolean).map(part => (/^m/i.test(part) ? `M${part.slice(1)}` : officialWord(part)))
    return 'MiniMax-' + words.join('-')
  }
  match = /^glm-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
    return `GLM-${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
  }
  match = /^kimi-k(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
    return `Kimi K${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
  }
  match = /^qwen-?(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const rest = (match[2] || '').split(':')[0]
    const words = rest.split('-').filter(Boolean).map(officialWord)
    return `Qwen${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
  }
  match = /^grok-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
  if (match !== null) {
    const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
    return `Grok ${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
  }
  return normalizeModelDisplayName(raw)
}

/** Canonical lookup key for one official variant name. */
export function variantKeyOfName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Variant key + official name for one provider model entry. */
export function describeVariant(id, fallbackName) {
  const name = officialModelName(id, fallbackName)
  return { key: variantKeyOfName(name), name }
}

/** Reasoning levels a resolved model advertises, malformed rows dropped. */
export function offeredEfforts(info) {
  const efforts = info !== undefined && info !== null && info.reasoning !== undefined
    && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
  return efforts.filter(effort => effort !== null && typeof effort === 'object'
    && typeof effort.id === 'string' && effort.id !== '')
}

/** Failure codes that are safe to answer by trying the next provider. */
const DEFAULT_FAILOVER_CODES = Object.freeze([
  'QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED', 'MODEL_QUOTA_EXCEEDED',
  'ACCOUNT_RESTRICTED', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID',
  'AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL_STORE',
  'RATE_LIMIT', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL', 'MODEL_NOT_FOUND', 'NO_ADAPTER',
  'MODEL_QUEUE', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED',
  'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'INVALID_RESPONSE',
  'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_408', 'HTTP_429',
])

/** Failure codes that describe the request or content itself: never fail over. */
const NEVER_FAILOVER_CODES = Object.freeze([
  'ABORTED', 'CONTENT_REFUSED', 'CONTENT_POLICY_BLOCKED', 'POLICY_BLOCKED',
  'INVALID_REQUEST', 'INVALID', 'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT',
  'IMAGE_OFFLOAD_REQUIRED', 'INVALID_TOOL_ARGUMENTS',
  'UNSUPPORTED_CONTENT', 'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
])

const DEFAULT_FAILOVER_MESSAGE_PATTERN = /quota|insufficient|balance|credits?|余额|额度|积分|欠费|rate.?limit|too many requests|unauthori[sz]ed|invalid.*(?:api.?key|token|credential)|expired|未配置|不可用|exhausted/i

/**
 * Decide whether one provider failure should fall through to the next
 * provider. Driven by the provider-neutral failure code first, with a
 * message heuristic for adapters that report an unclassified code.
 */
export class FailoverPolicy {
  constructor(options = {}) {
    this.codes = new Set([...DEFAULT_FAILOVER_CODES, ...(Array.isArray(options.codes) ? options.codes : [])])
    this.neverCodes = new Set([...NEVER_FAILOVER_CODES, ...(Array.isArray(options.neverCodes) ? options.neverCodes : [])])
    this.messagePattern = options.messagePattern instanceof RegExp ? options.messagePattern : DEFAULT_FAILOVER_MESSAGE_PATTERN
  }

  /** @param {{code?: string, message?: string, status?: number}} failure */
  shouldFailover(failure) {
    if (failure === null || failure === undefined || typeof failure !== 'object') return false
    const code = typeof failure.code === 'string' ? failure.code.trim().toUpperCase() : ''
    if (this.neverCodes.has(code)) return false
    if (this.codes.has(code)) return true
    if (/^HTTP_(?:401|402|403|408|429|5\d\d)$/.test(code)) return true
    const status = Number(failure.status)
    if (Number.isInteger(status) && (status === 401 || status === 402 || status === 403 || status === 408 || status === 429 || status >= 500)) return true
    const message = typeof failure.message === 'string' ? failure.message : ''
    if (message === '') return false
    // Non-failover codes were rejected above; any other provider-specific
    // code may still describe a quota/limit condition, so let the message
    // heuristic classify it.
    return this.messagePattern.test(message)
  }
}

/** Normalize an unknown thrown value into a failure-shaped object. */
export function normalizeFailure(error) {
  if (error !== null && typeof error === 'object') {
    const failure = error.failure !== undefined && error.failure !== null && typeof error.failure === 'object' ? error.failure : undefined
    const code = failure !== undefined && typeof failure.code === 'string'
      ? failure.code
      : (typeof error.code === 'string' ? error.code : 'UNKNOWN')
    const message = failure !== undefined && typeof failure.message === 'string'
      ? failure.message
      : (typeof error.message === 'string' ? error.message : String(error))
    const out = { code, message }
    const status = failure !== undefined ? failure.status : error.status
    if (Number.isInteger(status)) out.status = status
    const retryAfter = failure !== undefined ? failure.providerRetryAfterMs : error.providerRetryAfterMs
    if (Number.isFinite(retryAfter) && retryAfter > 0) out.providerRetryAfterMs = retryAfter
    return out
  }
  return { code: 'UNKNOWN', message: String(error) }
}

// ---------------------------------------------------------------------------
// Garbage / provider-error replies delivered as normal assistant text
// ---------------------------------------------------------------------------

const RESPONSE_JUNK_COMMIT_CHARS = 96
const RESPONSE_JUNK_MAX_CHARS = 800

/** Replies starting like a provider error report are held until they finish. */
const RESPONSE_JUNK_START = /^(?:[{[]|workbuddy-bridge\b|upstream\s+\d{3}|上游\s*\d{3}|usage exceeds frequency limit|使用量已超出频率限制|该账号在此模型上已确认不可用|该账号的用量已达上限|本次请求未发往上游|insufficient[_ ]?quota|quota[_ ]?(?:exceeded|exhausted)|rate[_ ]?limit|too many requests|请求失败|请求异常|请求[^\n]{0,10}(?:过多|频繁|超时|繁忙)|系统繁忙|服务繁忙|系统异常|服务异常|系统暂不可用|服务暂不可用|模型(?:当前)?(?:繁忙|暂不可用|不可用)|当前[^\n]{0,16}(?:繁忙|不可用|人数|限制|上限|超时|异常)|接口(?:异常|错误)|错误\s*[:：]|失败\s*[:：]|error\b|exception\b|抱歉[，,]?\s*(?:当前|模型|系统|服务|上游|接口|无法)|您[^\n]{0,8}(?:账号|额度|积分|请求)|账号[^\n]{0,8}(?:额度|积分|上限|限制)|人数过多|访问人数|请稍后(?:再)?试)/i

/** High-precision quota/limit/error phrases from provider wrappers. */
const RESPONSE_JUNK_STRONG = /usage exceeds frequency limit|使用量已超出频率限制|该账号在此模型上已确认不可用|该账号的用量已达上限|本次请求未发往上游|insufficient[_ ]?quota|quota[_ ]?(?:exceeded|exhausted)|credits?\s+(?:exhausted|insufficient)|积分(?:已)?耗尽|积分不足|余额不足|欠费|额度不足|too many requests|rate[_ ]?limit(?:ed| exceeded)?|频率限制|请求过于频繁|(?:额度|积分|次数|用量)[^\n]{0,12}(?:上限|用尽|耗尽|不足)|(?:^|\D)(?:6004|6008|14018|402|429)(?:\D|$)|upstream\s+\d{3}|上游\s*\d{3}/i

const RESPONSE_JUNK_WEAK = /请求失败|请求异常|系统繁忙|服务繁忙|模型(?:当前)?繁忙|暂不可用|服务异常|内部错误|internal server error|temporarily unavailable|overloaded|请稍后(?:再)?试|人数过多|访问人数|不可用|超时|连接失败|网络错误/i

function jsonErrorPayload(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (parsed === null || parsed === undefined || typeof parsed !== 'object') return false
  if (Array.isArray(parsed)) return parsed.some(item => item !== null && typeof item === 'object' && item.error !== undefined && item.error !== null)
  if (parsed.error !== undefined && parsed.error !== null) return true
  if (parsed.ok === false || parsed.success === false) return true
  const code = typeof parsed.code === 'number' ? String(parsed.code) : (typeof parsed.code === 'string' ? parsed.code : '')
  const hasMessage = typeof parsed.message === 'string' || typeof parsed.msg === 'string' || typeof parsed.detail === 'string'
  if (!hasMessage) return false
  return /^(?:6004|6008|14018|402|401|403|429|5\d\d)$/.test(code)
    || /^(?:insufficient_quota|quota_exceeded|rate_limit_exceeded|invalid_request_error|authentication_error|server_error)$/i.test(code)
    || RESPONSE_JUNK_STRONG.test(text)
}

function failureForGarbage(text) {
  let code = 'PROVIDER_ERROR'
  if (/usage exceeds frequency limit|使用量已超出频率限制|该账号在此模型上已确认不可用|该账号的用量已达上限|本次请求未发往上游|insufficient[_ ]?quota|quota[_ ]?(?:exceeded|exhausted)|credits?\s+(?:exhausted|insufficient)|积分(?:已)?耗尽|积分不足|余额不足|欠费|(?:额度|积分|次数|用量)[^\n]{0,12}(?:上限|用尽|耗尽|不足)|(?:^|\D)(?:6004|6008|14018|402)(?:\D|$)/i.test(text)) {
    code = 'QUOTA_EXCEEDED'
  } else if (/too many requests|rate[_ ]?limit|频率限制|请求过于频繁/i.test(text)) {
    code = 'RATE_LIMIT'
  } else if (/unauthori[sz]ed|authentication failed|invalid[_ ]?api[_ ]?key|token[^\n]{0,20}(?:expired|invalid)/i.test(text)) {
    code = 'AUTH'
  }
  const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 240)
  return {
    junk: true,
    failure: {
      code,
      message: `上游返回了错误样式的回复：${snippet}`,
    },
  }
}

/**
 * Recognize a provider error delivered as an otherwise successful assistant
 * reply (for example WorkBuddy returning its quota JSON/message as text).
 * Only replies that begin like an error report are examined, so a normal
 * answer that merely discusses quotas or HTTP codes is not mistaken for a
 * failure.
 *
 * @param {string} rawText - visible text emitted so far.
 * @param {{complete?: boolean}} [options] - whether the stream has ended.
 * @returns {{junk: true, failure: {code: string, message: string}} | null}
 */
export function detectProviderGarbage(rawText, options = {}) {
  const text = String(rawText || '').trim()
  if (text === '') return null
  const complete = options.complete === true
  if (/^[{[]/.test(text)) {
    if (complete) return jsonErrorPayload(text) ? failureForGarbage(text) : null
    // Known error envelopes are unambiguous even before the stream ends.
    if (/^\{\s*"error"\s*:/.test(text) && /"(?:message|msg|code|type)"\s*:/.test(text)) return failureForGarbage(text)
    if (/^\{\s*"code"\s*:\s*"?\s*(?:6004|6008|14018|402|401|403|429)\b/.test(text)) return failureForGarbage(text)
    return null
  }
  if (!RESPONSE_JUNK_START.test(text)) return null
  if (!complete) {
    // Fast path for the exact bridge/upstream wrappers we have seen.
    if (/^(?:workbuddy-bridge\b|upstream\s+\d{3}|上游\s*\d{3})/i.test(text) && RESPONSE_JUNK_STRONG.test(text)) return failureForGarbage(text)
    if (/^(?:usage exceeds frequency limit|使用量已超出频率限制|该账号在此模型上已确认不可用)/i.test(text)) return failureForGarbage(text)
    return null
  }
  if (RESPONSE_JUNK_STRONG.test(text) && text.length <= RESPONSE_JUNK_MAX_CHARS) return failureForGarbage(text)
  if (RESPONSE_JUNK_WEAK.test(text) && text.length <= 160) return failureForGarbage(text)
  return null
}

/**
 * Buffers the leading chunks of one attempt just long enough to see whether
 * the provider is delivering an error report as normal text. A normal reply
 * commits after a short prefix; a reply that starts like an error is held
 * until finish so the router can still fail over without showing the junk.
 */
export class ResponseGuard {
  constructor(options = {}) {
    this.commitAt = Number.isFinite(options.commitAt) ? options.commitAt : RESPONSE_JUNK_COMMIT_CHARS
    this.text = ''
    this.reasoning = ''
    this.toolCall = false
  }

  feed(chunk) {
    if (chunk === null || chunk === undefined || typeof chunk !== 'object') return
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      this.text += chunk.text
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      this.reasoning += chunk.text
    } else if (chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
      || (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'tool-call')) {
      this.toolCall = true
    }
  }

  get length() {
    return this.text.length + this.reasoning.length
  }

  get structured() {
    return /^\s*[{[]/.test(this.text)
  }

  get suspicious() {
    const trimmed = this.text.trimStart()
    return trimmed !== '' && RESPONSE_JUNK_START.test(trimmed)
  }

  shouldCommit() {
    if (this.toolCall) return true
    if (this.structured || this.suspicious) return false
    return this.length >= this.commitAt
  }

  detect(complete = false) {
    return detectProviderGarbage(this.text, { complete })
  }
}

function cooldownOf(failure, now, defaultCooldownMs) {
  const retryAfter = Number(failure?.providerRetryAfterMs)
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter, MAX_COOLDOWN_MS)
  const message = typeof failure?.message === 'string' ? failure.message : ''
  const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(message)
  if (iso !== null) {
    const at = Date.parse(iso[1])
    if (Number.isFinite(at)) {
      const delta = at - now
      if (delta > 0 && delta <= MAX_COOLDOWN_MS) return delta
    }
  }
  return defaultCooldownMs
}

/**
 * Remember provider failures per (variant, provider) with a cooldown, so the
 * next request skips an exhausted provider and returns to it automatically
 * once the cooldown expires. A successful call clears the cooldown.
 */
export class ProviderHealth {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.defaultCooldownMs = typeof options.defaultCooldownMs === 'number' && options.defaultCooldownMs > 0
      ? options.defaultCooldownMs
      : DEFAULT_COOLDOWN_MS
    this.entries = new Map()
  }

  static keyOf(variantKey, provider) {
    return `${String(variantKey || '').toLowerCase()}\u0000${String(provider || '')}`
  }

  isCooling(variantKey, provider) {
    const entry = this.entries.get(ProviderHealth.keyOf(variantKey, provider))
    return entry !== undefined && entry.until > this.now()
  }

  cooldownUntil(variantKey, provider) {
    const entry = this.entries.get(ProviderHealth.keyOf(variantKey, provider))
    return entry !== undefined && entry.until > this.now() ? entry.until : 0
  }

  recordFailure(variantKey, provider, failure) {
    const now = this.now()
    const until = now + cooldownOf(failure, now, this.defaultCooldownMs)
    this.entries.set(ProviderHealth.keyOf(variantKey, provider), {
      until,
      at: now,
      code: typeof failure?.code === 'string' ? failure.code : '',
    })
    return until
  }

  recordSuccess(variantKey, provider) {
    this.entries.delete(ProviderHealth.keyOf(variantKey, provider))
  }

  clear() {
    this.entries.clear()
  }

  snapshot() {
    const now = this.now()
    const out = []
    for (const [key, entry] of this.entries) {
      if (entry.until > now) out.push({ key, until: entry.until, code: entry.code })
    }
    return out
  }
}

/** Default provider preference when no route was arranged by the user. */
function defaultProviderRank(entry) {
  if (entry.provider === 'deepseek-account') return 0
  if (entry.provider === 'deepseek-official' || entry.provider === 'deepseek') return 1
  return 2
}

/**
 * Live projection of every provider catalog into model variants. One variant
 * holds every provider entry that offers the same official model name, with
 * each provider's own model id preserved (deepseek-account's `deepseek-flash`
 * and workbuddy's `deepseek-v4.1-flash` share the DeepSeek-V4.1-Flash variant).
 */
export class ModelCatalog {
  constructor(options = {}) {
    this.ttlMs = typeof options.ttlMs === 'number' ? options.ttlMs : CATALOG_TTL_MS
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.routeIndex = new Map()
    this.variants = new Map()
    this.loadedAt = 0
    this.inFlight = undefined
  }

  invalidate() {
    this.loadedAt = 0
    this.inFlight = undefined
  }

  isFresh() {
    return this.loadedAt > 0 && this.now() - this.loadedAt < this.ttlMs
  }

  async ensure(llm) {
    if (this.isFresh()) return this
    if (this.inFlight !== undefined) return this.inFlight
    const operation = this.refresh(llm).then(
      () => this,
      () => this,
    )
    // Store the result, never the raw promise, so `await catalog.ensure()`
    // keeps typeof/method access working for the caller.
    this.inFlight = operation
    try {
      return await operation
    } finally {
      if (this.inFlight === operation) this.inFlight = undefined
    }
  }

  async refresh(llm) {
    if (llm === null || llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      throw new Error('LLM catalog is unavailable')
    }
    const providers = await llm.listProviders()
    const list = Array.isArray(providers) ? providers : []
    const routeIndex = new Map()
    const variants = new Map()
    let order = 0
    for (const provider of list) {
      if (provider === null || provider === undefined || typeof provider !== 'object') continue
      const id = typeof provider.id === 'string' ? provider.id : ''
      if (id === '' || id === PSEUDO_PROVIDER_ID) continue
      const providerName = typeof provider.name === 'string' && provider.name !== '' ? provider.name : id
      let models
      try {
        // A provider catalog that has not settled yet must not stall or break
        // routing for the other providers: give each one its own deadline.
        models = await withTimeout(llm.listModels(id), 2000)
      } catch {
        continue
      }
      // Some adapters only disclose their reasoning efforts in resolveModelInfo
      // (the list rows carry id/name/description). Read them best-effort so the
      // router can map an effort to what each provider actually offers.
      if (typeof llm.resolveModelInfo === 'function') {
        for (const model of Array.isArray(models) ? models : []) {
          if (model === null || model === undefined || typeof model !== 'object' || model.reasoning !== undefined) continue
          try {
            const info = await withTimeout(llm.resolveModelInfo(id, model.id), 500)
            if (info !== null && info !== undefined && typeof info === 'object' && info.reasoning !== undefined) {
              model.reasoning = info.reasoning
            }
          } catch {
            // A metadata read failure never hides the model row.
          }
        }
      }
      for (const model of Array.isArray(models) ? models : []) {
        if (model === null || model === undefined || typeof model !== 'object') continue
        const modelId = typeof model.id === 'string' ? model.id : ''
        if (modelId === '' || NON_CHAT_MODEL_PATTERN.test(modelId)) continue
        const rawName = typeof model.name === 'string' && model.name !== '' ? model.name : modelId
        const variant = describeVariant(modelId, rawName)
        if (variant.key === '') continue
        const entry = {
          provider: id,
          providerName,
          model: modelId,
          name: rawName,
          variantKey: variant.key,
          variantName: variant.name,
          order: order++,
        }
        routeIndex.set(`${id}\u0000${modelId}`, entry)
        let variantEntry = variants.get(variant.key)
        if (variantEntry === undefined) {
          variantEntry = { key: variant.key, name: variant.name, providers: [] }
          variants.set(variant.key, variantEntry)
        }
        variantEntry.providers.push(entry)
      }
    }
    for (const variantEntry of variants.values()) {
      variantEntry.providers.sort((left, right) => defaultProviderRank(left) - defaultProviderRank(right)
        || left.order - right.order)
    }
    this.routeIndex = routeIndex
    this.variants = variants
    this.loadedAt = this.now()
    return this
  }

  findByRoute(provider, model) {
    return this.routeIndex.get(`${provider}\u0000${model}`)
  }

  variant(key) {
    return this.variants.get(String(key || '').toLowerCase())
  }

  variantList() {
    return [...this.variants.values()]
  }
}

function unwrapConfigField(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/** Resolve a promise with a deadline; the active provider work keeps running harmlessly. */
function withTimeout(promise, ms) {
  if (promise === null || promise === undefined || typeof promise.then !== 'function') return Promise.resolve(promise)
  if (typeof setTimeout !== 'function' || !(ms > 0)) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('catalog read timed out')), ms)
    if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Routes one model request across the providers of its variant. Works from the
 * live catalog + live plugin config, so changing the order in Settings or the
 * provider catalog takes effect without reloading the plugin.
 */
export class ModelRouter {
  constructor(options = {}) {
    this.getLlm = typeof options.getLlm === 'function' ? options.getLlm : () => undefined
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => undefined
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.policy = options.policy instanceof FailoverPolicy ? options.policy : new FailoverPolicy(options.policy)
    this.health = options.health instanceof ProviderHealth
      ? options.health
      : new ProviderHealth({ now: this.now, ...(options.health || {}) })
    this.catalog = options.catalog instanceof ModelCatalog
      ? options.catalog
      : new ModelCatalog({ now: this.now, ...(options.catalog || {}) })
  }

  /** Live routing settings read from the plugin Config (plain or volatile). */
  settings() {
    const config = this.getConfig()
    const source = config !== null && config !== undefined && typeof config === 'object' ? config : {}
    const enabled = unwrapConfigField(source.routingEnabled) !== false
    const rawRoutes = unwrapConfigField(source.routes)
    const routes = new Map()
    if (Array.isArray(rawRoutes)) {
      for (const item of rawRoutes) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const variant = typeof item.variant === 'string' ? item.variant.trim() : ''
        if (variant === '') continue
        const providers = Array.isArray(item.providers)
          ? item.providers.filter(provider => typeof provider === 'string' && provider.trim() !== '').map(provider => provider.trim())
          : []
        routes.set(variant.toLowerCase(), {
          variant,
          name: typeof item.name === 'string' ? item.name : '',
          providers,
        })
      }
    }
    return { enabled, routes }
  }

  async ensureCatalog(llm) {
    return this.catalog.ensure(llm ?? this.getLlm())
  }

  invalidateCatalog() {
    this.catalog.invalidate()
  }

  /** Variant key for a provider/model route, using the catalog or naming. */
  variantOfRoute(provider, model) {
    const direct = this.catalog.findByRoute(provider, model)
    if (direct !== undefined) return direct.variantKey
    const derived = describeVariant(model, model)
    return this.catalog.variant(derived.key) !== undefined ? derived.key : undefined
  }

  /**
   * Candidate sequence for one variant: the user's arranged providers that
   * actually offer the variant, or the default order when none was arranged;
   * the requested route is appended as a last resort when missing. Providers
   * currently in failure cooldown move behind the healthy ones (stable order)
   * so they are still tried when everything else fails.
   */
  orderedCandidates(variantKey, requestedProvider, requestedModel) {
    const variant = this.catalog.variant(variantKey)
    if (variant === undefined) return []
    const { routes } = this.settings()
    const route = routes.get(variantKey.toLowerCase())
    const byProvider = new Map(variant.providers.map(entry => [entry.provider, entry]))
    const ordered = []
    const push = entry => {
      if (entry === undefined || entry === null) return
      if (ordered.some(candidate => candidate.provider === entry.provider && candidate.model === entry.model)) return
      ordered.push(entry)
    }
    if (route !== undefined && route.providers.length > 0) {
      for (const providerId of route.providers) {
        const entry = byProvider.get(providerId)
        if (entry !== undefined) push(entry)
        else if (providerId === requestedProvider && requestedModel) {
          push({
            provider: requestedProvider,
            providerName: requestedProvider,
            model: requestedModel,
            variantKey,
            variantName: variant.name,
          })
        }
      }
      // Providers the arranged order did not mention still serve as last
      // resorts (e.g. a provider added after the order was saved).
      for (const entry of variant.providers) push(entry)
    } else {
      // No arranged order yet: keep the provider this request already chose
      // first (least surprising), then fall back through the default order.
      const requestedEntry = requestedProvider && requestedModel
        ? (byProvider.get(requestedProvider) ?? {
          provider: requestedProvider,
          providerName: requestedProvider,
          model: requestedModel,
          variantKey,
          variantName: variant.name,
        })
        : undefined
      if (requestedEntry !== undefined) push(requestedEntry)
      for (const entry of variant.providers) push(entry)
    }
    if (requestedProvider && requestedModel) {
      const exists = ordered.some(candidate => candidate.provider === requestedProvider && candidate.model === requestedModel)
      if (!exists) {
        push(byProvider.get(requestedProvider) ?? {
          provider: requestedProvider,
          providerName: requestedProvider,
          model: requestedModel,
          variantKey,
          variantName: variant.name,
        })
      }
    }
    const warm = []
    const cooling = []
    for (const entry of ordered) {
      (this.health.isCooling(variantKey, entry.provider) ? cooling : warm).push(entry)
    }
    return [...warm, ...cooling]
  }

  /** Resolve the routing plan for one request, or null when routing does not apply. */
  async plan(options) {
    if (options === null || options === undefined || typeof options !== 'object') return null
    const settings = this.settings()
    if (!settings.enabled) return null
    const provider = typeof options.provider === 'string' ? options.provider : ''
    const model = typeof options.model === 'string' ? options.model : ''
    if (provider === '' || model === '' || provider === PSEUDO_PROVIDER_ID) return null
    const llm = this.getLlm()
    if (llm === null || llm === undefined || typeof llm.stream !== 'function') return null
    try {
      await this.catalog.ensure(llm)
    } catch {
      return null
    }
    const variantKey = this.variantOfRoute(provider, model)
    if (variantKey === undefined) return null
    const candidates = this.orderedCandidates(variantKey, provider, model)
    if (candidates.length === 0) return null
    if (candidates.length === 1 && candidates[0].provider === provider && candidates[0].model === model) return null
    return {
      variantKey,
      variantName: this.catalog.variant(variantKey)?.name ?? variantKey,
      candidates,
    }
  }

  /** Resolve the effort a candidate model actually offers (or its default / none). */
  async resolveEffort(llm, candidate, requested, signal) {
    if (typeof requested !== 'string' || requested === '') return undefined
    if (typeof llm.resolveModelInfo !== 'function') return requested
    try {
      const info = await llm.resolveModelInfo(candidate.provider, candidate.model, signal)
      const offered = offeredEfforts(info)
      if (offered.length === 0) return undefined
      if (offered.some(effort => effort.id === requested)) return requested
      const fallback = info !== null && info !== undefined && info.reasoning !== undefined
        ? info.reasoning.defaultEffort : undefined
      return typeof fallback === 'string' && offered.some(effort => effort.id === fallback) ? fallback : undefined
    } catch {
      return requested
    }
  }

  async forwardStream(llm, candidate, options) {
    // Enumerable on purpose: adapters such as the vision twin copy options
    // with object spread before delegating. A non-enumerable symbol would be
    // lost there, making the nested llm.stream call look like a new request.
    const forwarded = { ...options, provider: candidate.provider, model: candidate.model, [ROUTED_MARK]: true }
    const effort = await this.resolveEffort(llm, candidate, options.reasoningEffort, options.signal)
    if (effort === undefined) delete forwarded.reasoningEffort
    else forwarded.reasoningEffort = effort
    return llm.stream(forwarded)
  }

  recordFailure(variantKey, candidate, failure) {
    this.health.recordFailure(variantKey, candidate.provider, failure)
  }

  /**
   * llm/stream waterfall body: route requests whose (provider, model) belongs
   * to a routed variant. Requests already marked as routed, unknown models,
   * pseudo routes and requests where routing is disabled pass straight through.
   */
  async *intercept(options, next) {
    if (options !== null && options !== undefined && typeof options === 'object' && options[ROUTED_MARK] === true) {
      yield* next()
      return
    }
    // A provider streaming inside a routed call may delegate to another
    // provider. Let that inner call through untouched.
    if (routedScope.getStore() === true) {
      yield* next()
      return
    }
    let plan
    try {
      plan = await this.plan(options)
    } catch {
      plan = null
    }
    if (plan === null) {
      yield* next()
      return
    }
    yield* this.runPlan(plan, options, next)
  }

  async *runPlan(plan, options, next) {
    const llm = this.getLlm()
    const signal = options.signal
    const candidates = plan.candidates
    let lastErrorChunk = null
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        if (lastErrorChunk !== null) yield lastErrorChunk
        else yield* next()
        return
      }
      const isOriginal = candidate.provider === options.provider && candidate.model === options.model
      if (index > 0) {
        this.log('info', `模型路由：${plan.variantName} 回退到 ${candidate.provider}/${candidate.model}`)
      }
      let iterable
      try {
        if (index === 0 && isOriginal) iterable = scopeRoutedStream(next())
        else iterable = scopeRoutedStream(await this.forwardStream(llm, candidate, options))
      } catch (error) {
        const failure = normalizeFailure(error)
        if (index < candidates.length - 1 && this.policy.shouldFailover(failure)) {
          this.recordFailure(plan.variantKey, candidate, failure)
          this.log('warn', `模型路由：${plan.variantName} 在 ${candidate.provider}/${candidate.model} 失败（${failure.code}: ${failure.message}），尝试下一个提供商`)
          lastErrorChunk = { type: 'finish', reason: { kind: 'error', failure } }
          continue
        }
        throw error
      }
      let emitted = false
      let retryNext = false
      const guard = new ResponseGuard()
      const probe = []
      const held = []
      const flushHeld = function* () {
        while (held.length > 0) yield held.shift()
      }
      const rejectAttempt = junk => {
        const failure = junk.failure
        this.recordFailure(plan.variantKey, candidate, failure)
        this.log('warn', `模型路由：${plan.variantName} 在 ${candidate.provider}/${candidate.model} 返回了错误样式的内容（${failure.code}: ${failure.message}），${index < candidates.length - 1 ? '切换到下一个提供商' : '没有其它可回退的提供商'}`)
        lastErrorChunk = { type: 'finish', reason: { kind: 'error', failure } }
        retryNext = true
      }
      const commit = function* () {
        emitted = true
        for (const buffered of probe) yield buffered
        probe.length = 0
      }
      try {
        for await (const chunk of iterable) {
          const type = chunk !== null && chunk !== undefined && typeof chunk === 'object' ? chunk.type : undefined
          const abortedSignal = signal !== undefined && signal !== null && signal.aborted === true
          if (type === 'usage') {
            // Usage arrives just before the terminal finish chunk; hold it so
            // an error finish can still fail over without leaking usage from
            // the failed attempt.
            if (emitted) held.push(chunk)
            else probe.push(chunk)
            continue
          }
          if (!emitted && type !== 'finish') {
            probe.push(chunk)
            guard.feed(chunk)
            if (abortedSignal) {
              if (guard.shouldCommit()) yield* commit()
              continue
            }
            const junk = guard.detect(false)
            if (junk !== null) {
              rejectAttempt(junk)
              break
            }
            if (guard.shouldCommit()) yield* commit()
            continue
          }
          if (type !== 'finish') {
            yield chunk
            continue
          }
          const reason = chunk.reason
          const failure = reason !== null && reason !== undefined && typeof reason === 'object' && reason.kind === 'error'
            ? (reason.failure ?? {})
            : undefined
          const aborted = (reason !== null && reason !== undefined && typeof reason === 'object' && reason.kind === 'aborted')
            || abortedSignal
          if (failure !== undefined) {
            if (!emitted && !aborted && index < candidates.length - 1 && this.policy.shouldFailover(failure)) {
              this.recordFailure(plan.variantKey, candidate, failure)
              this.log('warn', `模型路由：${plan.variantName} 在 ${candidate.provider}/${candidate.model} 失败（${failure.code || 'error'}: ${failure.message || ''}），切换到下一个提供商`)
              lastErrorChunk = chunk
              retryNext = true
              break
            }
            if (!emitted) {
              emitted = true
              for (const buffered of probe) yield buffered
              probe.length = 0
            }
            yield* flushHeld()
            yield chunk
            return
          }
          // Successful (or aborted) finish. If nothing was emitted yet, inspect
          // the complete leading text for a provider error disguised as prose.
          if (!emitted && !aborted) {
            const junk = guard.detect(true)
            if (junk !== null) {
              rejectAttempt(junk)
              break
            }
          }
          if (!emitted) {
            emitted = true
            for (const buffered of probe) yield buffered
            probe.length = 0
          }
          if (!aborted) this.health.recordSuccess(plan.variantKey, candidate.provider)
          yield* flushHeld()
          // Replay metadata belongs to the provider that produced it. When
          // the request header still names another provider, carrying that
          // state forward could later replay one provider's envelope into
          // another; drop it on a fallback success.
          if (chunk.replayState !== undefined && !isOriginal) {
            const { replayState: _replayState, ...rest } = chunk
            yield rest
          } else {
            yield chunk
          }
          return
        }
      } catch (error) {
        if (!emitted && !(signal !== undefined && signal !== null && signal.aborted === true) && index < candidates.length - 1) {
          const failure = normalizeFailure(error)
          if (this.policy.shouldFailover(failure)) {
            this.recordFailure(plan.variantKey, candidate, failure)
            this.log('warn', `模型路由：${plan.variantName} 在 ${candidate.provider}/${candidate.model} 抛出失败（${failure.code}: ${failure.message}），尝试下一个提供商`)
            lastErrorChunk = { type: 'finish', reason: { kind: 'error', failure } }
            continue
          }
        }
        throw error
      }
      if (retryNext) continue
      if (!emitted) {
        // No terminal finish arrived. Preserve a short buffered reply for the
        // last candidate, or fail over if another provider is available.
        if (index < candidates.length - 1 && !(signal !== undefined && signal !== null && signal.aborted === true)) {
          const failure = { code: 'STREAM_CLOSED', message: 'stream ended without a finish chunk' }
          this.recordFailure(plan.variantKey, candidate, failure)
          lastErrorChunk = { type: 'finish', reason: { kind: 'error', failure } }
          continue
        }
        for (const buffered of probe) yield buffered
      } else {
        yield* flushHeld()
      }
      return
    }
    if (lastErrorChunk !== null) yield lastErrorChunk
  }

  /** Catalog description for the Settings page and the client bridge. */
  describeVariants() {
    const { routes } = this.settings()
    const variants = []
    for (const variant of this.catalog.variantList()) {
      const route = routes.get(variant.key.toLowerCase())
      const providers = variant.providers.map(entry => ({
        provider: entry.provider,
        providerName: entry.providerName,
        model: entry.model,
        name: entry.name,
      }))
      variants.push({
        key: variant.key,
        name: variant.name,
        providers,
        defaultOrder: variant.providers.map(entry => entry.provider),
        order: route !== undefined && route.providers.length > 0 ? [...route.providers] : null,
      })
    }
    variants.sort((left, right) => left.name.localeCompare(right.name))
    return variants
  }
}
