# NA 插件 v2 —— 官方 plugin-api 去补丁化改造记录

> 分支：`na-v2-official-api`（工作区仓库） · 日期：2026-10-09
> 决策人：用户拍板组合方案（非 MVU→replaceSettlement / MVU→settlementTool / 前台 promptSection+turnSection / 必须补丁的按原补丁保留）

---

## 一、改造目标

DSHT 官方更新至 plugin-api v2（2.5.0 / 3100d223）后，将叙事锚定（NA）插件中官方已原生覆盖的能力从 TEP 补丁迁移到官方 API，缩小补丁面；仅保留官方无对应、必须补丁的部分。

## 二、迁移映射（旧 TEP 调用 → 官方 API）

| 原实现（TEP 补丁） | 调用点（lib/index.js 旧行号） | 官方 API 替代 | 状态 |
|---|---|---|---|
| `registerForegroundSection`（slot: foreground.current-state，当前状态+分支提示+动态世界书快照） | L578-624 | `ctx.tavern.turnSection({ name:'narrative-anchor.current-state', position, text })` | ✅ 已迁移（新增 `buildTurnSectionText(gameId)`） |
| `registerMessageProjection`（narrative-anchor:constant-wb-prefix，会话常驻条目前缀） | L634-644 | `ctx.tavern.promptSection({ name:'narrative-anchor.constant-worldbook', text })` | ✅ 已迁移（官方 turn-lifecycle L107 位置=常驻世界书之后，与原插入点一致） |
| `registerSettlementProvider`（provider 门面，工具追加/接管） | L807-815 | `ctx.tavern.replaceSettlement({ settle })`（非 MVU 接管） | ✅ 已迁移（新 `settlement/official-v2.js`） |
| `registerBackgroundTool`（narrative_anchor_read/submit 后台工具） | L822-844 | `ctx.tavern.settlementTool({...})` ×2（MVU 结算参与） | ✅ 已迁移 |
| （协议提示词原由 provider.getSystemSections 注入） | — | `ctx.tavern.settlementSection({ name:'narrative-anchor.protocol', text })` | ✅ 已迁移 |
| `registerMessageProjection`（projection-replace：旧正文→Summary 投影） | L646-656 | —（官方 v2 无"修改消息历史"接口） | ⛔ 保留补丁 |
| `registerMessageProjection`（memory-snapshot：记忆快照冻结回放） | L663-770 | —（同上） | ⛔ 保留补丁 |
| `registerMessageProjection`（branch-note：分支提示 system 注入） | L784-805 | —（同上） | ⛔ 保留补丁 |
| `registerSessionWorldbookMerger`（会话世界书并入原生召回 view.entries/forceRefs） | L903-957 | —（官方 worldbookSource 为插件条目池，非文件级并入；且不消费 selection/forceRefs 语义） | ⛔ 保留补丁 |

> **2026-12-13 更新（DSHT 3.6.0）**：宿主 `domain/settlement-run.js` 的 `runSettlementEngine`
> 只在存在官方 MVU target 时启动结算；`plugin-api.js` 的 `replaceSettlement` 已无任何调用方
> （仅定义与导出）。因此非 MVU 卡改为官方 `tavern.settlementTask({ phase: 'after' })` 独立结算，
> `replaceSettlement` 注册保留为旧宿主兼容。详见 `docs/internal/非MVU独立结算-结算任务挂载.md`。

## 三、新增文件

- `lib/settlement/official-v2.js` —— 官方 API 适配层：
  - `createOfficialSettlement({ config, ctx, tavern })` → `{ settle, tools, protocol }`
  - `settle`：非 MVU 卡结算（旧宿主经 `replaceSettlement`，DSHT 3.6.0+ 经 `settlementTask` 的 after 阶段，共用同一实现）。读自持锚点 → 组结算提示（协议+快照+正文）→ `ctx.llm.stream` 单次结构化输出提交 JSON → `createAnchorStrategy.handle` 校验 → `applyAnchorSubmission` 落库（自持文件唯一权威）→ STM 合成 posture 返回。**提交成功即返回 = "锚点提交即终止"**；抛错/无模型/超时 → 旧宿主会自动退回官方结算。
  - `tools`：`settlementTool` 注册项 ×2（read/submit），供官方 MVU 结算任务调用，提交即落库。
  - `protocol`：`settlementSection` 文本函数（协议 + LTM 动态提示）。

## 四、行为变化（与旧补丁版的差异，需实测确认）

1. **结算交互形态**：非 MVU 结算从"后台 Agent 工具循环（模型调 read/submit 工具）"改为"单次结构化输出提交 JSON"。锚点提交即终止由"接管即返回"天然满足，不再需要 stopToolsWhen/提交豁免补丁。
2. **注入位置粗粒度化**：官方 turnSection 仅 `after`/`before`（无 slot 级精确位置）。`injectPosition` 含 `before` → `before`，否则 `after`（注册时固定，运行时设置变更不生效）。
3. **chat.narrativeAnchor 不再写入**（replaceSettlement 无 updateChat）：锚点以自持文件（`readAnchor`/`writeAnchor`）为唯一权威。前台 turnSection/记忆快照/HTTP API/前台 read 工具均读自持文件，不受影响；**fork 克隆的 chat 层副本不再实时**（记忆继承在支线首轮依赖自持文件，若空则走 chat 副本——待实测）。
4. **动态世界书快照的去重依据**：`preparedWorldBook.refs` 从磁盘 chat 读取（旧版为请求期内存 chat）——磁盘快照可能缺该字段，已召回条目可能重复注入（轻微冗余）。
5. **结算关闭语义**：锚点关闭（enabled=false）或空正文时 settle **抛错退回官方结算**（不是返回 {} 吞掉姿势结算）——会记入「本局设置→插件」错误记录，属预期。
6. **空提交姿势保持**：空提交（{}）时 STM 无新增 → 不覆写姿势；`tasks.posture` 开启时返回上一轮 posture（与旧编排器"无变化不覆写"一致）。
7. **MVU 卡**：官方 MVU 结算自管（不调用 settle），NA 以 settlementTool 参与——工具是否进入官方 MVU 结算任务工具池 **待实测**（若官方 MVU 任务不含插件工具，MVU 卡锚点结算将不触发，需另议）。

## 五、保留补丁清单（tavernExtensionPoints · v2 重做后）

> **2026-10-09 补丁重做结论**：排查发现 TEP `registerMessageProjection` 的消费点
> （`applyMessageProjections`）**从未被官方/补丁运行时调用**（更新前备份与官方 2.5.0
> 均无调用点）——原"3 个投影保留补丁"实为死代码。投影功能已改为**标准 DSH
> llm/stream 中间件**（`ctx.on('llm/stream', …, { global: true, before: 'dsh-tavern-plugin' })`，
> NA 插件自实现，零补丁），在请求层依次执行 projection-replace / memory-snapshot /
> branch-note。

| 补丁 API | 用途 | 必需性 |
|---|---|---|
| `registerSessionWorldbookMerger` | 会话世界书并入原生召回（临时条目 + 绑定条目 + selection→templateActivationRequests force 激活；官方 worldbookSource 语义不同） | ✅ 唯一保留的补丁功能 |
| `registerMessageProjection` | ~~消息投影~~ → 已迁标准中间件 | ❌ 不再使用（NA 自挂 llm/stream） |

**补丁权威源 = 官方 2.5.0 base + 最小补丁**（仅 2 个文件）：
- `lib/index.js`：[TEP] 服务创建/提供 + merger 挂载 3 处（createForegroundWorldbook.bound /
  createWorldbookSearch.load / prepareNextWorldBookContext）
- `lib/domain/tavern-extension-points.js`：服务本体（新增）

已移除的 12 个旧补丁文件（官方新版已吸收或 NA v2 不再用）：background-agent-sessions /
background-agent-task / bounded-compaction / candidate-generation / compaction-failure /
compaction-request / context-planner / foreground-orchestration-strategies / foreground-worldbook /
mvu-background-settlement / tavern-settings / turn-orchestration / workspace-instruction-presentation。
**禁止整体覆盖**这些文件到官方 2.5.0（会丢失官方 v2 plugin-api）。同步脚本 sync-patch.ps1 已
更新为 v2.0（$files 仅 2 个）。

> **forceRefs 替代**：旧补丁在 foreground-worldbook.js 消费 `worldBook.forceRefs` 做强制激活；
> 官方 2.5.0 原生消费 `worldBook.templateActivationRequests`（worldbook-recall.js L169/L248 +
> foreground-worldbook.js L36），merger 改产该字段（`{ ref, force: true, sourceRef }`），
> foreground-worldbook.js 补丁不需要。

## 六、回滚

- git 回滚：`git checkout dsht-update-20261009 -- DSH酒馆插件开发/narrative-anchor/`（改前基线）
- 运行时补丁恢复：`DSHT插件补丁备份/`（ext-points 独立备份）或 `narrative-anchor/scripts/sync-patch.ps1`
- 数据兼容：自持锚点文件格式未变（applyAnchorSubmission 同路径），旧会话数据无缝可用

## 七、待办（下一版）

- 存档迁移到官方 `saveTurnData/readTurnData/saveGameData`（随回退/分叉自动跟随），废弃自持文件；届时 fork 记忆继承、preparedWorldBook 去重问题一并解决
- MVU 结算工具可达性实测；`injectConstantWbEntriesToPrefix`（index.js 旧死代码）清理
- **中间件适配实测**：投影中间件依赖磁盘 chat 快照（`readChatFromDisk`）与官方
  `source.form === 'foreground-frame'` 标记——安装后需验证 memory-snapshot 定位与
  `before: 'dsh-tavern-plugin'` 优先级生效（若 before 不生效则投影在官方投影之后执行，
  需改注册顺序验证）
