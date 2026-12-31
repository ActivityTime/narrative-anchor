#!/usr/bin/env node
/**
 * narrative_anchor_submit 连续失败熔断回归（v1.6.24）
 * 验证 recordSubmitOutcome：
 *  - ok:false 连续累计，达到上限（默认 5）返回 exhausted:true 与不可重试错误；
 *  - 达到上限前返回原结果且 exhausted:false；
 *  - ok:true 重置计数；非 JSON / 非布尔 ok 的结果不计数也不重置；
 *  - 熔断错误包含最后一次错误信息。
 */
import { recordSubmitOutcome, MAX_SUBMIT_FAILURES } from '../lib/settlement/official-v2.js'

let failures = 0
function check(name, cond, detail = '') {
  const mark = cond ? '✓' : '✗'
  if (!cond) failures++
  console.log(`${mark} ${name}${detail ? ' — ' + detail : ''}`)
}

check('默认熔断上限为 5', MAX_SUBMIT_FAILURES === 5, String(MAX_SUBMIT_FAILURES))

const failText = JSON.stringify({ ok: false, retryable: true, error: 'stm_indices 至少要 6 条' })

// 1) 连续失败达到上限
{
  const active = { submitFailures: 0 }
  let gate
  for (let i = 1; i <= MAX_SUBMIT_FAILURES; i++) {
    gate = recordSubmitOutcome(active, failText)
    if (i < MAX_SUBMIT_FAILURES) {
      check(`第 ${i} 次失败未熔断`, gate.exhausted === false && gate.resultText === failText && active.submitFailures === i)
    }
  }
  check('第 5 次失败触发熔断', gate.exhausted === true && active.submitFailures === 5)
  const parsed = JSON.parse(gate.resultText)
  check('熔断结果为不可重试错误', parsed.ok === false && parsed.retryable === false)
  check('熔断错误说明连续失败次数', /已连续失败 5 次（上限 5）/.test(parsed.error || ''), parsed.error || '')
  check('熔断错误保留最后一次错误', /stm_indices 至少要 6 条/.test(parsed.error || ''), parsed.error || '')
}

// 2) 成功后重置失败计数
{
  const active = { submitFailures: 0 }
  recordSubmitOutcome(active, failText)
  recordSubmitOutcome(active, failText)
  check('两次失败计数为 2', active.submitFailures === 2)
  const okGate = recordSubmitOutcome(active, JSON.stringify({ ok: true, accepted: true }))
  check('成功结果不熔断且计数归零', okGate.exhausted === false && active.submitFailures === 0)
  // 重置后再失败 4 次仍未熔断
  let gate
  for (let i = 0; i < 4; i++) gate = recordSubmitOutcome(active, failText)
  check('重置后 4 次失败仍未熔断', gate.exhausted === false && active.submitFailures === 4)
}

// 3) 非 JSON / 无布尔 ok 的结果不计数
{
  const active = { submitFailures: 3 }
  const g1 = recordSubmitOutcome(active, 'plain text')
  const g2 = recordSubmitOutcome(active, JSON.stringify({ foo: 'bar' }))
  check('非 JSON 结果不计数不重置', g1.exhausted === false && active.submitFailures === 3)
  check('缺少布尔 ok 的结果不计数不重置', g2.exhausted === false && active.submitFailures === 3)
}

// 4) 自定义上限
{
  const active = { submitFailures: 0 }
  recordSubmitOutcome(active, failText, 2)
  const gate = recordSubmitOutcome(active, failText, 2)
  check('自定义上限 2 生效', gate.exhausted === true && active.submitFailures === 2)
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures ? 1 : 0)
