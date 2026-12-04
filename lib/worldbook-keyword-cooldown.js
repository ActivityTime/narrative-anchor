/**
 * v1.3.5 · NA 关键词召回冷却（known_fact 条目专用）
 *
 * 目标语义（使用者指定）：
 *   1. 只有 worldbook-recalls 审计里 reason = keyword-* 的**真实关键词注入**才登记；
 *   2. 登记后 N 轮（默认 10）内该条目不参与关键词激活；
 *   3. 内容更新不解除冷却（不依赖 virtualEntryVersion / 内容哈希）；
 *   4. 上下文压缩后整体重置。
 *
 * 实现取向：纯标准 API，不写运行时状态、不改 chat。
 *   冷却期内的条目仍照常注册进世界书条目池，只把 keys / secondaryKeys 临时置空。
 *   DSHT 的 keywordEvaluation 判定 `matched = primary.length > 0`，keys 为空即不会被
 *   关键词激活；条目仍在池内，所以工具检索、常驻、人工 force 均不受影响。
 *
 * 轮次口径：worldbookEntries 的 entries 回调拿到的 turn 来自
 *   play-world-book.js:82 —— 最后一条 assistant 消息的 turn（即"已完成轮次"）。
 *   召回审计 operation.turn 是"正在准备的轮次"。故 current = completedTurn + 1。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { pluginDataDir, resolveTavernDataRoot } from './paths.js'
import { readInjectionState } from './data-store.js'

const SESSION_REF_NS = 'plugin:narrative-anchor/session/'
const STATE_FILE_NAME = 'worldbook-keyword-cooldown.json'
const EMPTY = new Set()

// chatId 映射缓存（sessions.json 很少变，按 mtime 失效）
const chatIdCache = new Map()
// 最新 operation 摘要缓存（按 worldbook-recalls/<chatId> 目录 mtime 失效）
const opCache = new Map()
// 冷却表文件缓存（按文件 mtime 失效）
let stateCache = null

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function chatIdFor(root, sessionId) {
  const file = join(root, 'sessions.json')
  let mtime = 0
  try { mtime = statSync(file).mtimeMs } catch { return '' }
  const hit = chatIdCache.get(sessionId)
  if (hit && hit.mtime === mtime) return hit.chatId
  const map = readJson(file)
  const chatId = map && typeof map === 'object' ? String(map[sessionId] || '') : ''
  chatIdCache.set(sessionId, { mtime, chatId })
  return chatId
}

/** 读该 chat 最新一条召回审计，抽出真实被关键词注入的 NA session 条目。 */
function latestKeywordOperation(root, chatId) {
  const dir = join(root, 'worldbook-recalls', chatId)
  let dirMtime = 0
  try { dirMtime = statSync(dir).mtimeMs } catch { return null }
  const hit = opCache.get(chatId)
  if (hit && hit.dirMtime === dirMtime) return hit.rec
  let files = []
  try { files = readdirSync(dir).filter(name => name.startsWith('operation-') && name.endsWith('.json')) } catch { return null }
  if (!files.length) { opCache.set(chatId, { dirMtime, rec: null }); return null }
  let latest = null
  for (const name of files) {
    const file = join(dir, name)
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { continue }
    if (!latest || mtime > latest.mtime) latest = { file, mtime }
  }
  const op = latest ? readJson(latest.file) : null
  if (!op) { opCache.set(chatId, { dirMtime, rec: null }); return null }
  const refs = []
  for (const entry of (Array.isArray(op.entries) ? op.entries : [])) {
    const ref = typeof entry?.ref === 'string' ? entry.ref : ''
    if (!ref.startsWith(SESSION_REF_NS)) continue
    // 只认关键词通道：forced / constant / requested 一律不算
    if (!String(entry?.reason || '').toLowerCase().startsWith('keyword')) continue
    refs.push(ref.slice(SESSION_REF_NS.length).replace(/^e/, ''))
  }
  const rec = { opId: String(op.operationId || ''), turn: Number(op.turn) || 0, refs }
  opCache.set(chatId, { dirMtime, rec })
  return rec
}

function loadState(file) {
  const mtime = existsSync(file) ? statSync(file).mtimeMs : 0
  if (stateCache && stateCache.file === file && stateCache.mtime === mtime) return stateCache.data
  const data = readJson(file) || {}
  if (!data.sessions || typeof data.sessions !== 'object') data.sessions = {}
  data.version = 1
  stateCache = { file, mtime, data }
  return data
}

function saveState(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
    stateCache = { file, mtime: statSync(file).mtimeMs, data }
  } catch { /* 冷却表写失败不阻断召回 */ }
}

/**
 * 清空某会话的冷却表（v1.3.5）。
 * 由 NA 压缩钩子主动调用：压缩发生时立即重置，不依赖 postCompaction 标志能否活到池回调。
 * 水位取「当前最新一条审计的轮次」，即压缩前最后一轮 —— 该轮及其以前永不回填。
 * @returns {boolean} 是否成功写入
 */
export function resetKeywordCooldown(sessionId) {
  const sid = String(sessionId || '')
  if (!sid) return false
  try {
    const root = resolveTavernDataRoot()
    if (!root) return false
    const chatId = chatIdFor(root, sid)
    const latest = chatId ? latestKeywordOperation(root, chatId) : null
    const file = join(pluginDataDir(), STATE_FILE_NAME)
    const state = loadState(file)
    state.sessions[sid] = {
      entries: {},
      clearedThrough: Number(latest?.turn) || 0,
      resetAt: Date.now(),
      resetReason: 'compaction'
    }
    saveState(file, state)
    return true
  } catch {
    return false
  }
}

/**
 * 返回本轮应被摘掉关键词的 anchorId 集合。
 * @param {string} sessionId 会话 id（即 worldbookEntries 的 gameId）
 * @param {number} completedTurn 已完成轮次号（entries 回调传入的 turn）
 * @param {number} rounds 冷却轮数，<= 0 表示关闭
 */
export function keywordCoolingIds(sessionId, completedTurn, rounds = 10) {
  const sid = String(sessionId || '')
  const done = Number(completedTurn)
  const span = Number(rounds)
  if (!sid || !Number.isFinite(done) || done <= 0 || !(span > 0)) return EMPTY
  const current = done + 1
  try {
    const root = resolveTavernDataRoot()
    if (!root) return EMPTY
    const chatId = chatIdFor(root, sid)
    if (!chatId) return EMPTY
    const file = join(pluginDataDir(), STATE_FILE_NAME)
    let state = loadState(file)
    let section = state.sessions[sid]
    let dirty = false

    const justReset = readInjectionState(sid).postCompaction === true
    if (justReset) {
      resetKeywordCooldown(sid)
      state = loadState(file)
      section = state.sessions[sid]
    }
    if (!section || typeof section !== 'object' || !section.entries || typeof section.entries !== 'object') {
      section = { entries: {} }
      state.sessions[sid] = section
      dirty = true
    }

    if (!justReset) {
      const cleared = Number(section.clearedThrough) || 0
      const latest = latestKeywordOperation(root, chatId)
      // operation.turn 是本轮准备号，必须严格早于本轮、且晚于重置水位，才视为"已注入"
      if (latest && latest.turn > cleared && latest.turn < current) {
        for (const id of latest.refs) {
          const prior = section.entries[id]
          if (!prior || Number(prior.turn) !== latest.turn) {
            section.entries[id] = { turn: latest.turn, at: Date.now(), opId: latest.opId }
            dirty = true
          }
        }
      }
    }

    const active = new Set()
    for (const [id, rec] of Object.entries(section.entries)) {
      const at = Number(rec?.turn) || 0
      // 注入于第 at 轮 → 第 at+1 .. at+span 轮冷却（含端点，正好 span 轮）
      if (at > 0 && current - at <= span) active.add(id)
      else { delete section.entries[id]; dirty = true }   // 过期清理，避免文件无限增长
    }
    if (dirty) saveState(file, state)
    return active.size ? active : EMPTY
  } catch {
    // 任何异常都退回"不冷却"，绝不阻断召回
    return EMPTY
  }
}

/** 调试/面板用：读某会话当前冷却表（不写盘）。 */
export function readKeywordCooldown(sessionId) {
  try {
    const file = join(pluginDataDir(), STATE_FILE_NAME)
    const data = loadState(file)
    const section = data.sessions[String(sessionId || '')]
    return section && typeof section === 'object' ? section : { entries: {} }
  } catch { return { entries: {} } }
}
