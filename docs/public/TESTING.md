# narrative-anchor 测试方案与关键指标

> 叙事锚定插件（narrative-anchor v0.6.x）的完整测试体系：静态 → 集成 → 真实闭环。
> 每次修改代码后按分层跑测试；发布或排查"后台提交无数据"类问题时跑 L2 真实闭环。

## 一、测试分层

| 层 | 通道 | 验证内容 | 何时跑 |
|---|---|---|---|
| L0 静态 | `node --check lib/*.js` | 语法、加载无错 | 每次改代码 |
| L1 集成 | `node scripts/verify-settlement.mjs` | 编排器全链路：shouldHandle → onToolCall → 策略 handle → updateChat 落库 | 每次改代码 |
| L2 真实闭环 | DSH gameplay API（局域网 cookie 通道） | 真实游玩轮次：后台工具注入 → LLM 实际调用 → submit 非兜底 → chat.narrativeAnchor 落库 | 发布 / 排查结算问题 |

### L1 集成验证（verify-settlement.mjs）

模拟 `provider.run(input)` 全链路，断言 12 项，全部通过后退出码 0：

- shouldHandle 命中（narrativeAnchor=true）
- posture_submit / narrative_anchor_read 返回 `{ok:true}`
- **narrative_anchor_submit 返回 `{ok:true,accepted:true}` 且不含"兜底"字样**（v0.6.4 核心：mountBackground execute 转发编排器，而非 fallback 兜底）
- anchor 对象非空，current_state / plot_route / memory.stm 保存正确
- chat.narrativeAnchor 落库，memory 形状为 store.js 直接字段（`memory.stm`，非提交形状的 `multi_level_memory`）

## 二、真实闭环测试流程（L2）

### 0. 代码修改后重启 DSH（必做）

DSH 对插件模块有**进程缓存**：junction 指向开发目录的 lib 代码修改，
运行中的进程不会重新加载（会继续跑旧逻辑，造成"改了没生效"的假象）。
因此**每次修改 narrative-anchor 的 lib 代码后，跑 L2 前必须先重启 DSH**。

重启命令（固化脚本）：

`
powershell -ExecutionPolicy Bypass -File scripts/restart-dsh.ps1
`

脚本行为：停止全部 DSH Desktop / DSH Tavern 进程 → 用 launcher
<DSHT 安装目录>\DSH Tavern.exe（工作目录 = 安装根）重新启动 →
轮询 127.0.0.1:43120 监听就绪（最多 90 秒）。

**关键坑（实测踩过）**：
- 禁止直接运行 untime-*/DSH Desktop.exe —— 会启动即退出（ExitCode=1）。
  正确入口是安装根目录的 launcher DSH Tavern.exe（如何启动.txt 明确说明）。
- 重启后 cookie / JWT 全部失效，L2 步骤 1 必须重新 pocket-login。
- 重启后插件日志/请求从新时间点开始；旧的测试会话（test-*）仍保留，可继续发轮。

### 前置条件

- DSH Desktop 正在运行（主端口 43120，局域网端口 3081）
- 局域网访问已开启，密码已知（默认 88888888）
- 目标人物卡存在（`gameplay.cards` 可见）

### 流程

```
1. 登录拿会话 cookie
   POST http://127.0.0.1:3081/pocket-login
   body: token=<局域网密码>   （必须带浏览器 UA header）
   → 成功后 CookieContainer 自动持有 dsh_pocket_token + dsh-auth-* JWT
   → 该 cookie 同时适用于主端口 127.0.0.1:43120

2. 校验主端口可达
   GET  http://127.0.0.1:43120/  → 200（len≈35004）

3. 建测试会话（真实游玩会话，非 mock）
   POST http://127.0.0.1:43120/api/dsh-tavern/gameplay.create
   body: { "cardName": "杨婉", "mode": "story", "userName": "你",
           "model": { "provider": "ark-doubao", "model": "ep-<接入点ID>" } }
   → 返回 sessionId=test-<uuid>、chat.id、backgroundTasks（narrativeAnchor=true 必须出现）

4. 发送消息触发一轮游玩
   POST .../gameplay.send
   body: { "sessionId": "...", "input": "一句简单的玩家行动" }
   → { ok:true, accepted:true }

5. 轮询结算状态（每 6s，最多 ~2 分钟）
   POST .../gameplay.state
   body: { "sessionId": "..." }
   → 观察 chat.settleStatus：idle → pending（busy=true，后台结算中）→ done / failed
   → settleError 为空即结算成功

6. 验证落库
   gameplay.state 返回的 chat.narrativeAnchor 必须存在且形状完整：
   plot_route{current_node,recap,next_scene,foreshadowing}
   current_state{time,world,location,characters,environment,items}
   memory{stm[](每条含 merged_into), ltm_tree{nodes,roots,next_id}, ltm_snapshot, known_facts[], foreshadow_library[]}
   meta{turn_count>=1}
```

### 请求格式注意

- gameplay API 的 body 是**纯 JSON**（非 RPC 信封），路径 `/api/dsh-tavern/gameplay.<method>`
- `gameplayRoute` 的 Origin 检查：无 Origin header 即放行（HttpClient 默认不带）
- `send` 前若 `chat.requiresBrowser=true` 会拒绝（该卡需要浏览器脚本运行时，纯 API 不可发）

## 三、关键指标（判定标准）

| # | 指标 | 通过标准 | 失败定位方向 |
|---|---|---|---|
| K1 | 工具注入 | `GET /api/narrative-anchor/list` 返回 registry.background 含 `narrative_anchor_read` / `narrative_anchor_submit` | 插件 registerBackgroundTool / 分派口 getBackgroundTools 合并 |
| K2 | LLM 实际调用 | 结算后 journals（`chat-*/journals/*.jsonl`）出现 tool-call（narrative_anchor_read → submit） | 协议文本 / 工具白名单 refreshConfiguredTools |
| K3 | submit 非兜底 | 工具返回 `{ok:true,accepted:true}`，**无"兜底接受"note** | mountBackground 注册的 execute 是否转发 `input.onToolCall` |
| K4 | 落库 | `chat.narrativeAnchor` 存在；stm 为本轮新事实（增量）、known_facts 合并、foreshadow_library 完整替换、turn_count 递增 | store.applyAnchorSubmission |
| K5 | 状态页显示 | `/api/narrative-anchor/*` 可读；客户端 tab（settings/status）有数据 | client.js 路由 / HTTP API |
| K6 | 无回归 | 同轮 posture 同步落库（lastSettle.posture=True）；变量开关组合正确（锚点独立于 MVU/姿势） | 编排器开关组合策略 |

## 四、已知边界（测试时注意）

1. **快照文件延迟**：`snapshots/*.json` 是延迟检查点，结算后未必立即含 narrativeAnchor；**`gameplay.state` 返回的运行时 chat 才是权威态**（chat.posture 同样）。
2. **cookie/JWT 动态**：每次登录动态签发（dsh_pocket_token + dsh-auth-*），进程重启或重新登录即变；每次测试会话需重新走步骤 1。
3. **model 参数**：create 的 model 需与后台模型一致（可从会话 `backgroundModelSelection` 或后台请求 JSON 实证，例 `ark-doubao / ep-20260913173404-tpqs8`）。
4. **requiresBrowser 卡**：MVU 复杂卡若 requiresBrowser=true，纯 API 无法 send；需换普通卡验证或浏览器路径。
5. **测试会话残留**：create 会在 `data/resources/automation/test-*.json` 留下 owner 记录；不影响正式数据，可定期清理。
6. **快照/内存分离**：`gameplay.state` 返回的 chat 是序列化视图，`chat.narrativeAnchor` 字段在结算完成后才出现；轮询节奏按 6s 即可，不必更密。

## 五、附：实测记录（2026-09-25 首次打通）

- 会话：`test-fea15bfa-18cd-49f6-a5f6-121ea01553b5`（chat-mufr97ts-ziwko4，杨婉卡）
- 结算：settleStatus=done、settleError 空、lastSettle.posture=True
- 落库样例：plot_route.current_node=「杨婉与傅君婥殿内对峙」；current_state 六字段完整；stm 4 条；known_facts 2 条；foreshadow_library 3 条；turn_count=1
- 结论：**三层卡点（工具未注入 → LLM 文本输出 → fallback 拦截）全部在真实游玩中解除**

## 六、v0.6.5 修复验证（2026-09-25 追加）

### 验证项（对应 references/026）

| 项 | 验证方式 | 状态 |
|---|---|---|
| L0 语法 | 
ode --check store.js / strategies.js / index.js | ✅ 3/3 OK |
| L1 集成 | 
ode scripts/verify-settlement.mjs | ✅ 12/12 全绿（submit 非兜底断言保持） |
| L2 第 3 轮真实闭环 | gameplay.send 第 3 轮（"你走到她面前蹲下，接过她手里的绷带，亲自替她包扎。"） | ✅ 结算连通：turn_count=3、stm 旧3+新4、known_facts=6、posture 同步 |
| LTM 生成 | 第 4 轮（重启后，v0.6.5 加载）：turn_count=4、stm=4（第 4 轮新事实）、**ltm=1（LLM 补交的 ltm_summary：『傅君婥潜入目的与杨婉的秘密交易达成关键转折』）**、known_facts=8 | ✅ 上限校验触发 → LLM 补交 ltm_summary → stm 清空 + LTM 压缩 + 新 stm；早期事实不丢失 |
| 非结算通道 | worldbook-filter 会话误调 submit（v0.6.5 fallback 已改明确报错） | ✅ 代码已改（无 onToolCall → 明确错误）；本轮结算未出现误调（fallback 报错后 LLM 停止调用） |

### 已知执行注意

- **DSH 插件模块有进程缓存**：junction 指向开发目录的代码修改需**重启 DSH** 才生效；
  重启前跑出的轮次走旧逻辑（可作为修复前对照样本）。
- 重启后第 4 轮验证要点（gameplay.state）：
  - chat.narrativeAnchor.memory.ltm 出现 LLM 生成的 ltm_summary 条目，
    或"【程序归档·LLM 未生成 LTM 的兜底】"条目；
  - stm 上限校验反馈（若 LLM 仍不带 ltm_summary，submit 返回 retryable 提示）。