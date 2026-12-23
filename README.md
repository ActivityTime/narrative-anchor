# Narrative Anchor System（叙事锚定系统）

DSH-Tavern 插件：把每轮剧情沉淀为**大纲路线 + 当前状态 + 多级记忆**的结构化锚点，
在下一轮正文与结算之间保持长期叙事连贯。

> 自 v3.0 起**零补丁**——不再修改 DSHT 源码，全部改为官方 plugin-api v2 原生能力。
> v3.0 线**已适配 DSH Desktop 3.0**（v3.0 安装器布局 / DSH runtime `0.2.1-rc.2` / session format v4）。

## 一、锚点数据模型

每轮结算写入一份锚点（`anchors/<sessionId>.json`），结构如下（字段名与代码一致）：

| 区块 | 内容 |
|---|---|
| `plot_route` | 大纲路线：`current_node` 当前剧情节点、`recap` 前情衔接、`next_scene` 下一幕规划、`foreshadowing` 活跃伏笔 |
| `current_state` | 当前状态：`time` / `world` / `location` / `characters[]` / `environment[]` / `items[]` / `focus` / `focus_full`<br>**按字段增量合并**：未提交的字段保留上一轮的值 |
| `memory.stm[]` | 短期记忆：每轮 1 条（`title` + `summary`），**永远累积、不清空**；归并进 LTM 后打 `merged_into` 标记 |
| `memory.ltm_tree` | 长期记忆（树形 `{ nodes, roots, next_id }`）：未合并 STM 累积到阈值（默认 7）→ 生成 depth=1 叶节点；同深度节点累积到阈值（默认 5）→ 归并为更高层节点；根节点过多时由程序兜底归并 |
| `memory.ltm_snapshot` | LTM 快照 `{ content, turn }`，用于前台投影 |
| `meta.turn_count` | 轮次口径（v1.3.2）：等于 DSHT 聊天楼层号（`chat.messages` 最后一条 assistant 的 `turn`）；面板「轮次」即此值，同层重生成 / 重试不前进 |
| `memory.known_facts[]` | 已知情报，增量合并。**不注入前台正文**（省 token），需要时用 `narrative_anchor_read` 检索 |
| `memory.foreshadow_library[]` | 伏笔库：字段保留，但**已暂停单独维护**，伏笔信息自然流入 STM |
| `free_slots.list[]` | 自由栏位（v0.10.2）：与 `current_state` / `memory` 同级的自定义顶层字段 |

## 二、子系统

- **后台结算**：
  - **非 MVU 卡**（v1.6.0 起）：走官方 `tavern.settlementTask`（`phase: 'after'`）的
    **独立结算**——DSHT 3.6.0 的 `runSettlementEngine` 只在存在官方 MVU target 时启动结算，
    `replaceSettlement` 已无调用方，非 MVU 卡原先无人结算。独立结算由 NA 的后台子 Agent
    产出锚点、STM/LTM 与当前状态；本局设置「非 MVU 卡后台结算」可关闭。
  - **MVU 卡**：官方 MVU 结算自管，NA 只以 `settlementTool`（read/submit）参与，链路不变。
  - **旧宿主兼容**：仍注册 `replaceSettlement`；同一轮已有锚点提交时独立结算自动跳过。
  - 上下文来源：独立结算直接带完整注入块；纯工具注入路径（MVU 官方结算）经官方
    `settlementSection` 拿到**四段上下文**——锚点快照 / LTM 动态提示 / 自由栏位注入后台 / 后台指导。
- **会话临时世界书**（`session-worldbook.js`）：按会话增删条目、绑定到官方世界书、
  导入/导出（SillyTavern 字典格式）、旁白条目（sideline）同步。
- **官方世界书**（`official-worldbook.js`）：读取 DSHT 世界书、召回审计与历史、
  判断条目是否已在上下文中、更新条目。
- **世界书组合**（`worldbook-combos.js`）：把多个世界书打包成组合，支持全局自动绑定。
- **人格**（`persona.js` / `persona-mask.js`）：结算人格预设的保存、应用、生成条目。
- **快捷输入**（`quick-inputs.js`）：输入模板；管理页支持搜索、按勾选状态筛选与批量勾选，
  只有勾选的模板会出现在输入框上方的快捷弹出框；界面上有独立的侧边栏 tab，
  并在输入框上方官方按钮行注入「快捷输入」按钮。
- **前台帧剥离**（`llm/stream` 中间件，v1.2.4）：游玩正文请求拦截开关——
  开启后剥离**前台帧**（当前状态 / 写作规则 / 现场 / 文风联想 / 抗八股等每轮重生成的动态段）
  与**常驻段**（轮次指导 / 人称 / 字数 / 格式要求等 runtime-preset 尾部），
  **保留世界书区**（对话格式 / 世界书资料更新 / 本轮世界书上下文——稳定累积的世界书知识）
  与 **skill catalog**（`<available_skills>` 工具清单，剥掉会导致世界书 / 写作 skill 停摆）；
  仅请求时剥离、不落盘，关闭即自然恢复，不影响正文流与常驻前缀缓存。
- **支线分支 / 家族**（`family.js`）：分支会话的注册、绑定、同步、合并、改名，
  以及家族成员查询（用于读档/重开后延续支线）。
- **请求体审计**（`settlement/request-audit.js`）：记录每轮结算请求体，落盘 `na-request-log.jsonl`，
  可在「结算请求体」tab 中查看。
- **后台会话治理**：拦截后台会话压缩、清空后台会话/DSHT 原生 `background-*` 会话，
  避免长期跑团日志膨胀。

  <img width="2560" height="1040" alt="image" src="https://github.com/user-attachments/assets/9732dac1-1c7e-4084-987f-380c56368a3d" />


## 三、外部接口（Ext API v1，v1.5.0）

NA 把外部接口挂到 DSHT 宿主的 `webServer` 上（前缀 `/narrative-anchor/ext`），**不自建监听、不占额外端口**——
DSHT 在跑，接口就在。供外部 AI / 其他插件受控读写 NA 数据，不再需要直接改 `anchors/*.json` 或会话世界书文件。

- 默认启用；挂载后地址与 Token 写入 `plugin-data/narrative-anchor/ext-api.json`（`transport: host-webserver`）
- 路径刻意放在 `/api` 之外：宿主只对 `/api` 与前端索引做会话鉴权，自定义前缀路由由插件自己鉴权
- 鉴权：`Authorization: Bearer <token>`（Token 首次启动生成，保存在同目录 `ext-api-token`）
- 统一入口：`POST /narrative-anchor/ext/v1/execute`，`{ command, sessionId, data, dryRun, confirm, expectedRev }`
- 读：`snapshot.get` / `state.get` / `route.get` / `prompt.get` / `memory.*` / `worldbook.*`
- 写：`state.patch` / `route.patch` / `prompt.set` / `memory.stm|ltm|fact.*` /
  `worldbook.bind.*` / `worldbook.entry.*` / `worldbook.select.*` / `worldbook.import`
- 并发保护：写操作可带 `expectedRev`；高风险文件写必须 `confirm:true`
- 审计：`ext-api-audit.jsonl`（命令、会话、rev、结果、耗时、来源 IP，不记正文）
- 远程访问：经 dsh-pocket（`http://<局域网IP>:3081`）时是**两层凭证**——pocket 的 PIN（`?token=<PIN>`）
  + NA 的 Bearer Token；CLI 用 `--url http://<IP>:3081 --pin <PIN>` 即可

CLI（`bin/na.mjs`，随插件安装）：

```bash
na health
na snapshot --session <id>
na state.patch --session <id> --data '{"location":"新地点"}'
na memory.stm.add --session <id> --data '{"summary":"…","title":"…"}'
na call worldbook.entry.update --session <id> --data @patch.json --dry-run
```

完整协议、命令参数与错误码见 [`docs/public/EXT_API.md`](docs/public/EXT_API.md)。

## 四、环境要求

- Node.js >= 18
- **DSH >= 0.1.5-rc.1**；**已适配 DSH Desktop 3.0**（v3.0 安装器布局 + DSH runtime `0.2.1-rc.2` + session format v4）——需要宿主提供以下 plugin-api v2 能力：
  - `tavern.settlementTask`（非 MVU 独立结算，DSHT 3.6.0+） / `tavern.replaceSettlement`（旧宿主兼容）
  - `tavern.settlementTool`（MVU 结算参与）
  - `tavern.worldbookEntries`（世界书条目注入）
  - `tavern.turnSection` / `tavern.promptSection`（前台注入）
  - `tavernUi.registerStartGroup`（开始页分组）、`betterSidebar`（侧边栏）
- 运行时依赖由宿主提供（`peerDependencies`，无需单独安装）：
  `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`

> 未提供上述 API 的旧版宿主上，对应能力会静默跳过（不报错、不阻断正文）。

## 五、安装

NA 支持两条官方安装路径：**bundle 安装**（`dsh plugin add`，官方标准）与
**folder-drop**（Tavern 的 `<data>/plugins/` 文件夹投放，DSHT 特有）。两者最终都通过
cordis 加载同一份插件代码，功能完全一致；差异全在**安装机制**层面，见下方对照表。

### 方式 A：bundle 安装（推荐）

NA 是 DSH 的 **bundle 插件**（`package.json` 声明 `dsh.bundle.patch`）。在 **DSH 终端**执行
（桌面版：设置 → 通用设置 → 打开 DSH 终端；profile 固定 `tavern`）：

```bash
# 从 GitHub 安装（推荐，依赖自动安装）
dsh plugin --profile tavern add github:ActivityTime/narrative-anchor

# 从本地路径安装
dsh plugin --profile tavern add file:/绝对路径/narrative-anchor
dsh plugin --profile tavern add link:/绝对路径/narrative-anchor   # 软链，改源码即生效

# 卸载
dsh plugin --profile tavern remove narrative-anchor
```

装完**完全重启 DSH**。验证（无需启动宿主）：

```bash
dsh --profile tavern --dump-config   # 应出现 "# == narrative-anchor" 层
```

> ⛔ **不要手工编辑 profile 的 `package.json`**（`dependencies` 或 `dsh.profile.bundles`）——
> 那是 `dsh plugin add` 的内部产物，DSH 每次 profile 重装都会重写覆盖，手改无效。
>
> ⛔ **本插件不在 npm 上**，`npm i narrative-anchor` 会 404。请用上面的 `dsh plugin add`。

### 方式 B：folder-drop 文件夹投放

把插件文件夹（含 `package.json` 的那一层）复制进
`<data>/plugins/narrative-anchor/`（`<data>` = `~/.dsh/profile-data/tavern/data`），
刷新页面 / 重启即生效。卸载即删除文件夹；放一个 `.tavern-disabled` 空文件可保留文件但卸载。
Tavern 会自动生成 `.tavern-entry.mjs` 守卫文件并在 profile patch 里维护条目
（id 前缀 `tavern-user-plugin-`，**请勿手改**）。
详见 [DSH-Tavern 官方文档 · 安装与组合 DSH 扩展](https://flizzywine.github.io/dsh-tavern/#m07)。

### 两种方式的差异（重要）

| 维度 | bundle 安装（`dsh plugin add`） | folder-drop（`<data>/plugins/`） |
|---|---|---|
| 依赖安装 | pnpm 自动安装 + dual anchor（宿主包 `@deepseek-ai/*` 经 profile node_modules 解析） | **不调 pnpm、不装任何依赖**；守卫以原生 ESM 加载，裸 import 宿主包会直接「加载失败」 |
| 对插件代码的要求 | 可静态 import 宿主提供的 peer 包 | **必须零运行时外部依赖**（v1.0.1 起 NA 已满足：宿主包改动态解析 + 本地兜底） |
| 配置来源 | `cordis.patch.yml` seed 随配置层生效，`--dump-config` 可见 | 无 seed 层，配置完全来自插件 Schema 默认值（NA 两种方式默认值相同） |
| 安装位置 | profile `node_modules/narrative-anchor`（`link:` 为软链） | `<data>/plugins/narrative-anchor/` 原目录 |
| 重名检查 | pnpm 依赖树解析 | 与已安装包重名的文件夹会被跳过并记入问题列表 |
| 维护方 | `dsh plugin` 命令 | Tavern 自动维护 patch 条目；增删靠增删文件夹 |

**不需要修改 DSH 源码，也没有"打补丁"这一步。**

## 六、数据存放

插件自持数据**不写在插件安装位置**（否则开发时在源码目录、发布时在 node_modules，升级即丢），
而是自动落在 DSHT 用户数据区（两种安装布局，下方目录结构相同）：

```
# DSH Desktop 3.0 新布局（DSH_HOME 机制）
<DSH_HOME>/profile-data/tavern/data/plugin-data/narrative-anchor/
# 旧版 stable 布局（launcher-settings.xml 的 DataDirectory）
<DataDirectory>/harness/profile-data/tavern/data/plugin-data/narrative-anchor/
├── anchors/<sessionId>.json        锚点数据
├── global.json                     全局共享设置（结算人格/任务提示词等）
├── session-worldbooks/             会话临时世界书
└── personas.json / persona-masks.json / quick-inputs.json
    worldbook-combos.json / branch-families.json
```

数据根目录在**运行时**由唯一路径真相源 `lib/paths.js` 按优先级解析，新旧布局自动识别：

- ① 插件显式配置 `tavernDataRoot`（用户唯一可指定的外部路径，优先级最高）；
- ② **DSH Desktop 3.0**：官方 `DSH_HOME` / `DSH_TAVERN_DATA_DIR` 环境变量（DSHT 进程内由
  launcher/updater 注入），数据根 = `<DSH_HOME>/profile-data/tavern/data`；与「模块从哪个
  路径加载」无关，junction / symlink / 正式 npm 安装全部适用；
- ③ 旧版 stable：从插件根与 cwd 向上遍历，发现安装根 `launcher-settings.xml` 并读其
  `<DataDirectory>`，数据根 = 其下 `harness/profile-data/tavern/data`；
- ④ 解析不到时（例如单元测试环境）自动回退到 `<插件根>/data/`；首次启动会把旧版本的
  `<插件根>/data/` 内容自动迁移到上述目录。

两种布局共同点：

- 不依赖盘符、安装路径、用户名或固定层级，Windows / macOS / Linux 行为一致；
- 换机器、换盘、改目录名都无需改动任何代码。

## 七、架构与注册面

标准 DSH Cordis 插件，与 `dsh-tavern-plugin` 同级。注册方式均为官方 API：

| 能力 | 注册点 |
|---|---|
| 前台当前状态注入 | `tavern.turnSection` |
| 常驻世界书前缀 | `tavern.promptSection` |
| 世界书条目 | `tavern.worldbookEntries`（条目池，覆盖官方召回 / 后台结算 / 候选全路径） |
| 后台结算（非 MVU） | `tavern.settlementTask`（after 阶段；DSHT 3.6.0+） |
| 后台结算（旧宿主兼容） | `tavern.replaceSettlement` |
| 后台结算（MVU） | `tavern.settlementTool` |
| 结算说明段落（纯工具注入路径的上下文） | `tavern.settlementSection` |
| 前台/后台流投影 | `ctx.on('llm/stream')` |
| 开始页分组 | `tavernUi.registerStartGroup` |
| 侧边栏 | `ctx.betterSidebar.registerTab` ×5 |
| HTTP API | `webServer.register` 前缀路由 `/api/narrative-anchor` |

调试日志写往 DSHT 桌面日志目录（`<DataDir>/desktop/logs/`）：

| 文件 | 内容 | 大小上限 | 保留 |
|---|---|---|---|
| `na-debug.log` | 调试日志（`debug` 开关控制） | 8 MB | 3 份 |
| `na-proj-diag.log` | 投影替换链路诊断（卡在哪一步） | 4 MB | 2 份 |
| `na-request-log.jsonl` | 每轮结算请求体审计 | 50 MB | 3 份 |

三个日志均自动轮转（超限即归档为 `.1` / `.2` / `.3`，最老一份被覆盖）。

> 数据区只存数据，日志一律落在桌面日志目录——便于随 DSHT 的日志清理一起管理。

## 八、配置

`cordis.yml` 中可配置（括号内为代码默认值）：

```yaml
narrative-anchor:
  maxSTMLength: 7            # STM 阈值：未合并 STM 达到该数量后归并进 LTM（默认 7）
  sectionName: narrative-anchor   # section 标识（调试用，默认 narrative-anchor）
  injectPosition: before-rules    # 注入位置，默认 before-rules；值含 'before' 即 before，否则 after
  debug: false               # 是否输出调试日志
  tavernDataRoot: ''         # 留空自动推导；仅在自动推导失败时手工指定用户数据根
  extApiEnabled: true        # 外部接口开关（挂载到宿主 /narrative-anchor/ext）
  extApiPort: 0              # 【已废弃】v1.5.0 起不再自建端口，此项无效
  extApiToken: ''            # 留空则首次启动生成并保存到 ext-api-token
```

除上述插件级配置外，还有两类运行时设置（通过 `getConfig` / `setConfig` 读写，保存在自持文件中）：

- **会话级**（`anchors/<sid>.json` 的 `meta.settings`）：`enabled`、`settle_enabled`、`settle_owner`、`maxSTMLength`、
  `injectPosition`、`projectionReplace`、`skipAllPresentLtm`、`backgroundGuide`
  - `enabled === false`（总开关关闭）时 NA **对游玩零介入**：不注入当前状态/常驻世界书/LTM/STM、
    不做请求投影、不投放会话与绑定世界书条目、不注册前台工具、不跑后台结算；
    数据面（侧边栏、HTTP/Ext API）仍可读写已有数据。详见
    `docs/internal/总开关语义-关闭后零介入.md`。
  - `settle_enabled === false` 只撤掉 NA 参与后台结算的提示词段落与 `narrative_anchor_read` / `narrative_anchor_submit` 工具；
    Tavern 官方的 MVU 结算仍照常运行、变量照常更新。非 MVU 卡没有官方结算引擎，关闭后本局不结算。
- **全局级**（`global.json`）：`settlePersona`（结算人格）、`settleTaskPrompt`（结算任务提示词）、
  `stripForegroundFrame`（**剔除前台帧**，默认关——开启后游玩正文请求剥离前台帧与常驻段，
  保留世界书区与 skill catalog）、
  `blockBackgroundCompaction`（拦截后台压缩，**默认关**——勾选后才拦截）、
  `deleteBackgroundSessionOnBlock`（拦截命中时删除后台会话，默认开；仅拦截开启时生效）

## 九、LLM 工具

后台结算与前台检索共用这两个工具（定义见 `lib/settlement/strategies.js`）：

| 工具 | 用途 |
|---|---|
| `narrative_anchor_read` | 检索锚点记忆（LTM / 已知情报 / 伏笔）。后台结算中每轮最多 3 次 |
| `narrative_anchor_submit` | 提交本轮锚点（`current_state` / `memory`）。提交即终止本轮结算循环，是最后一步 |

## 十、HTTP API

统一前缀 `POST /api/narrative-anchor/<method>`，方法由路径分发。主要方法：

- **配置与数据**：`getConfig`、`setConfig`、`getData`、`updateData`（人工编辑锚点）、
  `paths`（路径诊断）、`list`（扩展点注册表，v3.0 起固定为空）、
  `requestLog`（请求体审计）、`debug/candidates`、`getPosture`
- **后台结算会话**：`backgroundSessionInfo`、`clearBackgroundSession`、
  `nativeBackgroundSessionsInfo`、`clearNativeBackgroundSessions`、`settlementModelInfo`
- **会话临时世界书**：`worldbook/list`、`worldbook/get`、`worldbook/entry`、
  `worldbook/entries-clear`、`worldbook/import`、`worldbook/import-doc`、
  `worldbook/history`、`worldbook/library`、`worldbook/bind`、
  `worldbook/global-bind`、`worldbook/combos`、`worldbook/select`、`worldbook/settings`
- **支线分支 / 家族**：`branch/list`、`branch/families`、`branch/prepare`、`branch/register`、
  `branch/bind`、`branch/unbind`、`branch/sync`、`branch/merge`、`branch/rename`、
  `branch/inspectSessions`、`branch/injectGreeting`
- **人格**：`persona/list`、`persona/save`、`persona/delete`、`persona/apply`、`persona/genEntry`
- **快捷输入**：`quickinput/list`、`quickinput/save`、`quickinput/setVisible`、`quickinput/delete`
- **预设**：`preset/list`、`preset/addEntry`

## 十一、客户端 UI

侧边栏注册 5 个 tab（`order` 越小越靠前）：

| tab | 说明 |
|---|---|
| 结算请求体（`narrative-anchor:request-log`，order 5） | 查看每轮结算请求体 |
| 快捷输入（`narrative-anchor:quick-inputs`，order 6） | 管理输入模板（搜索/状态筛选、勾选弹出框显示、批量全选） |
| 会话世界书（`narrative-anchor:worldbook`，order 7） | 管理会话临时世界书 |
| 叙事锚定状态（`narrative-anchor:status`，order 8） | 大纲路线 / 当前状态 / 多级记忆 |
| 叙事锚定设置（`narrative-anchor:settings`，order 9） | 会话设置 + 全局设置 |

此外：开始页注册分组（`tavernUi.registerStartGroup`），
并在输入框上方官方按钮行注入「快捷输入」按钮。

**快捷输入弹框显示勾选**：
侧边栏「快捷输入」管理页中，每条模板前有复选框，只有勾选的模板会显示在输入框上方的「快捷输入」弹出框；未勾选模板仍保留在管理页，可随时重新勾选。管理页支持按名称/内容搜索、按「全部 / 已勾选 / 未勾选」筛选，以及用「全选当前筛选」快捷勾选/取消当前筛选结果。弹出框显示已勾选数量，列表过长时限制高度并滚动。数据保存在 `quick-inputs.json` 的 `visible` 字段；旧模板缺省视为勾选，保持兼容。

**快捷输入面板 · 前台帧剥离开关**（v1.2.3 界面入口，v1.2.4 调整剥离范围）：
在快捷输入面板（点击输入框上方的「快捷输入」按钮弹出）中，「管理模板」按钮的**左侧**
有一个「剔除前台帧：开/关」开关（开启时高亮）。它控制上述 `stripForegroundFrame` 全局设置：
- **开启**：游玩正文请求中，**前台帧**（当前状态 / 写作规则 / 现场 / 文风联想 / 抗八股等动态段）
  与**常驻段**（轮次指导 / 人称 / 字数 / 格式要求）在**请求时**被剥离；
  **世界书区**（对话格式 / 世界书资料更新 / 本轮世界书上下文）与 **skill catalog**（`<available_skills>`）
  保留——世界书是稳定累积的知识、skill catalog 是技能工具清单，两者缺失会让世界书 / 写作 skill 停摆。
  适合**直接与模型对话**（不受动态帧干扰）或**调试上下文组装**（观察剥离后的请求体）。
- **关闭**：请求恢复原样，正文流正常运行。
- **不影响前缀缓存**：只剥离拼在请求尾部的注入段（不在缓存前缀内），前置的 system / 常驻前缀 / 历史保持不动。

**快捷输入面板 · 后台结算开关**（v1.6.11）：
在「剔除前台帧」右侧新增「后台结算开关：开/关」，复用 DSHT 全局设置「后台任务最小字数限制」的 `backgroundTaskMinCharsEnabled` / `backgroundTaskMinChars`：
- **开启**：恢复正常后台结算——若关闭前存在原配置快照则原样恢复（保留用户原来的最小字数阈值/启用状态），无快照则关闭最小字数限制。
- **关闭**：先把当前 DSHT 最小字数配置保存到 NA 全局快照（`data/anchors/global.json` 的 `backgroundSettleSwitchSaved`），再临时设为 `backgroundTaskMinCharsEnabled=true`、`backgroundTaskMinChars=100000`（上限），让 DSHT 跳过自动后台结算与后台任务；再次开启时恢复原配置并清除快照。
- **全局生效**：影响所有会话；仅修改 DSHT 公开设置，不修改 DSHT 运行时本体。手动触发与重试不受最小字数限制影响。

**当前状态注入开关**（v1.6.12；v1.6.13 展示面美化）：
侧边栏「叙事锚定状态」→「当前状态」改为卡片化展示面板（3×2 磁贴 + 叙事备忘通栏，窄侧栏自动降为 2 列/1 列），顶部为「注入前台 / 注入后台」胶囊总开关，每个字段磁贴底部提供迷你「前台 / 后台」注入 chip；点击字段内容可编辑，编辑态自动占满整行。原 v1.6.12 的两个总开关与 7 个子字段勾选功能保持不变：
- **注入前台：开/关**：关闭后【当前状态】整段不注入前台游玩正文请求（不影响前台帧剥离等其他段）。
- **注入后台：开/关**：关闭后【当前状态】整段不注入后台结算快照，也不再触发「当前状态未填写」催促提示。
- **子字段级勾选**：时间 / 世界 / 地点 / 环境 / 在场人物 / 关键物品 / 叙事备忘 共 7 个字段均可分别勾选是否注入前台、是否注入后台；总开关关闭时对应注入面的字段勾选暂不生效（置灰提示）。
- **按会话保存**：配置存于锚点 `meta.settings.currentStateInject`（`{ foreground, background, fields: { <字段>: { foreground, background } } }`），默认全部开启；旧数据没有该字段时行为与原版一致。前台关闭某字段时该字段在正文上下文中省略；后台关闭某字段时结算快照中不输出该行，未填写提醒也会跳过该字段。
- **注入文本字段名**（v1.6.14）：前后台注入的字段行分别使用「主要环境:」「关键物品:」，仅调整展示文案，底层字段 key（`environment` / `items`）、开关配置与其余内容不变。

## 十二、MVU 公共当前状态变量（唯一源头，v1.6.15 / v1.6.16 / v1.6.17）

对 MVU 卡，插件在消息变量 `stat_data` 下公开一个嵌套对象，供外部程序读取或接管「当前状态」：

```json
{
  "stat_data": {
    "narrative_anchor": {
      "current_state": {
        "time": "",
        "world": "",
        "location": "",
        "characters": [],
        "environment": [],
        "items": [],
        "focus": "",
        "focus_full": ""
      },
      "current_state_owner": "settlement"
    }
  }
}
```

- **可见性**：`narrative_anchor` 通过 `registerMvuController` 标记为 `codeOnly`（`llm: false, code: true`）并加入 `foregroundHidden`；官方后台 MVU 结算与前台正文提示都不会自动收到该对象或其更新提示，其他变量不受影响。对象本身对所有程序/脚本完全可见，可自由读写。
- **变量唯一源头（v1.6.16）**：只要 MVU 变量中 `stat_data.narrative_anchor.current_state` 存在，NA 的所有读取链路（前台注入、后台结算快照与增量合并基线、面板、Ext API）都优先采用变量值；**只有变量不存在或没有 `current_state` 时**，才回退 NA 的版本化轮次存储 → 自持锚点文件。不注册变量监听或轮询，变量被外部或其它程序修改后，下一次读取立即生效。
- **`current_state_owner` 语义**：
  - `settlement`（默认；字段缺失或非法值也按此处理）：NA 后台结算维护当前状态；结算落库后由 after 任务把本轮新状态写回该对象（写回源取刚落库的内置状态，不反读旧变量）。
  - `external`：外部维护。NA 后台结算忽略模型提交的 `current_state`（记忆 / 自由栏位等其他字段照常处理），且 after 不覆盖变量，只把变量值补齐到内置记录作为回退。
- **外部修改**：通过公开变量接口（如 `setVariables`）写入最新已落定轮的完整 `variables` 时，保留其他变量并修改 `stat_data.narrative_anchor.current_state` 即可；无论 owner 值如何，NA 下一次读取都会以变量为准。把 `current_state_owner` 设为 `external` 可防止后台结算覆盖外部维护的状态。
- **面板托管开关（v1.6.17）**：当前状态页标题栏新增「托管」胶囊开关，展示当前会话是否处于外部托管（`托管中` / `未托管`），点击即可在 `external` 与 `settlement` 间切换；非 MVU 卡显示「不可用」并禁用。切换只改 `current_state_owner`，不改写变量里已有的 `current_state`；`getData` 返回 `mvuAvailable` / `mvuOwner`，`updateData` 接受 `data.current_state_owner`（`external` / `settlement`）。未编辑当前状态的其他面板操作也会先按变量源头回填，避免用旧文件值覆盖外部托管的最新变量。
- **NA 侧修改**：从面板或 Ext API（`state.patch`）主动修改当前状态时，新值会写入内置记录并同步回该 MVU 对象，同时保留现有 owner（`external` 不会被自动改回 `settlement`）。
- **STM / LTM 时间地点**：每轮新写入的 STM 由程序自动用 `current_state.time` / `current_state.location` 填充，变量优先后会同步采用变量里的时间地点；模型未提交时间地点时保留变量基线。LTM 树节点没有独立 `time/location` 字段，其摘要基于 STM 快照生成；已有历史 STM/LTM 保持历史记录，不随当前状态改动重写。
- **兼容性**：非 MVU 卡（无 `stat_data`）或变量中尚无 `current_state` 时，保持原有版本化轮次读取与文件回退逻辑；原有当前状态注入开关与后台结算流程不变。

## 十三、许可

MIT

