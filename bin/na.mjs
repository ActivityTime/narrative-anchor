#!/usr/bin/env node
/**
 * Narrative Anchor Ext API CLI
 *
 * 通过挂在 DSHT 宿主上的 Ext API（/narrative-anchor/ext + Bearer Token）读写 NA 数据。
 * 不自建端口；DSHT 在跑，接口就在。
 * 不直接改 JSON 文件；所有写操作走 NA 数据层与审计。
 *
 * 用法：
 *   na health
 *   na commands
 *   na snapshot --session <id>
 *   na state.patch --session <id> --data '{"location":"新地点"}'
 *   na call worldbook.entry.update --session <id> --data @patch.json --confirm
 */
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const HELP = `narrative-anchor ext CLI

用法:
  na <command> [options]
  na call <command> [options]

命令:
  health                  探活（无需 Token）
  commands                列出服务端命令
  snapshot                等价 snapshot.get
  state.get / state.patch
  route.get / route.patch
  prompt.get / prompt.set / prompt.reset
  memory.get / memory.stm.* / memory.ltm.* / memory.fact.*
  worldbook.get / worldbook.library / worldbook.bind.* / worldbook.entry.*
  worldbook.select.set / worldbook.select.clear / worldbook.import
  call <command>          直接调用任意服务端命令

参数:
  --session <id>          会话 ID
  --data <json|@file>     命令参数（JSON 或 JSON 文件）
  --url <url>             覆盖地址（可只写 http://127.0.0.1:3081，会自动补 /narrative-anchor/ext；可带 ?token=）
  --pin <pin>             dsh-pocket 访问密码（等价于在每个请求上追加 ?token=<pin>）
  --token <token>         覆盖发现文件中的 Token
  --discovery <path>      指定 ext-api.json
  --dry-run               只校验并预览，不落盘
  --confirm               高风险写操作确认
  --expected-rev <rev>    并发保护
  --request-id <id>       请求关联 ID
  --actor <name>          审计操作者名（默认 cli）
  --pretty / --compact    JSON 输出格式（默认 pretty）
  --timeout <ms>          请求超时（默认 30000）
  -h, --help              显示帮助
`

function fail(message) {
  console.error(message)
  process.exit(1)
}

function parseArgs(argv) {
  const flags = { _: [] }
  const valueFlags = new Set([
    'session', 'data', 'url', 'token', 'pin', 'discovery', 'expected-rev', 'request-id',
    'actor', 'timeout', 'key', 'value'
  ])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { flags.help = true; continue }
    if (!arg.startsWith('--')) { flags._.push(arg); continue }
    if (arg === '--pretty') { flags.pretty = true; continue }
    if (arg === '--compact') { flags.compact = true; continue }
    if (arg === '--dry-run') { flags['dry-run'] = true; continue }
    if (arg === '--confirm') { flags.confirm = true; continue }
    if (arg === '--no-content') { flags['no-content'] = true; continue }
    const eq = arg.indexOf('=')
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
    if (!valueFlags.has(key)) fail(`未知参数: ${arg}`)
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i]
    if (value === undefined) fail(`参数缺少值: --${key}`)
    flags[key] = value
  }
  return flags
}

function discoveryCandidates(explicit) {
  if (explicit) return [resolve(explicit)]
  const out = []
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  out.push(join(home, 'profile-data', 'tavern', 'data', 'plugin-data', 'narrative-anchor', 'ext-api.json'))
  out.push(join(home, 'harness', 'profile-data', 'tavern', 'data', 'plugin-data', 'narrative-anchor', 'ext-api.json'))
  if (process.env.DSH_TAVERN_DATA_DIR) {
    out.push(join(process.env.DSH_TAVERN_DATA_DIR, 'plugin-data', 'narrative-anchor', 'ext-api.json'))
  }
  return out
}

function splitExplicitUrl(url) {
  const raw = String(url || '').trim()
  if (!raw) return { url: '', query: '' }
  let parsed
  try {
    parsed = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`)
  } catch (err) {
    fail(`--url 不是合法地址: ${raw}\n${err.message}`)
  }
  let path = parsed.pathname.replace(/\/+$/, '')
  if (!/\/narrative-anchor\/ext$/.test(path)) path = path + '/narrative-anchor/ext'
  return {
    url: `${parsed.protocol}//${parsed.host}${path}`,
    query: parsed.search.replace(/^\?/, '')
  }
}

function withPinQuery(query, pin) {
  const p = String(pin || '').trim()
  if (!p) return query || ''
  const params = new URLSearchParams(query || '')
  params.set('token', p)
  return params.toString()
}

function readDiscovery(flags) {
  if (flags.url && flags.token) {
    const parts = splitExplicitUrl(flags.url)
    return { url: parts.url, token: flags.token, query: withPinQuery(parts.query, flags.pin) }
  }
  const candidates = discoveryCandidates(flags.discovery)
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const info = JSON.parse(readFileSync(file, 'utf-8'))
      if (!info?.url || !info?.token) continue
      const parts = flags.url ? splitExplicitUrl(flags.url) : { url: info.url.replace(/\/+$/, ''), query: '' }
      return {
        url: parts.url,
        token: flags.token || info.token,
        query: withPinQuery(parts.query, flags.pin),
        discovery: file
      }
    } catch { /* 尝试下一个候选 */ }
  }
  fail(
    '找不到 Ext API 发现文件。\n' +
    '请确认 NA 已启用 extApiEnabled 并重启 DSH，或显式传入 --url/--token。\n' +
    '候选路径:\n  ' + candidates.join('\n  ')
  )
}

function readData(flags) {
  const raw = flags.data
  if (raw === undefined) {
    const body = {}
    if (flags.key !== undefined) body.key = flags.key
    if (flags.value !== undefined) body.value = flags.value
    return body
  }
  if (raw.startsWith('@')) {
    const file = resolve(raw.slice(1))
    try { return JSON.parse(readFileSync(file, 'utf-8')) } catch (err) { fail(`读取 --data 文件失败: ${file}\n${err.message}`) }
  }
  try { return JSON.parse(raw) } catch (err) { fail(`--data 不是合法 JSON: ${err.message}`) }
}

async function request(flags, method, path, body) {
  const controller = new AbortController()
  const timeout = Number(flags.timeout) > 0 ? Number(flags.timeout) : 30000
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const qs = flags._query ? (path.includes('?') ? '&' : '?') + flags._query : ''
    const res = await fetch(flags._url + path + qs, {
      method,
      headers: {
        'Authorization': `Bearer ${flags._token}`,
        'Content-Type': 'application/json',
        'X-NA-Actor': flags.actor || 'cli'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = { ok: false, code: 'INTERNAL', message: text } }
    // pocket 的 401 是它自己的 {"error":"unauthorized"}，不是 NA 的应答。
    if (json && json.ok === undefined && json.error === 'unauthorized') {
      json = {
        ok: false,
        code: 'PIN_REQUIRED',
        message: 'dsh-pocket 拒绝访问：PIN 缺失或错误（用 --pin <访问密码>，或 --url 带 ?token=<PIN>）'
      }
    }
    return { status: res.status, json }
  } catch (err) {
    if (err.name === 'AbortError') fail(`请求超时（${timeout}ms）`)
    fail(`请求失败: ${err.message}`)
  } finally {
    clearTimeout(timer)
  }
}

function print(json, flags) {
  const pretty = flags.compact ? false : (flags.pretty !== false)
  console.log(JSON.stringify(json, null, pretty ? 2 : 0))
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help || flags._.length === 0) {
    console.log(HELP)
    process.exit(flags.help ? 0 : 1)
  }
  let command = flags._[0]
  if (command === 'call') {
    command = flags._[1]
    if (!command) fail('call 需要命令名')
  } else if (command === 'snapshot') {
    command = 'snapshot.get'
  }
  const discovery = readDiscovery(flags)
  flags._url = discovery.url
  flags._token = discovery.token
  flags._query = discovery.query

  if (command === 'health' || command === 'commands') {
    const path = command === 'health' ? '/v1/health' : '/v1/commands'
    const { status, json } = await request(flags, 'GET', path)
    print(json, flags)
    process.exit(status === 200 && json.ok ? 0 : 1)
  }

  const data = readData(flags)
  const body = {
    command,
    data: Object.keys(data).length > 0 ? data : undefined,
    sessionId: flags.session,
    dryRun: flags['dry-run'] === true,
    confirm: flags.confirm === true,
    expectedRev: flags['expected-rev'],
    requestId: flags['request-id'],
    actor: flags.actor || 'cli'
  }
  if (flags['no-content'] === true) body.includeContent = false
  if (flags.key !== undefined && body.data === undefined) {
    body.key = flags.key
    body.value = flags.value
  }
  const { status, json } = await request(flags, 'POST', '/v1/execute', body)
  print(json, flags)
  if (status !== 200 || json.ok !== true) process.exit(1)
}

main().catch((err) => fail(err?.stack || String(err)))
