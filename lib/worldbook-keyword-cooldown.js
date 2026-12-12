/**
 * v1.3.8 · NA 关键词召回冷却（known_fact 条目专用）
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
 *
 * v1.3.8 修正（v1.3.5 的登记竞态）：
 *   召回审计在本轮"准备中"就已落盘（status=prepared），而池回调也在同一阶段触发，
 *   所以按 mtime 只取"最新一条"时，读到的一律是本轮自己，`latest.turn < current`
 *   恒为假 —— 本轮的真实注入永远登记不上，只能等某次意外多余的池回调补登记。
 *   结果是连续推进时同一条目可以连着被注入多轮（实测连注 6 轮）。
 *   现在改为扫描「cleared < turn < current」窗口内的**全部**审计记录，逐条登记，
 *   同一 id 取最大 turn；与用户操作节奏完全解耦。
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
// 召回审计摘要缓存（覆盖写不更新目录 mtime，键必须带上文件数与最大文件 mtime）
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

/**
 * 列出该 chat 全部召回审计，逐条抽出真实被关键词注入的 NA session 条目。
 * 返回 [{ opId, turn, refs, mtime }]，按 turn 升序（同 turn 按落盘时间）。
 */
function keywordOperations(root, chatId) {
  const dir = join(root, 'worldbook-recalls', chatId)
  let dirMtime = 0
  try { dirMtime = statSync(dir).mtimeMs } catch { return [] }
  let names = []
  try { names = readdirSync(dir).filter(name => name.startsWith('operation-') && name.endsWith('.json')) } catch { return [] }
  if (!names.length) { opCache.set(chatId, { key: dirMtime + ':0:0', recs: [] }); return [] }

  // 目录 mtime 只在增删文件时变化；重复写入同一文件不会变，故键再带文件数与最大文件 mtime。
  let maxMtime = 0
  const files = []
  for (const name of names) {
    try {
      const st = statSync(join(dir, name))
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs
      files.push({ file: join(dir, name), mtime: st.mtimeMs })
    } catch { /* 读不到就跳过，不影响其余记录 */ }
  }
  const key = dirMtime + ':' + names.length + ':' + maxMtime
  const hit = opCache.get(chatId)
  if (hit && hit.key === key) return hit.recs

  const recs = []
  for (const { file, mtime } of files) {
    const op = readJson(file)
    if (!op) continue
    const turn = Number(op.turn) || 0
    if (turn <= 0) continue
    const refs = []
    for (const entry of (Array.isArray(op.entries) ? op.entries : [])) {
      const ref = typeof entry?.ref === 'string' ? entry.ref : ''
      if (!ref.startsWith(SESSION_REF_NS)) continue
      // 只认关键词通道：forced / constant / requested 一律不算
      if (!String(entry?.reason || '').toLowerCase().startsWith('keyword')) continue
      refs.push(ref.slice(SESSION_REF_NS.length).replace(/^e/, ''))
    }
    recs.push({ opId: String(op.operationId || ''), turn, refs, mtime })
  }
  // 同一 turn 若有多条（swipe / 重算），按落盘时间先后保留，后写者覆盖先写者
  recs.sort((a, b) => a.turn - b.turn || a.mtime - b.mtime)
  opCache.set(chatId, { key, recs })
  return recs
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
 * 清空某会话的冷却表。
 * 由 NA 压缩钩子主动调用：压缩发生时立即重置，不依赖 postCompaction 标志能否活到池回调。
 * 水位取「所有审计里最大的轮次」，即压缩前最后一轮 —— 该轮及其以前永不回填。
 * @returns {boolean} 是否成功写入
 */
export function resetKeywordCooldown(sessionId) {
  const sid = String(sessionId || '')
  if (!sid) return false
  try {
    const root = resolveTavernDataRoot()
    if (!root) return false
    const chatId = chatIdFor(root, sid)
    const ops = chatId ? keywordOperations(root, chatId) : []
    const clearedThrough = ops.reduce((max, op) => Math.max(max, Number(op.turn) || 0), 0)
    const file = join(pluginDataDir(), STATE_FILE_NAME)
    const state = loadState(file)
    state.sessions[sid] = {
      entries: {},
      clearedThrough,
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
      // 扫描窗口内全部审计：cleared < turn < current。
      // 不看"最新一条"——本轮审计在本轮准备阶段就已落盘，只取最新会永远跳过本轮。
      for (const op of keywordOperations(root, chatId)) {
        if (!(op.turn > cleared && op.turn < current)) continue
        for (const id of op.refs) {
          const prior = section.entries[id]
          // 同一 id 在多轮被注入时取最大轮次，避免补登更早的轮次反而缩短冷却窗口
          if (!prior || Number(prior.turn) < op.turn) {
            section.entries[id] = { turn: op.turn, at: Date.now(), opId: op.opId }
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
  } catch (e) {
    if (process.env.NA_COOL_DEBUG) console.error('[cool-debug]', e)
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