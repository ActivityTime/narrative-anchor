# Narrative Anchor 外部接口（Ext API v1）

> 目标：让外部 AI / 其他插件通过**受控接口**读写 NA 数据与后台数据，不再直接改 JSON 文件。
> 传输：v1.5.0 起不再自建端口。Ext API 作为 `/narrative-anchor/ext` 前缀路由挂在 DSHT 宿主的 `webServer` 上——DSHT 在跑，接口就在。

## 1. 为什么挂在 `/narrative-anchor/ext`，而不是 `/api/narrative-anchor/*`

dsh web 的 Connection 插件会对 `/api/*` 与前端索引施加 Host/Origin 校验和浏览器会话认证（`/?token=` 换 Cookie，令牌每次进程启动都变）。匿名请求实测 401，外部 Agent 没有稳定凭证。

`ctx.webServer` 本身不包含认证；插件注册的自定义前缀路由由插件自己负责鉴权（官方文档：*载体本身不拥有 TLS、认证或 Origin 策略*）。因此：

- 挂载路径：`/narrative-anchor/ext`，**不在 `/api` 下**，避开宿主会话栅栏
- 复用宿主已在监听的端口，不新增监听、不需要再发现端口
- 鉴权由 NA 自持 Bearer Token 负责，Token 只存在插件数据目录
- 经过 dsh-pocket 访问时同样可用：pocket 把所有路径原样转发到宿主端口

## 2. 发现文件

挂载成功后写入：

```
<DSH_HOME>/profile-data/tavern/data/plugin-data/narrative-anchor/ext-api.json
```

内容：

```json
{
  "version": 1,
  "service": "narrative-anchor",
  "transport": "host-webserver",
  "url": "http://127.0.0.1:3081/narrative-anchor/ext",
  "basePath": "/narrative-anchor/ext",
  "token": "…",
  "pid": 12345,
  "startedAt": 1760000000000,
  "pluginVersion": "1.5.0",
  "dataRoot": "<DSH_HOME>\\profile-data\\tavern\\data"
}
```

Token 同时保存在同目录 `ext-api-token`（首次启动生成，之后复用）。
CLI 默认读取发现文件；也支持 `--url` / `--token` 覆盖（`--url` 可只写 `http://127.0.0.1:3081`，CLI 会自动补 `/narrative-anchor/ext`）。

## 3. 鉴权

```http
Authorization: Bearer <token>
```

也接受 `X-NA-Token: <token>`。除 `GET /v1/health` 外，所有请求都必须带 Token。
Token 比较使用定长常量时间比较，避免时序侧信道。

## 4. 请求格式

统一入口（下例以宿主端口 3081 为例，实际端口见发现文件）：

```http
POST /narrative-anchor/ext/v1/execute
Content-Type: application/json
Authorization: Bearer <token>

{
  "command": "state.patch",
  "sessionId": "session-xxxx",
  "data": { "location": "冬木市·间桐邸" },
  "expectedRev": "a1b2c3d4e5f60708",
  "dryRun": false,
  "confirm": false,
  "requestId": "optional-idempotency-key"
}
```

也支持把命令放进路径：

```http
POST /narrative-anchor/ext/v1/state.patch
```

`GET /narrative-anchor/ext/v1/health` 与 `GET /narrative-anchor/ext/v1/commands` 用于探活和能力发现。

## 5. 响应格式

成功：

```json
{
  "ok": true,
  "command": "state.patch",
  "requestId": "optional-idempotency-key",
  "sessionId": "session-xxxx",
  "rev": "9f8e7d6c5b4a3210",
  "dryRun": false,
  "data": { }
}
```

失败：

```json
{
  "ok": false,
  "command": "state.patch",
  "requestId": "optional-idempotency-key",
  "code": "REV_CONFLICT",
  "message": "expectedRev 与当前版本不一致",
  "details": { "currentRev": "…" }
}
```

### 错误码

| code | HTTP | 含义 |
|---|---|---|
| `UNAUTHORIZED` | 401 | Token 缺失或错误 |
| `FORBIDDEN` | 403 | `Origin` 不是同源或本机回环（防跨站） |
| `INVALID_ARGUMENT` | 400 | 参数缺失/类型错误 |
| `SESSION_REQUIRED` | 400 | 需要 sessionId |
| `NOT_FOUND` | 404 | 会话/锚点/条目不存在 |
| `REV_CONFLICT` | 409 | `expectedRev` 不匹配（并发保护） |
| `CONFIRM_REQUIRED` | 409 | 高风险写操作未带 `confirm:true` |
| `UNSUPPORTED` | 400 | 命令或参数组合不支持 |
| `INTERNAL` | 500 | 未预期异常（已写审计） |

## 6. 并发、幂等与审计

- **版本号**：`rev` 是锚点 JSON 的 SHA-256 前 16 位。写操作可带 `expectedRev`，不匹配返回 409，避免外部 Agent 覆盖 DSHT 结算刚写入的数据。
- **dryRun**：`dryRun:true` 时执行同样的校验和计算，返回预览，不落盘。
- **requestId**：透传到响应与审计；当前版本不做去重缓存，调用方可据此关联日志。
- **审计**：每次调用追加到 `plugin-data/narrative-anchor/ext-api-audit.jsonl`，只记录命令、会话、rev、结果、耗时、来源 IP，不记录正文内容。文件超过 5 MB 自动轮转为 `.1`。

## 7. 命令清单

### 7.1 只读

| command | 说明 |
|---|---|
| `snapshot.get` | 一次性返回 anchor + current_state + prompts + stats + 世界书概览 |
| `session.list` | 列出有锚点/会话世界书的 sessionId |
| `state.get` | 当前状态（优先按轮版本） |
| `route.get` | 大纲路线 |
| `prompt.get` | 全局结算提示词 + 会话后台指导 |
| `memory.get` | STM / LTM 树 / 已知情报 / 伏笔库 |
| `memory.stm.list` | 短期记忆列表（含 merged_into） |
| `memory.ltm.tree` | LTM 树（nodes + roots） |
| `memory.facts.list` | 已知情报列表 |
| `worldbook.get` | 会话临时书 + 绑定书 + 官方书概览 |
| `worldbook.library` | 世界书库：`{standalone[], embedded[]}`（独立 JSON + 角色卡内嵌，含条目/启用/常驻计数） |
| `worldbook.bind.list` | 当前会话绑定/主动解除清单 |
| `worldbook.entry.list` | 按 scope 列条目（session/bound/official） |

### 7.2 锚点写入

| command | 说明 |
|---|---|
| `state.patch` | 合并当前状态字段；写入按轮版本 |
| `route.patch` | 合并大纲路线字段 |
| `prompt.set` | 设置提示词/后台开关；空串=恢复默认 |
| `prompt.reset` | 删除指定提示词键，恢复代码默认 |

`prompt.set` 支持的键：

- 全局：`settlePersona`、`settleTaskPrompt`、`backendSettleProtocol`
- 全局布尔：`blockBackgroundCompaction`、`deleteBackgroundSessionOnBlock`、`blockStageDirector`、`stripForegroundFrame`
- 会话：`backgroundGuide`

### 7.3 记忆写入

| command | 说明 |
|---|---|
| `memory.stm.add` | 追加一条 STM：`{turn, summary, title?}` |
| `memory.stm.update` | 按下标更新：`{index, patch:{summary,title,turn,merged_into}}` |
| `memory.stm.delete` | 删除一条/多条：`{indices:[…], confirm:true}` |
| `memory.ltm.addLeaf` | 由 STM 生成叶节点：`{summary, stmIndices, keywords?, title?}` |
| `memory.ltm.addNode` | 手工节点：`{summary, depth?, keywords?, title?}` |
| `memory.ltm.merge` | 合并同深度根节点：`{depth, summary, count?, keywords?, title?}` |
| `memory.ltm.node.update` | 更新节点文本：`{id, patch:{summary,title,keywords}}` |
| `memory.ltm.node.delete` | 删除节点：`{id, confirm:true}`（有子节点时必须 `force:true`） |
| `memory.fact.add` | 新增/覆盖已知情报：`{entry, summary, keywords?}` |
| `memory.fact.update` | 按 `entry` 更新，可改 `newEntry` |
| `memory.fact.delete` | 按 `entry` 删除，需 `confirm:true` |

### 7.4 世界书写入

| command | 说明 |
|---|---|
| `worldbook.bind.set` | 覆盖本会话绑定：`{books:[{kind, path 或 cardPath}]}` |
| `worldbook.bind.add` | 追加绑定 |
| `worldbook.bind.remove` | 解除绑定（同时记入 unboundGlobals） |
| `worldbook.entry.add` | 向会话临时书新增条目 |
| `worldbook.entry.update` | 更新条目：`scope=session` / `bound` / `official` |
| `worldbook.entry.delete` | 删除会话临时条目，需 `confirm:true` |
| `worldbook.select.set` | 设置“下一次回复”强制注入条目 |
| `worldbook.select.clear` | 清空强制注入选择 |
| `worldbook.import` | 导入世界书文档到会话临时书：`{doc,name}` |

`worldbook.import` 的 `doc` 是完整世界书 JSON 对象；`name` 仅用于显示/来源标记。

> 会话必须处于可精确匹配的状态（`chat.sessionId` / `chat.id` 或平台 session id）。
> 为避免写错卡片，Ext API 不使用“单会话兜底”；匹配不到时不会读写该会话的角色卡内嵌世界书。

**文件写保护**：`scope=bound` / `scope=official` 会改写用户世界书/角色卡工作副本。
`dryRun:true` 可先预览（无需 confirm）；真正落盘必须显式 `confirm:true`。
`scope=session` 只改 NA 的会话临时书，不动用户原始资产。

## 8. CLI

插件自带 `bin/na.mjs`（通过 profile junction 可直接运行）：

```powershell
node <DSH_HOME>\profiles\tavern\node_modules\narrative-anchor\bin\na.mjs health
node …\na.mjs snapshot --session session-xxxx
node …\na.mjs state.patch --session session-xxxx --data '{"location":"新地点"}'
node …\na.mjs memory.stm.add --session session-xxxx --data '{"turn":12,"summary":"…"}'
node …\na.mjs call worldbook.entry.update --session session-xxxx --data @patch.json --confirm
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--session <id>` | 会话 ID |
| `--data <json>` / `--data @file` | 命令参数 |
| `--url <url>` / `--token <token>` | 覆盖发现文件 |
| `--discovery <path>` | 指定 `ext-api.json` |
| `--dry-run` | 只校验并预览 |
| `--confirm` | 高风险写操作确认 |
| `--expected-rev <rev>` | 并发保护 |
| `--pretty` | 格式化 JSON |
| `--pin <pin>` | dsh-pocket 访问密码（自动追加 `?token=<pin>`） |

### 8.1 经 dsh-pocket 从局域网/手机访问

pocket 把 `/narrative-anchor/ext` 原样转发给宿主，但身份是**两层**：

1. **pocket 层**：`?token=<PIN>` 或一次 `POST /pocket-login` 换 `dsh_pocket_token` cookie
2. **NA 层**：`Authorization: Bearer <ext-api-token>`

pocket 会把自己的 `Host`/`Origin` 改写成 loopback 权威，所以 NA 的 Origin 同源校验不会误杀。

```powershell
# 地址 + PIN，CLI 自动补前缀
node …\na.mjs health --url http://<局域网IP>:3081 --pin ########
node …\na.mjs state.get --session <id> --url http://<局域网IP>:3081 --pin ########
```

```http
GET http://<局域网IP>:3081/narrative-anchor/ext/v1/health?token=<PIN>
Authorization: Bearer <ext-api-token>
```

> 注意：宿主的 `/api/*` 仍然需要宿主自己的会话 Cookie（pocket 会代注入），
> 而 `/narrative-anchor/ext` 只认 NA Token。不要混用这两个凭证。

> 安全提示：该前缀路由不在宿主的 `/api` 会话栅栏后面，**唯一的门是 NA 的 Bearer Token + pocket 的 PIN**。
> 若通过 pocket 公网隧道暴露，必须同时持有两者；不需要外部访问时，在设置里关掉 `extApiEnabled` 即可整体下线。

## 9. 外部 Agent 的建议边界

- **允许**：读 `snapshot.get`，写 `state.patch` / `route.patch` / `memory.*` / `prompt.set` / 会话临时世界书。
- **谨慎**：`worldbook.entry.update(scope=bound|official)` 会改用户原始资产，必须先 `dryRun` 再 `confirm`。
- **不建议**：外部 Agent 直接改聊天正文、快照文件、`anchors/*.json`；这些绕过版本号和审计。
- 外部 Agent 的“经验总结”建议写入 `memory.fact.add` 或 `prompt.set(backgroundGuide)`，保持数据在 NA 自己的模型内。
