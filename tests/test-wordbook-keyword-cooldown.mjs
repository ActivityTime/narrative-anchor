/**
 * v1.3.5 已知情报条目关键词召回冷却 —— 逻辑验收
 *
 * 覆盖：
 *   1. 只登记 reason=keyword-* 的 session 池条目；forced / constant / bound 均不登记
 *   2. 冷却正好 span 轮（T37 注入 → T38..T47 冷却，T48 解冻）
 *   3. rounds=0 关闭
 *   4. 压缩钩子主动重置（resetKeywordCooldown），且压缩前审计不回填
 *   5. postCompaction 兜底重置（钩子未调用时的二次保障）
 *   6. 压缩后新一轮正常重新登记
 *
 * 运行：node tests/test-wordbook-keyword-cooldown.mjs
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

// import.meta.url 是 percent-encoded，中文路径必须经 fileURLToPath 还原
const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const tmp = fs.mkdtempSync(join(tmpdir(), 'na-cool-'))
const dataRoot = join(tmp, 'profile-data', 'tavern', 'data')
fs.mkdirSync(join(dataRoot, 'resources'), { recursive: true })
fs.mkdirSync(join(dataRoot, 'cards'), { recursive: true })

const paths = await import(pathToFileURL(join(PLUGIN, 'lib', 'paths.js')).href)
paths.setTavernDataRoot(dataRoot)
console.log('dataRoot 注入 =', paths.resolveTavernDataRoot())

const sid = 'session-test'
const chatId = 'chat-test'
fs.writeFileSync(join(dataRoot, 'sessions.json'), JSON.stringify({ [sid]: chatId }))
const recDir = join(dataRoot, 'worldbook-recalls', chatId)
fs.mkdirSync(recDir, { recursive: true })
fs.writeFileSync(join(recDir, 'operation-a.json'), JSON.stringify({
  turn: 37, operationId: 'op-a', entries: [
    { ref: 'plugin:narrative-anchor/session/eanchor-aaa', reason: 'keyword-bm25', score: 500 },
    { ref: 'plugin:narrative-anchor/session/eanchor-bbb', reason: 'forced', score: 400 },
    { ref: 'plugin:narrative-anchor/session/eanchor-ccc', reason: 'constant', score: 0 },
    { ref: 'plugin:narrative-anchor/bound/bound_1_1', reason: 'keyword-bm25', score: 300 }
  ]
}))

const { keywordCoolingIds, resetKeywordCooldown, readKeywordCooldown } =
  await import(pathToFileURL(join(PLUGIN, 'lib', 'worldbook-keyword-cooldown.js')).href)

const sleep = ms => new Promise(r => setTimeout(r, ms))
let pass = 0, fail = 0
const check = (name, got, want) => {
  const g = [...got].sort(), w = [...want].sort()
  const ok = JSON.stringify(g) === JSON.stringify(w)
  console.log(`${ok ? '✓' : '✗'} ${name} → ${JSON.stringify(g)}${ok ? '' : ' 期望 ' + JSON.stringify(w)}`)
  ok ? pass++ : fail++
}

check('T37 完成（current=38）：只登记真实关键词命中的 session 条目（forced/constant/bound 均排除）',
  keywordCoolingIds(sid, 37, 10), ['anchor-aaa'])
check('T38 完成：仍在冷却', keywordCoolingIds(sid, 38, 10), ['anchor-aaa'])
check('T46 完成（current=47，差 10）：仍冷却（端点含）', keywordCoolingIds(sid, 46, 10), ['anchor-aaa'])
check('T47 完成（current=48，差 11）：退冷', keywordCoolingIds(sid, 47, 10), [])
check('rounds=0：功能关闭', keywordCoolingIds(sid, 37, 0), [])

// —— 压缩钩子主动重置 ——
await sleep(30)
check('重新登记', keywordCoolingIds(sid, 38, 10), ['anchor-aaa'])
console.log('  压缩前冷却表:', JSON.stringify(readKeywordCooldown(sid).entries))
const okReset = resetKeywordCooldown(sid)
check('压缩钩子重置返回 true', [String(okReset)], ['true'])
const after = readKeywordCooldown(sid)
check('重置后冷却表清空', new Set(Object.keys(after.entries)), [])
check('水位 = 压缩前最后审计轮次 37', [String(after.clearedThrough)], ['37'])
check('压缩后池回调不回填压缩前审计', keywordCoolingIds(sid, 38, 10), [])

// —— postCompaction 兜底 ——
await sleep(30)
keywordCoolingIds(sid, 38, 10)
fs.writeFileSync(join(recDir, 'operation-b.json'), JSON.stringify({
  turn: 38, operationId: 'op-b', entries: [
    { ref: 'plugin:narrative-anchor/session/eanchor-ddd', reason: 'keyword-bm25' }
  ]
}))
await sleep(30)
keywordCoolingIds(sid, 39, 10)
console.log('  兜底前冷却表:', JSON.stringify(readKeywordCooldown(sid).entries))
const anchorsDir = join(dataRoot, 'plugin-data', 'narrative-anchor', 'anchors')
fs.mkdirSync(anchorsDir, { recursive: true })
fs.writeFileSync(join(anchorsDir, 'injection-state-' + sid + '.json'),
  JSON.stringify({ pending: null, stmCooldown: 0, postCompaction: true }))
await sleep(30)
check('postCompaction 兜底重置：清空且不回填', keywordCoolingIds(sid, 40, 10), [])

// —— 压缩后新一轮 ——
await sleep(30)
fs.writeFileSync(join(anchorsDir, 'injection-state-' + sid + '.json'),
  JSON.stringify({ pending: null, stmCooldown: 0, postCompaction: false }))
fs.writeFileSync(join(recDir, 'operation-c.json'), JSON.stringify({
  turn: 41, operationId: 'op-c', entries: [
    { ref: 'plugin:narrative-anchor/session/eanchor-eee', reason: 'keyword-bm25' }
  ]
}))
await sleep(30)
check('压缩后新轮次重新开始登记', keywordCoolingIds(sid, 41, 10), ['anchor-eee'])

// —— 内容更新不解除：两个轮次各自注入，互不影响，且都按自身轮次计时 ——
fs.writeFileSync(join(recDir, 'operation-d.json'), JSON.stringify({
  turn: 42, operationId: 'op-d', entries: [
    { ref: 'plugin:narrative-anchor/session/eanchor-fff', reason: 'keyword-bm25' }
  ]
}))
await sleep(30)
keywordCoolingIds(sid, 42, 10)
check('多轮各自计时：T41 与 T42 条目同时在冷却',
  keywordCoolingIds(sid, 43, 10), ['anchor-eee', 'anchor-fff'])
check('T51 完成（current=52）：T41 条目已退冷、T42 条目仅剩 0 轮',
  keywordCoolingIds(sid, 51, 10), ['anchor-fff'])
check('T52 完成（current=53）：两者全部退冷', keywordCoolingIds(sid, 52, 10), [])

console.log(`\n${pass} 通过 / ${fail} 失败`)
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
if (fail) process.exit(1)
