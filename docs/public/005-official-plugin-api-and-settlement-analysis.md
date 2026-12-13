# 新版 DSHT 官方 Plugin API 能力清单 + 后台结算变化对 NA 补丁的影响

> 日期：2026-10-09
> 基准：新版 DSHT（DSH-Tavern-Desktop，官方未打补丁）
> 结论先行：**官方 API 无法替代 NA 的核心补丁面（后台工具注册 / 结算接管 / 世界书合并 / 消息投影），但结算完成通知可以替代旧的后处理钩子；新版结算实现已重构，旧补丁锚点全部偏移。**

---

## 一、官方 Plugin API v1 能力完整清单（lib/plugin-api.js）

通过 `ctx.provide('tavern', pluginApi.service)` 暴露，第三方插件 `ctx.inject(['tavern'])` 获取。**只增不改**是官方承诺（additive-only）。

| 方法 | 签名 | 能力 | 能否服务 NA |
|------|------|------|------------|
| `onTurnSettled` | `(handler) => unsubscribe` | 每轮后台结算完成（或失败）后异步回调。payload：`{gameId, turn, textVersion, text, rawText, card, settledAt}`。**fire-and-forget**，不阻塞、不注入请求 | ✅ 替代结算后置钩子（如触发下一次结算、写日志） |
| `onGameRemoved` | `(handler) => unsubscribe` | 会话删除回调 | ✅ 清理 NA 会话数据 |
| `getTurn` | `({gameId, turn}) => snapshot` | 读取指定轮次正文快照（text/rawText/card） | ✅ 替代部分自读 chat 逻辑 |
| `getCardContext` | `({gameId, turn}) => context` | 读取卡片上下文 | ⚠️ 需验证返回结构 |
| `backgroundModel` | `({gameId}) => {provider, model}` | 后台模型选择查询 | ✅ 替代自解析模型配置 |
| `attach/update/remove/list` | 媒体项 CRUD | 在轮次上挂载插件媒体项（owner 隔离、textVersion 绑定、重启持久） | ⚠️ 可用于 NA 条目存储，但语义是"媒体项"非结构化锚点 |
| `promptSection` | `({name, text}) => unsubscribe` | 注册前台正文提示词 section。name 限 `[a-z0-9._-]` ≤64；text 可为字符串或 `(ctx)=>text` 函数；**追加到 sections 末尾**，不能指定 slot；上限 8000 字符 | ⚠️ 只能做"追加"，NA 的 after-posture 精确 slot 无法用 |
| `tavern-extension-settings` | `read()/save(settings, expected)` | profile 级插件设置持久化（乐观并发控制，冲突抛错） | ✅ 替代 tavern-settings.js 补丁的开关存储 |

**结构性限制（决定补丁去留）：**
- `promptSection` 无 slot 概念 → NA 前台注入若要求固定位置（after-posture），**仍需补丁**
- `onTurnSettled` 无法注入工具到 LLM 请求 → **后台工具注册仍需补丁**
- 官方无 worldbook 注入 / 消息投影 / 压缩剥离 API

---

## 二、新版后台结算实现变化（index.js runSettlement 2934–3221）

### 2.1 结算流程骨架（新版）

```
queueSettlement(chatId) → settlementJobs.start → runSettlement(chatId, signal)
  ├─ readSettlementInput(chatId)          # 读快照
  ├─ prepareNextWorldBookContext(snapshot) # 世界书上下文预备
  ├─ backgroundTasks.begin(snapshot, 'settlement', {reuseSnapshot:true})
  │    → taskRun / participantRequest.sessionId（持久会话 id）
  ├─ 分支A：mvuTarget（official MVU 且 variables 开）→ mvuSettlement.settleVariables / resumeVariables
  ├─ 分支B：posture/characterDesign → backgroundAgentRunner.run({task:'settlement', ...})
  │    system: posture-settlement 提示词 + character-design 提示词
  │    tools: 仅 [POSTURE_SUBMIT_TOOL, CHARACTER_DESIGN_READ_TOOL, CHARACTER_DESIGN_SAVE_TOOL]
  │    maxToolCalls:12, temperature:0.2, onToolCall 校验/捕获
  ├─ commit（applySettlement / applyMvuSettlementEffect）
  └─ 成功后：mvuSettlementReconciler.wake → candidateWorldbookPreparation.warm
             → worldbookPrefilter.start → **pluginApi.turnSettled(sessionId)** ← 新增通知
```

### 2.2 关键变化点

| 维度 | 旧版（补丁基准） | 新版（未打补丁） | 对 NA 影响 |
|------|----------------|----------------|-----------|
| 结算触发 | 正常消息提交后不自动触发（鸡生蛋）；靠插件钩子/手动/压缩/candidate | **依然不自动触发**（queueSettlement 调用点未变：autoCompaction 等待、waitUntilSettled、mvu reconciler、retrySettlement、pullBackgroundCycle） | NA 的结算触发钩子仍需保留 |
| 结算接管 | 补丁分派口：`tavernExtensionPoints.getSettlementProvider()` 接管整条结算（TEP-v0.5 分支） | **无分派口**，runSettlement 内联官方分支（MVU/姿势+人物设计） | ❌ 旧接管点失效，需重新设计：官方已无"第三方接管结算"概念 |
| 后台工具 | 补丁 mountBackground(childCtx, state) 注入 NA 工具（TEP-v0.3, index.js:2057） | background-agent-task.js 仅 image 任务注册 CHARACTER_DESIGN_READ_TOOL + restrict | ❌ 无挂载点，需在新版 setupAgent 重新定位注入位 |
| 结算完成通知 | 无 | `pluginApi.turnSettled()` 异步通知（index.js:3218） | ✅ 新增可用能力 |
| 会话世界书合并 | 补丁 3 处 applySessionWorldbookMergers（generation/search/settlement） | 无此调用 | ❌ 需重新找 worldbook 组装注入点 |
| 前台消息投影 | 补丁 llm/stream 前置 applyMessageProjections（TEP-v0.8/0.9.36） | hooks/model-stream.js 有 foregroundStrategies.projectRequest | ⚠️ 需核对投影链是否兼容 |
| 候选项 | 补丁 v0.9.40：结算 commit 后 candidateGenerator.prepare+execute 原生发布 | candidate-generation.js 官方版 24.6KB（补丁 25.3KB） | ⚠️ 需对比官方是否已吸收 |

### 2.3 结算状态机

- `settleStatus`: idle → running（begin）→ done / failed / pending（MVU defer）
- `lastSettle`: `{ts, posture}` 随 commit 写
- 结算失败：retryStale 三连失败 → onStopped 停止 + 报错（可手动重试）

---

## 三、NA 补丁迁移结论（按补丁点逐个）

| 补丁面 | 旧锚点 | 新版状态 | 建议 |
|--------|--------|---------|------|
| 1. tavern-extension-points.js 服务（新建文件） | lib/domain/tavern-extension-points.js | **文件不存在**（官方未提供） | 保留自建，但接口要重设计：可对齐官方 `tavern` 服务风格 |
| 2. index.js 挂载扩展注册点 + provide | index.js:1876/4009 | 新 index.js 无 TEP | 保留（注入面） |
| 3. 后台工具注册 mountBackground | background-agent-task.js setupAgent | 新版 setupAgent 已重构 | **重新定位注入点**（childCtx.tools.register / tools 组装） |
| 4. 结算接管 getSettlementProvider | runSettlement 分派口（TEP-v0.5） | 新版 runSettlement 无分派口 | **重新设计**：改为"在官方结算请求中追加 NA 工具 + onToolCall 拦截"，不再整条接管 |
| 5. 会话临时世界书合并 | worldBookBound/worldBookSearch/settlement 3 处 | 新版无 | **重新找注入点**（prepareNextWorldBookContext / worldbook-* 模块） |
| 6. 前台 section（after-posture） | context-planner plan.sections | 官方 promptSection 仅追加末尾 | 精确 slot 需补丁；末尾可接受则用官方 API |
| 7. 前台消息投影（压缩瘦身等） | llm/stream 前置 | hooks/model-stream.js 投影链变化 | 需核对兼容性（压缩部分用户已决定暂缓） |
| 8. 候选项原生发布 | candidate-generation.js 补丁 | 官方 24.6KB | 对比 diff，评估官方是否已吸收 prefilledChoices |
| 9. 设置开关 | tavern-settings.js normalizeBackgroundTasks | 官方有 tavern-extension-settings | **迁移到官方**（去掉 tavern-settings 补丁） |
| 10. 结算后置处理 | （无） | 官方 pluginApi.turnSettled | **新增使用** |

---

## 四、NA 插件侧适配点（lib/index.js）

当前 NA 插件 `export const inject = ['tools', 'webServer', 'tavernExtensionPoints']` 直接依赖补丁服务。新版需：

1. **服务获取改为双通道**：`ctx.get('tavern')`（官方）+ 补丁注入的 `tavernExtensionPoints`（自建），按可用性 fallback
2. **结算触发钩子**：现有 TEP-v0.5 接管整条结算 → 改为"监听官方结算（onTurnSettled 或补丁挂载点），在结算请求 tools 中追加 NA 工具"
3. **设置存储**：`tavern-extension-settings` 或沿用 `chat.narrativeAnchor`（现状），二选一并固化
4. **世界书合并**：等待补丁新锚点定位后恢复

---

## 五、下一步建议（不执行，供决策）

1. **先做 diff 清单**：每个补丁文件 vs 新版官方文件的逐块 diff，量化锚点偏移（index.js 已 274K→290K）
2. **定补丁策略**：建议"最小注入面"——只保留：① createTavernExtensionPoints（自建服务）② index.js 挂载/ provide ③ 后台工具注册注入点 ④ 世界书合并注入点 ⑤ 结算 NA 工具追加（替代整条接管）；其余迁移官方 API
3. **候选项**：对比 candidate-generation.js 官方版是否已含 prefilledChoices 能力，若含则删除该补丁
4. **验证**：同步补丁后跑 narrative-anchor-testing 全量测试（L0→L2）
