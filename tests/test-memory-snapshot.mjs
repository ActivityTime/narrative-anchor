// 记忆快照离线单测（v1.3.3 对齐 v0.9.30「记录 → 下一轮世界书注入」链路）
//
// 旧版直接调用 registerForegroundSection 的 buildSection，而该 API 在 v1.x 已换成
// 官方 plugin-api v2 的 turnSection（只出当前状态/世界书），记忆快照改为 llm/stream
// 中间件现算后写入 injection-state（pending），由 worldbookSource 下一轮注入一次。
// 这里改为捕获真实的 llm/stream 中间件，走与线上一致的判定路径。
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { resolveTavernDataRoot } from '../lib/official-worldbook.js'
import { apply } from '../lib/index.js'
import { writeAnchor, readInjectionState } from '../lib/data-store.js'

const TMP = join(process.cwd(), 'ltmsnap-test-env')
rmSync(TMP, { recursive: true, force: true })
const dataRoot = join(TMP, 'harness', 'profile-data', 'tavern', 'data')
const chatId = 'chat-test1'
const sid = 'test-ltmsnap'
mkdirSync(join(dataRoot, 'resources', 'cards'), { recursive: true }) // resolveTavernDataRoot 校验候选目录必须含 resources/cards
mkdirSync(join(dataRoot, 'chats', chatId, 'snapshots'), { recursive: true })
writeFileSync(join(dataRoot, 'sessions.json'), JSON.stringify({ [sid]: chatId }))
writeFileSync(join(dataRoot, 'chats', chatId, 'snapshots', '0001.json'), JSON.stringify({ id: chatId, mode: 'story' }))

const SUM_A = '根节点A的摘要内容，讲述第一段重要前情，包含地点与人物变化。'
const SUM_B = '根节点B的摘要内容，描述最近发生的关键转折与角色决定。'
const SUM_T2 = '轮二的摘要，正文仍在上下文。'
const SUM_T3 = '轮三的摘要，正文已被压缩出上下文。'
const BODY_T2 = '第二轮的完整AI正文，这里有一段足够长的叙述文本用于在上下文中匹配检测。'.repeat(2)

// 锚点：LTM 两根（A 缺、B 在）+ 未合并 STM 两条
const anchor = {
  meta: { settings: { enabled: true }, turn_count: 4 },
  current_state: { time: '夜', location: '酒馆' },
  memory: {
    stm: [
      { id: 1, turn: 2, message_id: 'm2', time: '夜', location: '酒馆', summary: SUM_T2, merged_into: null },
      { id: 2, turn: 3, message_id: 'm3', time: '深夜', location: '小巷', summary: SUM_T3, merged_into: null }
    ],
    ltm_tree: {
      nodes: {
        1: { id: 1, depth: 1, summary: SUM_A, created_at: 1700000000000, children: [] },
        2: { id: 2, depth: 1, summary: SUM_B, created_at: 1700000100000, children: [] }
      },
      roots: [1, 2], next_id: 3
    },
    ltm_snapshot: { content: '旧预生成快照（不应再被注入）', turn: 1 },
    known_facts: [{ entry: '地图', summary: '酒馆位于城东。' }]
  }
}
// 先注入数据根再写锚点（issue #7 后路径为惰性解析，写入与后续读取必须落在同一数据根）
resolveTavernDataRoot(undefined, [dataRoot]) // 预热模块级缓存，避免 apply 内其他 effect 先缓存错值
writeAnchor(sid, anchor)

// mock ctx：捕获真实的 llm/stream 中间件（记忆快照在工作台/主 Agent 请求上被跳过）
let streamHandlers = []
const ctx = {
  effect: (fn) => { try { return fn() } catch (e) { console.log('[effect 忽略]', e.message) } },
  on: (event, fn) => { if (event === 'llm/stream') streamHandlers.push(fn); return () => {} },
  get: () => undefined
}
apply(ctx, { tavernDataRoot: dataRoot, debug: false })
if (streamHandlers.length === 0) { console.log('❌ 未捕获 llm/stream 中间件'); process.exit(1) }

let pass = 0, fail = 0
const check = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? '✓' : '✗') + ' ' + name) }
const msg = (text) => [{ role: 'assistant', content: [{ type: 'text', text }] }]
const run = (messages) => {
  for (const h of streamHandlers) h({ sessionId: sid, messages, purpose: undefined }, () => {})
  return readInjectionState(sid).pending || ''
}

// 场景1：首轮（冷却 0）——LTM A 缺席全文、B 在场只留 √、STM 不补
const t1 = run(msg(SUM_B + '\n' + BODY_T2))
check('产出记忆快照块', t1.includes('【Narrative Anchor · Memory Snapshot'))
check('不再注入预生成 ltm_snapshot.content', !t1.includes('旧预生成快照'))
check('LTM-A（不在上下文）注入全文', t1.includes(SUM_A))
check('LTM-B（已在上下文）只留 √ 行', /\[L1\] √/.test(t1) && !t1.includes(SUM_B))
check('冷却未满时不补 STM', !t1.includes(SUM_T3))

// 场景2：冷却满 5 轮——补注不在上下文的 STM；摘要已在上下文的跳过
// 注入当轮 pending 带 STM、冷却归零；下一轮 pending 会重算成不带 STM，故取注入当轮的快照
const CONV = msg(SUM_B + '\n' + SUM_T2 + '\n' + BODY_T2)
let t2 = ''
for (let i = 0; i < 8; i++) {
  const pending = run(CONV)
  if (pending.includes(SUM_T3)) { t2 = pending; break }
}
check('冷却满 5 轮后补注 STM turn3', t2.includes(SUM_T3))
check('摘要已在上下文的 STM turn2 跳过', !t2.includes(SUM_T2))

// 场景3：所有 LTM 根都在上下文 → 默认不含 LTM 行（skipAllPresentLtm）
const t3 = run(msg(SUM_A + '\n' + SUM_B))
check('LTM 全部在场时跳过 LTM 行', !t3.includes(SUM_A) && !t3.includes(SUM_B))

// 场景4：空 haystack（压缩后/读不到请求）→ LTM 全量全文、STM 保守跳过
const t4 = run([])
check('无证据时 LTM-A 全量注入', t4.includes(SUM_A))
check('无证据时 LTM-B 全量注入', t4.includes(SUM_B))
check('无证据时 STM 保守跳过', !t4.includes(SUM_T3))

rmSync(join(process.cwd(), 'data', 'anchors', 'test-ltmsnap.json'), { force: true })
rmSync(join(process.cwd(), 'data', 'anchors', 'injection-state-test-ltmsnap.json'), { force: true })
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
