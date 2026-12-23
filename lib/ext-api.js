/**
 * Narrative Anchor Ext API v1
 *
 * 外部 AI / 其他插件用的受控接口：
 * - v1.5.0 起不再自建 HTTP 服务：作为前缀路由挂到 DSH 宿主的 webServer
 *   （/narrative-anchor/ext），复用 DSHT 已在跑的端口，不额外监听。
 * - 插件自持 Bearer Token + 发现文件（只写地址，不再是独立端口）
 * - 锚点/记忆/提示词/世界书的读写都走 NA 自己的数据层
 * - rev 并发保护、dryRun、confirm、JSONL 审计
 *
 * 设计说明见 docs/public/EXT_API.md。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, statSync, renameSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { readAnchor, writeAnchor, readGlobalSettings, writeGlobalSettings } from './data-store.js'
import {
  readSessionWorldbook, loadSessionWorldbook, writeSessionWorldbook,
  effectiveBoundBooks, sourceSig, boundWorldbookEntries, updateBoundEntry,
  importWorldbookEntries, listSessionWorldbooks
} from './session-worldbook.js'
import { readOfficialWorldbooks, updateOfficialEntry } from './official-worldbook.js'
import { getAnchorStats, updateLtmSnapshot, createLeafLtm, mergeLtmNodes, truncateFocusDetail } from './settlement/store.js'
import { resolveCurrentState, turnTextVersion, saveTurnCurrentState } from './turn-state.js'
import { syncMvuPublicStateFromNa } from './mvu-public-state.js'
import { resolveTavernDataRoot, pluginDataDir } from './paths.js'
import { SETTLE_PERSONA, DEFAULT_TASK_PROMPT, DEFAULT_BACKEND_SETTLE_PROTOCOL } from './settlement/official-v2.js'

const API_VERSION = 1
const MAX_BODY_BYTES = 4 * 1024 * 1024
const GLOBAL_PROMPT_KEYS = ['settlePersona', 'settleTaskPrompt', 'backendSettleProtocol']
const GLOBAL_BOOL_KEYS = ['blockBackgroundCompaction', 'deleteBackgroundSessionOnBlock', 'blockStageDirector', 'stripForegroundFrame']

class ApiError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

const str = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)))
const asArray = (v) => {
  if (Array.isArray(v)) return v.map(str).map(s => s.trim()).filter(Boolean)
  if (typeof v === 'string') return v.split(/[、，,;；\n]+/).map(s => s.trim()).filter(Boolean)
  return []
}
const revOf = (value) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16)
const clone = (value) => JSON.parse(JSON.stringify(value ?? null))

function requireSession(body) {
  const sid = str(body?.sessionId).trim()
  if (!sid) throw new ApiError('SESSION_REQUIRED', '缺少 sessionId', 400)
  if (sid.length > 200 || /[\\/\0]/.test(sid)) throw new ApiError('INVALID_ARGUMENT', 'sessionId 非法', 400)
  return sid
}

function requireConfirm(body, what) {
  if (body?.confirm !== true) {
    throw new ApiError('CONFIRM_REQUIRED', `${what} 需要 confirm:true`, 409)
  }
}

function assertRev(body, rev) {
  const expected = str(body?.expectedRev).trim()
  if (expected && expected !== rev) {
    throw new ApiError('REV_CONFLICT', 'expectedRev 与当前版本不一致', 409, { currentRev: rev })
  }
}

function normalizeStatePatch(input, current = {}) {
  const next = { ...current }
  if (!input || typeof input !== 'object') throw new ApiError('INVALID_ARGUMENT', 'state 必须是对象')
  for (const key of ['time', 'world', 'location', 'focus', 'focus_full']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) next[key] = str(input[key])
  }
  for (const key of ['characters', 'environment', 'items']) {
    if (Object.prototype.hasOwnProperty.call(input, key)) next[key] = asArray(input[key])
  }
  if (Object.prototype.hasOwnProperty.call(input, 'focus') && !Object.prototype.hasOwnProperty.call(input, 'focus_full')) {
    const detail = truncateFocusDetail(input.focus)
    next.focus = detail.value
    next.focus_full = detail.full
  }
  return next
}

function promptSnapshot(anchor) {
  const settings = anchor?.meta?.settings || {}
  const global = readGlobalSettings() || {}
  const customized = (key) => Object.prototype.hasOwnProperty.call(global, key) && global[key] !== ''
  return {
    global: {
      settlePersona: customized('settlePersona') ? global.settlePersona : SETTLE_PERSONA,
      settlePersonaCustomized: customized('settlePersona'),
      settleTaskPrompt: customized('settleTaskPrompt') ? global.settleTaskPrompt : DEFAULT_TASK_PROMPT,
      settleTaskPromptCustomized: customized('settleTaskPrompt'),
      backendSettleProtocol: customized('backendSettleProtocol') ? global.backendSettleProtocol : DEFAULT_BACKEND_SETTLE_PROTOCOL,
      backendSettleProtocolCustomized: customized('backendSettleProtocol'),
      blockBackgroundCompaction: global.blockBackgroundCompaction === true,
      deleteBackgroundSessionOnBlock: global.deleteBackgroundSessionOnBlock !== false,
      blockStageDirector: global.blockStageDirector === true,
      stripForegroundFrame: global.stripForegroundFrame === true
    },
    session: {
      backgroundGuide: typeof settings.backgroundGuide === 'string' ? settings.backgroundGuide : '',
      backgroundGuideCustomized: Object.prototype.hasOwnProperty.call(settings, 'backgroundGuide')
    }
  }
}

function compactEntry(entry, includeContent) {
  if (!entry || typeof entry !== 'object') return entry
  const out = {
    ref: entry.ref,
    id: entry.id,
    title: entry.title || entry.comment || entry.name,
    keys: entry.keys || entry.primaryKeys || [],
    secondaryKeys: entry.secondaryKeys || [],
    enabled: entry.enabled,
    constant: entry.constant,
    source: entry.source,
    anchorRef: entry.anchorRef
  }
  if (includeContent) out.content = entry.content
  return out
}

async function resolvedStateFor(ctx, sessionId, anchor) {
  if (!anchor) return { state: null, source: 'none', turn: 0 }
  try {
    const turnInfo = await ctx?.tavern?.getTurnState?.({ gameId: String(sessionId) })
    const turn = Number(turnInfo && turnInfo.turn) || 0
    const resolved = await resolveCurrentState(ctx.tavern, sessionId, turn, anchor)
    return { state: resolved.current_state, source: resolved.source || 'file', turn }
  } catch {
    return { state: anchor.current_state || null, source: 'file', turn: 0 }
  }
}

function auditPath(dataDir) {
  return join(dataDir, 'ext-api-audit.jsonl')
}

function appendAudit(dataDir, record) {
  try {
    mkdirSync(dataDir, { recursive: true })
    const file = auditPath(dataDir)
    try {
      if (existsSync(file) && statSync(file).size > 5 * 1024 * 1024) renameSync(file, file + '.1')
    } catch { /* 轮转失败不影响主流程 */ }
    appendFileSync(file, JSON.stringify(record) + '\n', 'utf-8')
  } catch { /* 审计失败不阻塞业务 */ }
}

function writeDiscovery(dataDir, info) {
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'ext-api.json'), JSON.stringify(info, null, 2), { encoding: 'utf-8', mode: 0o600 })
  } catch { /* 发现文件失败由日志反映 */ }
}

function loadOrCreateToken(dataDir, fixedToken) {
  if (str(fixedToken).trim()) return str(fixedToken).trim()
  const file = join(dataDir, 'ext-api-token')
  try {
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf-8').trim()
      if (saved) return saved
    }
  } catch { /* 重新生成 */ }
  const token = randomBytes(32).toString('base64url')
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, token, { encoding: 'utf-8', mode: 0o600 })
  } catch { /* 内存 token 仍可用 */ }
  return token
}

function tokenOk(headerToken, expected) {
  const a = Buffer.from(str(headerToken))
  const b = Buffer.from(str(expected))
  if (a.length !== b.length || a.length === 0) return false
  try { return timingSafeEqual(a, b) } catch { return false }
}

async function readBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new ApiError('INVALID_ARGUMENT', '请求体超过 4MB', 413)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApiError('INVALID_ARGUMENT', '请求体必须是 JSON 对象')
    }
    return parsed
  } catch (err) {
    if (err instanceof ApiError) throw err
    throw new ApiError('INVALID_ARGUMENT', '请求体不是合法 JSON')
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

/**
 * 创建 Ext API 处理器（不自建服务、不监听）。
 * 由插件在 ctx.effect 里注册为宿主 webServer 的前缀路由（/narrative-anchor/ext），
 * 再把实际端口交给 announce() 写发现文件。
 * @param {object} options
 * @param {object} options.ctx DSH/Cordis 上下文（用于 turn-state / sessions）
 * @param {object} options.config 插件配置
 * @param {(sid:string)=>object|null} options.getChat 取内存/磁盘 chat
 * @param {string} [options.dataDir] 插件数据目录（默认 pluginDataDir）
 * @param {(...args:any[])=>void} [options.log]
 */
export function createExtApi(options = {}) {
  const ctx = options.ctx
  const config = options.config || {}
  const getChat = typeof options.getChat === 'function' ? options.getChat : () => null
  const dataDir = options.dataDir || pluginDataDir()
  const log = typeof options.log === 'function' ? options.log : () => {}
  const host = '127.0.0.1'
  const token = loadOrCreateToken(dataDir, options.token || config.extApiToken)
  const pluginVersion = (() => {
    try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version || '' } catch { return '' }
  })()
  let actualPort = 0
  let basePath = '/narrative-anchor/ext'
  let startedAt = 0

  const dataRoot = () => resolveTavernDataRoot()

  // 同一会话的写操作串行化：避免外部请求之间 read-modify-write 互相覆盖。
  // 注意：无法锁定插件内结算写入（另一条代码路径），但可保证 Ext API 自身不丢更新。
  const sessionLocks = new Map()
  function mutateAnchor(sessionId, body, mutator, opts) {
    const prev = sessionLocks.get(sessionId) || Promise.resolve()
    const run = prev.then(
      () => mutateAnchorUnlocked(sessionId, body, mutator, opts),
      () => mutateAnchorUnlocked(sessionId, body, mutator, opts)
    )
    const tail = run.then(() => {}, () => {})
    sessionLocks.set(sessionId, tail)
    tail.then(() => { if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId) })
    return run
  }

  async function mutateAnchorUnlocked(sessionId, body, mutator, { versioned = false } = {}) {
    const before = readAnchor(sessionId)
    if (!before) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sessionId}`, 404)
    const beforeRev = revOf(before)
    assertRev(body, beforeRev)
    const draft = clone(before)
    if (!draft.memory || typeof draft.memory !== 'object') draft.memory = {}
    if (!draft.memory.ltm_tree || typeof draft.memory.ltm_tree !== 'object') {
      draft.memory.ltm_tree = { nodes: {}, roots: [], next_id: 1 }
    }
    if (!Array.isArray(draft.memory.ltm_tree.roots)) draft.memory.ltm_tree.roots = []
    if (!draft.meta || typeof draft.meta !== 'object') draft.meta = {}
    if (!draft.meta.settings || typeof draft.meta.settings !== 'object') draft.meta.settings = {}
    const result = mutator(draft) || {}
    updateLtmSnapshot(draft)
    draft.meta.updated_at = Date.now()
    const afterRev = revOf(draft)
    const dryRun = body?.dryRun === true
    if (!dryRun) {
      if (!writeAnchor(sessionId, draft)) throw new ApiError('INTERNAL', '锚点写入失败', 500)
      const chat = getChat(sessionId)
      if (chat && typeof chat === 'object') chat.narrativeAnchor = draft
      if (versioned) {
        try {
          const turnInfo = await ctx?.tavern?.getTurnState?.({ gameId: String(sessionId) })
          const turn = Number(turnInfo && turnInfo.turn) || 0
          const textVersion = await turnTextVersion(ctx.tavern, sessionId, turn)
          await saveTurnCurrentState(ctx.tavern, sessionId, turn, textVersion, draft.current_state)
          // MVU 卡：把程序写入的当前状态同步回公开对象（保留现有 owner；非 MVU 卡自动跳过）
          await syncMvuPublicStateFromNa(ctx?.tavern, sessionId, draft.current_state, { turn })
        } catch (err) {
          log('ext-api: 同步轮次当前状态失败（锚点已落盘）', err?.message || err)
        }
      }
    }
    return { rev: afterRev, previousRev: beforeRev, dryRun, result }
  }

  async function cmdSnapshot(body) {
    const sid = requireSession(body)
    const includeContent = body.includeContent !== false
    const anchor = readAnchor(sid)
    const resolved = await resolvedStateFor(ctx, sid, anchor)
    const book = readSessionWorldbook(sid)
    const chat = getChat(sid)
    const bound = book ? boundWorldbookEntries(book, dataRoot()) : { books: [], entries: [] }
    const official = readOfficialWorldbooks(dataRoot(), chat)
    return {
      data: {
        sessionId: sid,
        anchor: anchor ? {
          plot_route: anchor.plot_route || null,
          current_state: resolved.state,
          stateSource: resolved.source,
          turn: resolved.turn,
          free_slots: anchor.free_slots || { list: [] },
          memory: anchor.memory || null,
          meta: anchor.meta || null
        } : null,
        stats: anchor ? getAnchorStats(anchor) : null,
        prompts: promptSnapshot(anchor),
        worldbook: book ? {
          enabled: book.enabled !== false,
          entryCount: (book.entries || []).length,
          selection: book.selection || [],
          boundBooks: effectiveBoundBooks(book),
          unboundGlobals: book.unboundGlobals || [],
          entries: includeContent ? book.entries : (book.entries || []).map(e => compactEntry(e, false))
        } : null,
        bound: {
          books: bound.books,
          entries: includeContent ? bound.entries : bound.entries.map(e => compactEntry(e, false))
        },
        official: {
          card: official.card,
          embedded: includeContent ? official.embedded : official.embedded.map(e => compactEntry(e, false)),
          external: includeContent ? official.external : official.external.map(e => compactEntry(e, false))
        }
      },
      rev: anchor ? revOf(anchor) : null
    }
  }

  async function cmdSessionList() {
    const root = dataRoot()
    const anchorDir = join(dataDir, 'anchors')
    const books = new Set(listSessionWorldbooks())
    const anchors = new Set()
    try {
      for (const name of readdirSync(anchorDir)) {
        if (!name.endsWith('.json') || name === 'global.json' || name.startsWith('injection-state-')) continue
        anchors.add(name.replace(/\.json$/, ''))
      }
    } catch { /* 目录不存在 */ }
    const ids = [...new Set([...anchors, ...books])].sort()
    return { data: { dataRoot: root, sessions: ids.map(sessionId => ({ sessionId, hasAnchor: anchors.has(sessionId), hasWorldbook: books.has(sessionId) })) } }
  }

  async function cmdStateGet(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    const resolved = await resolvedStateFor(ctx, sid, anchor)
    return { data: { sessionId: sid, current_state: resolved.state, source: resolved.source, turn: resolved.turn }, rev: revOf(anchor) }
  }

  async function cmdStatePatch(body) {
    const sid = requireSession(body)
    const input = body.data || body.state || body.patch
    if (!input || typeof input !== 'object') throw new ApiError('INVALID_ARGUMENT', '缺少 data（当前状态字段）')
    const out = await mutateAnchor(sid, body, (anchor) => {
      anchor.current_state = body.mode === 'replace'
        ? normalizeStatePatch(input, {})
        : normalizeStatePatch(input, anchor.current_state || {})
      return { current_state: anchor.current_state }
    }, { versioned: true })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdRouteGet(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    return { data: { sessionId: sid, plot_route: anchor.plot_route || null }, rev: revOf(anchor) }
  }

  async function cmdRoutePatch(body) {
    const sid = requireSession(body)
    const input = body.data || body.patch
    if (!input || typeof input !== 'object') throw new ApiError('INVALID_ARGUMENT', '缺少 data（大纲路线字段）')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const route = anchor.plot_route && typeof anchor.plot_route === 'object' ? anchor.plot_route : {}
      for (const key of ['current_node', 'recap', 'next_scene']) {
        if (Object.prototype.hasOwnProperty.call(input, key)) route[key] = str(input[key])
      }
      if (Object.prototype.hasOwnProperty.call(input, 'foreshadowing')) route.foreshadowing = asArray(input.foreshadowing)
      anchor.plot_route = route
      return { plot_route: route }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdPromptGet(body) {
    const sid = str(body.sessionId).trim()
    const anchor = sid ? readAnchor(sid) : null
    return { data: promptSnapshot(anchor) }
  }

  async function cmdPromptSet(body) {
    const sid = str(body.sessionId).trim()
    const input = body.data || body.prompts || (body.key != null ? { [body.key]: body.value } : null)
    if (!input || typeof input !== 'object') throw new ApiError('INVALID_ARGUMENT', '缺少 prompts/key+value')
    const global = readGlobalSettings() || {}
    let anchor = sid ? readAnchor(sid) : null
    let anchorChanged = false
    for (const [key, raw] of Object.entries(input)) {
      if (GLOBAL_PROMPT_KEYS.includes(key)) {
        const value = str(raw)
        if (value === '') delete global[key]
        else global[key] = value
      } else if (GLOBAL_BOOL_KEYS.includes(key)) {
        if (typeof raw !== 'boolean') throw new ApiError('INVALID_ARGUMENT', `${key} 必须是布尔值`)
        const defaultValue = key === 'deleteBackgroundSessionOnBlock'
        if (raw === defaultValue) delete global[key]
        else global[key] = raw
      } else if (key === 'backgroundGuide') {
        if (!sid || !anchor) throw new ApiError('NOT_FOUND', 'backgroundGuide 需要已存在的 sessionId/锚点', 404)
        if (!anchor.meta.settings || typeof anchor.meta.settings !== 'object') anchor.meta.settings = {}
        if (str(raw) === '') delete anchor.meta.settings.backgroundGuide
        else anchor.meta.settings.backgroundGuide = str(raw)
        anchorChanged = true
      } else {
        throw new ApiError('UNSUPPORTED', `不支持的提示词键: ${key}`)
      }
    }
    global.updated_at = Date.now()
    if (!writeGlobalSettings(global)) throw new ApiError('INTERNAL', '全局设置写入失败', 500)
    if (anchorChanged) {
      anchor.meta.updated_at = Date.now()
      if (!writeAnchor(sid, anchor)) throw new ApiError('INTERNAL', '锚点写入失败', 500)
      const chat = getChat(sid)
      if (chat && typeof chat === 'object') chat.narrativeAnchor = anchor
    }
    return { data: promptSnapshot(anchor), rev: anchor ? revOf(anchor) : null }
  }

  async function cmdPromptReset(body) {
    const keys = Array.isArray(body.keys) ? body.keys : (body.key ? [body.key] : null)
    if (!keys || keys.length === 0) throw new ApiError('INVALID_ARGUMENT', '缺少 keys')
    const sid = str(body.sessionId).trim()
    const global = readGlobalSettings() || {}
    let anchor = sid ? readAnchor(sid) : null
    let anchorChanged = false
    for (const key of keys) {
      if (GLOBAL_PROMPT_KEYS.includes(key) || GLOBAL_BOOL_KEYS.includes(key)) {
        // 删除键 = 回落默认值（布尔默认值并非都是 false，不能写 false）
        delete global[key]
      } else if (key === 'backgroundGuide') {
        if (!sid || !anchor) throw new ApiError('NOT_FOUND', 'backgroundGuide 需要已存在的 sessionId/锚点', 404)
        if (anchor.meta?.settings && typeof anchor.meta.settings === 'object') {
          delete anchor.meta.settings.backgroundGuide
          anchorChanged = true
        }
      } else {
        throw new ApiError('UNSUPPORTED', `不支持的提示词键: ${key}`)
      }
    }
    global.updated_at = Date.now()
    if (!writeGlobalSettings(global)) throw new ApiError('INTERNAL', '全局设置写入失败', 500)
    if (anchorChanged) {
      anchor.meta.updated_at = Date.now()
      if (!writeAnchor(sid, anchor)) throw new ApiError('INTERNAL', '锚点写入失败', 500)
      const chat = getChat(sid)
      if (chat && typeof chat === 'object') chat.narrativeAnchor = anchor
    }
    return { data: promptSnapshot(anchor), rev: anchor ? revOf(anchor) : null }
  }

  async function cmdMemoryGet(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    return { data: { sessionId: sid, memory: anchor.memory || null, stats: getAnchorStats(anchor) }, rev: revOf(anchor) }
  }

  async function cmdStmList(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    const stm = Array.isArray(anchor.memory?.stm) ? anchor.memory.stm : []
    return { data: { sessionId: sid, total: stm.length, items: stm.map((item, index) => ({ index, ...item })) }, rev: revOf(anchor) }
  }

  async function cmdStmAdd(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const summary = str(input.summary).trim()
    if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
    const out = await mutateAnchor(sid, body, (anchor) => {
      if (!Array.isArray(anchor.memory.stm)) anchor.memory.stm = []
      const item = {
        turn: Number.isFinite(Number(input.turn)) ? Number(input.turn) : 0,
        summary,
        merged_into: input.merged_into == null ? null : Number(input.merged_into),
        created_at: Date.now()
      }
      if (input.title != null) item.title = str(input.title).slice(0, 12)
      anchor.memory.stm.push(item)
      return { index: anchor.memory.stm.length - 1, item }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdStmUpdate(body) {
    const sid = requireSession(body)
    const index = Number(body.index ?? body.data?.index)
    const patch = body.patch || body.data?.patch || body.data || {}
    const out = await mutateAnchor(sid, body, (anchor) => {
      const stm = anchor.memory.stm
      if (!Array.isArray(stm) || !Number.isInteger(index) || index < 0 || index >= stm.length) {
        throw new ApiError('NOT_FOUND', `STM 下标不存在: ${index}`, 404)
      }
      const item = stm[index]
      if (Object.prototype.hasOwnProperty.call(patch, 'summary')) {
        const summary = str(patch.summary).trim()
        if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
        item.summary = summary
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'title')) item.title = str(patch.title).slice(0, 12)
      if (Object.prototype.hasOwnProperty.call(patch, 'turn')) item.turn = Number(patch.turn) || 0
      if (Object.prototype.hasOwnProperty.call(patch, 'merged_into')) item.merged_into = patch.merged_into == null ? null : Number(patch.merged_into)
      return { index, item }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdStmDelete(body) {
    const sid = requireSession(body)
    requireConfirm(body, '删除 STM')
    const indices = (Array.isArray(body.indices) ? body.indices : [body.index]).map(Number).filter(Number.isInteger)
    if (indices.length === 0) throw new ApiError('INVALID_ARGUMENT', '缺少 indices')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const stm = anchor.memory.stm
      if (!Array.isArray(stm)) throw new ApiError('NOT_FOUND', 'STM 不存在', 404)
      const unique = [...new Set(indices)].sort((a, b) => b - a)
      for (const idx of unique) {
        if (idx < 0 || idx >= stm.length) throw new ApiError('NOT_FOUND', `STM 下标不存在: ${idx}`, 404)
      }
      for (const idx of unique) stm.splice(idx, 1)
      return { removed: unique.length, indices: unique }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdLtmTree(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    const tree = anchor.memory?.ltm_tree || { nodes: {}, roots: [], next_id: 1 }
    return {
      data: {
        sessionId: sid,
        tree,
        nodes: Object.values(tree.nodes || {}).sort((a, b) => Number(a.id) - Number(b.id))
      },
      rev: revOf(anchor)
    }
  }

  async function cmdLtmAddLeaf(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const summary = str(input.summary).trim()
    if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const node = createLeafLtm(anchor, summary, input.stmIndices, asArray(input.keywords), str(input.title))
      if (!node) throw new ApiError('INVALID_ARGUMENT', '没有可合并的有效 STM（stmIndices 为空/越界/已合并）')
      return { node }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdLtmAddNode(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const summary = str(input.summary).trim()
    if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
    const depth = Number(input.depth ?? 1)
    if (!Number.isInteger(depth) || depth < 1 || depth > 20) throw new ApiError('INVALID_ARGUMENT', 'depth 必须是 1-20 的整数')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const tree = anchor.memory.ltm_tree
      if (!tree || typeof tree !== 'object') throw new ApiError('INTERNAL', 'LTM 树不存在', 500)
      if (!tree.nodes || typeof tree.nodes !== 'object') tree.nodes = {}
      if (!Array.isArray(tree.roots)) tree.roots = []
      const id = Number(tree.next_id) || 1
      tree.next_id = id + 1
      const node = {
        id,
        depth,
        title: str(input.title).slice(0, 12) || summary.slice(0, 12),
        summary,
        keywords: asArray(input.keywords),
        children: [],
        stm_range: null,
        created_at: Date.now(),
        manual: true
      }
      tree.nodes[id] = node
      tree.roots.push(id)
      return { node }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdLtmMerge(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const summary = str(input.summary).trim()
    const depth = Number(input.depth)
    if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
    if (!Number.isInteger(depth) || depth < 1) throw new ApiError('INVALID_ARGUMENT', 'depth 必须是正整数')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const node = mergeLtmNodes(anchor, depth, summary, Number(input.count) || 5, asArray(input.keywords), str(input.title))
      if (!node) throw new ApiError('NOT_FOUND', `没有可合并的 depth=${depth} 根节点`, 404)
      return { node }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdLtmNodeUpdate(body) {
    const sid = requireSession(body)
    const id = Number(body.id ?? body.data?.id)
    const patch = body.patch || body.data?.patch || body.data || {}
    const out = await mutateAnchor(sid, body, (anchor) => {
      const tree = anchor.memory.ltm_tree
      const node = tree?.nodes?.[id]
      if (!node) throw new ApiError('NOT_FOUND', `LTM 节点不存在: ${id}`, 404)
      if (Object.prototype.hasOwnProperty.call(patch, 'summary')) {
        const summary = str(patch.summary).trim()
        if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
        node.summary = summary
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'title')) node.title = str(patch.title).slice(0, 12)
      if (Object.prototype.hasOwnProperty.call(patch, 'keywords')) node.keywords = asArray(patch.keywords)
      return { node }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdLtmNodeDelete(body) {
    const sid = requireSession(body)
    requireConfirm(body, '删除 LTM 节点')
    const id = Number(body.id ?? body.data?.id)
    const force = body.force === true || body.data?.force === true
    const out = await mutateAnchor(sid, body, (anchor) => {
      const tree = anchor.memory.ltm_tree
      const node = tree?.nodes?.[id]
      if (!node) throw new ApiError('NOT_FOUND', `LTM 节点不存在: ${id}`, 404)
      if (Array.isArray(node.children) && node.children.length > 0 && !force) {
        throw new ApiError('CONFIRM_REQUIRED', '节点有子节点，删除必须同时带 force:true', 409, { children: node.children })
      }
      if (!tree.nodes || typeof tree.nodes !== 'object') tree.nodes = {}
      delete tree.nodes[id]
      tree.roots = (tree.roots || []).filter(rid => Number(rid) !== id)
      for (const other of Object.values(tree.nodes)) {
        if (Array.isArray(other.children)) other.children = other.children.filter(cid => Number(cid) !== id)
      }
      return { removed: id }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdFactsList(body) {
    const sid = requireSession(body)
    const anchor = readAnchor(sid)
    if (!anchor) throw new ApiError('NOT_FOUND', `会话锚点不存在: ${sid}`, 404)
    const facts = Array.isArray(anchor.memory?.known_facts) ? anchor.memory.known_facts : []
    return { data: { sessionId: sid, total: facts.length, items: facts.map((item, index) => ({ index, ...item })) }, rev: revOf(anchor) }
  }

  async function cmdFactAdd(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const entry = str(input.entry).trim()
    const summary = str(input.summary).trim()
    if (!entry || !summary) throw new ApiError('INVALID_ARGUMENT', 'entry 与 summary 不能为空')
    const out = await mutateAnchor(sid, body, (anchor) => {
      if (!Array.isArray(anchor.memory.known_facts)) anchor.memory.known_facts = []
      const facts = anchor.memory.known_facts
      const prev = facts.find(f => str(f?.entry) === entry)
      const item = {
        entry,
        summary,
        keywords: asArray(input.keywords),
        created_at: prev?.created_at || Date.now(),
        updated_at: Date.now()
      }
      if (prev) {
        const idx = facts.indexOf(prev)
        facts.splice(idx, 1)
      }
      facts.push(item)
      return { index: facts.length - 1, item, replaced: !!prev }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdFactUpdate(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const entry = str(body.entry ?? input.entry).trim()
    const patch = body.patch || input.patch || input
    const out = await mutateAnchor(sid, body, (anchor) => {
      const facts = anchor.memory.known_facts
      if (!Array.isArray(facts)) throw new ApiError('NOT_FOUND', '已知情报不存在', 404)
      const target = facts.find(f => str(f?.entry) === entry)
      if (!target) throw new ApiError('NOT_FOUND', `已知情报不存在: ${entry}`, 404)
      if (Object.prototype.hasOwnProperty.call(patch, 'summary')) {
        const summary = str(patch.summary).trim()
        if (!summary) throw new ApiError('INVALID_ARGUMENT', 'summary 不能为空')
        target.summary = summary
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'newEntry')) target.entry = str(patch.newEntry).trim() || target.entry
      if (Object.prototype.hasOwnProperty.call(patch, 'keywords')) target.keywords = asArray(patch.keywords)
      target.updated_at = Date.now()
      const idx = facts.indexOf(target)
      facts.splice(idx, 1)
      facts.push(target)
      return { index: facts.length - 1, item: target }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdFactDelete(body) {
    const sid = requireSession(body)
    requireConfirm(body, '删除已知情报')
    const input = body.data || body
    const entry = str(body.entry ?? input.entry).trim()
    if (!entry) throw new ApiError('INVALID_ARGUMENT', '缺少 entry')
    const out = await mutateAnchor(sid, body, (anchor) => {
      const facts = anchor.memory.known_facts
      if (!Array.isArray(facts)) throw new ApiError('NOT_FOUND', '已知情报不存在', 404)
      const idx = facts.findIndex(f => str(f?.entry) === entry)
      if (idx < 0) throw new ApiError('NOT_FOUND', `已知情报不存在: ${entry}`, 404)
      facts.splice(idx, 1)
      return { removed: entry }
    })
    return { data: out.result, rev: out.rev, previousRev: out.previousRev, dryRun: out.dryRun }
  }

  async function cmdWorldbookGet(body) {
    const sid = requireSession(body)
    const book = readSessionWorldbook(sid)
    const chat = getChat(sid)
    const bound = book ? boundWorldbookEntries(book, dataRoot()) : { books: [], entries: [] }
    const official = readOfficialWorldbooks(dataRoot(), chat)
    return {
      data: {
        sessionId: sid,
        book,
        boundBooks: book ? effectiveBoundBooks(book) : [],
        unboundGlobals: book?.unboundGlobals || [],
        bound,
        official
      },
      rev: book ? revOf(book) : null
    }
  }

  async function cmdWorldbookLibrary() {
    const root = dataRoot()
    const standalone = []
    const embedded = []
    const collect = (dir, mapper) => {
      try {
        for (const name of readdirSync(dir).filter(n => /\.json$/i.test(n))) {
          try {
            const doc = JSON.parse(readFileSync(join(dir, name), 'utf-8'))
            mapper(doc, name)
          } catch { /* 跳过损坏文件 */ }
        }
      } catch { /* 目录不存在 */ }
    }
    collect(join(root, 'resources', 'worldbooks'), (doc, name) => {
      const list = doc?.character_book?.entries || doc?.entries || doc?.data?.character_book?.entries
      const arr = Array.isArray(list) ? list : (list && typeof list === 'object' ? Object.values(list) : [])
      const nativeBook = !Array.isArray(list) && list && typeof list === 'object'
      standalone.push({
        path: 'worldbooks/' + name,
        name: str(doc?.name || doc?.data?.name || doc?.character_book?.name || name.replace(/\.json$/, '')),
        entryCount: arr.length,
        enabledCount: arr.filter(e => nativeBook ? e?.disable !== true : e?.enabled !== false).length,
        constantCount: arr.filter(e => e?.constant === true).length
      })
    })
    collect(join(root, 'resources', 'cards'), (doc, name) => {
      const raw = doc?.raw || doc
      const cb = raw?.data?.character_book || raw?.character_book
      if (!cb || typeof cb !== 'object') return
      const list = cb.entries
      const arr = Array.isArray(list) ? list : (list && typeof list === 'object' ? Object.values(list) : [])
      embedded.push({
        cardPath: 'cards/' + name,
        cardName: str(raw?.data?.name || raw?.name || name.replace(/\.json$/, '')),
        name: str(cb?.name || raw?.data?.name || name.replace(/\.json$/, '')),
        entryCount: arr.length,
        enabledCount: arr.filter(e => e?.enabled !== false).length,
        constantCount: arr.filter(e => e?.constant === true).length
      })
    })
    return { data: { dataRoot: root, standalone, embedded } }
  }

  async function cmdBindList(body) {
    const sid = requireSession(body)
    const book = loadSessionWorldbook(sid)
    return { data: { sessionId: sid, boundBooks: effectiveBoundBooks(book), local: book.boundBooks || [], unboundGlobals: book.unboundGlobals || [] } }
  }

  function normalizeSources(list) {
    return (Array.isArray(list) ? list : []).map(src => {
      if (src?.kind === 'embedded') return { kind: 'embedded', cardPath: str(src.cardPath) }
      return { kind: 'standalone', path: str(src.path) }
    }).filter(s => (s.kind === 'embedded' && s.cardPath) || (s.kind === 'standalone' && s.path))
  }

  async function cmdBindChange(body, action) {
    const sid = requireSession(body)
    const input = body.data || body
    const sources = normalizeSources(input.books || body.books)
    if (sources.length === 0 && action !== 'set') throw new ApiError('INVALID_ARGUMENT', '没有可用的世界书来源')
    const book = loadSessionWorldbook(sid)
    const current = Array.isArray(book.boundBooks) ? book.boundBooks : []
    const unbound = Array.isArray(book.unboundGlobals) ? book.unboundGlobals : []
    const keys = new Set(sources.map(sourceSig))
    if (action === 'set') {
      book.boundBooks = sources
      book.unboundGlobals = unbound.filter(s => !keys.has(sourceSig(s)))
    } else if (action === 'add') {
      const existing = new Set(current.map(sourceSig))
      for (const src of sources) {
        if (!existing.has(sourceSig(src))) { current.push(src); existing.add(sourceSig(src)) }
      }
      book.boundBooks = current
      book.unboundGlobals = unbound.filter(s => !keys.has(sourceSig(s)))
    } else {
      book.boundBooks = current.filter(s => !keys.has(sourceSig(s)))
      const globalKeys = new Set((await import('./worldbook-combos.js')).listGlobalAutoBind().map(sourceSig))
      book.unboundGlobals = [
        ...unbound.filter(s => !keys.has(sourceSig(s))),
        ...sources.filter(s => globalKeys.has(sourceSig(s)) && !unbound.some(u => sourceSig(u) === sourceSig(s)))
          .map(s => ({ ...s, ts: Date.now() }))
      ]
    }
    book.updatedAt = Date.now()
    if (body.dryRun === true) {
      return { data: { dryRun: true, boundBooks: effectiveBoundBooks(book), local: book.boundBooks, unboundGlobals: book.unboundGlobals } }
    }
    if (!writeSessionWorldbook(book)) throw new ApiError('INTERNAL', '会话世界书写入失败', 500)
    const bd = boundWorldbookEntries(book, dataRoot())
    return { data: { boundBooks: effectiveBoundBooks(book), local: book.boundBooks, unboundGlobals: book.unboundGlobals, books: bd.books, entryCount: bd.entries.length } }
  }

  async function cmdWorldbookEntryList(body) {
    const sid = requireSession(body)
    const scope = str(body.scope || 'session')
    const book = loadSessionWorldbook(sid)
    if (scope === 'session') {
      return { data: { sessionId: sid, scope, entries: book.entries || [] } }
    }
    if (scope === 'bound') {
      const bd = boundWorldbookEntries(book, dataRoot())
      return { data: { sessionId: sid, scope, books: bd.books, entries: bd.entries } }
    }
    if (scope === 'official') {
      const official = readOfficialWorldbooks(dataRoot(), getChat(sid))
      return { data: { sessionId: sid, scope, embedded: official.embedded, external: official.external } }
    }
    throw new ApiError('UNSUPPORTED', `不支持的 scope: ${scope}`)
  }

  async function cmdWorldbookEntryAdd(body) {
    const sid = requireSession(body)
    const input = body.data || body.entry || body
    const content = str(input.content).trim()
    if (!content) throw new ApiError('INVALID_ARGUMENT', 'content 不能为空')
    const book = loadSessionWorldbook(sid)
    const now = Date.now()
    const entry = {
      id: 'ext-' + now.toString(36) + randomBytes(3).toString('hex'),
      title: str(input.title).trim(),
      keys: asArray(input.keys),
      content,
      enabled: input.enabled !== false,
      constant: input.constant === true,
      source: 'external-api',
      createdAt: now,
      updatedAt: now
    }
    book.entries.push(entry)
    if (body.dryRun === true) return { data: { dryRun: true, entry } }
    if (!writeSessionWorldbook(book)) throw new ApiError('INTERNAL', '会话世界书写入失败', 500)
    return { data: { entry, entryCount: book.entries.length } }
  }

  async function cmdWorldbookEntryUpdate(body) {
    const sid = requireSession(body)
    const input = body.data || body
    const scope = str(input.scope || body.scope || 'session')
    const patch = input.patch || body.patch || input
    if (scope === 'session') {
      const book = loadSessionWorldbook(sid)
      const target = book.entries.find(e => String(e.id) === String(input.id || body.id))
      if (!target) throw new ApiError('NOT_FOUND', `会话条目不存在: ${input.id || body.id}`, 404)
      if (Object.prototype.hasOwnProperty.call(patch, 'title')) target.title = str(patch.title)
      if (Object.prototype.hasOwnProperty.call(patch, 'keys')) target.keys = asArray(patch.keys)
      if (Object.prototype.hasOwnProperty.call(patch, 'content')) target.content = str(patch.content)
      if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) { target.enabled = patch.enabled === true; target.enabledTouched = true }
      if (Object.prototype.hasOwnProperty.call(patch, 'constant')) { target.constant = patch.constant === true; target.constantTouched = true }
      target.updatedAt = Date.now()
      // issue #9：dryRun 只计算、不落盘——早退必须发生在任何写盘（含锚点反向同步）之前
      if (body.dryRun === true) return { data: { dryRun: true, entry: target } }
      if (target.anchorRef?.kind === 'known_fact' && Object.prototype.hasOwnProperty.call(patch, 'content')) {
        try {
          const anchor = readAnchor(sid)
          const kf = anchor?.memory?.known_facts?.find(f => f.entry === target.anchorRef.id)
          if (kf) {
            const lines = str(patch.content).split('\n')
            const summary = lines.slice(1).join('\n').trim()
            if (summary) {
              kf.summary = summary
              writeAnchor(sid, anchor)
            }
          }
        } catch { /* 反向同步失败不阻塞 */ }
      }
      if (!writeSessionWorldbook(book)) throw new ApiError('INTERNAL', '会话世界书写入失败', 500)
      return { data: { entry: target } }
    }
    if (scope === 'bound') {
      if (body.dryRun !== true) requireConfirm(body, '写回绑定世界书')
      const ref = str(input.ref || body.ref)
      const book = loadSessionWorldbook(sid)
      const res = updateBoundEntry(book, ref, { action: 'update', entry: patch, dryRun: body.dryRun === true }, dataRoot())
      if (!res.ok) throw new ApiError('INVALID_ARGUMENT', res.error || '绑定条目更新失败', 400)
      return { data: res }
    }
    if (scope === 'official') {
      if (body.dryRun !== true) requireConfirm(body, '写回官方世界书/角色卡')
      const ref = str(input.ref || body.ref)
      const source = str(input.source || body.source || 'embedded')
      const res = updateOfficialEntry(dataRoot(), getChat(sid), {
        ref,
        source,
        dryRun: body.dryRun === true,
        patch: {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : undefined,
          title: typeof patch.title === 'string' ? patch.title : undefined,
          keys: Array.isArray(patch.keys) ? patch.keys : undefined,
          content: typeof patch.content === 'string' ? patch.content : undefined
        }
      })
      if (!res.ok) throw new ApiError('INVALID_ARGUMENT', res.error || '官方条目更新失败', 400)
      return { data: res }
    }
    throw new ApiError('UNSUPPORTED', `不支持的 scope: ${scope}`)
  }

  async function cmdWorldbookEntryDelete(body) {
    const sid = requireSession(body)
    requireConfirm(body, '删除会话世界书条目')
    const id = str(body.id || body.data?.id)
    const book = loadSessionWorldbook(sid)
    const before = book.entries.length
    book.entries = book.entries.filter(e => String(e.id) !== id)
    if (book.entries.length === before) throw new ApiError('NOT_FOUND', `会话条目不存在: ${id}`, 404)
    book.selection = (book.selection || []).filter(x => String(x) !== id && String(x) !== 'session-wb:' + id)
    if (body.dryRun === true) return { data: { dryRun: true, removed: id } }
    if (!writeSessionWorldbook(book)) throw new ApiError('INTERNAL', '会话世界书写入失败', 500)
    return { data: { removed: id, entryCount: book.entries.length } }
  }

  async function cmdWorldbookSelect(body) {
    const sid = requireSession(body)
    const book = loadSessionWorldbook(sid)
    if (body.clear === true || body.action === 'clear') {
      book.selection = []
    } else {
      const ids = asArray(body.entryIds || body.data?.entryIds)
      book.selection = ids.filter(id => book.entries.some(e => String(e.id) === id) || /^(entry:|session-wb:|bound:)/.test(id))
    }
    if (body.dryRun === true) return { data: { dryRun: true, selection: book.selection } }
    if (!writeSessionWorldbook(book)) throw new ApiError('INTERNAL', '会话世界书写入失败', 500)
    return { data: { selection: book.selection } }
  }

  async function cmdWorldbookImport(body) {
    const sid = requireSession(body)
    const doc = body.doc || body.data?.doc
    if (!doc || typeof doc !== 'object') throw new ApiError('INVALID_ARGUMENT', '缺少 doc（世界书 JSON）')
    const name = str(body.name || doc?.name || doc?.data?.name || doc?.character_book?.name || '未命名世界书')
    const source = { kind: 'standalone', path: 'upload:' + (body.fileKey || name) }
    const res = importWorldbookEntries(sid, source, doc, {
      includeDisabled: body.includeDisabled === true,
      includeEmpty: body.includeEmpty === true,
      keepConstant: body.constantMode === 'preserve'
    })
    if (res.error) throw new ApiError('INVALID_ARGUMENT', res.error, 400)
    return { data: res }
  }

  const commands = {
    'snapshot.get': cmdSnapshot,
    'session.list': cmdSessionList,
    'state.get': cmdStateGet,
    'state.patch': cmdStatePatch,
    'route.get': cmdRouteGet,
    'route.patch': cmdRoutePatch,
    'prompt.get': cmdPromptGet,
    'prompt.set': cmdPromptSet,
    'prompt.reset': cmdPromptReset,
    'memory.get': cmdMemoryGet,
    'memory.stm.list': cmdStmList,
    'memory.stm.add': cmdStmAdd,
    'memory.stm.update': cmdStmUpdate,
    'memory.stm.delete': cmdStmDelete,
    'memory.ltm.tree': cmdLtmTree,
    'memory.ltm.addLeaf': cmdLtmAddLeaf,
    'memory.ltm.addNode': cmdLtmAddNode,
    'memory.ltm.merge': cmdLtmMerge,
    'memory.ltm.node.update': cmdLtmNodeUpdate,
    'memory.ltm.node.delete': cmdLtmNodeDelete,
    'memory.facts.list': cmdFactsList,
    'memory.fact.add': cmdFactAdd,
    'memory.fact.update': cmdFactUpdate,
    'memory.fact.delete': cmdFactDelete,
    'worldbook.get': cmdWorldbookGet,
    'worldbook.library': cmdWorldbookLibrary,
    'worldbook.bind.list': cmdBindList,
    'worldbook.bind.set': (body) => cmdBindChange(body, 'set'),
    'worldbook.bind.add': (body) => cmdBindChange(body, 'add'),
    'worldbook.bind.remove': (body) => cmdBindChange(body, 'remove'),
    'worldbook.entry.list': cmdWorldbookEntryList,
    'worldbook.entry.add': cmdWorldbookEntryAdd,
    'worldbook.entry.update': cmdWorldbookEntryUpdate,
    'worldbook.entry.delete': cmdWorldbookEntryDelete,
    'worldbook.select.set': cmdWorldbookSelect,
    'worldbook.select.clear': (body) => cmdWorldbookSelect({ ...body, clear: true }),
    'worldbook.import': cmdWorldbookImport
  }

  async function handle(req, res, options = {}) {
    const started = Date.now()
    const url = new URL(req.url || '/', 'http://x')
    const mountPath = str(options.prefix ?? basePath)
    let pathname = url.pathname
    if (mountPath && pathname.startsWith(mountPath)) {
      pathname = pathname.slice(mountPath.length) || '/'
    }
    const ip = req.socket?.remoteAddress || ''
    // 防跨站：浏览器带来的 Origin 必须与 Host 同源（或本机回环），否则拒绝。
    // 纯命令行调用通常不带 Origin，不受影响。
    const origin = str(req.headers.origin)
    if (origin) {
      try {
        const o = new URL(origin)
        const selfHost = str(req.headers.host)
        const loopback = o.hostname === '127.0.0.1' || o.hostname === 'localhost' || o.hostname === '::1'
        if (!loopback && o.host !== selfHost) {
          return sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '跨站请求被拒绝' })
        }
      } catch {
        return sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'Origin 非法' })
      }
    }
    if (req.method === 'GET' && pathname === '/v1/health') {
      return sendJson(res, 200, { ok: true, service: 'narrative-anchor', version: pluginVersion, apiVersion: API_VERSION })
    }
    const header = str(req.headers.authorization)
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
    const tokenHeader = bearer || str(req.headers['x-na-token']).trim()
    if (!tokenOk(tokenHeader, token)) {
      return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Token 缺失或错误' })
    }
    if (req.method === 'GET' && pathname === '/v1/commands') {
      return sendJson(res, 200, {
        ok: true,
        apiVersion: API_VERSION,
        commands: Object.keys(commands).sort(),
        docs: 'docs/public/EXT_API.md'
      })
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, code: 'UNSUPPORTED', message: '只支持 POST /v1/execute 或 POST /v1/<command>' })
    }
    let body = {}
    try {
      body = await readBody(req)
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, code: err.code || 'INVALID_ARGUMENT', message: err.message })
    }
    let pathCommand = ''
    if (pathname.startsWith('/v1/') && pathname !== '/v1/execute') {
      try {
        pathCommand = decodeURIComponent(pathname.slice(4))
      } catch {
        return sendJson(res, 400, { ok: false, code: 'INVALID_ARGUMENT', message: '路径编码非法' })
      }
    }
    const command = str(body.command || pathCommand).trim()
    const requestId = str(body.requestId || req.headers['x-request-id']).trim()
    const actor = str(body.actor || req.headers['x-na-actor'] || 'external').slice(0, 80)
    if (!command) {
      return sendJson(res, 400, { ok: false, code: 'INVALID_ARGUMENT', message: '缺少 command' })
    }
    // issue #10：命令名先过字符白名单，再用自身属性查找，双重堵住原型属性（toString/constructor）绕过
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(command)) {
      return sendJson(res, 400, { ok: false, code: 'UNSUPPORTED', command, message: `未知命令: ${command}` })
    }
    // issue #10：命令查找只认自身属性，避免 toString/constructor 等原型属性绕过白名单
    const handler = Object.hasOwn(commands, command) ? commands[command] : undefined
    if (!handler) {
      return sendJson(res, 400, { ok: false, code: 'UNSUPPORTED', command, message: `未知命令: ${command}` })
    }
    try {
      const result = await handler(body)
      const payload = {
        ok: true,
        command,
        requestId: requestId || undefined,
        sessionId: str(body.sessionId) || undefined,
        rev: result.rev,
        // issue #16：世界书系列处理器把 dryRun 放在 data 内，顶层统一取请求体语义
        dryRun: body.dryRun === true,
        data: result.data
      }
      appendAudit(dataDir, {
        ts: new Date().toISOString(),
        actor,
        ip,
        command,
        requestId: requestId || null,
        sessionId: str(body.sessionId) || null,
        dryRun: body.dryRun === true,
        ok: true,
        rev: result.rev || null,
        ms: Date.now() - started
      })
      return sendJson(res, 200, payload)
    } catch (err) {
      const apiErr = err instanceof ApiError ? err : new ApiError('INTERNAL', err?.message || String(err), 500)
      appendAudit(dataDir, {
        ts: new Date().toISOString(),
        actor,
        ip,
        command,
        requestId: requestId || null,
        sessionId: str(body.sessionId) || null,
        dryRun: body.dryRun === true,
        ok: false,
        code: apiErr.code,
        ms: Date.now() - started
      })
      if (!(err instanceof ApiError)) log('ext-api: 未预期异常', err)
      return sendJson(res, apiErr.status || 500, {
        ok: false,
        command,
        requestId: requestId || undefined,
        code: apiErr.code,
        message: apiErr.message,
        details: apiErr.details
      })
    }
  }

  /**
   * 宿主 webServer 挂载后调用：记录实际端口并写发现文件。
   * 不监听、不占端口——所有请求由宿主的 HTTP 服务转发进来。
   */
  function announce({ port = 0, prefix = basePath } = {}) {
    if (config.extApiEnabled === false) return
    actualPort = Number(port) || 0
    basePath = str(prefix) || basePath
    startedAt = Date.now()
    writeDiscovery(dataDir, {
      version: API_VERSION,
      service: 'narrative-anchor',
      transport: 'host-webserver',
      url: actualPort ? `http://${host}:${actualPort}${basePath}` : '',
      basePath,
      token,
      pid: process.pid,
      startedAt,
      pluginVersion,
      dataRoot: dataRoot()
    })
    log(`ext-api: mounted ${basePath} on host port ${actualPort || '?'} (discovery: ${join(dataDir, 'ext-api.json')})`)
  }

  function dispose() {
    // 只清理本进程写下的发现文件，避免误删新实例的发现文件
    try {
      const file = join(dataDir, 'ext-api.json')
      if (existsSync(file)) {
        const info = JSON.parse(readFileSync(file, 'utf-8'))
        if (Number(info?.pid) === process.pid) unlinkSync(file)
      }
    } catch { /* 忽略 */ }
  }

  function info() {
    return {
      url: actualPort ? `http://${host}:${actualPort}${basePath}` : '',
      port: actualPort,
      basePath,
      transport: 'host-webserver',
      startedAt,
      discovery: join(dataDir, 'ext-api.json')
    }
  }

  return { handle, announce, dispose, info, token, dataDir, commands: Object.keys(commands) }
}
