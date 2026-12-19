/**
 * QuickInputs —— 快捷输入模板库（v0.9.37）
 *
 * 模板 = 名称 + 多行内容；全局存储（跨会话共享），供侧边栏一键插入聊天输入框。
 * 存储：<插件目录>/data/quick-inputs.json { items: [{ id, name, content, createdAt, updatedAt }] }
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pluginDataDir } from './paths.js'

// 惰性求值：避免在 config.tavernDataRoot 注入前固化目录（issue #7）。
function quickInputsFile() { return join(pluginDataDir(), 'quick-inputs.json') }

function ensureDir() {
  try { mkdirSync(pluginDataDir(), { recursive: true }) } catch { /* 忽略 */ }
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null
  return { ...item, visible: item.visible !== false }
}

function normalizeStore(parsed) {
  const base = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  const items = Array.isArray(base.items) ? base.items.map(normalizeItem).filter(Boolean) : []
  return { ...base, items }
}

export function loadQuickInputs() {
  try {
    return normalizeStore(JSON.parse(readFileSync(quickInputsFile(), 'utf-8')))
  } catch { return { items: [] } }
}

function writeStore(store) {
  ensureDir()
  const normalized = normalizeStore(store)
  writeFileSync(quickInputsFile(), JSON.stringify(normalized, null, 2), 'utf-8')
  return normalized
}

/** 勾选的模板才出现在输入框快捷弹出框；旧数据缺省视为勾选。 */
export function isQuickInputVisible(item) {
  return item?.visible !== false
}

export function saveQuickInput({ id, name, content, visible } = {}) {
  const cleanName = String(name || '').trim()
  if (!cleanName) throw new Error('模板名称不能为空')
  const store = loadQuickInputs()
  const now = Date.now()
  const hasVisible = typeof visible === 'boolean'
  let item = Array.isArray(store.items) ? store.items.find(t => t.id === id) : null
  if (item) {
    item.name = cleanName.slice(0, 80)
    item.content = String(content ?? '')
    item.visible = hasVisible ? visible : isQuickInputVisible(item)
    item.updatedAt = now
  } else {
    item = {
      id: randomUUID(), name: cleanName.slice(0, 80), content: String(content ?? ''),
      visible: hasVisible ? visible : true, createdAt: now, updatedAt: now,
    }
    store.items = Array.isArray(store.items) ? store.items : []
    store.items.push(item)
  }
  writeStore(store)
  return item
}

/** 批量/单条切换弹出框显示勾选；返回最新模板列表与变更数。 */
export function setQuickInputVisible(ids, visible) {
  const targets = new Set((Array.isArray(ids) ? ids : [ids]).map(id => String(id || '')).filter(Boolean))
  const store = loadQuickInputs()
  if (!targets.size || !store.items.length) return { items: store.items, changed: 0 }
  const next = visible !== false
  let changed = 0
  store.items = store.items.map(item => {
    if (!targets.has(item.id)) return item
    const current = isQuickInputVisible(item)
    if (current === next) return item
    changed += 1
    return { ...item, visible: next }
  })
  if (changed) writeStore(store)
  return { items: store.items, changed }
}

export function deleteQuickInput(id) {
  const store = loadQuickInputs()
  const before = Array.isArray(store.items) ? store.items.length : 0
  store.items = (store.items || []).filter(t => t.id !== id)
  writeStore(store)
  return store.items.length < before
}
