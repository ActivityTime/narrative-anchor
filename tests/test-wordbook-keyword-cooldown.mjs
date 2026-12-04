import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const PLUGIN = 'G:/Users/ACTIM/Downloads/工作目录/DSHT-prog-mine/DSH酒馆插件开发/narrative-anchor'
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
    { ref: 'plugin:narrative-anchor/bound/bound_1_1', reason: 'keyword-bm25', score: 300 }
  ]
}))

const { keywordCoolingIds, readKeywordCooldown } = await import(pathToFileURL(join(PLUGIN, 'lib', 'worldbook-keyword-cooldown.js')).href)
const sleep = ms => new Promise(r => setTimeout(r, ms))
let pass = 0, fail = 0
const check = (name, got, want) => {
  const g = [...got].sort(), w = [...want].sort()
  const ok = JSON.stringify(g) === JSON.stringify(w)
  console.log(`${ok ? '✓' : '✗'} ${name} → ${JSON.stringify(g)}${ok ? '' : ' 期望 ' + JSON.stringify(w)}`)
  ok ? pass++ : fail++
}

check('T37 完成（current=38）：只冷却真实关键词命中的 session 条目', keywordCoolingIds(sid, 37, 10), ['anchor-aaa'])
check('T38 完成：仍在冷却', keywordCoolingIds(sid, 38, 10), ['anchor-aaa'])
check('T45 完成（current=46，差 9）：仍在冷却', keywordCoolingIds(sid, 45, 10), ['anchor-aaa'])
check('T46 完成（current=47，差 10）：退冷', keywordCoolingIds(sid, 46, 10), [])
check('rounds=0：关闭', keywordCoolingIds(sid, 37, 0), [])

await sleep(30)
check('再次进入：重新登记', keywordCoolingIds(sid, 38, 10), ['anchor-aaa'])
await sleep(30)
const anchorsDir = join(dataRoot, 'plugin-data', 'narrative-anchor', 'anchors')
fs.mkdirSync(anchorsDir, { recursive: true })
fs.writeFileSync(join(anchorsDir, 'injection-state-' + sid + '.json'), JSON.stringify({ pending: null, stmCooldown: 0, postCompaction: true }))
await sleep(30)
check('压缩后重置：不回填压缩前审计', keywordCoolingIds(sid, 38, 10), [])
console.log('  重置记录:', JSON.stringify(readKeywordCooldown(sid)))
check('重置后表为空', new Set(Object.keys(readKeywordCooldown(sid).entries || {})), [])

await sleep(30)
fs.writeFileSync(join(anchorsDir, 'injection-state-' + sid + '.json'), JSON.stringify({ pending: null, stmCooldown: 0, postCompaction: false }))
fs.writeFileSync(join(recDir, 'operation-b.json'), JSON.stringify({ turn: 39, operationId: 'op-b', entries: [{ ref: 'plugin:narrative-anchor/session/eanchor-ccc', reason: 'keyword-bm25' }] }))
await sleep(30)
check('压缩后新一轮：重新开始登记', keywordCoolingIds(sid, 39, 10), ['anchor-ccc'])

console.log(`\n${pass} 通过 / ${fail} 失败`)
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
if (fail) process.exit(1)
