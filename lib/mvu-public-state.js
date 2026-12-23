/**
 * NA 当前状态 × MVU 公共变量桥（2026-12-23）
 *
 * 在 MVU 消息变量 stat_data 下公开一个嵌套对象：
 *
 *   stat_data.narrative_anchor = {
 *     current_state: {
 *       time, world, location, characters, environment, items, focus, focus_full
 *     },
 *     current_state_owner: 'settlement' | 'external'
 *   }
 *
 * 可见性：
 *   - 插件通过 registerMvuController 将该命名空间标记为 codeOnly（llm:false, code:true）
 *     并加入 foregroundHidden；官方后台 MVU 结算不会把该对象投影给模型，前台正文提示
 *     也不会注入该对象及其更新提示。
 *   - 对象本身对宿主变量系统与外部程序完全可见，外部程序可自由读写；NA 只约定上述
 *     结构及 current_state_owner 的语义，具体兼容策略由使用者自行决定。
 *
 * 唯一源头（v1.6.16）：
 *   - 读取当前状态时永远优先取该对象的 current_state；只有变量不存在/无 current_state
 *     时才回退 NA 的版本化轮次存储或自持锚点文件。不注册变量监听或轮询。
 *
 * owner 语义：
 *   - settlement（默认；字段缺失或非法值均按此处理）：NA 后台结算维护 current_state；
 *     结算时以变量当前值为增量合并基线，落库后把本轮新状态写回该对象。
 *   - external：外部维护；NA 后台结算忽略模型提交的 current_state（其余锚点字段照常），
 *     且 after 阶段不覆盖该对象；变量改动在下次读取（前台注入 / 后台快照 / API）即刻生效。
 */

export const MVU_PUBLIC_NAMESPACE = 'narrative_anchor'
export const MVU_PUBLIC_OWNER_KEY = 'current_state_owner'
export const MVU_OWNER_SETTLEMENT = 'settlement'
export const MVU_OWNER_EXTERNAL = 'external'

/** 空当前状态（字段与 loadAnchor / turn-state 的默认值一致）。 */
export function emptyCurrentState() {
  return { time: '', world: '', location: '', characters: [], environment: [], items: [], focus: '', focus_full: '' }
}

function hasOwn(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

function listOf(value) {
  if (Array.isArray(value)) {
    return value
      .map(item => (typeof item === 'string' ? item : (item === undefined || item === null || typeof item === 'object') ? '' : String(item)).trim())
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    return value.split(/[,，、;\n]/).map(item => item.trim()).filter(Boolean)
  }
  return []
}

function applyStateFields(out, src) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return
  if (hasOwn(src, 'time')) out.time = textOf(src.time)
  if (hasOwn(src, 'world')) out.world = textOf(src.world)
  if (hasOwn(src, 'location')) out.location = textOf(src.location)
  if (hasOwn(src, 'characters')) out.characters = listOf(src.characters)
  if (hasOwn(src, 'environment')) out.environment = listOf(src.environment)
  if (hasOwn(src, 'items')) out.items = listOf(src.items)
  if (hasOwn(src, 'focus')) out.focus = textOf(src.focus)
  if (hasOwn(src, 'focus_full')) out.focus_full = textOf(src.focus_full)
  // 只写 focus 时清掉旧 focus_full，避免展示层优先显示旧的完整版；只写 focus_full 时同步到 focus 供注入使用。
  if (hasOwn(src, 'focus') && !hasOwn(src, 'focus_full')) out.focus_full = ''
  if (hasOwn(src, 'focus_full') && !hasOwn(src, 'focus')) out.focus = out.focus_full
}

/**
 * 归一化当前状态。raw 中显式存在的字段覆盖 base；未出现的字段保持 base（无 base 则空值）。
 * 外部维护对象的 current_state 视为完整权威值：调用方传 base=null 即可得到缺省补空的完整对象。
 */
export function normalizePublicCurrentState(raw, base = null) {
  const out = emptyCurrentState()
  applyStateFields(out, base)
  applyStateFields(out, raw)
  return out
}

export function hasMvuStatData(variables) {
  return Boolean(variables && typeof variables === 'object' && !Array.isArray(variables)
    && variables.stat_data && typeof variables.stat_data === 'object' && !Array.isArray(variables.stat_data))
}

/**
 * 从一份完整的 message variables 里读取公开对象。
 * @returns {null | {present: true, owner: 'settlement'|'external', ownerRaw: string|null,
 *   hasCurrentState: boolean, currentState: object|null, raw: object}}
 */
export function readMvuPublicState(variables) {
  if (!hasMvuStatData(variables)) return null
  const rawRoot = variables.stat_data[MVU_PUBLIC_NAMESPACE]
  if (!rawRoot || typeof rawRoot !== 'object' || Array.isArray(rawRoot)) return null
  const ownerRaw = rawRoot[MVU_PUBLIC_OWNER_KEY]
  const owner = ownerRaw === MVU_OWNER_EXTERNAL ? MVU_OWNER_EXTERNAL : MVU_OWNER_SETTLEMENT
  const rawState = rawRoot.current_state
  const hasCurrentState = Boolean(rawState && typeof rawState === 'object' && !Array.isArray(rawState))
  return {
    present: true,
    owner,
    ownerRaw: typeof ownerRaw === 'string' ? ownerRaw : null,
    hasCurrentState,
    currentState: hasCurrentState ? normalizePublicCurrentState(rawState) : null,
    raw: rawRoot
  }
}

/**
 * 生成写回用 variables：深拷贝整份变量，仅更新 stat_data.narrative_anchor，保留其他变量与
 * 对象内未知字段。owner 省略时沿用现有 owner，缺省 settlement。
 */
export function buildVariablesWithMvuPublicState(variables, currentState, owner) {
  const next = structuredClone(variables && typeof variables === 'object' ? variables : {})
  if (!next.stat_data || typeof next.stat_data !== 'object' || Array.isArray(next.stat_data)) next.stat_data = {}
  const prevRoot = next.stat_data[MVU_PUBLIC_NAMESPACE]
  const prevOwner = readMvuPublicState(variables)?.owner
  const effectiveOwner = owner === MVU_OWNER_EXTERNAL || owner === MVU_OWNER_SETTLEMENT
    ? owner
    : (prevOwner || MVU_OWNER_SETTLEMENT)
  const baseRoot = prevRoot && typeof prevRoot === 'object' && !Array.isArray(prevRoot) ? prevRoot : {}
  next.stat_data[MVU_PUBLIC_NAMESPACE] = {
    ...baseRoot,
    current_state: normalizePublicCurrentState(currentState),
    [MVU_PUBLIC_OWNER_KEY]: effectiveOwner
  }
  return next
}

/**
 * 读取当前显示的 MVU 轮次里公开的 NA 状态。
 *
 * 生成/结算中的最新轮优先读上一轮已落定变量（避免读到未提交状态）；最新轮已落定时读最新轮。
 * 回退/重新生成后由 getTurnState 指向当前显示的轮次，和正文版本保持一致。
 */
export async function readLatestMvuPublicState(tavern, gameId, turnHint) {
  if (!tavern || typeof tavern.getTurn !== 'function' || !gameId) return null
  const id = String(gameId)
  let state = null
  if (typeof tavern.getTurnState === 'function') {
    try { state = await tavern.getTurnState({ gameId: id }) } catch { state = null }
  }
  const candidates = []
  const add = value => {
    const n = Math.floor(Number(value))
    if (Number.isSafeInteger(n) && n > 0 && !candidates.includes(n)) candidates.push(n)
  }
  const latest = Number(state && state.turn) || 0
  if (latest > 0) {
    if (state.settled !== false) add(latest)
    else { add(latest - 1); add(latest) }
  }
  const hint = Number(turnHint) || 0
  if (hint > 0) {
    if (!state) add(hint)
    add(hint - 1)
  }
  for (const at of candidates) {
    let material = null
    try { material = await tavern.getTurn({ gameId: id, turn: at }) } catch { material = null }
    if (!material || !material.variables || typeof material.variables !== 'object') continue
    const pub = readMvuPublicState(material.variables)
    if (!pub) {
      // 未落定的最新轮可能还没有可读变量：继续尝试上一轮；已落定轮没有命名空间就是没有。
      if (latest > 0 && at === latest && state && state.settled === false) continue
      return null
    }
    return {
      ...pub,
      turn: at,
      textVersion: material.textVersion ? String(material.textVersion) : null,
      variables: material.variables
    }
  }
  return null
}

/** 用一份完整的 variables 快照把当前状态写回 MVU 公开对象。 */
export async function writeMvuPublicStateFromVariables(tavern, {
  gameId, turn, textVersion, variables, currentState, owner
} = {}) {
  if (!tavern || typeof tavern.setVariables !== 'function') return false
  if (!gameId || !hasMvuStatData(variables)) return false
  const at = Number(turn)
  const tv = textVersion ? String(textVersion) : ''
  if (!Number.isSafeInteger(at) || at <= 0 || !tv) return false
  try {
    const next = buildVariablesWithMvuPublicState(variables, currentState, owner)
    await tavern.setVariables({ gameId: String(gameId), turn: at, textVersion: tv, variables: next })
    return true
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[narrative-anchor] 写入 MVU 公共当前状态失败：', error && error.message || error)
    return false
  }
}

/**
 * 查找当前显示轮次最近一份可用 material（优先最新已落定轮，生成/结算中的最新轮取上一轮）。
 * 用于读取托管 owner 与切换 owner 时写回 setVariables。
 */
async function findLatestTurnMaterial(tavern, gameId, turnHint) {
  if (!tavern || typeof tavern.getTurn !== 'function' || !gameId) return null
  const id = String(gameId)
  let state = null
  if (typeof tavern.getTurnState === 'function') {
    try { state = await tavern.getTurnState({ gameId: id }) } catch { state = null }
  }
  const candidates = []
  const add = value => {
    const n = Math.floor(Number(value))
    if (Number.isSafeInteger(n) && n > 0 && !candidates.includes(n)) candidates.push(n)
  }
  const latest = Number(state && state.turn) || 0
  if (latest > 0) {
    if (state.settled !== false) add(latest)
    else { add(latest - 1); add(latest) }
  }
  const hint = Number(turnHint) || 0
  if (hint > 0) {
    if (!state) add(hint)
    add(hint - 1)
  }
  let fallback = null
  for (const at of candidates) {
    let material = null
    try { material = await tavern.getTurn({ gameId: id, turn: at }) } catch { material = null }
    if (!material || !material.variables || typeof material.variables !== 'object') continue
    const found = { turn: at, material }
    if (hasMvuStatData(material.variables)) return found
    if (!fallback) fallback = found
  }
  return fallback
}

/** 读取当前显示的 MVU 卡托管信息（供面板开关展示）。非 MVU 卡返回 mvu:false。 */
export async function readMvuPublicOwner(tavern, gameId, turnHint) {
  const found = await findLatestTurnMaterial(tavern, gameId, turnHint)
  if (!found) return { mvu: false, hasVariable: false, owner: MVU_OWNER_SETTLEMENT, turn: null }
  const pub = readMvuPublicState(found.material.variables)
  return {
    mvu: hasMvuStatData(found.material.variables),
    hasVariable: !!pub,
    owner: pub ? pub.owner : MVU_OWNER_SETTLEMENT,
    turn: Number(found.material.turn ?? found.turn) || null
  }
}

/**
 * 切换托管 owner：把 current_state_owner 写回最新已落定轮 MVU 变量。
 * 已有 current_state 保留不动；变量中尚无 current_state 时用 opts.currentState（或空状态）补齐。
 * 非 MVU 卡 / 无 textVersion 返回 false。
 */
export async function setMvuPublicOwner(tavern, gameId, owner, opts = {}) {
  if (!tavern || typeof tavern.setVariables !== 'function' || !gameId) return false
  const effective = owner === MVU_OWNER_EXTERNAL || owner === MVU_OWNER_SETTLEMENT ? owner : null
  if (!effective) return false
  const found = await findLatestTurnMaterial(tavern, gameId, opts.turn)
  if (!found || !hasMvuStatData(found.material.variables)) return false
  const pub = readMvuPublicState(found.material.variables)
  const fallback = opts.currentState && typeof opts.currentState === 'object' ? opts.currentState : emptyCurrentState()
  const currentState = pub && pub.currentState ? pub.currentState : normalizePublicCurrentState(fallback)
  const turn = Number(found.material.turn ?? found.turn)
  const textVersion = found.material.textVersion ? String(found.material.textVersion) : ''
  if (!turn || !textVersion) return false
  return await writeMvuPublicStateFromVariables(tavern, {
    gameId: String(gameId), turn, textVersion, variables: found.material.variables, currentState, owner: effective
  })
}

/**
 * 从 NA 侧（人工面板 / Ext API）修改当前状态后，把新值同步回最新已落定轮的 MVU 公开对象。
 * 保留现有 current_state_owner（external 仍是 external，不会被改成 settlement）。
 * 非 MVU 卡（无 stat_data）直接跳过。
 */
export async function syncMvuPublicStateFromNa(tavern, gameId, currentState, opts = {}) {
  if (!tavern || typeof tavern.setVariables !== 'function' || !gameId) return false
  try {
    const id = String(gameId)
    let at = Number(opts.turn) || 0
    let material = null
    if (at > 0) {
      try { material = await tavern.getTurn({ gameId: id, turn: at }) } catch { material = null }
    }
    if (!material) {
      const state = typeof tavern.getTurnState === 'function' ? await tavern.getTurnState({ gameId: id }) : null
      const latest = Number(state && state.turn) || 0
      if (latest > 0 && state?.settled !== false) {
        try { material = await tavern.getTurn({ gameId: id, turn: latest }) } catch { material = null }
        if (material) at = latest
      }
    }
    if (!material || !hasMvuStatData(material.variables)) return false
    const turn = Number(material.turn ?? at)
    const textVersion = material.textVersion
    if (!turn || !textVersion) return false
    return await writeMvuPublicStateFromVariables(tavern, {
      gameId: id,
      turn,
      textVersion,
      variables: material.variables,
      currentState,
      owner: undefined // 沿用现有 owner；`undefined` 会在 build 内回落 settlement
    })
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[narrative-anchor] 同步 MVU 公共当前状态失败：', error && error.message || error)
    return false
  }
}