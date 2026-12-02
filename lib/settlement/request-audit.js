/**
 * request-audit — NA 请求体审计（2026-10-09 / v2.4）
 *
 * 2026-12-02 v1.3.1「OOM 减负」重写：
 *  - 旧实现把每条请求的完整 messages/system/tools 用 JSON.parse(JSON.stringify(...)) 深拷贝后
 *    常驻内存缓冲（MAX_BUFFER=200），并在启动时回灌 100 条完整历史 —— 单个重型会话可把
 *    Electron 宿主堆吃穿（社区实测 exitCode 134）。本版彻底改为「元数据常驻 + 请求体落盘」：
 *      · 内存缓冲只保留轻量元数据（id/时间/模型/字符数/末条预览等，约数百字节/条）；
 *      · 完整请求体一次性序列化为字符串写入 records/<id>.json，面板展开时按需读取；
 *      · 启动只读 JSONL 尾部 N 行元数据，不再回灌任何完整上下文。
 *  - 钩子仍是 llm/stream waterfall，但只处理酒馆会话（tavern sessions.json）+ NA 后台前缀，
 *    不再把工作台、DSH 主 Agent 等非酒馆请求卷入缓冲（避免“全局拦截”放大内存）。
 *  - 只读不改，不影响瀑布链与结算主流程；所有写失败仅 console.error，不阻断。
 *
 * 退役条件（2026-10-10 记录）：官方 dsh-tavern main 已含 `67a4048c`——插件用 DSH agents
 * 建子 Agent 时只要 `meta.parentSession = gameId`，请求即自动记入该局请求记录（"完整上下文"
 * 可见，保留最近 30 轮）。当前本地运行时为固定版本（2.5.0 基础，未含该提交），
 * 本兼容层**必须保留**；待升级到含 67a4048c 的版本后再移除本文件与其注册点。
 */
import { mkdir, readFile, writeFile, readdir, stat, unlink, open } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { resolveTavernDataRoot, setTavernDataRoot, pluginLogDir, appendRotatingLog } from '../paths.js'

const MAX_BUFFER = 200 // 内存缓冲条数上限（仅元数据，单条约几百字节）
const MAX_DETAIL_FILES = 120 // 完整请求体文件上限（磁盘，按 mtime 淘汰最旧）
const SETTLE_PREFIX = 'na-background-' // v2.x 自建 agents 的旧前缀（历史记录兼容）
const BG_PREFIX = 'background-' // v3.0 官方 replaceSettlement 的后台会话前缀
const SAME_REQUEST_WINDOW = 5000 // 前台同一请求多次投影（tavern 模板递归重建）的合并窗口 ms
const HISTORY_LOAD_COUNT = 100 // 启动时从 JSONL 加载的元数据条数
const TAIL_READ_BYTES = 512 * 1024 // 启动只从 JSONL 尾部读这么多字节（避免整文件进内存）
const MAX_LEGACY_LINE = 1024 * 1024 // 旧格式整行（含完整 messages）超过此长度直接跳过
const MAX_PENDING_WRITES = 6 // 详细体写队列深度上限，超出则丢弃详细体（元数据仍保留）

// v3.6（2026-10-24）：舞台导演拦截哨兵 provider——installStageDirectorBlocker 命中时把
// options.provider 设为该值，请求在路由阶段失败（不触达模型）；本审计钩子据此跳过重复记录。
export const STAGE_DIRECTOR_BLOCKED_PROVIDER = '舞台导演请求已拦截（narrative-anchor）'

// v3.0：官方 replaceSettlement 后台结算的 sessionId 由 DSHT agents 管理（background- 前缀），
// 用 AsyncLocalStorage 在 settle 调用链内标记「当前是 NA 后台结算」，llm/stream 钩子据此捕获请求体。
const bgStore = new AsyncLocalStorage()

/** 提取最后一条 user 消息文本作为请求指纹（模板重建版的本轮输入应相同；独立请求输入不同）。 */
function lastUserText(messages) {
  const arr = Array.isArray(messages) ? messages : []
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i]
    if (!m || m.role !== 'user') continue
    const c = m.content
    if (typeof c === 'string') return c.slice(0, 200)
    if (Array.isArray(c)) {
      const t = c.map((b) => (b && (b.text || b.content)) || '').join('')
      if (t) return t.slice(0, 200)
    }
  }
  return ''
}

function str(value) {
  return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
}

/** 根据 sessionId 前缀、purpose 和 bgStore 判定请求类型（前端分组依据）。 */
function kindOf(sessionId, options) {
  const sid = str(sessionId)
  const purpose = options && options.purpose
  if (purpose === 'compaction') return 'compaction'
  if (purpose === 'candidate') return 'candidate'
  if (!!bgStore.getStore() || sid.startsWith(SETTLE_PREFIX) || sid.startsWith(BG_PREFIX)) return 'settlement'
  return 'body'
}

/** 用户数据根：优先插件配置，其次结构发现（launcher-settings.xml 的 DataDirectory）。
 *  不再 fallback 到 <homedir>/.dsh —— 该目录在本机并不存在，旧 fallback 恒失效，
 *  正是它逼出了原来那行硬编码的日志目录。无可用数据根时返回 ''，由调用方降级。 */
function resolveDataRoot(config) {
  if (config && config.tavernDataRoot) setTavernDataRoot(config.tavernDataRoot)
  return resolveTavernDataRoot() || ''
}

/** 序列化请求体：一次 JSON.stringify，signal 跳过、敏感键脱敏；不做深拷贝也不再 parse 回来。 */
function serializeRequest(options) {
  return JSON.stringify(options || {}, (key, value) => {
    if (key === 'signal') return undefined
    if (/^(authorization|proxy-authorization|cookie|set-cookie|.*api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password)$/i.test(key)) return '[REDACTED]'
    // Headers / Map 等带 entries() 的对象转普通对象，避免被序列化成 {}
    if (value && typeof value === 'object' && typeof value.entries === 'function' && typeof value.get === 'function') {
      try { return Object.fromEntries(value.entries()) } catch { return undefined }
    }
    return value
  })
}

/** 无法序列化（写队列拥塞时）的低成本字符数估算。 */
function estimateChars(options) {
  try {
    const msgs = Array.isArray(options && options.messages) ? options.messages : []
    let n = 0
    for (const m of msgs) n += JSON.stringify(m).length
    if (typeof options.system === 'string') n += options.system.length
    return n
  } catch { return 0 }
}

/** 从文件尾部读取最后 N 行（只加载元数据，避免把历史完整请求体读进内存）。 */
async function readTailLines(file, maxLines, maxBytes) {
  let fh
  try {
    fh = await open(file, 'r')
    const st = await fh.stat()
    const start = Math.max(0, st.size - maxBytes)
    const len = st.size - start
    if (len <= 0) return []
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, start)
    let text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    const lines = text.split('\n').filter(Boolean)
    return lines.slice(-maxLines)
  } catch { return [] } finally { try { await fh?.close() } catch { /* 忽略 */ } }
}

/** 只保留白名单字段，确保任何历史记录都不会把 messages/system/tools 带进内存缓冲。 */
function normalizeLoadedMeta(entry) {
  if (!entry || !entry.ts || !entry.sessionId) return undefined
  const state = entry.state && typeof entry.state === 'object' ? entry.state : {}
  return {
    id: str(entry.id) || ('legacy-' + str(entry.ts)),
    ts: Number(entry.ts) || 0,
    sessionId: str(entry.sessionId),
    kind: str(entry.kind) || 'body',
    blocked: entry.blocked === true,
    blockedProvider: entry.blockedProvider,
    provider: entry.provider,
    model: entry.model,
    temperature: entry.temperature,
    maxTokens: entry.maxTokens,
    purpose: entry.purpose,
    messageCount: Number(entry.messageCount) || 0,
    charCount: Number(entry.charCount) || 0,
    preview: str(entry.preview).slice(0, 200),
    turn: Number(entry.turn) || Number(state.turn) || 0,
    step: Number(entry.step) || Number(state.step) || 1,
    detail: entry.detail === false ? false : undefined,
  }
}

export function installRequestAudit(ctx, config = {}) {
  const buffer = []
  const dataRoot = resolveDataRoot(config)
  const logDir = config.logDir || pluginLogDir()
  const logFile = logDir ? join(logDir, 'na-request-log.jsonl') : ''
  const detailDir = logDir ? join(logDir, 'records') : ''

  // gameId → { turn, step }（由 replaceSettlement 包装注入 turn；options 本身不含轮次）
  const stateByGame = new Map()

  // 酒馆会话映射（sessions.json：sessionId → chatId）。只用来判断「这个请求是否属于酒馆」，
  // 防止把工作台 / DSH 主 Agent 等非酒馆请求也抓进来。
  let sessionLinks = {}
  let lastLinkLoadAt = 0
  const loadSessionLinks = (force) => {
    if (!force && Date.now() - lastLinkLoadAt < 5000) return
    lastLinkLoadAt = Date.now()
    try {
      const raw = readFileSync(join(dataRoot, 'sessions.json'), 'utf8')
      const parsed = JSON.parse(raw)
      const links = parsed && parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : parsed
      if (links && typeof links === 'object' && !Array.isArray(links)) sessionLinks = links
    } catch { /* sessions.json 不存在/损坏：保持上一次映射 */ }
  }
  loadSessionLinks(true)
  if (!Object.keys(sessionLinks).length) {
    console.warn('[narrative-anchor] request audit: sessions.json 不可用（dataRoot=' + (dataRoot || '空') + '），本次只记录 NA/后台会话请求；前台正文不会入库')
  }

  const isTavernSession = (sid) => Object.prototype.hasOwnProperty.call(sessionLinks, sid)

  /** 只记录酒馆会话与 NA 后台会话的请求；其他（工作台/主 Agent 等）直接跳过。 */
  function shouldRecord(sid, options) {
    if (!sid) return false
    if (sid.startsWith(SETTLE_PREFIX) || sid.startsWith(BG_PREFIX)) return true
    if (isTavernSession(sid)) return true
    // 新会话首次请求可能尚未写进 sessions.json：异步刷新映射（本次先跳过，避免误抓工作台）
    loadSessionLinks(false)
    return false
  }

  function setTurn(gameId, turn) {
    if (!gameId) return
    const key = str(gameId)
    const nextTurn = Math.max(0, Number(turn) || 0)
    const prev = stateByGame.get(key)
    stateByGame.set(key, { turn: nextTurn, step: prev && prev.turn === nextTurn ? (prev.step || 1) + 1 : 1 })
  }

  function stateOf(sessionId) {
    // v3.0：优先从 bgStore 取 gameId（官方结算 sessionId 带 background- 前缀，不含 gameId）；
    // 兼容旧版：sessionId 带 na-background- 前缀时剥离后查 stateByGame。
    const bg = bgStore.getStore()
    if (bg && bg.gameId) return stateByGame.get(str(bg.gameId)) || { turn: 0, step: 1 }
    const sid = str(sessionId)
    if (sid.startsWith(SETTLE_PREFIX)) return stateByGame.get(sid.slice(SETTLE_PREFIX.length)) || { turn: 0, step: 1 }
    return { turn: 0, step: 1 }
  }

  /** v3.0：在 NA 后台结算调用链内运行 fn，使 llm/stream 钩子能识别并记录请求体。 */
  function runBackground(gameId, turn, fn) {
    return bgStore.run({ gameId: str(gameId), turn: Number(turn) || 0 }, fn)
  }

  // 详细体写队列：串行 + 深度上限，防止大量巨型请求体在内存中排队等待落盘。
  let writeChain = Promise.resolve()
  let pendingWrites = 0
  let writesSincePrune = 0

  async function pruneDetails() {
    if (!detailDir) return
    writesSincePrune++
    if (writesSincePrune < 10) return
    writesSincePrune = 0
    try {
      const names = await readdir(detailDir)
      if (names.length <= MAX_DETAIL_FILES) return
      const rows = await Promise.all(names.map(async (name) => {
        try { return { name, mtime: (await stat(join(detailDir, name))).mtimeMs } } catch { return undefined }
      }))
      const valid = rows.filter(Boolean).sort((a, b) => b.mtime - a.mtime)
      for (const row of valid.slice(MAX_DETAIL_FILES)) {
        try { await unlink(join(detailDir, row.name)) } catch { /* 忽略 */ }
      }
    } catch { /* 忽略 */ }
  }

  function enqueueDetail(meta, bodyJson) {
    if (!detailDir || !bodyJson) return
    if (pendingWrites >= MAX_PENDING_WRITES) { meta.detail = false; return } // 拥塞：丢弃详细体
    pendingWrites++
    const line = '{"meta":' + JSON.stringify(meta) + ',"request":' + bodyJson + '}'
    writeChain = writeChain
      .then(async () => {
        await mkdir(detailDir, { recursive: true })
        await writeFile(join(detailDir, meta.id + '.json'), line, 'utf8')
        await pruneDetails()
      })
      .catch((e) => console.error('[narrative-anchor] request detail write failed:', str((e && e.message) || e)))
      .finally(() => { pendingWrites-- })
  }

  const record = async (sessionId, options, opts = {}) => {
    const sid = str(sessionId)
    if (!sid || !options) return
    if (!opts.force && !shouldRecord(sid, options)) return
    const kind = opts.kind || kindOf(sid, options)
    const st = stateOf(sid)
    const preview = lastUserText(options.messages)

    // 详细体只在内存里活到落盘为止；写队列拥塞时不序列化，避免巨型字符串堆积。
    let bodyJson = ''
    if (pendingWrites < MAX_PENDING_WRITES) {
      try { bodyJson = serializeRequest(options) } catch { bodyJson = '' }
    }
    const charCount = bodyJson ? bodyJson.length : estimateChars(options)
    const meta = {
      id: Date.now().toString(36) + '-' + randomUUID().slice(0, 8),
      ts: Date.now(),
      sessionId: sid,
      kind,
      blocked: opts.blocked === true,
      blockedProvider: opts.blockedProvider,
      provider: options.provider,
      model: options.model,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      purpose: options.purpose,
      messageCount: Array.isArray(options.messages) ? options.messages.length : 0,
      charCount,
      preview,
      turn: st.turn,
      step: st.step,
      detail: bodyJson ? undefined : false,
    }

    // 前台正文：tavern 模板递归会重建 messages 并再次经过 llm/stream（同一请求多次投影）。
    // 仅当「本轮用户输入指纹」相同才视为同一请求的多次投影并合并（保留最后一次=最终发送版）；
    // 单轮多步的独立请求（世界书主动搜索、历史召回等）输入不同，不会被误合并。
    let replaced = false
    if (kind === 'body' && preview) {
      const now = meta.ts
      for (let i = buffer.length - 1; i >= 0; i--) {
        const prev = buffer[i]
        if (!prev || prev.sessionId !== sid || now - prev.ts >= SAME_REQUEST_WINDOW) break
        if (prev.preview && prev.preview === preview) {
          meta.id = prev.id // 复用 id：详细体文件覆盖写，避免遗留旧文件
          buffer[i] = meta
          replaced = true
        }
        break
      }
    }
    if (!replaced) buffer.push(meta)
    if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER)

    // 元数据落 JSONL（极小，重启后仍可列出请求清单）
    try {
      if (logFile) {
        await mkdir(logDir, { recursive: true })
        await appendRotatingLog(logFile, JSON.stringify(meta) + '\n', 'utf8', { maxBytes: 8 * 1024 * 1024, keep: 3 })
      }
    } catch (e) {
      console.error('[narrative-anchor] request audit write failed:', str((e && e.message) || e))
    }
    enqueueDetail(meta, bodyJson)
  }

  // 启动：只读 JSONL 尾部的元数据行（旧格式超长行直接跳过，绝不把完整上下文回灌内存）。
  ;(async () => {
    if (!logFile) return
    const lines = await readTailLines(logFile, HISTORY_LOAD_COUNT, TAIL_READ_BYTES)
    let loaded = 0
    let skipped = 0
    for (const line of lines) {
      if (line.length > MAX_LEGACY_LINE) { skipped++; continue }
      try {
        const meta = normalizeLoadedMeta(JSON.parse(line))
        if (meta) { buffer.push(meta); loaded++ }
      } catch { /* 跳过损坏行 */ }
    }
    if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER)
    // 同一请求多次投影会复用 id（详细体覆盖写），JSONL 可能留下同 id 多行：按 id 保留最后一条
    const dedup = []
    for (const item of buffer) {
      const at = dedup.findIndex((x) => x.id === item.id)
      if (at >= 0) dedup[at] = item
      else dedup.push(item)
    }
    buffer.length = 0
    buffer.push(...dedup)
    if (loaded || skipped) console.log('[narrative-anchor] request audit: loaded', loaded, 'metadata entries', skipped ? ('skipped ' + skipped + ' legacy oversized lines') : '')
  })().catch((e) => {
    console.log('[narrative-anchor] request audit: history metadata not loaded:', str((e && e.message) || e))
  })

  // 统一审计 waterfall：记录酒馆/NA 相关请求（压缩请求由 official-v2.js 专门记录，含 blocked 逻辑）。
  // kind 由 kindOf() 判定：body / settlement / candidate / compaction。
  ctx.on('llm/stream', function (options, next) {
    try {
      const sid = str(options && options.sessionId)
      if (!sid) return next(options)
      const purpose = options && options.purpose
      if (purpose === 'compaction') return next(options) // 压缩请求由 official-v2.js 记录（含 blocked 标记）
      if (options && options.provider === STAGE_DIRECTOR_BLOCKED_PROVIDER) return next(options) // 舞台导演拦截：由安装方单独记录 blocked
      if (shouldRecord(sid, options)) void record(sid, options, { kind: kindOf(sid, options) })
    } catch (e) {
      console.error('[narrative-anchor] request audit hook failed:', str((e && e.message) || e))
    }
    return next(options)
  }, { global: true })

  /** 按需读取单条完整请求体（面板展开时调用；不常驻内存）。 */
  async function detail(id) {
    const key = str(id)
    if (!detailDir || !/^[A-Za-z0-9_-]+$/.test(key)) return undefined
    try {
      const parsed = JSON.parse(await readFile(join(detailDir, key + '.json'), 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : undefined
    } catch { return undefined }
  }

  return {
    list(limit = 20) { return buffer.slice(-Math.max(1, Math.min(limit, MAX_BUFFER))) },
    path() { return logFile },
    detailDir() { return detailDir },
    setTurn,
    record,
    runBackground,
    detail,
  }
}
