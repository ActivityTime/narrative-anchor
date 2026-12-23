/**
 * 当前状态注入开关（2026-12-23）
 *
 * 配置位置：anchor.meta.settings.currentStateInject
 * 结构：
 * {
 *   foreground: boolean,   // 前台总开关：关闭后【当前状态】整段不注入前台正文请求
 *   background: boolean,   // 后台总开关：关闭后【当前状态】整段不注入后台结算快照/未填写提示
 *   fields: {
 *     time: { foreground: boolean, background: boolean },
 *     world: { foreground: boolean, background: boolean },
 *     location: { foreground: boolean, background: boolean },
 *     environment: { foreground: boolean, background: boolean },
 *     characters: { foreground: boolean, background: boolean },
 *     items: { foreground: boolean, background: boolean },
 *     focus: { foreground: boolean, background: boolean }
 *   }
 * }
 *
 * 默认全开：旧数据没有 currentStateInject 字段时，行为与原版一致。
 */

export const CURRENT_STATE_INJECT_FIELDS = [
  { key: 'time', label: '时间' },
  { key: 'world', label: '世界' },
  { key: 'location', label: '地点' },
  { key: 'environment', label: '环境' },
  { key: 'characters', label: '在场人物' },
  { key: 'items', label: '关键物品' },
  { key: 'focus', label: '叙事备忘' }
]

const FIELD_KEYS = CURRENT_STATE_INJECT_FIELDS.map(f => f.key)

/** 将任意输入归一化为完整的 currentStateInject 配置（缺省全部 true）。 */
export function normalizeCurrentStateInject(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const srcFields = src.fields && typeof src.fields === 'object' && !Array.isArray(src.fields) ? src.fields : {}
  const fields = {}
  for (const key of FIELD_KEYS) {
    const f = srcFields[key] && typeof srcFields[key] === 'object' && !Array.isArray(srcFields[key]) ? srcFields[key] : {}
    fields[key] = {
      foreground: f.foreground !== false,
      background: f.background !== false
    }
  }
  return {
    foreground: src.foreground !== false,
    background: src.background !== false,
    fields
  }
}

/** 读取锚点上的当前状态注入配置（缺省全开）。 */
export function currentStateInjectOf(anchor) {
  const settings = anchor && anchor.meta && anchor.meta.settings
  return normalizeCurrentStateInject(settings ? settings.currentStateInject : null)
}

/**
 * 按注入面格式化【当前状态】段。
 * - foreground：只输出开启（总开关 + 字段开关）且非空的字段，空字段省略；
 * - background：开启的字段固定输出，空字段用 unfilled 占位（保持结算快照结构稳定）。
 * 全部关闭或无内容时返回空串。
 */
export function formatCurrentStateSection(cs, rawCfg, mode = 'foreground') {
  const cfg = normalizeCurrentStateInject(rawCfg)
  const isBack = mode === 'background'
  if (isBack ? !cfg.background : !cfg.foreground) return ''
  const x = cs && typeof cs === 'object' ? cs : {}
  const f = cfg.fields
  const lines = []

  if (f.time[isBack ? 'background' : 'foreground']) {
    if (isBack) lines.push(`时间: ${x.time || 'unfilled'}`)
    else if (x.time) lines.push(`时间: ${x.time}`)
  }
  if (f.world[isBack ? 'background' : 'foreground']) {
    if (isBack) lines.push(`世界: ${x.world || 'unfilled'}`)
    else if (x.world) lines.push(`世界: ${x.world}`)
  }
  if (f.location[isBack ? 'background' : 'foreground']) {
    if (isBack) lines.push(`地点: ${x.location || 'unfilled'}`)
    else if (x.location) lines.push(`地点: ${x.location}`)
  }
  if (f.characters[isBack ? 'background' : 'foreground']) {
    const hasChars = Array.isArray(x.characters) && x.characters.length > 0
    if (isBack) lines.push(`在场人物: ${hasChars ? x.characters.join(', ') : 'unfilled'}`)
    else if (hasChars) lines.push(`在场人物: ${x.characters.join(', ')}`)
  }
  if (f.environment[isBack ? 'background' : 'foreground']) {
    const envEmpty = Array.isArray(x.environment)
      ? x.environment.length === 0
      : !x.environment
    if (isBack) {
      const envText = Array.isArray(x.environment) ? x.environment.join(',') : (x.environment || '')
      lines.push('主要环境: ' + (envEmpty || !envText ? 'unfilled' : envText))
    } else if (!envEmpty) {
      lines.push('主要环境: ' + (Array.isArray(x.environment) ? x.environment.join('、') : x.environment))
    }
  }
  if (f.items[isBack ? 'background' : 'foreground']) {
    const hasItems = Array.isArray(x.items) && x.items.length > 0
    if (isBack) lines.push(`关键物品: ${hasItems ? x.items.join(', ') : 'unfilled'}`)
    else if (hasItems) lines.push(`关键物品: ${x.items.join(', ')}`)
  }
  if (f.focus[isBack ? 'background' : 'foreground']) {
    if (isBack) lines.push(`叙事备忘: ${x.focus || 'unfilled'}`)
    else if (x.focus) lines.push(`叙事备忘: ${x.focus}`)
  }

  return lines.length > 0 ? '【当前状态】\n' + lines.join('\n') : ''
}

/**
 * 后台结算「当前状态未填写」提示：只检查开启后台注入的字段。
 * 后台总开关关闭时返回空数组（不催促填写不会注入的字段）。
 */
export function currentStateMissingLabels(anchor) {
  const cfg = currentStateInjectOf(anchor)
  if (!cfg.background) return []
  const cs = anchor && anchor.current_state && typeof anchor.current_state === 'object' ? anchor.current_state : {}
  const missing = []
  if (cfg.fields.time.background && !String(cs.time == null ? '' : cs.time).trim()) missing.push('时间')
  if (cfg.fields.world.background && !String(cs.world == null ? '' : cs.world).trim()) missing.push('世界')
  if (cfg.fields.location.background && !String(cs.location == null ? '' : cs.location).trim()) missing.push('地点')
  if (cfg.fields.characters.background && (!Array.isArray(cs.characters) || cs.characters.length === 0)) missing.push('在场人物')
  if (cfg.fields.environment.background && (!Array.isArray(cs.environment) || cs.environment.length === 0)) missing.push('环境')
  if (cfg.fields.items.background && (!Array.isArray(cs.items) || cs.items.length === 0)) missing.push('物品')
  return missing
}