#!/usr/bin/env node
/**
 * 叙事锚定结算集成验证（v1.3.3 重写）
 *
 * 旧版依赖已删除的 lib/settlement/index.js（createAnchorSettlementProvider / 自建编排器），
 * 该编排器在去补丁化后整体移除，结算改由 DSHT 官方 settlement 通道 + createAnchorStrategy
 * 处理工具调用。这里改为验证现役链路：
 *   createAnchorStrategy.handle(read / submit) → 校验与合并 → applyAnchorSubmission 落库
 *   → writeAnchor 文件持久化，并核对轮号是否等于聊天楼层号。
 *
 * 用法: node test-skill/scripts/verify-settlement.mjs
 */
import { rmSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAnchorStrategy } from '../lib/settlement/strategies.js'
import { applyAnchorSubmission } from '../lib/settlement/store.js'
import { writeAnchor, readAnchor } from '../lib/data-store.js'
import { pluginDataDir } from '../lib/paths.js'

const SID = 'chat-test-verify'
const anchorDir = join(pluginDataDir(), 'anchors') // 与 data-store 实际落盘位置一致
for (const f of [`${SID}.json`, `injection-state-${SID}.json`]) {
  const p = join(anchorDir, f)
  if (existsSync(p)) rmSync(p)
}

let failures = 0
function check(name, cond, detail = '') {
    const mark = cond ? '✓' : '✗'
    if (!cond) failures++
    console.log(`${mark} ${name}${detail ? ' — ' + detail : ''}`)
}

// 模拟本局 chat：第 2 层正文已生成（楼层号 2）
const chat = {
  id: 'chat-test-verify',
  sessionId: SID,
  messages: [{ id: 'm2', role: 'assistant', turn: 2, content: [{ type: 'text', text: '杨婉站立于寝殿中央。' }] }]
}
const strategy = createAnchorStrategy({ snapshot: { sessionId: SID, narrativeAnchor: undefined } })

check('策略提供 read + submit 两个工具', strategy.tools().length === 2)
check('策略识别 read 调用', strategy.canHandle({ name: 'narrative_anchor_read', arguments: { query: '杨婉' } }))

// 1) 空锚点上的 read → 不应报错
const readEmpty = JSON.parse(await strategy.handle({ name: 'narrative_anchor_read', arguments: { query: '杨婉' } }))
check('空锚点 read 返回空结果而不是错误', readEmpty.ok === true && readEmpty.total === 0)

// 2) 校验：STM 一轮最多 1 条
const tooManyStm = JSON.parse(await strategy.handle({
  name: 'narrative_anchor_submit',
  arguments: { memory: { stm: [{ summary: 'A' }, { summary: 'B' }] } }
}))
check('STM 提交 2 条被判为可重试错误', tooManyStm.ok === false && tooManyStm.retryable === true)

// 3) 校验：ltm_leaf 缺 stm_indices 必须拒绝
const leafNoIdx = JSON.parse(await strategy.handle({
  name: 'narrative_anchor_submit',
  arguments: { memory: { ltm_leaf: { summary: '合并摘要' } } }
}))
check('ltm_leaf 缺 stm_indices 被判为可重试错误', leafNoIdx.ok === false && leafNoIdx.retryable === true)

// 4) 正常提交（current_state + stm + known_facts）
const submit = JSON.parse(await strategy.handle({
  name: 'narrative_anchor_submit',
  arguments: {
    current_state: { time: '戌时', world: '九霄', location: '寝殿', characters: ['杨婉'], environment: ['烛火'], items: ['玉簪'], focus: '杨婉在寝殿等待' },
    memory: {
      stm: [{ title: '寝殿独处', summary: '杨婉独处寝殿，回想白日之事。' }],
      known_facts: [{ entry: '杨婉', summary: '镇北侯之女，善剑。', keywords: ['杨婉'] }]
    }
  }
}))
check('正常提交被接受', submit.ok === true && submit.accepted === true)
check('提交后策略 isComplete', strategy.isComplete() === true)
check('fatalMissing 清空', strategy.fatalMissing() === '')

// 5) 落库（与 official-v2 提交后的处理同路径）
const resultAnchor = strategy.result().anchor
const merged = applyAnchorSubmission(chat, resultAnchor)
check('STM 落库 1 条', merged.memory.stm.length === 1)
check('STM 轮号 = 聊天楼层 2', merged.memory.stm[0].turn === 2, String(merged.memory.stm[0].turn))
check('meta.turn_count = 楼层 2', merged.meta.turn_count === 2, String(merged.meta.turn_count))
check('当前状态写入', merged.current_state.location === '寝殿' && merged.current_state.characters.includes('杨婉'))
check('known_facts 带 --2轮-- 段标记', /^--2轮--\n/.test(merged.memory.known_facts[0].summary), merged.memory.known_facts[0].summary.split('\n')[0])

// 6) 文件持久化 + 回读
check('writeAnchor 成功', writeAnchor(SID, merged) === true)
const reloaded = readAnchor(SID)
check('回读锚点与内存一致', reloaded && reloaded.memory.stm.length === 1 && reloaded.meta.turn_count === 2)

// 7) 第二轮：同层重新生成不前进；楼层 5 前进到 5
chat.messages.push({ id: 'm2b', role: 'assistant', turn: 2, content: [{ type: 'text', text: '重写后的第二层正文。' }] })
applyAnchorSubmission(chat, { memory: { stm: [{ summary: '同层重生成' }] } })
check('同层重生成轮次仍为 2', chat.narrativeAnchor.meta.turn_count === 2)
chat.messages.push({ id: 'm5', role: 'assistant', turn: 5, content: [{ type: 'text', text: '第五层正文。' }] })
applyAnchorSubmission(chat, { memory: { stm: [{ summary: '第五层事件' }] } })
check('跳到楼层 5 后轮次 = 5', chat.narrativeAnchor.meta.turn_count === 5)

// 收尾：清理测试文件
for (const f of [`${SID}.json`, `injection-state-${SID}.json`]) {
  const p = join(anchorDir, f)
  if (existsSync(p)) rmSync(p)
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures ? 1 : 0)
