#!/usr/bin/env node
/**
 * narrative_anchor_submit 提交结构校验回归（v1.6.23）
 *
 * 验证：
 *  - memory/current_state/known_facts/free_slots 等容器类型非法时返回可重试错误，不静默接受；
 *  - 错误信息要求模型按 schema 修正后重新调用；
 *  - 校验失败不会把策略标记为完成（isComplete 保持 false，后台循环可继续重试）；
 *  - 合法对象提交在纠正后仍被正常接受。
 */
import { createAnchorStrategy } from '../lib/settlement/strategies.js'

let failures = 0
function check(name, cond, detail = '') {
  const mark = cond ? '✓' : '✗'
  if (!cond) failures++
  console.log(`${mark} ${name}${detail ? ' — ' + detail : ''}`)
}

let sidSeq = 0
function freshStrategy() {
  return createAnchorStrategy({ snapshot: { sessionId: `chat-test-shape-${++sidSeq}`, narrativeAnchor: undefined } })
}
async function submit(strategy, args) {
  return JSON.parse(await strategy.handle({ name: 'narrative_anchor_submit', arguments: args }))
}
function isShapeRejected(res) {
  return res.ok === false && res.retryable === true && typeof res.error === 'string' && /提交格式非法/.test(res.error) && /重新调用/.test(res.error)
}

// 1) 字符串化 memory（本次事故形态）：必须拒绝且保持可重试
{
  const s = freshStrategy()
  const res = await submit(s, {
    current_state: { location: '礼堂' },
    memory: JSON.stringify({ stm: [{ title: '礼堂落座', summary: 'Luna 在最后一排落座' }] })
  })
  check('字符串化 memory 被拒绝', isShapeRejected(res), res.error || JSON.stringify(res))
  check('错误指出 memory 必须是 JSON 对象', /memory 必须是 JSON 对象/.test(res.error || ''))
  check('字符串化 memory 不标记完成', s.isComplete() === false)
}

// 2) 顶层字符串化 known_facts
{
  const s = freshStrategy()
  const res = await submit(s, {
    known_facts: JSON.stringify([{ entry: 'Luna', summary: '特邀观众' }])
  })
  check('字符串化顶层 known_facts 被拒绝', isShapeRejected(res) && /known_facts 必须是数组/.test(res.error || ''), res.error || '')
  check('字符串化 known_facts 不标记完成', s.isComplete() === false)
}

// 3) memory.known_facts 字符串 / 非数组
{
  const s = freshStrategy()
  const res = await submit(s, {
    memory: { known_facts: JSON.stringify([{ entry: 'Luna', summary: '特邀观众' }]) }
  })
  check('字符串化 memory.known_facts 被拒绝', isShapeRejected(res) && /memory\.known_facts 必须是数组/.test(res.error || ''), res.error || '')
}

// 4) memory.stm 字符串 / 元素非对象
{
  const s1 = freshStrategy()
  const res1 = await submit(s1, { memory: { stm: JSON.stringify([{ title: 't', summary: 's' }]) } })
  check('字符串化 memory.stm 被拒绝', isShapeRejected(res1) && /memory\.stm 必须是数组/.test(res1.error || ''), res1.error || '')

  const s2 = freshStrategy()
  const res2 = await submit(s2, { memory: { stm: ['纯字符串条目'] } })
  check('memory.stm 元素非对象被拒绝', isShapeRejected(res2) && /memory\.stm\[0\] 必须是 JSON 对象/.test(res2.error || ''), res2.error || '')
}

// 5) memory.ltm_leaf / ltm_merge 类型错误
{
  const s1 = freshStrategy()
  const res1 = await submit(s1, { memory: { ltm_leaf: JSON.stringify({ summary: 'x', stm_indices: [0] }) } })
  check('字符串化 memory.ltm_leaf 被拒绝', isShapeRejected(res1) && /memory\.ltm_leaf 必须是 JSON 对象/.test(res1.error || ''), res1.error || '')

  const s2 = freshStrategy()
  const res2 = await submit(s2, { memory: { ltm_merge: [] } })
  check('数组化 memory.ltm_merge 被拒绝', isShapeRejected(res2) && /memory\.ltm_merge 必须是 JSON 对象/.test(res2.error || ''), res2.error || '')
}

// 6) current_state / 子数组类型错误
{
  const s = freshStrategy()
  const res = await submit(s, { current_state: '礼堂' })
  check('字符串化 current_state 被拒绝', isShapeRejected(res) && /current_state 必须是 JSON 对象/.test(res.error || ''), res.error || '')

  const s2 = freshStrategy()
  const res2 = await submit(s2, { current_state: { characters: 'Luna' } })
  check('current_state.characters 非数组被拒绝', isShapeRejected(res2) && /current_state\.characters 必须是数组/.test(res2.error || ''), res2.error || '')
}

// 7) free_slots.list 类型错误
{
  const s = freshStrategy()
  const res = await submit(s, { free_slots: { list: '0: 内容' } })
  check('字符串化 free_slots.list 被拒绝', isShapeRejected(res) && /free_slots\.list 必须是数组/.test(res.error || ''), res.error || '')
}

// 8) 非对象根参数
{
  const s = freshStrategy()
  const res = await submit(s, JSON.stringify({ memory: { stm: [{ title: 't', summary: 's' }] } }))
  check('字符串化根参数被拒绝', isShapeRejected(res) && /提交参数必须是 JSON 对象/.test(res.error || ''), res.error || '')
}

// 9) 校验失败后模型纠正为合法对象重交 → 接受并完成
{
  const s = freshStrategy()
  const bad = await submit(s, {
    memory: JSON.stringify({ stm: [{ title: '礼堂落座', summary: 'Luna 在最后一排落座' }] })
  })
  check('先提交非法格式被拒', isShapeRejected(bad))
  const good = await submit(s, {
    current_state: { location: '礼堂', characters: ['Luna'] },
    memory: { stm: [{ title: '礼堂落座', summary: 'Luna 在最后一排落座' }] }
  })
  check('纠正为对象后提交被接受', good.ok === true && good.accepted === true, JSON.stringify(good))
  check('纠正后策略标记完成', s.isComplete() === true)
  check('结果锚点包含 memory.stm', s.result().anchor?.memory?.stm?.length === 1)
}

// 10) 空对象提交（本轮无变化）仍被接受，不破坏既有行为
{
  const s = freshStrategy()
  const res = await submit(s, {})
  check('空对象提交仍被接受', res.ok === true && res.accepted === true, JSON.stringify(res))
  check('空对象提交后策略完成', s.isComplete() === true)
}

// 11) 顶层 known_facts 合法数组（既有归位兼容）仍被接受并归入 memory
{
  const s = freshStrategy()
  const res = await submit(s, {
    known_facts: [{ entry: 'Luna', summary: '特邀观众', keywords: ['Luna'] }]
  })
  check('顶层合法 known_facts 数组仍被接受', res.ok === true && res.accepted === true, JSON.stringify(res))
  check('顶层合法 known_facts 被归位到 memory', Array.isArray(s.result().anchor?.memory?.known_facts) && s.result().anchor.memory.known_facts.length === 1)
}

// 12) 未合并 STM 不足 6 条时提交 ltm_leaf：提示删除 ltm_leaf，而不是要求凑够 6 条
{
  const anchorWithOneStm = {
    memory: {
      stm: [{ title: '转校生到校初问候', summary: '已有的一条 STM', merged_into: null }],
      known_facts: [],
      ltm_tree: { nodes: {}, roots: [] }
    },
    meta: { settings: {} }
  }
  const s = createAnchorStrategy({ snapshot: { sessionId: 'chat-test-shape-ltm-leaf', narrativeAnchor: anchorWithOneStm } })
  const res = await submit(s, {
    current_state: { location: '保健室' },
    memory: {
      stm: [{ title: '多人义务指导开始', summary: '本轮事件' }],
      ltm_leaf: { title: '多人义务指导开始', summary: '合并摘要', keywords: ['露娜'], stm_indices: [0] }
    }
  })
  check('STM 不足 6 条时 ltm_leaf 被拒绝', res.ok === false && res.retryable === true, res.error || '')
  check('错误告知当前仅 1 条并明确不要提交 ltm_leaf', /未合并 STM 只有 1 条/.test(res.error || '') && /不要提交 memory\.ltm_leaf/.test(res.error || '') && /删除 memory\.ltm_leaf/.test(res.error || ''), res.error || '')
  check('错误不再要求凑 6 条', !/请一次合并至少 6 条/.test(res.error || ''))
  check('被拒后策略未完成', s.isComplete() === false)

  const fixed = await submit(s, {
    current_state: { location: '保健室' },
    memory: { stm: [{ title: '多人义务指导开始', summary: '本轮事件' }] }
  })
  check('删除 ltm_leaf 后重交被接受', fixed.ok === true && fixed.accepted === true, JSON.stringify(fixed))
  check('删除 ltm_leaf 后策略完成', s.isComplete() === true)
}

// 13) 未合并 STM 为 0 条时提交 ltm_leaf 也应被前置拒绝
{
  const anchorEmpty = {
    memory: { stm: [], known_facts: [], ltm_tree: { nodes: {}, roots: [] } },
    meta: { settings: {} }
  }
  const s = createAnchorStrategy({ snapshot: { sessionId: 'chat-test-shape-ltm-leaf-empty', narrativeAnchor: anchorEmpty } })
  const res = await submit(s, {
    memory: { ltm_leaf: { title: '空合并', summary: '无可用 STM', keywords: [], stm_indices: [0] } }
  })
  check('STM 为 0 条时 ltm_leaf 被拒绝并提示 0 条', res.ok === false && res.retryable === true && /未合并 STM 只有 0 条/.test(res.error || ''), res.error || '')
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures ? 1 : 0)
