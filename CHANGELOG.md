# 更新日志

本文件随每次发布追加一条，记录该次推送的变更项。

> 说明：自 `v1.0.0` 起版本号已统一为语义化版本（当前 `1.6.25`）；下方各条目按时间倒序记录变更。

## v1.6.25（2026-12-31 发布：排队结算实时读取模型，新增 NA 独立结算手动重跑入口）

### 修复
- **排队期间后台模型配置变化不生效**（`lib/settlement/official-v2.js`）：`settle` 原先在进入串行队列前读取 `tavern.backgroundModel` 与 per-chat `reasoningEffort`；当常驻结算子 Agent 卡住、后续轮次排队时，队列中的结算继续沿用入队时刻的模型快照（实测：会话配置已改为 `bailu-2.9-preview`，请求记录仍为 `bailu-2.7-free`）。改为在真正轮到本轮执行时读取模型与 `reasoningEffort`，再调用 `ensureResident` / `applyResidentModelSelection`。
- **DSHT「重试结算」不触发 NA 独立结算**（`lib/index.js`）：NA 独立结算注册为 `after` 阶段插件任务，宿主按 `plugin-task` 记录；宿主 `retrySettlement` 只接受失败的后台 `settlement` 或 MVU 重投，且 `phasesRan` 会对同进程同正文版本的 after 任务去重。将独立结算逻辑抽为 `runIndependentSettlement`，并新增手动任务 `independent-settlement-retry`（标题「叙事锚定独立结算（重跑）」），可在 DSHT 插件任务面板对当前最新已结算正文重跑；已有锚点提交时仍自动跳过。

### 验证
- `node --check lib/index.js`、`node --check lib/settlement/official-v2.js` 通过。
- `test-submit-shape-validation.mjs` 29/29、`test-submit-failure-guard.mjs` 15/15、`test-memory-snapshot.mjs` 11/11、`test-wordbook-keyword-cooldown.mjs` 35/35、`verify-turn-state.mjs` 场景 1-8 全部通过。

## v1.6.24（2026-12-31 发布：修复 ltm_leaf 前置条件死循环与后台提交无限重试）

### 修复
- **未合并 STM 不足时提交 ltm_leaf 导致后台结算死循环**（`lib/settlement/strategies.js`）：
  - 现象：会话只有 1 条未合并 STM（下标 0），模型反复提交 `memory.ltm_leaf.stm_indices=[0]`；校验按“至少要 6 条”报错并提示“当前可用的未合并下标（从头取）：0”，条件不可能满足，模型原地重试 59+ 次。
  - 修复：在 `ltm_leaf` 校验入口增加前置判断——未合并 STM 不足 6 条时直接返回可重试错误，明确告知“当前未合并 STM 只有 N 条（不足 6 条），本轮不要提交 memory.ltm_leaf，请删除该字段后重新调用 narrative_anchor_submit 提交其余内容”，不再要求模型凑够 6 条。
- **后台结算单轮提交失败无上限导致无限循环**（`lib/settlement/official-v2.js`）：
  - 新增导出常量 `MAX_SUBMIT_FAILURES = 5` 与 `recordSubmitOutcome(active, resultText, maxFailures)`：`narrative_anchor_submit` 连续返回 `ok:false` 时累计失败次数，成功则归零；达到上限后返回 `retryable:false` 的终止错误并调用 `exec.concludeTurn()` 结束本轮循环，随后 `settle` 因未完成抛错退回官方结算。
  - 结算状态加入 `submitFailures: 0` 计数。

### 验证
- `node --check lib/settlement/strategies.js`、`node --check lib/settlement/official-v2.js` 通过。
- `tests/test-submit-shape-validation.mjs` 29/29 通过（新增：STM 为 1 条/0 条时 `ltm_leaf` 被前置拒绝且提示删除、不再要求凑 6 条；删除后重交被接受并完成）。
- 新增 `tests/test-submit-failure-guard.mjs`：15/15 通过（连续失败 5 次熔断、成功重置、非 JSON/无布尔 ok 不计数、自定义上限）。
- 既有回归全部通过。

## v1.6.23（2026-12-31 发布：严格校验 narrative_anchor_submit 提交结构，修复记忆静默丢失）

### 修复
- **后台结算返回 accepted:true 但 memory/known_facts 全部未落盘**：
  - 根因：模型将 `memory`（及顶层 `known_facts`）以 `JSON.stringify` 后的字符串提交；`normalizeAnchorSubmission` 中 `object(data.memory)` 对字符串返回 `{}`，`Array.isArray(data.known_facts)` 对字符串返回 false，导致 `memory` / `known_facts` 被静默丢弃，而工具仍返回 `{ok:true, accepted:true}`，随后锚点只有 `current_state` 被写入。
  - 修复（`lib/settlement/strategies.js`）：新增 `validateAnchorSubmissionShape()`，在提交处理入口校验根参数与 `current_state`、`memory`、`memory.stm`、`memory.known_facts`、`memory.ltm_leaf`、`memory.ltm_merge`、顶层 `known_facts`、`free_slots`、`free_slots.list` 的 JSON 容器类型；非法结构（如字符串化的对象/数组、数组元素非对象）返回 `{ok:false, retryable:true, error:'提交格式非法：...'}`，明确要求模型按 schema 修正后重新调用 `narrative_anchor_submit`。
  - 校验失败时不设置 `submitted`、`isComplete()` 保持 false，`exec.concludeTurn()` 不触发，后台 Agent 循环可继续由模型纠正重交。
  - 不做字符串化 JSON 的兼容解析（非法格式一律报错要求模型纠正）。

### 验证
- `node --check lib/settlement/strategies.js` 通过。
- 新增 `tests/test-submit-shape-validation.mjs`：22/22 通过（字符串化 memory/known_facts/stm/ltm_leaf/current_state/free_slots/根参数均被拒绝、错误要求重新调用、校验失败不标记完成、纠正为合法对象后接受并完成、空对象与顶层合法 known_facts 数组仍被接受）。

## v1.6.22（2026-12-30 发布：适配 DSH 0.3 的 AgentModel 模型选择，修复后台结算失败）

### 修复
- **后台结算子 Agent 在 DSH 0.3.0-rc.3 报错**：运行时报 `agent/request proposed 'bailu/bailu-2.7-free' after step preparation fixed 'ark-agent-plan-use/deepseek-v4-flash'; use agent.model.select() before step preparation`，导致 `na-background-*` 本轮结算失败。
- **根因**：DSH 0.2.2+ 在步骤准备阶段先固定本轮模型，不再允许在 `agent/request` 中改写 provider/model；NA 的 `installModelSelection` 仍通过 `agent/request` 钩子覆盖模型，和步骤准备固定的模型冲突。
- **修复**（`lib/settlement/official-v2.js`）：
  - 新增 `applyResidentModelSelection()`：宿主提供 `agent.model.select()` 时，在创建/恢复后以及每次 `followup()`（步骤准备）前记录本轮后台模型选择（`provider`/`model`/`reasoningEffort`），对齐宿主 `applyAgentModelSelection()` 用法。
  - 新宿主不再安装旧的 `agent/request` 改模型钩子；仅当宿主没有 `agent.model.select`（老版本）时才回退安装旧 `installModelSelection`（且只装一次）。

### 验证
- `node --check lib/settlement/official-v2.js` 通过。
- 对照宿主 `tavern-plugin/lib/domain/session-model-selection.js`（`applyAgentModelSelection`）与 `background-agent-sessions.js` 的调用时机（创建/恢复后 + 每次后台任务前）逐项对齐。

## v1.6.21（2026-12-23 发布：后台新增已知情报初始冷却与工具读取冷却）

### 新增
- **后台新增 known_fact 默认冷却 5 轮**：`persistAnchorOnly` 对比提交前后 `known_facts`，仅对后台结算新增条目登记初始冷却；人工编辑已知情报不触发。新增配置 `worldbookNewFactCooldown`（默认 5，0 关闭）。
- **世界书工具直接读取也进入冷却**：监听 `session/event` 的 `tool/result`，根据 `meta.worldbookRead.title` 匹配已知情报条目并登记冷却（沿用 `worldbookKeywordCooldown`，默认 10 轮）。
- 冷却表支持每条记录独立轮数，关键词召回冷却逻辑不变。
- **修改文件**：`lib/worldbook-keyword-cooldown.js`、`lib/settlement/official-v2.js`、`lib/index.js`、`scripts/test-wordbook-keyword-cooldown.mjs`。
- **回归**：冷却测试 35/35，其余既有回归与语法检查全部通过。

## v1.6.20（2026-12-23 发布：已知情报冷却期不再注入 DSHT 世界书池）

### 修复
- **冷却条目不再进入 DSHT 世界书池**：`lib/index.js` 的 `session` 世界书来源在 `known_fact` 条目处于关键词冷却期时直接跳过，不再把条目以 `keys` 置空的形式保留在池内，避免 DSHT 世界书快照因条目字段变化触发变更提示。
- **冷却语义保持不变**：仍按真实 `keyword-*` 注入审计登记、冷却 10 轮、内容更新不解除、压缩后重置；冷却结束后自动恢复注册。
- **保留例外**：人工 `force` 条目不受冷却影响；常驻条目原本走前缀注入，不受影响。
- **修改文件**：`lib/index.js`、`lib/worldbook-keyword-cooldown.js`、`package.json`。
- **回归**：`scripts/test-wordbook-keyword-cooldown.mjs` 22/22，其余既有回归与语法检查全部通过。

## v1.6.19（2026-12-23 发布：审计 issue #11–#15 修复与加固）

### 修复
- **#11 世界书数组导入标题 `NaN`**：数组格式导入 records 补上 `index`，无标题条目正确回退为「条目 1」「条目 2」…。
- **#12 请求日志详情**：`loadDetail` 增加同 tick 并发去重；详情缓存按打开顺序 FIFO 淘汰，不依赖对象整数键排序。
- **#14 快捷输入显示开关**：`quickinput/setVisible` 要求 `visible` 为布尔值，缺省/非布尔返回 400。
- **#15 面板健壮性**：`saveInject` 校验 `list.N` 栏位号；`showTip` 清理旧定时器并在卸载时清理。
- **复核不改**：#12/#13/#14 其余条目为既定设计或不构成缺陷的边界路径。
- **修改文件**：`lib/session-worldbook.js`、`lib/client.js`、`lib/index.js`、`package.json`。
- **回归**：新增 `scripts/test-worldbook-import-title.mjs`（2 条）与 `scripts/test-audit-hardening.mjs`（6 条）；既有回归全部通过。

## v1.6.18（2026-12-23 发布：修复 Ext API 顶层 dryRun 响应不一致 / issue #16）

### 修复
- **顶层 dryRun 口径统一**：`lib/ext-api.js` 成功响应顶层 `dryRun` 改为取请求体 `body.dryRun === true`，修复世界书系列命令请求 `dryRun:true` 时返回 `{ dryRun:false, data:{ dryRun:true } }` 的自相矛盾问题。
- **不改变落盘行为**：各处理器原有 dry-run 早退与 confirm 校验保持不变，仅修正响应元数据。
- **修改文件**：`lib/ext-api.js`、`package.json`。
- **回归**：新增 `scripts/test-ext-api-dryrun.mjs`（7 条断言）；既有 MVU 67、当前状态注入 28、快捷输入 29、会话世界书筛选 15、关键词冷却 20、记忆快照 11、预测命中 20、`verify-turn-state` 全部通过。

## v1.6.17（2026-12-23 发布：当前状态页新增 MVU 托管开关）

### 变更
- **托管开关 UI**：当前状态页标题栏新增「托管」胶囊开关，展示 `托管中` / `未托管` / `不可用`，点击在 `external`（外部托管）与 `settlement`（NA 自动管理）间切换；非 MVU 卡禁用。
- **服务端接口**：`getData` 返回 `mvuAvailable` 与 `mvuOwner`；`updateData` 支持 `data.current_state_owner` 切换，仅更新 MVU 变量 owner，不改写已有 `current_state`；命名空间未建时用变量/内置状态补齐。
- **变量源头保护**：未编辑当前状态的其他面板保存（自由栏位、STM/LTM、已知情报等）先按变量唯一源头回填当前状态，避免旧文件值覆盖外部托管的最新变量。
- **新增 helper**：`lib/mvu-public-state.js` 导出 `readMvuPublicOwner`、`setMvuPublicOwner`。
- **修改文件**：`lib/mvu-public-state.js`、`lib/index.js`、`lib/client.js`、`README.md`、`package.json`。
- **回归**：`scripts/test-mvu-public-state.mjs` 扩展至 67 条断言全部通过；现有当前状态注入 28、快捷输入 29、会话世界书筛选 15、`verify-turn-state` 全部通过。

## v1.6.16（2026-12-23 发布：MVU 公共当前状态改为变量唯一源头）

### 变更
- **变量唯一源头**：`resolveCurrentState` 改为始终优先读取 `stat_data.narrative_anchor.current_state`，不再按 `current_state_owner` 过滤；`settlement` 与 `external` 模式下变量有值时都优先于 NA 版本化轮次存储与自持锚点文件。
- **变量缺失才回退**：仅当非 MVU 卡、命名空间不存在或缺少 `current_state` 时，才回退 NA 版本化轮次存储 → 自持文件；新增 `resolveStoredCurrentState` 专供内部回退与结算写回使用。
- **即时生效无需监听**：不注册任何变量变更事件、定时器或轮询；外部/其他程序修改变量后，下一次前台注入、后台快照、面板或 Ext API 读取立即采用新值。
- **结算基线**：`official-v2.persistAnchorOnly` 以变量值为增量合并基线；`source=mvu && owner=external` 时仍忽略模型提交的 `current_state`。
- **after 写回修正**：`settlement` 模式的 after 任务改用本轮刚落库的锚点/版本化状态写入变量（不再反读旧变量）；`external` 模式不覆盖变量，只补齐内置回退记录。
- **面板展示**：`getData` 识别 `source: 'mvu'`，同步展示变量当前状态。
- **STM / LTM 时间地点同步**：新 STM 的 `time/location` 由 `current_state` 自动填充，变量优先后自动采用变量时间地点；`external` 模式忽略模型提交的 `current_state`，`settlement` 模式未提交字段由变量基线兜底。LTM 树节点无独立时间地点字段（摘要由 STM 快照生成）；历史 STM/LTM 保持历史记录不重写。
- **修改文件**：`lib/turn-state.js`、`lib/settlement/official-v2.js`、`lib/index.js`、`lib/mvu-public-state.js`、`README.md`、`package.json`。
- **回归**：新增/更新 `scripts/test-mvu-public-state.mjs` 至 50 条断言全部通过（含 4 条 STM/LTM 时间地点联动断言）；`verify-turn-state` 全部通过；当前状态注入 28、快捷输入 29、会话世界书筛选 15、关键词冷却 20、记忆快照 11、预测命中 20 全部通过。

## v1.6.15（2026-12-23 发布：MVU 公共当前状态变量与外部维护模式）

### 变更
- **新增 MVU 公共当前状态变量**：在 MVU 卡的消息变量 `stat_data.narrative_anchor` 下公开 `current_state`（字段与 NA 当前状态一致）与 `current_state_owner`（默认 `settlement`）。
- **隐藏与权限**：通过 `registerMvuController` 将命名空间标记为 `codeOnly`（`llm:false, code:true`）并加入 `foregroundHidden`；官方后台 MVU 结算不投影该对象，前台正文与变量更新提示也不注入，其他变量不受影响。
- **外部维护模式**：当 `current_state_owner` 为 `external` 时，NA 后台结算忽略模型提交的 `current_state`（其他锚点字段照常合并），并以该对象中的 `current_state` 作为生效状态；前台注入、后台快照、面板、Ext API 与版本化轮次读取均采用它。
- **同步策略**：新增 `mvu-public-state-sync`（settlement after 任务）—— `external` 模式下把 MVU 外部状态回写 NA 锚点文件与按轮存储且不覆盖 MVU；`settlement` 模式下把 NA 生效当前状态镜像回 MVU 对象。面板/Ext API 主动修改当前状态后会同步回该对象并保留现有 owner；非 MVU 卡与锚点总开关关闭时跳过。
- **新增模块**：`lib/mvu-public-state.js`；修改 `lib/turn-state.js`、`lib/settlement/official-v2.js`、`lib/index.js`、`lib/ext-api.js`、`README.md`。
- **回归**：新增开发回归 `scripts/test-mvu-public-state.mjs`（41 条断言）；既有当前状态注入 28、快捷输入 29、会话世界书筛选 15、关键词冷却 20、记忆快照 11、预测命中 20、turn-state 回归全部通过。

### 验证
- 发布前 24 个 `lib/**/*.js` + `bin` 全部通过 `node --check`；`files` 白名单覆盖、无备份文件混入、路径场景 A–E 全部通过。
- 使用当前 DSHT 域函数验证：后台 `pruneVariablesForSettlement` 裁剪 `narrative_anchor` 且保留普通变量；前台隐藏/更新隐藏生效且普通路径可见。

## v1.6.14（2026-12-23 发布：当前状态注入字段名调整）

### 变更
- **前后台注入字段名调整**：`lib/current-state-inject.js` 的 `formatCurrentStateSection` 将「环境」行标签由 `环境:` 改为 `主要环境:`、将「物品」行标签由 `物品:` 改为 `关键物品:`，前台与后台快照同步生效。
- **其余内容不变**：`environment` / `items` 字段 key、`currentStateInject` 配置结构、总开关/子字段开关逻辑、前台省略空字段、后台 `unfilled` 占位、分隔符与未填写提示均未改动。
- **文档与回归**：README 补充注入文本字段名说明；`scripts/test-current-state-inject.mjs` 同步更新 6 处输出断言（仍为 28 条）。

### 验证
- 发布前 24 个 `lib/**/*.js` + `bin` 全部通过 `node --check`；回归测试当前状态注入 28/28、快捷输入 29/29、会话世界书筛选 15/15、关键词冷却 20/20、记忆快照 11/11、预测命中 20/20、路径场景 A–E 全部通过。

## v1.6.13（2026-12-23 发布：当前状态展示面美化）

### 变更
- **当前状态改为卡片化展示面板**：侧边栏「叙事锚定状态」→「当前状态」重构为卡片磁贴布局——顶部 `CURRENT STATE` 标题区 + 「注入前台 / 注入后台」胶囊总开关，下方时间/世界/地点与环境/在场人物/关键物品 3×2 对称磁贴，叙事备忘通栏展示；窄侧栏（容器 ≤380px / ≤260px）自动降为 2 列 / 1 列。
- **字段展示升级**：字段改为标签 + 值卡片（悬停高亮、点击任意字段编辑）；数组字段以标签 chip 展示，空值显示「未填写」；编辑态自动占满整行并使用主题化输入框与保存/取消按钮。
- **迷你注入勾选**：每个字段底部改为「前台 / 后台」迷你 chip 勾选（前台用主题强调色、后台用蓝色区分），总开关关闭时对应 chip 置灰提示不生效。
- **功能逻辑不变**：`currentStateInject` 配置结构、`setCsInjectFlag` / `saveCurrentStateInject` 保存逻辑与 v1.6.12 完全一致，旧锚点数据兼容；未改动任何注入/结算逻辑与 DSHT 运行时本体。

### 验证
- 发布前 24 个 `lib/**/*.js` + `bin` 全部通过 `node --check`；回归测试当前状态注入 28/28、快捷输入 29/29、会话世界书筛选 15/15、关键词冷却 20/20、记忆快照 11/11、预测命中 20/20、路径场景 A–E 全部通过。
- 实机重启 DSH NEXT 后抓图确认 3×2 磁贴布局、胶囊总开关、字段标签与勾选 chip 正常显示。

## v1.6.12（2026-12-23 发布：当前状态注入开关与子字段注入面勾选）

### 变更
- **当前状态新增两个总开关**：在侧边栏「叙事锚定状态」→「当前状态」中新增「注入前台：开/关」「注入后台：开/关」，可分别关闭【当前状态】整段向前台正文或后台结算快照的注入。
- **每个子字段支持前后台独立勾选**：时间 / 世界 / 地点 / 环境 / 在场人物 / 关键物品 / 叙事备忘 7 个字段各自有「注入前台」「注入后台」复选框，按会话保存于锚点 `meta.settings.currentStateInject`（`{ foreground, background, fields: { ... } }`），默认全部开启，旧数据自动兼容。
- **前台注入过滤**：`formatAnchorForInjection` 改由共享模块 `lib/current-state-inject.js` 的 `formatCurrentStateSection(..., 'foreground')` 生成【当前状态】段；关闭总开关或字段勾选时省略对应内容，空环境数组不再输出空行。
- **后台快照与提醒过滤**：`lib/settlement/strategies.js` 的 `anchorSnapshot` 按后台总开关/字段勾选生成【当前状态】段（关闭字段不输出该行）；`stateHintLines` 只催促开启后台注入且仍未填写的字段，后台总开关关闭时不再提示。
- **配置接口**：`getConfig` 返回归一化的 `settings.currentStateInject`；`setConfig` 校验并持久化 `currentStateInject`，空值/缺省字段按默认全开补齐。
- **文档与回归**：README 新增「当前状态注入开关」说明；新增 `scripts/test-current-state-inject.mjs`（28 条断言）。

### 验证
- 发布前 23 个 `lib/**/*.js` 全部通过 `node --check`；备份产物检查、`files` 白名单覆盖检查通过。
- 回归测试：当前状态注入开关 28/28、快捷输入 29/29、会话世界书筛选 15/15、关键词冷却 20/20、记忆快照 11/11、预测命中 20/20、路径场景 A–E 全部通过。

## v1.6.11（2026-12-21 发布：快捷输入面板新增后台结算开关）

### 变更
- **快捷输入面板新增「后台结算开关：开/关」**：位于「剔除前台帧」右侧；打开面板时读取 DSHT `getTavernSettings`，以 `backgroundTaskMinCharsEnabled===true && backgroundTaskMinChars===100000` 判定关闭态，并在按钮 tooltip 标明当前最小字数阈值与作用范围。
- **复用 DSHT「后台任务最小字数限制」配置**：关闭时先将当前 `{ enabled, minChars }` 快照经 `setConfig` 存入 NA `global.json` 的 `backgroundSettleSwitchSaved`，再把 DSHT 全局设置临时改为 `backgroundTaskMinCharsEnabled=true`、`backgroundTaskMinChars=100000`（上限），使 DSHT 跳过自动后台结算与后台任务；重新开启时恢复原配置并清除快照（无快照则关闭最小字数限制）。仅调用 DSHT 公开设置接口，不修改 `tavern-plugin` 运行时。
- **后端 `getConfig` / `setConfig`**：支持 `backgroundSettleSwitchSaved` 合法快照（布尔 + 1–100000 整数）读取、保存与清除。
- **文档**：README 新增「快捷输入面板 · 后台结算开关」说明（开/关语义、快照保存与恢复、全局生效、手动触发不受影响）。
- **回归**：`scripts/test-quick-inputs.mjs` 新增 5 条静态断言（共 29 项）。

### 验证
- 发布前 22 个 `lib/**/*.js` 全部通过 `node --check`；备份产物检查、`files` 白名单覆盖检查通过。
- 回归测试：快捷输入 29/29、关键词冷却 20/20、记忆快照 11/11、预测命中 20/20、路径场景 A–E 全部通过。

## v1.6.10（2026-12-20 发布：快捷输入管理页尺寸与窄侧栏自适应修复）

### 修复
- **管理页根容器尺寸与滚动**：管理页根节点改用专用 `.na-page.na-quick-manager` 定高纵向 flex 布局，覆盖宿主 `.dsh-local-section` 的 grid 大间距与内边距；模板列表改为独立纵向滚动区域，避免模板较多时列表被裁切或无法滚动。
- **窄侧栏溢出与挤压**：模板行支持 `flex-wrap`，操作按钮组在窄宽度下自动换到下一行；搜索框 `min-width:0`，筛选 chip 自动换行；新增 `container-type:inline-size` 与 ≤320px 窄宽断点；清理全局 label 规则对全选行和草稿表单的影响。
- **草稿编辑区样式**：模板名称输入框和多行内容文本域补充 `dsh-local-input` 主题类，宽度自适应且不再继承宿主默认控件尺寸；label 改为紧凑块级样式。
- **快捷输入弹出框窄宽适配**：头部说明与底部按钮允许换行，模板项允许长名称断行、内容预览省略，避免窄宽度下挤压溢出。
- **回归覆盖**：`scripts/test-quick-inputs.mjs` 新增 5 条布局静态断言（共 24 项）。

### 文档
- 补充 `docs/internal/问题记录-20261220-模板丢失恢复.md` 的根因确认：安装目录缺 3 个 lib 源于 DSHT 安装器在 GitHub 不可达时回退 jsDelivr `@HEAD`，而 jsDelivr 文件列表缓存陈旧（25 文件/19 lib）且安装器未校验相对导入闭包；发布产物本身完整。

### 验证
- 发布前全部 `lib/**/*.js` 通过 `node --check`；敏感信息扫描与备份文件检查通过；`verify-paths-scenarios.mjs` 全部场景通过。
- 回归测试：快捷输入 24/24、会话世界书筛选 15/15、关键词冷却 20/20、记忆快照 11/11、预测命中 20/20。

## v1.6.9（2026-12-20 发布：快捷输入弹出框显示勾选、管理页筛选与批量勾选）

### 修复
- **快捷输入数据路径惰性求值（issue #7）**：`lib/quick-inputs.js` 不再在模块加载时固化 `pluginDataDir()` 结果，改为 `quickInputsFile()` 惰性取值，避免 `config.tavernDataRoot` 注入前目录错误或插件启动失败。

### 变更
- **模板增加 `visible` 显示勾选**：`quick-inputs.json` 每条模板新增 `visible` 字段；旧数据缺少该字段时按 `true` 读取（升级后原模板仍显示）。编辑模板名称或内容不会重置勾选状态。
- **新增 `quickinput/setVisible` API**：支持 `{ id }` 单条或 `{ ids }` 批量切换弹出框显示状态，返回 `changed` 与最新 `items`；`quickinput/save` 支持可选 `visible`。
- **管理页筛选与快捷勾选**：侧边栏「快捷输入」增加名称/内容搜索框、`全部 / 已勾选 / 未勾选` 状态筛选、每条模板前的弹出框显示复选框、当前筛选结果全选框（含半选状态）、未勾选「已隐藏」徽标与筛选空态。
- **弹出框精简显示**：输入框上方的快捷输入弹出框仅显示已勾选模板；显示「已勾选 x/y」数量；全部未勾选时给出管理页勾选提示；列表限制最大高度 `min(50vh, 360px)` 并纵向滚动，避免列表膨胀撑爆弹框。

### 验证
- 发布前全部 `lib/**/*.js` 通过 `node --check`；敏感信息扫描与备份文件检查通过。
- 回归测试：快捷输入 19/19、会话世界书筛选 15/15、关键词冷却 20/20、记忆快照 11/11。
- 路径场景检查 `scripts/verify-paths-scenarios.mjs` 与推送后三方一致性 `scripts/verify-consistency.py` 通过。

## v1.6.8（2026-12-20 发布：会话世界书筛选标签修复、预测命中规则对齐与性能优化）

### 修复
- **会话世界书「反选」失效**：`lib/client.js` 的 `matchTag` 在三态筛选重构后未再使用第 4 参数 `useInvert`，导致会话世界书条目及绑定区「已绑定 / 组合 / 可用世界书」四处反选全部无效；现恢复 `useInvert ? !m : m`（空标签仍不受反选影响）。
- **「停用」筛选永远为空**：`lib/session-worldbook.js` 的 `boundWorldbookEntries()` 默认仍排除停用条目（注入/召回/上下文探测/Ext API 语义不变），新增 `options.includeDisabled`；`lib/index.js` 的 `worldbook/get` UI 响应传入 `{ includeDisabled: true }`，让停用条目可展示并被筛选/显示徽标，同时 `bound.entryCount` 仍只统计启用条目。
- **强制注入筛显口径不一致**：会话世界书条目行内在当前选择「⚡强制注入」之外，对上一轮实际强制注入的条目补充「⚡前轮强制注入」徽标；停用条目的强制注入复选框禁用。
- **预测世界书命中规则补齐**：`lib/official-worldbook.js` 输出条目级 `selective / selectiveLogic / caseSensitive / matchWholeWords`，并读取书名级 `case_sensitive / match_whole_words`；`lib/client.js` 的 `predictHit` 对齐 DSHT `worldbook-activation.js` 的主/次关键词逻辑、大小写、整词、单字中文边界与正则 key，无效正则按 DSHT 行为回退普通关键词匹配。
- **文案与有效控件校正**：预测徽标与说明改为「实际召回仍受冷却/分组/预算等限制」；移除会话世界书页在互斥 chips 下无实际作用的「交集」复选框（保留互斥 chips + 反选）。

### 变更
- **预测命中性能优化**：每次渲染只对预测文本源执行一次 `toLocaleLowerCase()`；正则/中文边界/整词正则按渲染轮缓存；单条 `predictHit` 结果按条目对象缓存并在计数筛选、列表筛选、行内徽标间复用。500 条目 × 3 遍、1208 字符文本基准：约 `9.85 ms` → `2.67 ms/渲染`（约 3.7×）。
- 临时/绑定条目实际注入 DSHT 时未携带 `selective`，因此对这些条目仍只按主关键词预测，与当前运行行为一致。

### 验证
- 发布前全部 `lib/**/*.js` 通过 `node --check`。
- 回归测试：会话世界书筛选 15/15、预测命中 20/20、关键词冷却 20/20、记忆快照 11/11。
- 路径场景检查 `scripts/verify-paths-scenarios.mjs` 与推送后三方一致性 `scripts/verify-consistency.py` 通过。

## v1.6.7（2026-12-17 发布：声明 DSH 0.3 兼容性，并补齐 1.6.6 发布同步）

### 变更
- **DSH 0.3 兼容声明**：`package.json` 新增 `engines.dsh: ">=0.3.0-rc.1 <0.4.0"`，`peerDependencies["@deepseek-ai/dsh-agent"]` 调整为 `^0.3.0-rc.1`，避免 DSH NEXT `2.0.29-next`（dsh `0.3.0-rc.3`）因兼容性门禁禁用 `narrative-anchor@1.6.6`。
- **发布同步补齐**：将远端 1.6.6（issue #8–#10：路径穿越 / dryRun 写盘 / 命令白名单绕过）同步回开发正本与发布副本；本次发布不改变运行时逻辑。远端已有 1.6.6 与兼容提交，本版补齐 CHANGELOG 与标准发布记录后正式发布。
- 发布方式：按标准七步流程执行（正本提交 → 发布副本同步 → CHANGELOG → 发布前检查 → 发布副本提交 → REST 推送 → 三方一致性核对）。

### 验证
- 发布前执行全部 `lib/**/*.js` 的 `node --check` 与 `scripts/verify-paths-scenarios.mjs` 路径场景检查。
- 推送后执行 `scripts/verify-consistency.py` 核对远端 / 发布副本 / 开发正本三方一致。

## v1.6.6（2026-12-17 发布：修复审计 issue #8–#10，安全加固，不改变既有功能逻辑）

### 修复
- **#8 绑定世界书来源路径穿越（CWE-22）**：`paths.js` 新增 `isWithinDir(base, target)`（含 base 自身，按路径分隔符边界判定，避免同级前缀目录被误判为子目录）与 `resolveResourcePath(root, relPath)`（空串或含 `\0` 返回 `null`；反斜杠统一为 `/`；拒绝 POSIX 绝对路径与 `//` 开头 UNC；拒绝 `C:` 类盘符；拒绝任一 `..` 段；过滤空段与 `.` 段；最终复核落点在 `<root>/resources` 之下，非法一律返回 `null`）。
- `session-worldbook.js` 的 `readBoundWorldbookDocument` / `writeBoundWorldbookDocument` 共 4 处来源（embedded `cardPath` 与 standalone `path` 的读、写）全部改走 `resolveResourcePath`，越界直接放弃读写。
- `index.js` 的 `worldbook/import` 入口对 `cardPath` / `path` 再加一道 `resolveResourcePath` 收口，非法来源返回 400。
- `official-worldbook.js` 角色卡候选路径改用 `isWithinDir(join(dataRoot, 'resources'), candidate)` 过滤，越界候选跳过。
- **#9 `dryRun` 仍写盘锚点**：`ext-api.js` 的 `cmdWorldbookEntryUpdate` 把 `if (body.dryRun === true) return { data: { dryRun: true, entry: target } }` 提到 `known_fact` 锚点反向同步（`readAnchor` / `writeAnchor`）之前，`dryRun` 只返回预览、不再产生持久化副作用；删除原先位于同步之后的重复早退。
- **#10 命令白名单原型属性绕过**：`ext-api.js` 中 `const handler = commands[command]` 改为 `Object.hasOwn(commands, command) ? commands[command] : undefined`，并新增命令名字符白名单 `^[A-Za-z0-9][A-Za-z0-9._-]*$`；`toString` / `constructor` / `valueOf` / `__proto__` 等原型属性名不再命中，非注册命令统一返回 400 `UNSUPPORTED`。

### 验证
- 5 个改动文件 `node --check` 全部通过。
- 回归测试：`tests/test-memory-snapshot.mjs` 11/11、`tests/test-wordbook-keyword-cooldown.mjs` 15/15、`tests/verify-settlement.mjs` 全部通过。
- 新增临时验证 22 项通过：路径约束 17 项（`..` / 绝对路径 / UNC / 盘符 / 空串被拒，`.` 段与反斜杠正常归一，`isWithinDir` 边界与同级前缀判定）、静态断言 5 项（`dryRun` 早退位于锚点写盘之前、重复早退已删、改用 `Object.hasOwn`、字符白名单存在、不再裸用 `commands[command]`）。

## v1.6.5（2026-12-16 发布：修复审计 issue #3–#7，不改变既有功能逻辑）

### 修复
- **#3-1 `official-worldbook.js` 字段重赋值**：`readBlockDAGChatInfo` 中 `const headBlock` 被二次赋值致 `TypeError` 被外层吞掉，format:1 会话读取 `cardPath` / `cardName` 永久失败 → 改 `let`。
- **#3-2 内嵌世界书读写口径不一致**：`locateOfficialEntry` 的 embedded 分支改传 `readEntries(raw, true)`，与读取侧一致，避免字典型卡内嵌书字段错位（`disable`/`enabled`、`key`/`keys`）。
- **#3-3 free_slots 下标无上界**：新增导出 `FREE_SLOTS_MAX_INDEX = Number.MAX_SAFE_INTEGER` 与 `normalizeFreeSlotIndex()`（非有限/负数归 0、向下取整、夹到正整数安全上界），normalize / merge / 落库三处统一调用，防止超大下标 `while (length <= idx) push()` 撑爆锚点 JSON；不引入业务性数值上界。
- **#3-4 `ext-api.js` 畸形 URL 抛 URIError**：`decodeURIComponent` 移入 try/catch，失败返回 `400 INVALID_ARGUMENT`（「路径编码非法」）。
- **#4-1 `/narrative-anchor/ext` 路由鉴权**：`webServer.register` 增加 `auth: 'anonymous'`，避免宿主默认 required 拦截全部外部调用；`/api/narrative-anchor` 保持原状。
- **#4-2 已停用的 `ui.registerStageView`**：移除 `client.js` 中该 `ctx.effect` 注册调用（不再产生宿主停用警告）；`NaStageView` / `NaStageScene` 等自绘组件保留未删。
- **#5 `pruneDeletedSessions` 清理路径错误**：去掉多写的 `session-` 前缀并对 sessionId 归一化（`[^\w-] → _`），与 `data-store.js` / `session-worldbook.js` 的 `fileFor` 规则一致；同时把死分支数据文件清理补进第一段循环（此前分支条目已被移出注册表，第二段取不到 sid，导致清理实际不执行）。
- **#7 模块顶层固化插件数据目录**：`data-store.js`、`quick-inputs.js`、`persona.js`、`persona-mask.js`、`session-worldbook.js`、`worldbook-combos.js`、`family.js` 的顶层路径常量改为惰性函数，在 `config.tavernDataRoot` 注入之后再解析；`paths.js` 的 `setTavernDataRoot` 在数据根变化时清空 `pluginDataDirCache` / `dataDirCache`。
- **#6 无代码改动**：对 DSH NEXT 内核 0.3.0-rc.2 + 社区桌面客户端核对结论为「无接口级不兼容」，已在 issue 中回复说明。

### 验证
- 全部 `lib/**/*.js` 通过 `node --check`（0 失败）。
- 回归测试：`scripts/test-memory-snapshot.mjs` 11/11、`scripts/test-wordbook-keyword-cooldown.mjs` 20/20、`test-v0.8.0-core.mjs` 61/61 通过（测试自身改为先注入数据根再写锚点，匹配 #7 的惰性路径行为）。
- 新增临时验证：`normalizeFreeSlotIndex` 边界值 5 项通过；数据根切换后 `pluginDataDir`/锚点/combos/masks 落入新目录 6 项通过；`pruneDeletedSessions` 清理含特殊字符的死支线锚点与世界书、不误删存活会话 5 项通过。

## v1.6.4（2026-12-14 发布：修复新装 / 未保存配置时的启动崩溃）

### 修复
- **启动崩溃**：宿主在「新装插件、尚无保存配置」场景会以 `config = undefined` 调用 `apply(ctx, config)`，原实现直接 `config.debug` 裸访问，抛出 `TypeError: Cannot read properties of undefined (reading 'debug')`，插件加载失败（面板显示「加载失败 / 启动失败」）。
- `apply` 入口增加配置缺失兜底：`config` 不是对象时回落到 Schema 默认值 `Config['~standard'].validate({}).value`，若该调用异常再退 `{}`；已有配置的实例行为不变。

### 验证
- 真实复现：`apply({}, undefined)` 修复前抛出 `reading 'debug'`；修复后该异常消失，执行继续推进到后续 `ctx` 调用。
- `Config['~standard'].validate({})` 返回完整默认值，兜底不丢 `injectPosition: 'before-rules'`、`worldbookKeywordCooldown: 10`、`extApiEnabled: true` 等默认项。
- `node --check lib/index.js` 在开发副本与发布副本均通过。

## v1.6.3（2026-12-13 发布：本局结算开关按注入面收窄）

### 变更
- `settle_enabled=false` 不再等同于「本局停掉所有后台结算」：MVU 卡仍由 Tavern 官方结算、变量照常更新，只撤掉叙事锚定注入结算请求的内容。
- 5 个 `settlementSection`（锚点快照 / 结算协议 / LTM 提示 / 自由栏位 / 后台指导）在关闭时返回空串，由宿主过滤。
- `narrative_anchor_read` / `narrative_anchor_submit` 增加官方原生 `enabledFor({gameId})`，关闭时不会进入结算 tools 列表；`execute` 内二次拦截兜底。
- 局内设置字段 label 改为「叙事锚定参与后台结算」，说明区分 MVU 卡与非 MVU 卡。
- 非 MVU 卡没有官方结算引擎，关闭后仍是不结算；前台注入、LTM/STM、常驻世界书、前台工具均不受影响。

### 验证
- 闸门单元测试 12/12 通过（关闭：5 段空串 + 2 工具 `enabledFor=false` + `execute` 拒绝；开启：2 工具启用 + 快照非空）。
- MVU 真机 A/B：关闭态结算请求仅 `mvu_submit_update` 等原生工具，无任何 NA 段落或工具；变量块在该轮结算时刻写入。
- `node --check` 覆盖 `lib/index.js`、`lib/settlement/official-v2.js`、`lib/client.js` 全部通过。

## v1.5.1（2026-12-13 发布：公开文档随包分发）

### 新增
- **`docs/public/` 随包发布**：7 篇对外文档进入仓库与 npm `files` 白名单——`EXT_API.md`、`V2_OFFICIAL_API.md`、`005-official-plugin-api-and-settlement-analysis.md`、`ANCHOR_V2_DESIGN.md`、`DATA_DIRS_AND_CONTEXT_OPTS.md`、`TESTING.md`、`DEVELOPMENT_PITFALLS.md`。
- 安装后即可在 `node_modules/narrative-anchor/docs/public/` 读到接口协议与设计说明，不再依赖本机开发目录。

### 变更
- `docs/` 拆为 `public/` 与 `internal/`：`.gitignore` 改为只排除 `docs/internal/`；`package.json` → `files` 增加 `docs/public/`。
- `GET /v1/commands` 的 `docs` 字段改为 `docs/public/EXT_API.md`，README 链接同步更新——该路径在发布包中真实存在。
- `sync-from-dev.mjs` 新增步骤 3.5，发布同步时自动复制 `docs/public/`。

### 脱敏
- 公开文档移除本机绝对路径（改为 `<DSH_HOME>` / `<DSHT>` / `<DSHT 安装目录>` 占位）、内网地址（改为 `<局域网IP>`）、私人角色卡文件名与角色名。

### 验证
- 7 篇公开文档与正本逐字节 SHA256 一致；扫描确认无绝对路径、内网 IP、令牌、私人角色名。
- `node --check` 覆盖 `lib/ext-api.js`、`lib/index.js`、`lib/turn-state.js`、`bin/na.mjs` 全部通过。

## v1.5.0（2026-12-13 发布：Ext API 挂载到宿主 webServer）

### 变更
- **不再自建 HTTP 服务**：删除 `http.createServer` 与 `start()/stop()`，Ext API 改为 `ctx.webServer.register({kind:'prefix', path:'/narrative-anchor/ext'})` 的前缀路由，复用 DSHT 已在跑的端口，不新增监听。
- **路径放在 `/api` 之外**：宿主只对 `/api` 与前端索引做浏览器会话认证，自定义前缀路由由插件自行鉴权——仍用 NA 自持 Bearer Token，不依赖每次启动都变的宿主 launch token。
- **发现文件**新增 `transport: "host-webserver"` 与 `basePath`，`url` 直接给出完整可访问地址（含前缀）。
- **`extApiPort` 标记废弃**：保留字段仅为兼容旧配置，值不再生效。
- **经 dsh-pocket 可达**：pocket 单上游转发模型下，`http://<局域网IP>:3081/narrative-anchor/ext/...` 可直接访问；两层凭证 = pocket PIN（`?token=<PIN>`）+ NA Bearer Token。

### 新增
- `Origin` 同源校验：带 `Origin` 且非同源/非 loopback 时返回 `403 FORBIDDEN`，挡住浏览器跨站调用。
- CLI `--pin <PIN>`：自动把 pocket 访问密码追加为每个请求的 `?token=`；`--url` 支持内嵌 query。
- CLI 识别 pocket 的裸 `{"error":"unauthorized"}`，翻译为 `PIN_REQUIRED` 并提示用法。

### 兼容性
- 命令集、请求/响应格式、错误码、`rev`、`dryRun`/`confirm`、会话写串行化、审计格式全部不变。
- 唯一不兼容点：硬编码 v1.4.0 随机端口地址的调用方需改用发现文件或宿主地址 + 前缀。

### 验证
- `node --check` 三个改动文件通过；模拟宿主端到端覆盖发现文件、CLI、鉴权、Origin 403、前缀边界。
- 真机重启后：旧端口 58492 消失，`ext-api.json` 写为 `host-webserver`，`127.0.0.1:60326/narrative-anchor/ext/v1/health` 返回 200。
- 经 `http://192.168.1.76:3081` + PIN：health 200、`/v1/commands` 返回 37 个命令、`POST /v1/execute`（`state.get`）正常、`state.patch --dry-run` 正常；无 PIN 401、有 PIN 无 NA Token 401、错 PIN 明确报错。

## v1.4.0（2026-10-24 发布：Ext API v1 + CLI）

### 新增
- **外部接口（Ext API v1）**：独立监听 `127.0.0.1`，插件自持 Bearer Token；发现文件 `plugin-data/narrative-anchor/ext-api.json`，Token 文件 `ext-api-token`。
- **统一入口**：`POST /v1/execute`（或 `POST /v1/<command>`），支持 `expectedRev` 并发保护、`dryRun` 预览、`confirm` 高风险写保护、`requestId` 审计关联。
- **读命令**：`snapshot.get`、`session.list`、`state.get`、`route.get`、`prompt.get`、`memory.get`、`memory.stm.list`、`memory.ltm.tree`、`memory.facts.list`、`worldbook.get`、`worldbook.library`、`worldbook.bind.list`、`worldbook.entry.list`。
- **写命令**：`state.patch`、`route.patch`、`prompt.set/reset`、`memory.stm.*`、`memory.ltm.*`、`memory.fact.*`、`worldbook.bind.*`、`worldbook.entry.*`、`worldbook.select.*`、`worldbook.import`。
- **CLI**：`bin/na.mjs`（`na health|snapshot|state.patch|memory.stm.add|call …`），自动读取发现文件，支持 `--dry-run / --confirm / --expected-rev`。
- **审计**：`ext-api-audit.jsonl`，超过 5MB 轮转，不记录正文。

### 修复/加固
- `prompt.reset` 改为删除键回落默认值（布尔默认值不全是 `false`，此前 `deleteBackgroundSessionOnBlock` 会被错误写成 `false`）。
- `worldbook.entry.update` 的 `scope=bound|official` 支持 `dryRun`（无需 confirm），真正落盘仍需 `confirm:true`。
- 同会话 Ext API 写操作串行化，避免 read-modify-write 互相覆盖。
- Ext API 取会话只接受精确匹配，禁用“单会话兜底”，避免外部请求写错角色卡/世界书。

### 验证
- `node --check` 全部通过；临时会话端到端测试覆盖鉴权 401、CRUD、dryRun、REV_CONFLICT、CLI 四个命令。

## v1.3.9（2026-12-13 发布：世界书触发词读取与 DSHT 对齐）

### 修复
- **触发词字段按书格式分派**，与 DSHT `worldbook-resource.js` 的 `identifyDocument()` 完全一致：原生独立书（`entries` 为对象字典）读 `key` / `keysecondary`；卡内嵌或 `entries` 数组书读 `keys` / `secondary_keys`。此前 NA 统一 `keys` 优先，原生书里残留的旧 `keys` 会覆盖真实 `key`，造成「库里有但不触发、库里没有却触发」。
- **二级触发词全链路补齐**：官方书预览、bound 绑定、临时书导入与 `worldbookEntries` 交付都读取并保留 `secondaryKeys`；此前完全不输出二级触发词。
- **库列表启用数**：原生书改用 `disable !== true` 统计，不再把 `disable:true` 算作启用（此前 24 条停用条目中 20 条被误计）。
- **卡内嵌书格式判定**：`character_book` 存在时一律按 embedded 语义读取，即使 `entries` 是对象字典也不会错读为原生字段。
- 标题规则对齐宿主：`comment || name || 首个触发词`。

### 验证
- 以 DSHT 自身 `inspectWorldBookDocument()` 为基准逐条比对：外部绑定书 98 条、卡内嵌 102 条、bound 24 条、导入 41 条，主/二级触发词与启用态均为 0 差异；12 本独立书启用数与宿主 `enabledCount` 全等。

## v1.3.8（2026-12-09 发布：关键词冷却登记竞态 + bound 条目每轮注入）

### 修复
- 关键词冷却登记改为扫描 `cleared < turn < current` 窗口内的全部召回审计，逐条登记、同一 id 取最大轮次；修复 v1.3.5 只读「mtime 最新一条」且要求 `turn < current` 导致真实注入几乎从不登记的问题。
- bound 池交付副本剥离 `{{// … }}` 行内注释，避免被 DSHT 分类器判为动态条目而每轮注入；源世界书文件不改，语义宏（`{{getvar::}}` / `{{char}}` 等）原样保留。

## v1.3.7（2026-12-05 发布：DSHT 3.5.0 / sqlite 兼容性修复）

### 修复
- 后台结算「按局选择的模型」在 sqlite 会话下读不到：新增 `readSqliteSelection()`，`sqliteCellValue()` 支持对象型 `inline`。
- 外部世界书绑定读不到：`readExternalBindings()` 优先读 `dataRoot/.worldbook-bindings.json`，独立书路径兼容 `dataRoot` 与 `resources` 多种布局；卡匹配增加 basename 兜底。
- sqlite 会话 `forkedFrom` 缺失导致支线族谱断链：解析并回填 `forkedFrom.sessionId`。

## v1.3.6（2026-12-05 发布：format:3 / sqlite 会话官方世界书为空）

### 修复
- 新增 `readSqliteChatInfo()`：从 `chat.sqlite` 读取 `cardPath` / `cardName` / `sessionId` / `mode`；`readChatFromDisk()` 在无 `snapshots/` 时优先走 sqlite，再回退 block DAG。修复新版 sqlite 会话「官方世界书」整页为空。

## v1.3.5（2026-12-04 发布：已知情报条目关键词召回冷却）

### 新增
- `lib/worldbook-keyword-cooldown.js`：只统计 `worldbook-recalls` 审计里 `reason` 以 `keyword` 开头、且 ref 属于 session 池（`known_fact`）的**真实关键词注入**；被人工 force、bound 池、工具调用命中的条目不登记。
- 新增配置项 `worldbookKeywordCooldown`（默认 `10`，`0` 关闭）。
- 冷却期间条目不参与关键词激活，但仍留在世界书池内 —— 工具检索、常驻、人工 force 均不受影响。
- 冷却**不因条目内容更新而解除**（不使用内容哈希 / `virtualEntryVersion` 做键）。
- **上下文压缩后整体重置**：读取 `injection-state.postCompaction`，清空该会话冷却表并置 `clearedThrough` 水位，避免压缩前那条审计在重置后立刻回填。
- `tests/test-wordbook-keyword-cooldown.mjs`：9 例覆盖登记范围、10 轮边界、`rounds=0` 关闭、压缩重置与重置后重新登记。

### 实现说明
官方池条目字段白名单不含冷却声明，故采用「冷却期内仅把 `keys` / `secondaryKeys` 临时置空」的方式：DSHT `keywordEvaluation` 以 `primary.length > 0` 判定命中，keys 为空即不被关键词激活。除 NA 自身 `plugin-data` 下的冷却状态文件外，不写任何聊天数据或运行时状态。

## v1.3.4（2026-12-04 发布：记忆快照去重与 bound ref 归一）

### 修复
- `buildMemorySnapshot`：STM 按 `(turn, summary.trim())` 保留首条去重、LTM roots 按 id 去重，避免同层重复结算产生重复记忆行（实测 STM 7→6）。只影响快照文本，不改 `memory.stm` 落盘数据。
- `normalizeRef`：补 `plugin:narrative-anchor/bound/` 命名空间分支（`bound_4_12` → `bound:4:12`），与前端 `lib/client.js` 对齐。纯归一化，不改变注入决策。

## v1.3.3（2026-12-04 发布：开发测试脚本对齐现役 API，无运行时改动）

### 修复（仅测试脚本，不涉及插件行为）
- `tests/verify-settlement.mjs`：旧版 import 已删除的 `lib/settlement/index.js`
  （`createAnchorSettlementProvider` 编排器在去补丁化后整体移除），脚本直接跑不起来。
  改为验证现役链路：`createAnchorStrategy.handle`（read / submit + 三条校验）→
  `applyAnchorSubmission` 落库 → `writeAnchor` 持久化，并核对 STM 轮号 / `meta.turn_count`
  等于聊天楼层号、同层重生成不前进、跳层跟随。
- `tests/test-memory-snapshot.mjs`：旧版捕获 `registerForegroundSection` 的 `buildSection`，
  而该 API 在 v1.x 已换成官方 `turnSection`（只出当前状态/世界书），记忆快照改为
  `llm/stream` 中间件现算后写入 `injection-state.pending`，由 `worldbookSource` 下一轮注入一次。
  改为捕获真实 `llm/stream` 中间件，覆盖：LTM 逐条在场判定（缺席全文 / 在场 √）、
  STM 满 5 轮冷却才补注、摘要已在上下文则跳过、全部 LTM 在场跳过 LTM 行、空 haystack 保守跳过。
- 两个脚本改为清理真实落盘目录（`pluginDataDir()/anchors`），旧版清的是仓库内不存在的 `data/anchors`。

### 变更
- 首次把上述两个开发测试脚本纳入仓库（`tests/`；仓库 .gitignore 仍将 `scripts/` 视为本机发布脚本目录），可离线直接跑。

### 不受影响
- `lib/` 下所有运行时文件与本版无差异（v1.3.2 行为不变）。
## v1.3.2（2026-12-04 发布：轮次口径对齐聊天楼层号）

### 修复
- **面板「轮次」不再等于「结算提交次数」**。旧实现用 `meta.turn_count++`，每提交一次结算就 +1，
  同层重新生成、失败重试都会让轮次往前走；而 STM / 已知情报早已按 DSHT 楼层号记账，
  于是两套编号越走越偏（实测同一会话面板 9、实际楼层 22）。
- `applyAnchorSubmission` 入口统一取一次楼层号（`chat.messages` 最后一条 assistant 的 `turn`），
  STM、已知情报 `--N轮--` 段标记、`meta.turn_count` 三处共用同一个值：
  - 同层重新生成 / 重试不前进；
  - 回退到更早楼层时轮次跟着回到该层；
  - 楼层跳号（失败轮照样占号）时照抄楼层号，不做连续计数。
- `ltm_snapshot.turn`（沿用 `meta.turn_count`）与面板统计卡、`getAnchorStats` 因此一并变楼层号。
- 旧数据（`turn_count` = 提交序号）在下一次结算时被楼层号天然校正，无迁移脚本。
- 拿不到楼层（无 assistant 消息）时保留旧值，不再自增。

### 清理
- `enforceRootLimit` 的兜底节点仍残留 `turn: 0` 硬编码（2026-10-24 已删掉节点上的 turn），一并移除。
- 本地回归脚本按现行语义修正：`createLeafLtm` 需显式 `stm_indices`、旧扁平 `ltm` 不再迁移、
  根节点兜底上限 15（原断言 11）；新增 T2b 覆盖楼层号对齐（同层重生成 / 跳号）。

### 不受影响
- 注入、结算上下文、LTM 生成/归并阈值、当前状态版本控制均不改动。
## v1.3.1（2026-12-02 发布：请求体审计 OOM 减负）

### 修复
- **请求体审计不再把完整请求常驻内存**。旧实现用 `JSON.parse(JSON.stringify(...))` 深拷贝每条
  请求的 `messages/system/tools` 存进 200 条环形缓冲，并在启动时回灌 100 条完整历史；重型会话
  下可把 Electron 宿主堆吃穿（社区实测 `exitCode 134`）。
- 现在内存缓冲只保留元数据（`id/时间/会话/类型/模型/字符数/末条预览/轮次`，单条约 450 字节）；
  完整请求体一次性序列化后落盘到 `plugin-data/narrative-anchor/logs/records/<id>.json`
  （保留最近 120 份，按 mtime 淘汰），面板展开某条时才按需读取。
- 启动只读 JSONL 尾部 512 KB 并只取元数据行；旧格式含完整上下文的长行直接跳过，不再回灌。
- 拦截范围收窄：只记录酒馆会话（`sessions.json` 映射）与 `na-background-` / `background-`
  会话，工作台与主 Agent 请求不再进入审计。
- 请求路径去掉重复深拷贝与逐条 `JSON.stringify` 字数统计，每条请求只序列化一次。

### 变更
- 请求体日志面板：列表只显示元数据，展开条目时才拉取该条完整请求体（前端最多缓存 5 条）；
  `requestLog` 接口不再整包返回完整上下文，新增 `requestDetail` 按 id 读取。
- 旧版 JSONL 历史记录仅保留元数据可列，不再显示完整请求体。

### 不受影响
- 注入、结算、压缩拦截、舞台导演拦截逻辑均不改动；`llm/stream` 钩子仍原样透传 `options`。

## v1.3.0（2026-11-26 发布：当前状态加版本控制，重新生成/回退时同步回退）

### 新增
- **当前状态版本化**：当前状态（时间/世界/地点/在场人物/环境/物品/叙事备忘）原是自持文件里
  的一份累积字段。正文被重新生成、或回退到更早的轮次后，场景已经变了，状态却还停在后来
  那一轮，前后自相矛盾。
- 现改为由宿主**按轮存储**承载：每轮结算把当前状态写一份到该轮的**正文版本**下；读取时只认
  「版本仍等于该轮此刻正文版本」的记录。于是重新生成（正文版本变）与回退（后续轮次的消息被删）
  都会自动落到上一个仍然有效的状态，无需插件自行同步。
- 覆盖的读取点：前台注入（`turnSection` 的【当前状态】）、后台结算上下文（【当前叙事锚定快照】）、
  状态面板（`getData`）。

### 变更
- 结算落库（`persistAnchorOnly`）在写文件之外，追加一次轮次存储写入；**合并基线**也换成版本化
  状态——本轮提交只带变化字段，未提交字段要保留「上一轮的值」，基线必须是版本化后的那份，
  否则回退后未提交字段会沿用已失效轮次的值。
- 人工编辑锚点数据（`updateData`）后同步写一份轮次存储，否则下一轮结算的基线仍是旧值。
- 新增 `lib/turn-state.js`（版本化读写）与 `scripts/verify-turn-state.mjs`（行为验证，
  复刻宿主按轮存储语义，覆盖正常读取 / 重新生成回退 / 重做后生效 / 回退到更早轮 /
  无记录回退文件 / 版本不符写入失败 / textVersion 取值 / 非法入参不崩 共 8 个场景）。

### 不受影响
- **LTM、已知情报（known_facts）、STM、自由栏位一律不动**，仍只落自持文件，按原逻辑维护。

## v1.2.7（2026-11-26 发布：修复锚点提交顺序提示词）

### 修复
- **锚点提交被宿主拒绝**：MVU 结算时模型常先调用 `mvu_submit_update` 提交变量，
  再调用 `narrative_anchor_submit`；宿主在变量提交后即置位 `stopped`，所有插件工具被拒绝
  （返回「当前任务已经提交完成，请结束本轮。插件工具请在提交结算之前调用。」），
  导致本轮锚点数据完全不更新。
- 结算协议（`DEFAULT_BACKEND_SETTLE_PROTOCOL`）与 `narrative_anchor_submit` 工具描述
  均改为明确要求：**`narrative_anchor_submit` 必须在 `mvu_submit_update` 之前调用**，
  并写明顺序错误的后果，避免模型把两者当平行工具一起提交。
- 移除已失效的 `posture_submit` 顺序提示及对其他工具名的点名。

## v1.2.6（2026-10-30 发布：动态快照页增加「条目去向」说明，避免误读为世界书丢失）

### 改进（界面说明，不影响召回 / 注入行为）
- **背景**：`native-skills` 策略下，卡内嵌的**纯文本非常驻**条目会被 DSHT 按内容相似度聚成「技能」
  （改由模型按需检索读取），**常驻**条目则每轮直进固定前缀 —— 二者都**不参与本轮关键词召回**，
  因此动态快照表里只会出现极少数条目。实测某会话：世界书共 25 条 → 表内 0 条官方条目
  （25 = 0 本表 + 4 常驻 + 21 已技能化）。此前界面无任何说明，极易被误认为**世界书丢失/未生效**。
- **动态快照页顶部提示条**（仅在最新轮、且确有条目不在表中时显示）：
  列出「官方世界书共 N 条 → 其中在本表 X 条 · 常驻 Y 条（每轮直进固定前缀）· 另有 Z 条不在本表
  （native-skills 下通常已技能化，按需检索）」，并指明完整条目在「官方世界书」页签。
- **「这是什么？」展开区新增一节**：「为什么表里的条目比我的世界书少？（世界书没丢）」，
  逐条解释三类天然不在表中的条目 —— ① 常驻（直进固定前缀）② 已技能化（按需检索）
  ③ 主动补查（不进快照、只活当轮）。
- **「官方世界书」页签标签说明补充**：已被技能化的条目在该页会落为「未召回」，
  此处明确说明它**不属于丢失**。

### 内部
- `lib/index.js`：`worldbook/get` 透传召回审计的 `strategy`（`legacy` / `native-skills`），
  供前端按策略给出准确措辞（只读透传，无副作用）。
- 条目去向统计的命中判定同时用 `ref` 与 `title`，与 v1.2.5（issue #2）的 ref 错位修复保持同一口径。

## v1.2.5（2026-10-30 发布：动态快照区 ref 错位时按标题回退匹配，issue #2）

### 修复
- **动态快照区条目整列串位（issue #2）**：卡内嵌世界书 `entries` 为**数组**时，DSHT 在召回前会把
  「卡内嵌 + 绑定外部书」合并成一本（`dsh-tavern/lib/domain/worldbook-merge.js`），uid 冲突时
  **重分配编号并跳过已占用号**，因此审计里的 `ref` 与插件按数组下标建的 `ref` **错位**（偏移 +1/+2，
  不固定）。原逻辑「ref 优先、title 兜底」中兜底只在 **ref 未命中**时才生效，错位时 ref 会命中
  别人的条目 → 快照区显示的**正文与关键词整列串位**。
- **新匹配策略**（`lib/client.js` 动态快照区）：**ref 命中且标题自洽才用 ref，否则按标题匹配，
  最后退回 ref**。
  - 未错位场景（字典型独立书 / uid 无冲突）：ref 首选手感不变；
  - 错位场景：ref 命中但标题对不上 → 改信标题，找回正确条目；
  - 无标题条目（title 退化为 ref）：自动退回 ref 命中，行为不变；
  - **同名条目不会串**：自洽校验放在最前，`entry:1 同名-A` / `entry:2 同名-B` 不会因纯 title 优先被错取。

### 文档
- `lib/official-worldbook.js` 的 `readEntries()` 注释补充 issue #2 的约束：此处只对齐**单本书**的
  ref 规则，**不**复刻 `worldbook-merge` 的编号分配（绑定关系随时可变，复刻需长期同步维护，
  收益低于风险）；消费侧一律不得单信 ref。

### 验证
- 离线验证 23/23 PASS（issue 错位对应表全量、同名条目回归、无标题条目回归）。

### 升级提示
- 行为变化：仅影响动态快照页的条目关联展示（正文 / 关键词），不影响召回、注入与结算。
- 版本号：`1.2.4` → `1.2.5`。

## v1.2.4（2026-10-29 发布：剥离范围重定稿——保留世界书区与 skill catalog）

### 变更
- **剥离规则修正**：v1.2.3 把世界书快照与 skill catalog 一并当作注入段剥离，导致模型失去稳定累积的
  世界书知识与技能工具清单（世界书 / 写作 skill 停摆）。
- **新规则**：开启 `stripForegroundFrame` 时——
  - **剥离**：前台帧（当前状态 / 写作规则 / 现场 / 文风联想 / 抗八股等每轮重生成的动态段）+
    常驻段（轮次指导 / 人称 / 字数 / 格式要求等 runtime-preset 尾部）；
  - **保留**：世界书区（对话格式 / 世界书资料更新 / 本轮世界书上下文——稳定累积、位于帧段之前，
    无 sections 元数据）+ skill catalog（`<system-reminder><available_skills>` 工具清单，DSH 在技能
    目录变化时注入完整替换，出现时恒位于 frameStart 之后）。
- **定位机制不变**：frameSignals 只用于定位 frameStart（最早动态帧段位置），其后全部截断；
  无 skill catalog 的请求走正常截断；catalog 在保留区（frameStart 前）时不重复拼接。

### 升级提示
- 行为变化：开启剥离时，世界书与 skill catalog 保留在请求中，仅前台帧与常驻段被剥除。
- 版本号：`1.2.3` → `1.2.4`。

## v1.2.3（2026-10-29 发布：前台帧剥离修复——请求尾部自动注入段全剥除）

### 修复
- **前台帧剥离未生效**：v1.2.0 引入的剥离中间件按 `source.form` 过滤独立 foreground-frame 消息，
  但官方实际把前台帧拼进最后一条 user 消息的 `content` 文本（玩家输入之后），且正文请求
  `purpose='body'` 被中间件的 `purpose !== undefined` 一律跳过——导致开关开启后请求体无任何剥离。
- **修复方案**：
  1. **purpose 判定修正**：正文请求（`purpose === 'body'`）才放行剥离；
  2. **无条件截断定位**：信号集 = 世界书标记【本轮世界书上下文】+ 全部 `source.sections` 原文
     （前台帧段 + runtime-preset 常驻段 + 未来官方新增注入段），取信号在 `content` 中的**最早出现位置**
     作为"玩家输入之后"的注入区起点，其后全部删除；前台帧段同时从 sections 元数据剔除（UI 同步）；
  3. **仅请求时剥离、不落盘**：关闭开关自然恢复；全部信号不命中则不剥（日志可观测，不误删玩家输入）。
- **使用场景**：直接与模型对话 / 调试上下文组装——开启后玩家消息成为请求尾部，
  不受每轮自动注入（前台帧 / 世界书快照 / 常驻段）干扰。

### 升级提示
- 行为变化：`stripForegroundFrame` 开启时，游玩正文请求剥离玩家输入之后的全部自动注入段；
  前置 system / 常驻前缀 / 历史保持不动，**不影响前缀缓存**。
- 版本号：`1.2.2` → `1.2.3`。

## v1.2.2（2026-10-29 发布：「在上下文」标记兼容性修复——排除后台请求干扰）

### 修复
- **「在上下文」标记可能误判**：`readLatestReplyContext` 旧逻辑只按 `task === 'reply'` 筛选最新请求，未排除 `scope === 'background'` 的后台请求（结算/子代理/NA 自身后台等）。DSHT 当前版本后台请求的 `task` 也可能被识别为 reply 类，导致读到错误的上下文文本，进而让 `entryPresentInContext` 判断所有条目都不在上下文里。
- **修复方案**：筛选条件改为 `task === 'reply' && scope !== 'background'`，确保只读前台正文请求；向后兼容旧版没有 `scope` 字段的请求。
- 同时包含 v1.2.1 的 bound 命名空间规范化修复（动态快照「未知」标签）。

### 升级提示
- 纯后端读取逻辑修复，无协议/数据格式变更；升级后「在上下文」标记恢复正常。
- 版本号：`1.2.1` → `1.2.2`。

## v1.2.1（2026-10-29 发布：动态快照「未知」标签修复——兼容 DSHT 新版绑定世界书 ref 命名空间）

### 修复
- **动态快照页「会话」来源条目显示「未知」标签**：DSHT v2.x 新版把绑定世界书条目的 ref 格式从 `bound:<书序>:<条序>` 改成了 `plugin:narrative-anchor/bound/bound_<书序>_<条序>`，但 NA 插件前端的 `normalizeRef` 函数只处理了 session 类型的新命名空间，没处理 bound 类型的，导致 `refSource()` 识别不出来源、显示「未知」。
- **同步修复「在上下文」标记对齐**：同一处 `normalizeRef` 补齐 bound 命名空间后，`ctxPresent`（📌在上下文）与 `recallEntries` 的 ref 口径统一，绑定世界书条目的「在上下文」标记恢复正常。
- 影响范围：动态快照页所有绑定世界书条目（如 OOC 指令、Global Erotic Style 等）；纯前端修复，无协议/数据格式变更。

### 升级提示
- 纯前端显示修复，无后台行为变化；老用户升级后绑定世界书条目来源标签即恢复正常。
- 版本号：`1.2.0` → `1.2.1`。

## v1.2.0（2026-10-29 发布：前台帧剥离调试开关）

### 变更
- **新增「剔除前台帧」总开关**：快捷输入面板「管理模板」按钮左侧。开启后，正文请求在到达模型前剥离本轮前台帧（`foreground-frame` + `worldbook-snapshot` + `card-system-prompt-update` + `dialogue-format-update`），玩家消息成为请求尾部，可直接与模型对话/调试，不受前台帧干扰。
- **仅请求时剥离**：通过 `llm/stream` 前置中间件原地过滤最后一条用户消息之后的消息，不落盘、不影响存储/轮次/世界书召回/结算，不影响前缀缓存（promptSection 常驻段、历史、玩家输入均保留）；关闭即恢复。
- **全局配置**：`stripForegroundFrame`（默认关，存 `global.json`，面板切换即时生效）。

### 备注
- 本版本同时包含 1.1.3 日志路径修复的正本补录（pluginLogDir/pluginLogFile 全部落地）。

## v1.1.3（2026-10-29 发布：日志路径修复——不再写到系统桌面）

### 修复
- **日志不再写到系统桌面**：旧逻辑拼 `<DataDir>/desktop/logs/`，一旦 DataDir 探测退化成用户 profile 根，`/desktop/logs` 就正好撞上 Windows 系统桌面目录，导致 `na-debug.log` / `na-proj-diag.log` / `na-request-log.jsonl` 全部跑到用户桌面上，非常扎眼。
- **改用 DSH 插件标准位置**：日志改放 `<插件数据目录>/logs/`（即 `<用户数据根>/plugin-data/narrative-anchor/logs/`），与插件其他自持数据同处一个目录，自包含、易迁移，且不再与系统目录名重叠。
- 新增 `paths.js` 的 `pluginLogDir()` / `pluginLogFile()` 两个函数；`desktopLogDir()` / `desktopLogFile()` 保留向后兼容但不再用于 NA 自身日志。
- 日志文件名、轮转策略、大小上限、失败静默跳过行为均不变。

### 升级提示
- 老用户机器上已经写到桌面的 `logs` 文件夹不会自动迁移，手动删除即可（调试日志无保留价值）。
- 本次为纯路径修复，无协议/功能变更；存量会话不受影响。
- 版本号：`1.1.2` → `1.1.3`。

## v1.1.2（2026-10-28 发布：known_facts 收敛 + 结算状态提示 + LTM 世界书固定注入）

### 变更
- **LTM 改由固定世界书注入**：不再于请求内注入（机制版本不稳定），改为记录待注入内容并经世界书源（`worldbookSource`）于下一请求注入；压缩后那一轮全量注入 LTM + STM。仅前台正文会话生效。
- **known_facts 收敛**：仅从最新一轮对话总结新增内容，不复述历史对话/记忆/常驻世界书；独立结算与官方结算两条路径按各自语义对齐。
- **结算状态未填写提示**（`stateHintLines`）：`current_state` 六字段任一为空时注入「⚠ 当前状态未填写」催填提示，两条结算路径全覆盖。
- **叙事备忘描述优化**：focus 只记伏笔/暗线/约定，可填事件提醒、长期无进展时的转折/场景变换建议；不复述当前状态与 STM。
- **current_state 工具描述优化**：unfilled 字段本轮须填写、字段级精要，避免冗长。

## v1.1.1（2026-10-24 发布：ltm_leaf.stm_indices 三条硬规则校验）

### 变更
- **`ltm_leaf.stm_indices` 新增三条硬规则校验**（均返回可重试错误，模型可自我纠正）：
  - **必须从最旧的未合并 STM 开始** —— 老条目最该被固化（注入只取最近 7 条，
    老条目一旦滑出视野就再没机会被合并）；否则模型总挑最新的合并，老条目永久残留。
  - **未合并序列中必须连续** —— 不能跳过中间任何未合并条目。
    注意「连续」指**未合并序列中的连续切片**，中间夹着已合并条目不算断；
    若按「数组下标严格相邻」，历史合并留下的空洞会让规则永远无法满足、直接卡死。
  - **至少 6 条** —— 保证合并的信息密度，避免「1 条也合并」把未合并池撑爆。
- **附带效果（隐式下限闸门）**：未合并不足 6 条时，模型无法构造出合法的 `stm_indices`
  → 自动被拒，无需额外代码即实现「未合并数不够就不允许合并」。
- 文案同步 4 处：`ltm_leaf` schema 的 `stm_indices` 描述（含实例）、工具描述规则行、
  `ltmHintLines` ⚠ 提示行、强制阈值报错文案。
- 版本号：`1.1.0` → `1.1.1`。

### 修复
v1.1.0 上线后首次真实结算暴露的问题：模型在未合并池有 6 条的情况下只声明 `[8]`
合并 1 条 —— 每轮 1 条进、远小于 1 条出，未合并池单向增长，老条目有永远无法被合并的风险。
本次三条规则即针对该现象（过窄合并 + 跳过老条目）而设。

### 升级提示
- 本次为**校验规则增强**，无协议不兼容变更；存量会话不受影响。
- 若你的跑团未合并 STM 已积累较多，下一轮合并时会一次性合并至少 6 条
  （从最旧的开始），摘要覆盖面会比之前更广，属预期行为。

## v1.1.0（2026-10-24 发布：LTM 合并协议改用下标声明，修复摘要与合并范围错位）

### 变更
- **LTM 合并协议：`ltm_leaf.stm_count` → `ltm_leaf.stm_indices`**（提交参数不兼容变更）：
  - 原参数 `stm_count`（"合并了几条"的数量声明）语义模糊：程序只把它当循环上限，
    实际吞多少由"当时还剩多少未合并"决定，两者不一致时无声吞掉偏差。
  - 新参数 `stm_indices`（下标数组）：模型显式声明合并哪几条，程序按声明精确合并。
  - **后台注入的 STM 序号改为全局数组下标**（原为从 1 重编号）：模型照抄快照里每条
    前的序号即可回填，注入端与合并端共用同一坐标系。
  - 提交层新增校验：`stm_indices` 缺失 / 越界 / 指向已合并条目 → 返回可重试错误，
    要求模型重新提交（不再静默退回"按最旧 N 条"推算）。
  - LTM 节点新增 `stm_indices`（精确下标数组）与 `merged_count` 字段供溯源。

### 修复
- **摘要与被合并条目对不上**：模型按工具 schema 里写死的「7 条」口径组织摘要，程序却按
  实际剩余条数合并 → 节点自称覆盖 7 条事件、实则只标了 2 条，记忆密度被稀释。
- **视图错位导致内容丢失 / 重复总结**：注入用最近 7 条、合并用最旧 N 条，两套坐标系在
  未合并数超过 7 时错位 —— 被标记已合并的条目模型从未见过（内容凭空消失），
  而模型写进摘要的条目仍留在未合并池（将来被重复总结）。
- **静默截断无留痕**：声明与实际的偏差此前被无声吞掉，无日志无告警。
- **删除 LTM 节点的 `turn` 字段**：该字段填的是 `meta.turn_count`（锚点累计提交次数），
  UI 却渲染成「轮次 N」，与展开的子 STM「轮次 N」（正文轮号）同屏冲突，用户无从判断
  哪个对。全仓仅 UI 两处渲染、无逻辑依赖，且可由 `stm_indices` / `children` 推导 → 纯冗余。
  叶节点与中间节点的写入一并删除，UI 两处渲染一并移除；**存量节点数据不动**
  （UI 不再读取，无害），避免一次性迁移风险。
- **新增舞台导演后台请求拦截**（临时止血）：舞台导演每轮必败（流式提交 key 不匹配 +
  素材池缺失）却仍每轮发起一次无效模型请求、白耗 QPS。复用 `llm/stream` 全局瀑布，
  命中 `stage_update` 工具或「你是独立的舞台导演」系统提示时投毒 provider，使请求在
  路由阶段失败 —— 零模型调用、零 QPS，回合照常继续。全局开关 `blockStageDirector`
  （global.json，默认 false），关闭时零开销放行。根治见上游 issue。
- **新增本局结算归属开关**：DSHT 3.1.0 移除官方「结算由谁负责」下拉框，改由插件用
  `tavern.gameSettings` 自行声明；按局让路只能走「settle 内 throw / 返回 null」。

### 文档
- 新增 `docs/局级结算开关-按局让路方案.md`（正本内部文档，不随包外发）。

### 升级提示
- 本次含**提交协议不兼容变更**：若你自行改过 `narrative_anchor_submit` 的调用或
  二次开发了结算层，需从 `stm_count` 改为 `stm_indices`。
- 存量会话的 LTM 节点仍带旧 `turn` 字段（无害，UI 不再展示），新节点不再写入。

## v1.0.1（2026-10-21 发布：修复 folder-drop 安装无法加载）

### 变更
- **修复「加载失败：Cannot find package '@deepseek-ai/dsh-agent'」**（用户实测反馈）：
  v1.0.0 经插件管理「GitHub 安装」落入 `<data>/plugins/` 后，由 DSHT guard 以原生
  ESM 加载，Node 从插件目录上溯解析不到 asar 内的宿主包，静态 import 直接致命。
  - `lib/settlement/official-v2.js`：去掉 `import { installModelSelection } from
    '@deepseek-ai/dsh-agent'`，改为本地移植实现 `lib/settlement/model-selection.js`
    （据 dsh-agent 0.2.1-rc.2 `model-selection.js` 逐行移植 assemble 快照 +
    request 路由覆盖；未移植切模型通知——依赖 dsh-llm，且后台结算会话 selection
    静态指定不会切换）。
  - `lib/index.js`：`import Schema from '@deepseek-ai/schemastery'` 改为动态
    import + 失败兜底 `lib/schema-shim.js`（标准 Schema v1 协议，补齐 Config 五项
    默认值；cordis `resolveConfig` 只消费 `Config['~standard'].validate`）。
    bundle 安装下仍优先使用真 schemastery，行为与既往一致。
- **安装方式影响**：folder-drop（`<data>/plugins/`）安装不再需要手动 `pnpm install`，
  与 bundle 安装（`dsh plugin --profile tavern add`）行为一致；配置默认值两种方式相同。
- 版本号：`1.0.0` → `1.0.1`。
- **README 补充两种安装方式差异对照表**（bundle `dsh plugin add` vs folder-drop `<data>/plugins/`）：依赖安装机制、宿主包可解析性（folder-drop 必须零运行时外部依赖）、配置来源（seed 层 vs Schema 默认值）、安装位置、重名检查、维护方六维对照。

## v1.0.0（2026-10-21 发布：叙事锚定系统首个完整功能版本）

### 里程碑范围
- 叙事锚定核心：global / session 锚点 + 快照
- 世界书条目三源接入：session（插件自建）/ bound（会话绑定）/ 官方 entry
- 后台结算协议：`replaceSettlement` / `settlementTool` / `settlementSection`（七行硬规则 + `posture_submit` 顺序）
- 动态快照：来源标签、展开正文 / 关键词
- 官方世界书 block-DAG 读取修复
- **DSHT 0.2.x ref 体系错位全量修复**：前端 `normalizeRef`（来源标签 / entryMeta 关联）+ 后端 `inCtx` 强制注入去重，均经真实数据 round-trip 验证
- 版本号统一：`0.8.0` → `1.0.0`

### 发布说明
- 本次发布以独立 commit 推送至 GitHub `main`；建议用户重载 / 重启 DSH-Tavern 插件，使前端与后端修复一并生效。

## 2026-10-21（后台结算协议提示词改版：七行硬规则 + posture_submit 顺序；注入改单段）

### 变更
- **【酒馆后台-叙事锚定结算协议-提示词】默认值改版**（`lib/settlement/official-v2.js`
  `DEFAULT_BACKEND_SETTLE_PROTOCOL`，锚点设置页"全局设置"可覆盖）：修「后台老是不结算
  锚点」。旧默认值只有三行残缺描述句——无"必须调用"祈使、无空提交兜底；且本路径
  （官方后台 settlementSection）**不挂插件的 settlePersona**，persona 里的强规则
  一句不过去，默认值必须自带。新版七行：
  1. 本轮必须调用 narrative_anchor_submit：工具调用是唯一提交通道，未调用 = 本轮结算失败；
  2. 即使判断本轮无任何变化，也必须调用并以空对象 {} 提交，禁止跳过（"无可更新即跳过调用"
     是头号嫌疑——该规则虽在工具描述里，但埋在 schema 深处权重低，协议段显式兜住）；
  3. 只依据本轮正文已发生事实更新，不预测、不续写、不复述；
  4. 同轮多工具在一次回复中同时调用、互不依赖，禁止拆分多次；
  5. posture_submit 必须是最后一个，否则会导致后续工具提交失效（用户实测口径）；
  6. 记忆分工：known_facts 不是事件流水，那是 STM 的工作；
  7. 具体提交规则（增量合并 / stm 每轮 1 条 / LTM 合并阈值 / known_facts 写法）以
     narrative_anchor_submit 工具描述为准。
- **协议注入机制调整并单段化**（修正 10-20 同名条目中的"任务消息注入"描述）：
  - 注入位置从 settle 任务消息改为酒馆（宿主）后台的 `settlementSection`
    （`narrative-anchor.1b-backend-protocol`，位于【当前叙事锚定快照】之后，由官方
    background-agent-task 拼进【插件附加的结算任务】；MVU 结算与官方兜底同走此路）；
  - 当日上线当日废除的拆分机制：按换行拆最多 16 段（为绕官方单段 8000 字上限）——
    默认协议仅三百余字、一段足够，删除 `backendProtocolRawChunks` / `backendProtocolChunk` /
    段数上限常量，改为单段函数 `backendProtocolSection`（标题 + 全文；超 8000 字仅
    dbg 诊断、不自我截断，与快照段同款）。
- 设置页 UI 描述同步更新（原"强调记忆分工与同轮多工具一次提交"过时）。
- 生效：lib 改动需**重启/重载插件一次**（注册名变更）；之后改协议内容每轮实时读全局
  文件、无需重启。

## 2026-10-20（舞台视图改官方 reader/footer 模式：朗读开关恢复官方语义，「自动」播完再翻页）

### 变更
- **na-stage 舞台视图改为卡内插件既定模式**（参照本机另一个 `registerStageView`
  实现 dsh-card-dafeiyu-galgame：「翻页、自动、输入框和音乐播放仍由 Tavern 负责」）：
  reader / reading / 翻页 / 朗读开关全部用官方的——视图只画场景，index/beat/advance
  走官方 input，controls 原样渲染官方 `input.footer`（‹ 进度 › 朗读）。
- **修复「朗读」开关失灵**（取代同日「官方全屏 overlay 非全屏移植」一条的实现与已知边界）：
  上一代自建 reader/reading 造成两个朗读开关实例——NA 自绘按钮切的是 NA 自己的状态，
  而官方 section effect（cast-stage.js:292-294）检查的是官方实例，其唯一 UI（官方
  footer 的「朗读」按钮）被丢弃，永远停在默认开：关掉 NA 的「朗读」后，每轮首句仍会被
  官方 effect 读一句。现全链路只有一个朗读者、一个开关：关掉「朗读」→ 官方 effect 与
  自动翻页都不发声，与内置舞台同语义。
- **「自动」按钮照官方全屏 auto effect（cast-stage.js:174-182）移植，恢复「播完再翻页」**：
  官方「播完再翻页」不依赖任何播放状态 API——auto effect 自己调 speak、await 那个
  promise（heard 到结尾才 resolve true，speech.js:27/39/49），再 heard ? 400ms : 时长
  公式翻页。NA 经公开接口 `tavernUi.speak`（plugin-extensions.js:244-249，转发的就是
  同一个 speech 单例）照此接线。非全屏唯一结构差异：官方全屏里 section 的「翻页即读」
  effect 被 `!fullscreen` 静音、auto effect 是唯一朗读者；非全屏没有该开关，section
  effect 会在同一次提交里后跑并 stop 掉先发的那次 speak，故 NA 把发声排到本次提交所有
  effect 之后（queueMicrotask）成为最终朗读者。朗读关闭时 NA 不发声、只按官方时长公式
  `clamp(1500, 400+70×字数, 10000)` 翻页。
- 移除：自建 reader/reading、自绘「朗读」按钮。
- 已知边界：朗读开启且自动开启时，每次翻页会额外发起一次 `speechForLine` 请求
  （官方 section effect 那次，被 NA 后发的 speak 中止、不播放）。
- 验证：react-test-renderer 真实渲染冒烟 81/81 通过（含「官方 section 与 NA 竞发时
  NA 为最终朗读者（对方被 stop、NA heard=true）」时序用例、朗读关零发声、heard=false
  与 speak reject 均退回时长公式、advance 引用抖动不重置计时、末句不排程、场景点击
  翻页、空 beats、全屏与缺 advance 回退内置）；`node --check` 通过。
- 生效：client.js 改动，**刷新页面**即生效，无需重启。

## 2026-10-20（修复：LTM/known_facts 编辑保存 keywords 数组兼容）

### 修复
- `lib/client.js` 三处 `saveEdit` 提交前的 keywords 拆解改为数组兼容：
  编辑草稿中的 `keywords` 可能已是数组（而非字符串），原先直接 `.split()` 会抛
  `TypeError: editDraft.keywords.split is not a function`，导致 LTM 节点 /
  known_facts 条目 / 通用列表标签三类编辑「保存」按钮点击无响应。
  - LTM 节点保存（`saveEdit('ltm.' + node.id, …)`）
  - known_facts 条目保存（`saveEdit('kf.' + origIdx, …)`）
  - 通用列表标签保存（`saveEdit(path, { [label]: … })`）
  - 口径统一为：`Array.isArray(draft.keywords) ? draft.keywords : String(draft.keywords ?? fallback).split(/[、，,;；\n]+/)`，再 `.map(s => s.trim()).filter(Boolean)`。
- 生效：client.js 改动，**刷新页面**即生效，无需重启。

## 2026-10-20（新增全局设置：酒馆后台-叙事锚定结算协议-提示词）

### 新增
- **全局设置【酒馆后台-叙事锚定结算协议-提示词】**（`backendSettleProtocol`，与 settlePersona /
  settleTaskPrompt 同级，位于锚点设置页「全局设置」块）：
  - 注入位置：后台结算任务消息中【当前叙事锚定快照】**之后**，以【叙事锚定结算协议】段注入；
    未配置/为空 → 用默认值，`global.json` 无需预置键（与 settlePersona/settleTaskPrompt 同构）。
  - 默认值：只依据本轮正文事实更新，Brief thinking, no drafts / ！强调记忆分工，不要把
    known_facts 当做事件流水，那是 STM 的工作 / 如果有其他工具需要提交，尽可能在一次提交内
    完成，不要拆分多次！
  - `lib/settlement/official-v2.js`：新增常量 `DEFAULT_BACKEND_SETTLE_PROTOCOL` 与 getter
    `backendSettleProtocolOf()`；`settle()` 任务消息数组在 context（【当前叙事锚定快照】）
    段之后插入该段，其余段落顺序未变。
  - `lib/index.js`：getConfig 返回 `backendSettleProtocol` / `backendSettleProtocolCustomized`
    （未配置回默认值）；setConfig 新增持久化分支（空串 = 删键回默认，字符串 = 落盘），
    并补 `protocolLen` 诊断日志。
  - `lib/client.js`：全局设置折叠块新增对应 `details` 行（textarea + 恢复默认/保存此项，
    样式与另两个提示词行一致）；草稿恢复新增 `protocol` 档，切换/刷新不丢失未保存编辑。
- 生效：server 模块（official-v2.js / index.js）需**完全重启 DSH Desktop**；client.js
  刷新页面即生效。

## 2026-10-20（舞台视图：官方全屏 overlay 的非全屏移植）

### 新增
- **舞台「自动」按钮非全屏可用（官方 `tavernUi.registerStageView`，apiVersion≥2）**：
  官方非全屏舞台 control 条只有 ‹ 进度 › 朗读，「自动」只存在于全屏 overlay；且没有任何
  「往官方 footer 里加按钮」的接口——接口参考原话「页面结构不是接口」，故不做 DOM 注入。
  本版按用户要求**整体照抄官方全屏 overlay（TavernStageFullscreen）的非全屏形态**，
  注册舞台视图 `na-stage`（label「NA 舞台」）：
  - `reader`/`reading` 自建，口径逐行复刻官方 `useTavernStageReader` /
    `useTavernStageReading`（`cast-stage.js:119-127/131-143`，localStorage 同键
    `dsh-tavern-stage-read`，新一轮重置首句、toggle 停播、卸载停播）；
  - 场景照官方 `TavernStageScene` 口径（`:61-85`：背景/上台规则/立绘选图/情绪标签/
    文本箱；保真校验：情绪映射 28 项键序值与官方逐一一致、选图四级兜底用例全中）；
  - controls 照官方全屏 footer 口径（`:192-199`）：‹ 进度 › **自动** 朗读，顺序、类名、
    disabled 边界与全屏一致；
  - 「自动」= 官方 auto 三元组整体移植（`:157` state + `:173-182` effect + `:196` 按钮），
    逐行同款：朗读开着先读当前句，听到完（`heard`）只补 400ms 缓冲翻页；读不成
    （配音关闭/旁白无声音 → 宿主回 `{skip:true}`、前端 resolve false）按台词长度定时
    `clamp(1500, 400+70×字数, 10000)`；演完熄火保持点亮。仅两处插件侧必要适配：
    `speak` 取 `tavernUi.speak`（判空）、`.catch` 防 speak reject 时卡住不翻页；
  - **不调用 `advance()`**：官方 section 的 reader 随之冻结，其「翻页即读」effect 不再
    每页触发（官方全屏态靠该 effect 的 `!fullscreen` 条件静音它，非全屏没有这个开关，
    故以自管 reader 达到同一效果——NA 是每页唯一朗读者，朗读与翻页在同一处成对发生）；
  - 全屏返回 null → 官方边界兜底用内置全屏（自带「自动」），不双按钮；render 抛错同样
    兜底回内置画面。
- 已知边界：每轮新 beats 到达时，官方 section 的 reader（冻结在首句）其 effect 仍会触发
  一次朗读，与 NA 首句竞争（单例后发赢）——表现为每轮第一句按台词时长翻页，第二句起
  播完才翻。官方全屏态无此问题（`!fullscreen` 静音），非全屏下无等价开关。
- 注意：注册后舞台样式默认切到「NA 舞台」（官方设计：未选过样式时默认用插件视图），
  可在舞台页「舞台样式」选回「内置」。

### 修复
- **后台 catalog 去重漏判（`duplicate catalog child`）**：released V4 下 catalog/descriptor
  等系统事件改经 `snapshotEvents()` 暴露，直读 `session.events` 会漏掉已写入的
  subagent/catalog → 去重失效、每轮结算重复 append → DSH 加载会话抛 "duplicate catalog child"。
  `lib/settlement/official-v2.js` 新增与宿主 `background-agent-sessions.js` /
  `background-catalog.js` 同口径的 `allEvents()` 访问器（优先 `snapshotEvents()`，
  回退 `events`/`_events`）；`registerCatalogChild` 补同 childId 幂等跳过，
  subagent/descriptor 去重同源。
- **新建支线起步为空**：创建支线即拉取族内已有【支线】条目（`syncSidelineEntries`），
  不必再等一轮结算才出现（`lib/index.js`）。

## 2026-10-20（v3.0 线适配 DSH Desktop 3.0）

> **适配声明**：NA v3.0（零补丁线）已完成 **DSH Desktop 3.0** 适配——v3.0 安装器布局
> （数据根解析走官方 `DSH_HOME` 机制，真相源 `lib/paths.js`）、DSH runtime `0.2.1-rc.2`、
> session format v4。旧版 stable 布局（安装根 `launcher-settings.xml` 的 `<DataDirectory>`）
> 由同一真相源兼容，两种安装布局自动识别、行为一致。README「环境要求 / 数据存放」
> 已按双布局更新。

### 修复
- **后台结算会话稳定损坏（`assistant/message does not match an open turn and step`）**：
  复刻官方 `rewindBackgroundSurface` 时漏了 `withSurfaceEditTurn` 包裹。replacement 落在
  append-only 日志尾部，released V4 按「尾部当时开着的 turn/step」校验墓碑（而非被遮蔽区间）；
  rewind 运行于上一轮 `turn/end` 之后，旧实现把 turn/step 抄自已关闭轮次裸 append，
  恢复校验拒绝 → 每个跑过后台结算的 na-background 会话每轮稳定中招、存档不可加载。
  `lib/settlement/rewind-surface.js` 现按官方语义补编辑轮次包裹：尾部无开轮次时新开
  `turn=N+1/step=1` → 写墓碑 → `step/end`+`turn/end`；墓碑携带编辑轮次号；同步
  `agent.phase.lastTurn`（循环下一轮号来源，判据同开场白路径）；另加全覆盖幂等预检，
  重复调用不再堆叠空转轮次。`lib/settlement/official-v2.js` 调用点改传 `resident.agent`。
- 验证（`_analysis_tmp/verify-rewind-fix.mjs`）：负对照（旧逻辑）精确复现该报错；
  新逻辑经 app 同款宿主 catalog 两种校验模式全过、墓碑全部位于编辑轮次内、
  surface 收敛为「系统头 + 一枚最新墓碑」、轮次号任务/编辑交替无撞号、幂等收敛。
- **请求体日志面板（RequestLogTab）长内容截断与滚动**：分组列表由
  `maxHeight:calc(100vh-100px)` 整体滚动改为弹性滚动容器（外层 `overflow:hidden`，
  内层 `flex:1 1 0; min-height:0; overflow-y:auto`），在侧边栏受限高度内稳定滚动；
  摘要行与「末条消息预览」去掉单行 `text-overflow:ellipsis` 截断，改 `pre-wrap` 断行，
  长会话 ID / 长预览完整可见。

## 2026-10-19（v4 兼容与依赖最终修正）

> 取代同日早前的「放宽 dsh-tools 版本范围」条目：dsh-tools 不再声明，改为 dsh-agent。

### 修复
- **后台结算每轮失败（DSH 0.2.x / session format v4）**：写入侧 `dsh-session-format`
  要求 `source.kind` 为 producer-owned（非空字符串、不等于裸 `plugin`），否则抛
  「format v4 message requires a producer-owned source kind」。`lib/settlement/official-v2.js`
  的结算任务消息 source 由 `{ kind: 'plugin', plugin: 'narrative-anchor' }` 改为
  `{ kind: 'plugin:narrative-anchor' }`，与 tavern-plugin 的 message-source 写法一致。
- **V4 下 tavern 注入消息被误判为真实用户输入**：`lib/index.js` 用户消息判定与
  `official-v2.js` 的 `naTavernStateFilter` 此前只识别 V3 的 `kind:'plugin'` + `plugin:'dsh-tavern'`。
  现改 `startsWith('plugin')` / 同时匹配 `kind:'plugin:dsh-tavern'`，覆盖 V3 与 V4，
  避免把 free_slots 注入错挂到插件消息、状态过滤退化到只能靠文本兜底。

### 变更
- **依赖最终修正**：移除 `@deepseek-ai/dsh-tools`（`lib/index.js` 已不再 import 其 `defineTool`，
  相关工具注册改走官方 settlement/tool API），`peerDependencies` 与 `devDependencies` 改为
  `@deepseek-ai/dsh-agent: ^0.2.0-rc.1`，与 DSH 0.2 运行时对齐。

### 其他
- `lib/client.js` 请求体日志区补 `height/maxHeight/overflowY` 样式，长日志可滚动。

## 2026-10-19（DSH 0.2 兼容修正）

### 修复

- **`peerDependencies` 补 DSH 0.2 支持**：`@deepseek-ai/dsh-tools` 由 `^0.1.5-rc.2`
  放宽为 `^0.1.5-rc.1 || ^0.2.0-rc.1`。此前声明只覆盖 0.1.x，在 DSH runtime 0.2.1-rc.2 下
  `dsh plugin add` 会判定版本不兼容并拒绝安装（`Plugin narrative-anchor@0.8.0 is incompatible
  with dsh 0.2.1-rc.2`）。本插件只用 `dsh-tools` 的 `defineTool`，跨该版本未变更。

### 新增

- **`devDependencies` 首次声明** `@deepseek-ai/dsh-tools: ^0.2.1-rc.2`，满足 DSH 官方发布规范
  「需与宿主共享实例的 dsh 包须同时声明在 `peerDependencies` 与 `devDependencies`」。

## 2026-10-18（日志归位与轮转）

### 修复

- **日志不再写进数据区**：`proj-diag.log` 由`plugin-data/narrative-anchor/` 迁至
  DSHT 桌面日志目录（`<DataDir>/desktop/logs/`），与 `na-debug.log`、`na-request-log.jsonl` 同处。
  数据区只存数据；解析不到日志目录时静默跳过，不回退到插件目录。
- 清理一处无写入者的历史遗留日志 `merger-debug.log`。

### 新增

- **三个日志统一轮转**：`na-request-log.jsonl`（实测一度涨到 168MB，1338 条平均 128.8KB/条）
  此前无上限、只增不减。现按写入频率与单条体量分档：`na-proj-diag` 4MB/留 2 份、
  `na-debug` 8MB/留 3 份、`na-request-log` 50MB/留 3 份，超限即归档。
  归档用 rename 覆盖最老一份，轮转异常一律吞掉、不阻断业务。

### 文档

- README 补充日志清单与轮转策略、以及 `settlementSection` 四段上下文说明。

## 2026-10-17 · 补发（结算注入链路）

### 修复

- **修复结算注入静默失效**：`settlementSection` 的段函数此前未接收官方传入的 context 参数，
  内部解构 undefined 抛错后被官方 catch 并**跳过整段**，导致「后台指导」实际从未注入成功。
  现四段均已正确接收参数。

### 新增

- **纯工具注入路径补齐上下文**：MVU 官方结算与官方兜底路径此前只拿到「后台指导」一段，
  现由官方 background-agent-task 拼进完整四段（锚点快照 / LTM 动态提示 / 自由栏位注入后台 / 后台指导）。
- **「注入后台」自由栏位**：勾选后可把该栏位内容注入后台结算任务；
  settle 任务消息与 settlementSection 共用同一实现，避免两处文案漂移。
- settlementSection 单段文本上限（8000 字节）诊断：超限仅记录长度，截断交给官方统一处理。

## 2026-10-17

### 修复

- **数据根解析改用 DSHT 官方机制（`DSH_HOME`）**。此前靠「模块所在路径」与「进程 cwd」向上
  推导数据根，在插件以 junction / symlink 形式安装、且 cwd 不在 DSHT 安装目录下时会解析失败
  并静默回退到插件安装位置。现改为优先读取 DSHT 注入的 `DSH_HOME` 环境变量
  （官方 tavern-plugin 即采用此机制），该值与模块从哪个路径加载无关，
  因此 junction / symlink / npm 正式安装均可正确定位。
- 修复解析失败被永久缓存、导致本进程内无法重试的问题；解析失败时不再固化回退目录。

- **移除全部本机绝对路径**，插件不再依赖任何盘符、用户目录或固定层级。
  路径改由 DSHT 安装根 `launcher-settings.xml` 的 `<DataDirectory>` 在运行时推导，
  因此可安装在任意目录、任意操作系统下运行。
- 修正调试日志与请求审计日志的目录解析：此前回退到 `~/.dsh`（该目录通常并不存在）
  导致解析恒失效，被迫改用硬编码路径兜底；现已改为从安装配置推导。

### 变更

- **插件自持数据位置调整**：锚点、会话临时世界书、人格、人格掩码、速输入、
  世界书组合、支线家族，统一改存到 DSHT 用户数据区的
  `plugin-data/narrative-anchor/` 下，不再写入插件安装位置。
  好处是重装或升级插件不会丢失数据；首次启动会自动迁移旧数据。
- 依赖声明由指向本机目录的 `link:` 改为 `peerDependencies`（版本范围），
  由宿主 DSHT 环境提供。
- 发布包排除 `.bak` / `.pre-*` / `.orig` 备份文件。

### 文档

- README 重写：补充安装步骤（通过 profile 的 `package.json` 注册）、环境要求、
  数据存放位置说明，并纠正 v2.x 遗留的"需要应用 DSHT 补丁"这一过期描述
  （v3.0 起已零补丁）。
- **README 按实际代码重新整理**（此前功能描述有多处与代码不符）：
  - 修正 LLM 工具清单：实际只有 `narrative_anchor_read` 与 `narrative_anchor_submit` 两个，
    旧文档里的 `_query` / `_get` / `_settings` 在代码中并不存在；
  - 补全 HTTP API 清单：旧文档仅列 3 个，实际 40+ 个，已按
    世界书 / 分支 / 人格 / 快捷输入 / 预设 / 后台会话分组列出；
  - 补全客户端 UI：实际注册 5 个侧边栏 tab（请求体日志 / 快捷输入 / 会话世界书 / 状态 / 设置），
    另有开始页分组与输入框 dock 按钮，旧文档只写了 2 个；
  - 修正 `injectPosition` 默认值为 `before-rules`（旧文档写 `after-posture`）；
  - 修正「当前状态」合并语义：实为**按字段增量合并**，未提交字段保留上一轮
    （旧文档写"每轮完整替换"）；
  - 标注伏笔库 `foreshadow_library` 已暂停单独维护（伏笔信息自然流入 STM）；
  - 补全子系统说明：会话临时世界书、官方世界书与召回审计、世界书组合、人格与人格掩码、
    快捷输入、支线分支/家族、请求体审计、后台会话治理；
  - 补全锚点数据模型字段（含 `focus` / `focus_full`、`ltm_snapshot`、`free_slots`）。
