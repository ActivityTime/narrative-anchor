# DSHT 数据目录 · 上下文操作方案 · 姿势系统复用调研

> 日期：2026-09-27
> 数据根：`<DSH_HOME>\profile-data\tavern\data\`

---

## 一、用户数据目录全景（实测）

### 1.1 顶层结构

```
data/
├── chats/                    # 对话数据（快照 gz + 日志 jsonl）
├── worldbook-recalls/        # 世界书召回审计（每会话）
├── model-request-sessions/   # 模型请求会话（background-*.json 后台结算）
├── model-requests/           # 模型请求明细
├── resources/                # 工作副本（cards/worldbooks/materials/presets/scripts）
├── originals/                # 原始文件（cards/worldbooks）
├── scene-images/             # 生图
├── cards/                    # （旧）角色卡
├── cache/ · diffs/ · scripts/ · sources/ · skills/ · tools/ · automation/
├── chat-imports/ · legacy-id-storage/ · template-work/ · diagnostics/
└── 顶层文件：
    sessions.json             # 会话注册表（sid → chat 映射）
    index.json · card-organization.json · card-projection-revisions.json
    tavern-settings.json · tavern-extension-settings.json · tools.cordis.yml
    user-preference-profile.json   # 用户画像（10KB）
    update-status.json / update-diagnostics.jsonl   # 更新器状态
```

### 1.2 对话数据 `chats/chat-<ID>/`

```
chats/chat-muhvjg4c-a1ekgz/
├── snapshots/000000000001.json.gz    # 对话快照（gzip 压缩 JSON）
└── journals/000000000002-open.jsonl  # 事件日志（进行中）
```

**快照 JSON 关键字段**（实测 chat-muhvjg4c-a1ekgz）：

| 字段 | 内容 |
|---|---|
| `id` / `cardPath` / `cardName` | chat ID / 角色卡路径 / 卡名 |
| `sessionId` | DSH platform 会话 ID（插件按此匹配） |
| `messages[]` | 消息列表（role/text/sourceText/projectionText/displayText/turn/greeting/**sceneWorldbook**） |
| `posture` | **姿势字符串**（每轮结算更新；空 = 未产生） |
| `variables` | **MVU 变量数据**（stat_data，{} = 无 MVU） |
| `mvu` | `{enabled}` MVU 开关 |
| `backgroundTasks` | `{posture, characterDesign, variables, ledger, narrativeAnchor}` —— **四大后台任务开关，含我们插件的 narrativeAnchor** |
| `preparedWorldBook` / `preparedWorldBookContext` | 动态世界书快照 / 注入文本 |
| `openingWorldbookSnapshot` | 开场世界书 |
| `cardContextSnapshot` + `cardDefinitionSnapshot` | 卡上下文快照 |
| `timeline` | `{schemaVersion, branchId, revision, checkpoints, participants, operations}` 分支时间线 |
| `macroState` | 宏状态（userName/local/global） |
| `worldbookLibraryDigest` / `cardContentDigest` | 内容指纹 |

### 1.3 世界书召回审计 `worldbook-recalls/chat-<ID>/`

```
worldbook-recalls/chat-<ID>/
├── index.json                     # {version, records: [{path, turn, operationId, branchId, createdAt}]}
└── operation-<ID>.json            # 每次筛选的完整审计
```

**operation 审计结构**（实测 86 个有内容的操作）：

| 字段 | 内容 |
|---|---|
| `status` / `turn` / `chatId` / `sessionId` / `branchId` / `frameId` | 操作元信息 |
| `settings.cooldownTurns` | **冷却轮数（默认 10）** |
| `screening.candidateCount / estimatedTokens / thresholds{count:5, tokens:2000}` | 候选规模与阈值 |
| `screening.bm25` | **BM25 词面预筛**：`{ran, originalCount, retainedCount, thresholds, scores[{ref, score, keep}]}` |
| `entries[]` | **每个候选条目的完整评估**：`ref/title/constant/order/displayIndex/placement/priorityRank/scanDepth/reason(命中原因)/cooldown{readTurn,currentTurn,duration}/reasonLabel/rendering` |
| `outputs[]` | **实际选中注入**：`{ref, text, location:'foreground', requestContainsText}` |
| `dynamicRefs[]` | 动态引用 |
| `requestIds[]` | 关联请求 |

### 1.4 模型请求 `model-request-sessions/` + `model-requests/`

- `model-request-sessions/background-*.json`：**后台结算会话索引**（chatId 等）
- `model-requests/`：请求明细（前后台请求都记录）

### 1.5 我们插件产生的本地文件（实测）

```
narrative-anchor/data/                      # 插件自持数据（零 DSHT 依赖）
├── anchors/<sessionId>.json                # 叙事锚点数据（v0.6.6+，结算后写最新完整锚点）
├── session-worldbooks/<sessionId>.json     # 会话临时世界书（绑定/条目）
├── worldbook-combos.json                   # 会话世界书组合
└── merger-debug.log                        # 世界书合并调试日志
```

注意：插件经 junction 安装（node_modules/narrative-anchor → 开发目录），`data/` 实际落在开发目录。**锚点数据不在 DSHT 数据根内，插件完全自持**（`lib/data-store.js`）。

---

## 二、上下文操作方案（对组装动手的路径）

### 2.1 现有扩展点（已打补丁，可直接用）

**A. 前台 section 注入** — `context-planner.js`（[TEP-v0.3] + fix）

```
frameExtensions.buildForegroundSections({ chat, card, purpose })
  → [{ kind, position: afterPosture|beforeGuide|afterGuide|end, text }]
```

注入逻辑：body 组装顺序 = 基础 → 世界书 → 姿势 → guide → 卡信息 → 指令；扩展 section 插在姿势后/guide 前后/末尾；姿势 section 不存在时 afterPosture 兜底到末尾（[TEP-v0.3-fix]，我们已有）。**这是我们叙事锚点 section 的现有通道。**

**B. 后台结算扩展** — `mvu-background-settlement.js` `settleVariables`（index.js L2500 动态传 `extensions`）

```
getBackgroundExtensions() → 每次结算动态获取 → 插件注册后台工具
```

**这是我们后台锚点结算的现有通道（017 号修正的结论）。**

### 2.2 可干预的其他层（若要更深改组装）

| 层 | 机制 | 干预方式 | 侵入性 |
|---|---|---|---|
| 世界书筛选 | `worldbook-recalls` operation（bm25 预筛/冷却/阈值/输出） | 读审计实时掌握；改阈值/注入需改筛选代码或找回调 | 高 |
| 正文窗口 | 快照 `messages[]` / `journals/*.jsonl` | 读（实时性 ok，journals 追加式）；改写有风险 | 读安全 |
| chat 字段 | `posture`/`variables`/`preparedWorldBook` | 插件结算直接写（如姿势复用方案） | 低 |
| 提示词 section 顺序 | context-planner cardSections 顺序 | 扩展点 position 控制 | 低 |
| turn 编排 | `turn-orchestration.js` FRAME_INSTRUCTION_KIND | 已补丁（narrative-anchor → foreground.current-state slot） | 已有 |

### 2.3 结论

- **加内容**：扩展点 A/B 已够（锚点 section + 后台工具）。
- **改结构**（换顺序/换窗口/干预世界书）：扩展点 A 的 position 控制顺序；世界书深度干预需侵入筛选流程，**先读审计判断再动手**。
- **维护实时数据**：快照 gz 每轮更新、journals 追加——插件读 journals 可拿最新事件；快照 gz 是权威全量。

---

## 三、姿势系统函数复用分析

### 3.1 姿势系统本质（源码确认）

- **存储**：`chat.posture`（字符串，快照字段）
- **读**：`posture-context.js` → `postureForContext(chat, snapshot)`：
  ```js
  if (chat?.backgroundTasks?.posture === false || ...) return ''
  return typeof snapshot?.posture === 'string' ? snapshot.posture : ''
  ```
- **写**：后台结算 `settleVariables` → 姿势子 Agent 调用 `posture_submit` → `normalizePostureSubmission`（含宏展开 `resolveRuntimeMacroText`）→ `result.posture` → 写 `chat.posture`
- **注入**：context-planner `cardSections` → `{kind:'posture', text:'【现场 · 主要人物状态（每轮结算更新，务必与之一致）】'+posture}`

### 3.2 可复用的导出函数（直接 import）

| 函数 | 位置 | 用途 | 纯函数 |
|---|---|---|---|
| `postureForContext(chat, snapshot)` | `tavern-plugin/lib/domain/posture-context.js` | 读当前姿势（受开关影响） | ✅ |
| `normalizePostureSubmission(value, context)` | `.../posture-submission.js` | 校验+宏展开提交的姿势文本 | ✅ |
| `POSTURE_SUBMIT_TOOL` / `POSTURE_SUBMIT_TOOL_NAME` | 同上 | 工具定义（若要走工具通道） | ✅ |

插件与 DSHT 同处 profile node_modules（junction），可裸 import（`import { postureForContext } from 'dsh-tavern-plugin/lib/domain/posture-context.js'`），但**强耦合 DSHT 内部路径，更新可能破坏**——封装 try/catch + 等价实现兜底。

### 3.3 关键陷阱：开关门闩

`postureForContext` 在 `backgroundTasks.posture === false` 时**直接返回 ''**——意味着：

- **想复用姿势的前台注入通道（【现场 · 主要人物状态】section）→ 必须保持 posture 开关开**
- 但开关开着 → DSHT 每轮派姿势子 Agent 结算（我们批判过的 token 浪费）
- **想省 token（关姿势）→ 姿势注入通道也断了**，除非改 posture-context.js（侵入）或自己注入等价 section

### 3.4 方案矩阵

| 方案 | 做法 | 姿势注入通道 | token 成本 | 侵入性 |
|---|---|---|---|---|
| A 纯接管 | 关姿势 + 插件自己写 chat.posture + 自己注入"现场状态" section（kind 自定） | 不复用（自建） | 省（无子 Agent） | 低（扩展点内） |
| B 复用读函数 | 保持开关开 + 插件 import postureForContext 但**跳过姿势子 Agent**（后台扩展点拦截姿态任务） | 复用 | 需拦截（改造结算） | 中高 |
| C 存储接点复用 | 保持开关开 + 让姿势子 Agent 照跑，插件只读 posture（当作状态维护接点） | 复用 | 不省（子 Agent 每轮跑） | 低，但浪费 |
| D 纯函数+自注入 | 关姿势 + import/等价实现 postureForContext 与 normalizePostureSubmission 的**逻辑**，插件自己注入同格式 section | 格式复用（逻辑复制） | 省 | 低 |

**推荐：方案 D**——姿势系统本质 = "chat.posture 字符串 + 每轮子 Agent 结算"。我们要复用的是它的**状态格式与注入样式**，不需要它的子 Agent。实现：
1. `backgroundTasks.posture = false`（省 token）
2. 插件结算把"当前场景/状态"写入 `chat.posture`（存储接点复用——DSHT 快照/其他模块读 posture 不冲突）
3. 插件在 `buildForegroundSections` 注入同格式 section（【现场 · 主要人物状态】）——**复用格式，不复用通道**
4. `normalizePostureSubmission` 的宏展开逻辑复制进插件（或 import + fallback）

### 3.5 与 MVU 的关系

- MVU stat_data = `variables` 字段（结构化 JSON），走 `mvu_submit_update` 工具，**官方哲学：不回灌前台**
- 姿势是自由文本，MVU 是结构化——两者并存时姿势子 Agent 和变量子 Agent 在同一次后台回复中调用（mvu-background-settlement 409-413 行：tasks.posture 时同回复调 posture_submit + mvu_submit_update）
- v2 锚点接管姿势后：姿势子 Agent 关、MVU 照常、锚点自己写 posture——三方不冲突

---

## 四、给 v2 的落点

1. **数据**：锚点继续自持 `data/anchors/`；若要"当前状态"给 DSHT 看，写 `chat.posture`（复用存储接点）。
2. **上下文**：状态注入用扩展点 A（现有）；不新开侵入通道。
3. **姿势**：方案 D（关子 Agent + 复用格式 + 自写 posture），已在 §3.4 详述。
