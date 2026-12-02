# Changelog

## 0.34.0 — 2026-12-02

### 改进（研究树布局：自适应铺开并列主题）

- 画布不再固定按 920px 换行：从 920px 起步、每次放大 1.25 倍，取整棵树宽高比最接近 1.6
  的一版。当前 109 节点图从 924×10,740（16 个主题纵向排成一条长链）变为 5,454×3,252，
  主题行按 4 / 8 / 4 张并排铺开。
- 深层节点每个父节点每行最多 4 张卡，单个主题内部保持紧凑；根节点的主题仍按搜索出的
  宽度铺开。只改变视觉换行，不改 parentId、层级或关系边端点。
- 紧凑模式同样自适应：同一张图 3,544×2,172（宽高比 1.63）。
- 新增客户端布局测试（并列主题同排、卡片不重叠）；`npm test` 306 tests / 13 suites 全过。

### 新增（语义 LLM 主路径）

- `config.llm.enabled=true` 且 `llm.primary=true`（默认）时，建树改由模型负责：
  新会话首条实质消息先判定复用/新建目标；轮末把意图、推理、回答、既有主题/节点交给模型，
  换回 `{topic, claims, links}`，由 `#applySemanticPlan` 落成主题、节点、父子与关系边。
- 新增 `src/host/llm.js`：`buildGoalPrompt`/`parseGoalResponse`、
  `buildTurnPlanPrompt`/`parseTurnPlanResponse`、`chooseGoalWithLlm`/`planTurnWithLlm`；
  kind/edge/parent 白名单校验，非法结构返回 null 触发回退。
- 路由：优先 `llm.provider`/`llm.model`，未配置时沿用「AI 解析」设置页路由；必须显式
  `llm.enabled=true` 才调用，避免只配置 analysis 就悄悄自动建树。
- 回退：模型超时/失败/结构非法/落库失败时返回 false，继续走确定性 `#flushClaims` 与结论识别；
  成功时跳过确定性 `#maybeSeedTopic` 与旧版 `#scheduleLlmExtract`，避免双重建树。
- 配置：新增 `llm.primary`（默认 true）与 `llm.planMaxNodes`（默认 12，1–40）。
- 测试：新增语义 parser、prompt、调用与提取器集成 7 项；本版累计 `npm test` 306 tests / 13 suites 全过。
- 文档：README 配置表与 `docs/design.md` 6.3 同步说明。

### 新增（P2：形状驱动的执行计划）

- 新增 `src/core/policy.js`：把 `shapeOf` 的 verdict（chronicle / wide-shallow / deep-narrow /
  one-sided / stalled / saturated / balanced）翻译成最多 5 步的执行计划。每步带 `move`、
  `targetId`、可核对的 `reason` 与一个 `probe` 判据；`attach` 只复用已有 evidence，
  `falsify`/`discriminate` 要求写清观察量与阈值，`consolidate` 要求写适用边界，
  不再把「继续找支持」当默认动作。
- `computePlan` 优先用焦点所在 goal，其次最近更新的 goal；`planFromShape` 可复用已算好的 shape。
  `frontier` 返回值新增 `plan` 字段，文本面渲染「执行计划」；建议列表保持不变。
- 修复 `shapeOf` 的焦点回退按节点 id 字符串排序的问题（`n9` > `n11`）：节点超过 9 个时
  会错把倒数第二个 claim 当最新焦点，导致 `spineDepth` 少一层、deep-narrow 误判；现在按
  `updatedAt` → `createdAt` → 数字 id 选择。
- 测试：新增 `test/unit/policy.test.js` 7 项、`test/unit/shape-focus.test.js` 1 项；
  `npm test` 与 `npm run check` 全过。

### 改进（P1：目标复用与跨会话论证连边）

- **目标复用**：新会话的首条实质用户消息与已有目标词面相似（默认阈值 0.42）时，
  直接挂回旧目标，不再每会话新建一个根；短接续语（<10 字、「继续/好的」等）、
  子代理目标与角色提示模板（「你是…」「工作区：…」）不参与复用，避免把无关会话串线。
  配置 `extract.goalMode: session` 可切回旧行为。
- **跨会话连边**：`#linkThreadEdges` 不再限制同一 session，只要求节点在同一 goal 下；
  每个新想法最多连 `extract.maxThreadLinks`（默认 3）条跨轮/跨会话关系边，
  后一会话的证据/结论可以接到前一会话的假设上。旧图里未归属 goal 的孤立节点仍保守地只在同会话内连边。
- **测试**：新增 goal 复用 4 项、跨会话 supports 1 项；`npm test` 286 tests / 13 suites 全过，
  `npm run check` 通过。
- 历史图迁移：P3 已清理重复/噪声/归档节点与超长标题（1529 → 1217），但旧图仍有 34 个 goal 根；目标复用只作用于新会话，旧根未合并。

### 新增（P3：旧图清理与批量写入）

- 新增 `src/core/migrate-clean.js` 与 `scripts/migrate-clean.mjs`：默认 dry-run，`--apply`
  前把 `graph.json` / `journal.jsonl` / `archive.jsonl` 备份到
  `.explore-tree-backup-<时间戳>/`。清理规则：同父同 kind 同标题合并、复用 trunk 迁移把
  相关 step 子节点送到 topic、删除 noise 叶/旧 note/archived 节点（子节点上移）、
  超长标题按标点截断到 60 字；支持 `--keep-archived`、`--max-title`、`--threshold`。
- `WorkspaceGraphStore.applyMany`：一次取锁、一次吸收外部 journal、一次批量追加日志，
  避免几百条迁移操作逐条 append 的 I/O 与锁开销；中途失败也会把已应用操作落日志。
- `updateNode` / `moveNode` 新增 `preserveUpdatedAt`，清理与迁移不刷新旧节点的
  `updatedAt`，避免旧研究重新挤进「最近活跃」排序。
- 清理删除/合并节点时同步回填受影响的会话 `activeNodeId` 到保留者或最近祖先，
  避免会话游标指向已删除节点导致 `validateGraph` 失败。
- 新增激进模式 `--drop-trace --drop-dead-ends`：删除 step/action/artifact 与 dead_end，
  子节点上移，过程仍留在 journal；树只保留论据层。
- 本仓库实测：默认清理 1529 → 1217；激进模式再删 246 个 trace 与 127 个 dead_end，
  最终 857 节点 / 34 根，`validateGraph` 通过；测试新增 cleanup 计划、激进模式与
  store 落盘 3 项。

### 新增（研究图形状度量 P0，只读）

- 新增 `src/core/shape.js`：把研究图压成可比较的形状指标——未决 claim、有据/被反驳数、
  link/覆盖率、dust、spine 深度、活跃宽度、分支点与饱和度；step/action/note/artifact 视为
  trace 并穿透，旧图里挂在 step 下的 claim 仍能进入论证层统计。
- gate 与 verdict：未决 claim 的 linkage 低于 0.35 时给出 `linkage` gate，提示先补论据链；
  verdict 依次识别 chronicle / saturated / deep-narrow / wide-shallow / one-sided / stalled / balanced。
- 新增 `scripts/shape-report.mjs` 与 `npm run shape-report`：对真实 `.explore-tree/graph.json`
  打印 totals、gate、flags 和按未决 claim 排序的 topic；支持 `--json`、`--top N`。
- 接入 frontier：未决 claim ≥6 且 linkage 低于 0.35 时，首条建议改为 `triage`「先补论据链」，
  未验证假设改为 `attach`（先复用已有证据/结论），不再直接推 `verify`；frontier 结果附带
  `shape.verdict/gate/totals`，简报 notes 也会带形状摘要。
- 质量门补漏：时间戳/括号碎片（如 `10–12:20)`）、以路径开头的计划句
  （如 `Keep .tmp not committed`）与纯元问题（如 `Is that okay`）不再落成永久 claim；
  显式「假设：/证据：」标签仍优先。
- 测试：新增 shape 单测 15 项、frontier gate 1 项、claim 质量门 1 项；
  `npm test` 281 tests / 13 suites 全过，`npm run check` 通过。

### 修复（研究轨迹页签首次加载整块空白）

- **根因**：`lib/client.js` 的 `workspacePath(item)` 直接读 `item.path`。面板首次刷新时
  `state.snapshot` 仍是 `null`，`setState` 更新函数里
  `workspacePath(previous.snapshot?.workspace)` 收到 `undefined`，抛出
  `TypeError: Cannot read properties of undefined (reading 'path')`；宿主把
  `conversation.view` 的 slot entry 判为 crashed，页签只剩空白。
- **修复**：`workspacePath` 对 `null/undefined/非对象` 返回空串，其余逻辑不变；
  新增 client 契约测试锁定 `workspacePath(undefined)` 等空值输入。
- 复现与验证：headless Edge 走真实 token 登录、打开本会话、点「研究轨迹」，
  修复前控制台报上述 TypeError 且 `bodyLen` 停在 414；修复后面板渲染出
  概览/研究树（1462 节点、999 想法、5 待办、64 关系），无异常。

### 改进（研究树的可读性：局部/整体与并列宽度治理）

- **画布同时给出局部与整体**：左侧大纲顶部新增 208×138 缩略图（全树矩形 + 当前视口框，点击跳转）；
  画布上方新增粘性面包屑，显示到当前节点的路径、直接子节点数、层内关系数与「展开全部 / 收拢并列 /
  定位 / 全图」；宽分支用背景带标出「并列 N · 显示 M · 未耦合 ⚠」。卡片改为标题 3 行、摘要 2 行，
  脚注显示并列数或关系数，常规卡 280×148、紧凑卡 204×92。
- **默认缩放可读**：整树能放进画布时适应宽度（≥0.62），否则以 0.86 的局部可读比例打开，
  不再把几十个节点压成一条细线；手动缩放后不再自动改动。
- **宽分支门控**：同一父节点超过 10（紧凑模式 6）个直接子节点时只展开最有代表性的子集——
  第一个 topic（主干入口）、主题/结论/决策优先、同档最近更新优先，其余折成「＋N 个并列分支」；
  选中/搜索命中/本轮新增连同祖先强制保留。点合成卡或「收拢并列」切换。
- **模型侧宽度治理**：add 的默认父节点在焦点是 step/action/artifact/note 时自动上提到最近的
  topic/goal；父节点达到宽度上限（goal 12、topic 10、其余 8）返回 `PARENT_TOO_WIDE`（goal/topic 下新增
  topic 不受此限，作为拆题恢复路径），一次
  `children` 批量超过新节点自身上限返回 `BATCH_TOO_WIDE`，两者都要求先综合/拆题/连边，
  `allowWide:true` 仅用于明确批量导入；轮末焦点回到 topic 而不是 step。
- **沿树展开的行为约定**：系统提示新增「写前先 walk」「父子只表达细化/支撑，并列用 link」
  「walk 出现 ⚠ 或宽度错误先治理」；同一父节点一轮最多新增 3 个兄弟。显式传 `id`/`focus` 的
  `walk` 会把会话写入光标移到该节点，随后 `add` 默认落在这条分支上，不会走回旧的 topic 焦点。
- **walk 诊断**：直接子节点 ≥5 且层内关系为 0 时给 `CHILDREN_UNCOUPLED` 与 `couple`/`synthesize`
  建议，≥8 时给 `NODE_WIDE`；路径行直接提示「并列宽度 N · 层内关系 0」。统计行增加层宽/层内关系。
- **测试**：新增 client 宽分支门控 1 项、host 批量宽度 1 项、navigate 层内关系 1 项；
  `npm test` 263 tests / 13 suites 全过，`npm run check` 通过。

### 改进（轮首简报 v2：本会话优先、去重与按活跃排序）

- `src/core/trunk.js`：没有 topic 时不再输出「主干：尚未建立（record add kind=topic…）」教程句，
  改为列出本会话未决（`collectOpenItems`），没有未决则列最近 conclusion/decision/dead_end。
- 标题去重：目标/主干/其他主干/待办叶根/可认领按 `briefTitleKey` 去重，同一句角色提示不再在
  多个段落重复展开；本目标的主干标题即使与目标同句也保留，避免只剩「主干：（digest）」。
- 「其他主干」由按 order 升序改为 done 后置 → updatedAt 降序 → priority → order，旧 topic
  不再长期占据版面。
- 「可认领」仅在全图存在 topic.owner（多 agent 场景）时输出；「主干建议」只保留本会话 goal 的
  直接 topic，「叶子建议」只保留本会话节点上的建议，旧会话的 n452/n453 不再霸屏。
- `src/core/frontier.js`：新增 `rankByActivity`/`rankUnverified`/`activityBoost`，未验证假设、
  未决项与死路按「本会话优先 → 最近更新」排序，limit 窗口不再被最早写入的旧项占满。
- 测试：trunk 新增 6 个、frontier 新增 1 个、host 更新 1 个断言。

### 改进（P0：子代理归属、topic 标题治理、可认领活跃过滤）

- **子代理归属**：`src/host/translate.js` 把 `subagent/descriptor` 翻译为 `session.subagent`
  （携带 `label`/`mode`/`provider`）；`src/core/extract.js` 在首个用户消息前记录
  `runtime.subagentLabel`，没有 goal 时用 label 建 `goal:subagent` 目标，已有角色提示目标时
  改成 label；topic 标题也优先用 label/本轮实质想法，子代理角色提示不再优先成为新目标/主题。
- **topic 标题治理**：`src/core/quality.js` 新增 `isRolePromptTitle`/`isPlaceholderTopicTitle`。
  新 topic 依次尝试子代理 label、本轮首条实质想法、清理后的轮次标题；旧图迁移在
  `src/core/migrate.js`（`planTopicTitleMigration`/`applyTopicTitleMigration`），只取
  conclusion/decision 子节点，并过滤状态词、计数、Markdown 片段与截断标题。迁移脚本
  `scripts/migrate-topic-title.mjs` 默认 dry-run，写回前备份，不刷新 `updatedAt`。
- **可认领相关性**：`src/core/trunk.js` 增加 14 天活跃窗口（以图内最新 `updatedAt` 为基准），
  `renderBrief` 与 `trunkFrontier` 只给最近活跃 topic 发认领建议。
- **真实图 dry-run**：explore-tree 的 14 个角色/占位标题中 5 个可高置信替换，9 个因没有合格
  子结论而保留；未执行 `--apply`（需先停 `dsh web`）。
- **测试**：新增 9 项（旧图迁移、子代理归属、topic 标题与可认领活跃过滤）；`npm test` 260
  tests / 13 suites 全过，`npm run check` 通过（check 纳入 `src/core/migrate.js`）。

## 0.33.0 — 2026-11-07

### 修复（大模型无法配置：保存 500 home_unavailable）

- **根因**：设置页保存模型路由时，`#analysisOverridePath()` 直接取 `process.env.DSH_HOME`；
  dsh web 进程没有该环境变量时返回 null，随后抛 500 `home_unavailable`。同一服务的
  `#indexPath()` 早已有 `os.homedir()/.dsh` 兜底，配置路径漏了。
- **修复**：`src/host/analysis-config.js` 新增 `resolveDshHome(homeDir, env)`，优先级
  **显式 homeDir > `$DSH_HOME`（空白视为未设）> `~/.dsh`**（与宿主 `dsh-home-paths` 一致，
  支持 `~`/`~/` 展开）；
  `analysisOverridePath()` 永远返回绝对路径，`saveAnalysisConfig` 不再有 home 为空分支。
  保存、测试连接、恢复继承、清空解析缓存因此在没有环境变量时也可用。
- **测试**：`test/unit/analysis-config.test.js` 增加默认 home 解析（显式 > env > 家目录、
  空白 env 回退）与「没有 DSH_HOME 时保存/读取/删除覆盖文件」用例。

### 新增（节点内容质量：标题、摘要与过程旁白）

- 新增纯函数模块 `src/core/quality.js`：`stripNarrationLead`（反复剥 So/But/Also/所以/但是/
  接下来等旁白前缀）、`truncateAtBoundary`（优先标点/空格边界截断，避免英文单词或中文词组
  被切成半截）、`cleanNodeTitle`（去 markdown/类型标签/引号、冒号左右侧取舍、首字母大写）、
  `cleanNodeSummary`（与标题相同留空；标题是摘要截断前缀时只留增量）、`isSelfInstruction`
  （Read the file / Let me … / Final answer / This gives evidence of… 等自我指令与纯 meta 旁白）。
- `select.js`：`classifyClaim` 对带 may/might/likely 等模态词且无强结论信号的句子下调 conclusion、
  上调 hypothesis（修「The running dsh web server may have been started before…」被当成结论）；
  `isProcessNarration` 与质量门复用 `isSelfInstruction`，显式「假设：/证据：」标签不误伤。
- `extract.js`：`#collectClaims` 对**所有 kind** 过滤自我指令/过程旁白（此前只挡 question/hypothesis）；
  `#flushClaims` / `thoughtTitle` / `conclusionTitle` / `cleanSectionTitle` / `#applyLlmClaims`
  统一改用标题/摘要清理，标题不再从词中间硬切，摘要不再与标题重复。
- **测试**：新增 `test/unit/quality.test.js`（前缀剥离、边界截断、标题清理、摘要去重、
  自我指令正反例、模态句改判、extract 端到端），并补 quality.js 到 `npm run check`。
- **旧图一次性清理**：`hygiene.js` 新增 `planLegacyNoiseCleanup`，首次打开旧图时给
  「标题与摘要都只是 Final answer / Let me… / Read the…」的自动叶节点加
  `archived/auto-curated/quality-noise` 标签（不删除，open/key/blocker/有子节点/人工项不动）；
  树视图默认隐藏 `archived` 节点，工具与快照仍可读取。可用配置 `archiveNoiseNodes:false` 关闭。

### 新增（树生成进度动画）

- **初次加载骨架树**：读取快照时先显示带枝干的骨架树——枝干逐条绘制、占位卡片微光浮现，
  替换原来只有一句「正在读取研究图…」的空态；仍保留该文案与 reduced-motion 降级。
- **新节点生长**：修复 `freshIds` 传入 `TreeCanvas` 却从未接线的问题（`data-new` 与
  `.et-card-newdot` 此前是死代码）。现在新节点显示绿色角标、卡片呼吸光圈与枝干生长动画，
  12 秒后自动收敛；新增节点所在祖先链会自动展开，保证生长可见。
- **生成进度条**：工具栏下新增状态条——有新增时显示「研究图生成中 · 本轮新增 N 个节点」+ 扫光进度，
  空闲时显示「已同步 · 节点 N · 待办 M」；新节点对应树边与跨轮关系边同时淡入。
- 动画都走 CSS keyframes，无新依赖；`prefers-reduced-motion` 下全部关闭。

### 验证

- `npm test`：**244 项全过（13 suites）**，新增 quality 7 项、analysis-config 2 项与
  `planLegacyNoiseCleanup` 1 项。
- `npm run check`：`src/index.js`、`lib/client.js`、`quality.js`、`select.js`、`extract.js`、
  `service.js`、`analysis-config.js` 等语法检查通过。
- 前端为手写 bundle，`node --check lib/client.js` 与 client 契约测试 13 项通过。
- 已知：运行中的 `dsh web` 只热重载 `cordis.patch.yml`，不重载插件源码；后端修复需重启
  `dsh web` 后生效（前端 bundle 会在页面刷新时重新加载）。

## 0.32.0 — 2026-11-05

### 新增（大模型配置可写 + AI 面板路由信息）

- **本地模型覆盖**：新增 `src/host/analysis-config.js`，把设置页选择的 provider/model 与
  `maxInputChars` / `maxOutputTokens` / `timeoutMs` / `cacheTtlMs` 写到
  `$DSH_HOME/explore-tree/analysis.json`（原子写，不含密钥）；读取/归一化/合并为纯函数，
  解析优先级 **本地覆盖 > analysis.* > llm.***，本地路由只配一半时不静默回退。
- **HTTP 端点**：`GET/POST /explore-tree/analysis-config`（读取、保存、`reset` 恢复继承）、
  `POST /explore-tree/analysis-test`（最小连通性请求）、`POST /explore-tree/analysis-cache`
  （按工作区或全部清空）；统一校验 Origin，错误码 `empty_config` / `route_incomplete` /
  `home_unavailable` / `llm_test_failed`。
- **设置页模型路由卡**：显示当前生效路由、来源（本地覆盖 / analysis.* / 继承 llm.*）与是否完整；
  provider 下拉来自宿主 `listProviders()`，model 下拉来自 `listModels()`（未上报可手输）；
  四个预算输入；保存、测试连接、恢复继承、清空解析缓存均带 busy/错误/成功提示。
- **AI 面板**：头部显示当前模型路由与来源；解析结果新增「复制 Markdown」；未配置时引导到
  「设置 → 研究轨迹 的 AI 解析」。
- **测试**：新增 `test/unit/analysis-config.test.js`（sanitize 范围、合并优先级、不完整路由、
  覆盖文件读写/删除/损坏回退）；host 增加配置读取/保存/测试/恢复与跨站 403 用例；client 设置页
  断言补充「模型路由」「正在读取宿主模型路由…」。
- 文档：README §3.3/§3.4/§6 更新路由优先级、本地覆盖与新增端点；design 补 v0.32 组件说明。

### 验证

- `npm test`：234 项全过（13 suites）。
- `node --check lib/client.js`、`npm run check` 通过。
- 静态预览检查设置页模型路由卡在 1080px 两列网格下的排版，以及 AI 面板路由信息与复制按钮。

## 0.31.0 — 2026-11-05

### 新增（大模型解析 + 设置页 + 简报预算）

- **大模型解析研究轨迹**：新增 `src/core/analyze.js`：`buildAnalysisInput` 把快照压成
  目标/主干 topic/待办/进行中/死路/最近节点/frontier（默认 12000 字符，超限按
  recent → deadEnds → doing → frontier → topics → open 裁剪）；`buildAnalysisPrompt` 要求严格 JSON；
  `parseAnalysisResponse` 容错代码围栏、过滤非法 kind 与不存在的 `nodeIds`。
- **HTTP 端点**：`GET/POST /explore-tree/analyze?workspace=…`。GET 只读配置与缓存；POST 才调用模型，
  `force=1` 跳过缓存；Origin 缺失或为回环地址才允许；错误码
  `analysis_disabled` 403 / `llm_unavailable` 503 / `llm_not_configured` 400 /
  `workspace_not_found` 404 / `llm_failed`、`analysis_parse_failed` 502。
- **模型路由与缓存**：新增 `analysis.*` 配置（enabled/provider/model/maxInputChars/timeoutMs/
  maxOutputTokens/cacheTtlMs）；provider/model 缺省时整对继承 `llm.provider/model`；
  成功结果按工作区缓存 10 分钟（最多 20 条），并发请求复用 inflight。
- **概览页 AI 面板**：KPI 后新增只读卡，手动「开始解析/重新解析/重试」；展示 headline、summary、
  进展/阻塞/风险/洞察 findings 与编号 recommendations，引用节点可点击定位；
  loading 骨架、未配置/已关闭/失败空态分开；设置页「显示 AI 解析」偏好 `showAnalysis` 控制显示。
- **设置页改版**：卡片式两列 + 滑动开关（隐藏 checkbox + 轨道），显示/过滤分组，
  新增全宽「AI 解析」卡（模型路由与 `maxInputChars` 说明），恢复默认仍在底部。
- **研究脉搏 tooltip 修复**：改为显式深色底、白字、圆角阴影，跟随 hover 点上方/下方翻转并夹在绘图区内，
  不再用宿主亮色层变量导致白框白字或固定顶部遮挡。
- **轮首简报上限 400→1200 字符**（约 300 token，`briefMaxChars` 200–4000）：
  `fitBriefText` 按 `；。，空格` 分句截断；完整简报扩到 6 条 topic/6 条待办叶根/3 条建议；
  增量简报扩到 6 条新增（前 3 条附摘要）、5 条变化与 2 条「下一步」，无变化仍不注入。
- **修复**：研究树详情栏关系 tag（如 `continues`）被 flex 挤成竖排；`.et-tag` 加
  `flex:0 0 auto;white-space:nowrap`。
- 文档：README §3.1/§3.1.1/§3.4/§6 更新；design 补 v0.31 与 analyze 信任边界；
  新增 `docs/assets/analysis.png`、`docs/assets/settings.png`，重生成 `docs/assets/overview.png`。

### 验证

- `npm test`：229 项全过（13 suites；新增 analyze 5 项、host analyze 2 项、
  trunk 预算截断与 delta 富化、client AI 偏好断言）。
- `node --check lib/client.js`、`node --check src/index.js` 通过。
- 静态预览用真实快照（1315 节点 / 53 边 / 30 会话）检查概览 AI 面板、tooltip、设置页与研究树布局；
  概览改为热力/类型两列 + 动态通栏 + 待办/口径两列 + 建议通栏，消除大块行内空白。

## 0.30.0 — 2026-11-05

### 新增（前端改版：概览仪表盘 + 动态跟踪图表）

- **页签拆成「概览 / 研究树」两页**（`state.page`，默认仍为研究树，首帧 loading 契约不变）：
  顶部改为粘性 hero（品牌 logo、实时同步脉搏、工作区、研究树页的节点/想法/待办/关系 KPI、
  14 天 sparkline、`刷新`、`右侧栏`），设置页与偏好键完全沿用。
- **概览仪表盘**（纯 SVG / div，无第三方图库）：
  - 4 张 KPI 卡：节点总数与近 7 天新增、想法总数、待办（强/弱）、会话与关系/目标；
  - **研究脉搏**：7 / 30 / 90 天可切，每日新增柱 + 累计节点渐变面积折线，hover 十字准星与数值；
  - **阶段构成**：六主桶 + 尾桶环形图、完成率进度条；
  - **活跃热力**：近 8 周热力格 + 次记录 / 峰值每日 / 活跃日 / 连续天，底部图例；
  - **节点类型**：占比堆叠条 + 带百分比列的横向条形，点击条形只看该类型并跳到研究树页；
  - **最近动态**：按更新时间取 6 条，点击定位；**待办焦点**、**下一步建议**（frontier）、**记录口径**。
- **研究树页保留原卡片树**：搜索、轮次 chips、kind 图例、缩放、左侧大纲、右侧详情/概况不变；
  刷新后新增节点显示 12 秒脉冲光晕，选中路径连线改为流动虚线；工具栏收进 Card 化的三行布局。
- **新增 pure helpers**：`buildTrend`（按天聚合 createdAt/updatedAt 与累计）、`buildHeatmap`
  （8 周热力、峰值日、活跃天数与连续天数），仅读 snapshot，不写图。
- 文档：README §3.3 重写；design §9 补概览页与 hero；新增 `docs/assets/overview.png`（真实快照静态渲染）。

### 验证

- `npm test`：219 项全过（13 suites，client 契约测试未改）；
  `node --check lib/client.js`、`git diff --check` 通过。
- 静态预览用真实快照（1303 节点 / 51 边 / 30 会话）渲染概览、研究树、设置页、右侧栏预览，
  1480px 宽与 900px 设置页截图检查；未发现横向溢出与类名冲突（`.et-row` 与 dashboard 网格已分离为 `.et-dash-row`）。

## 0.29.0 — 2026-11-04

### 新增（P2 旧图结束原因回填）

- **`graph.version` 从 1 升到 2**：`fromJSON` 兼容读取 v1，但旧图在显式迁移前仍保持
  v1（避免一次普通写入把缺字段的图标成 v2）；新建图直接写 v2，其他版本仍按损坏快照处理。
- **新增 `src/core/migrate-close-reason.js`**：按标签/标题/kind/status 推断
  closeReason/resolutionBy，已有字段跳过；提供 plan/apply/validate/revert 纯函数。
  规则：auto-curated→curated、merged-into→duplicate、工具噪音/中断→aborted、
  dead_end→dead_end、done 记录类/决策→recorded、done goal/topic→solved、
  done step/action→completed；自动类写 auto，旧图推断写 migrated。
- **新增 `scripts/migrate-close-reason.mjs`**：默认 dry-run；`--apply` 先备份再原子写，
  迁移前后校验 status 计数、关闭节点字段完整、开放节点无字段；`--revert --apply` 只清
  `resolutionBy=migrated`；检测到 dsh web 时拒绝写回（`--force` 跳过）。
- **audit-graph**：v2 图对关闭节点缺字段、开放节点带字段报 FAIL；v1 图只提示未回填。
- **文档**：新增 `docs/schema.md`（磁盘格式、v1/v2 兼容、迁移/回滚）；README/design 同步。

### 验证

- `npm test`：219 项全过（新增 migrate-close-reason 4 项、graph v1→v2 1 项）；
  `npm run check`、`git diff --check` 通过。
- 冻结快照（1167 节点）dry-run/apply：回填 898 条，status 仍为 done 632 / active 68 /
  abandoned 266 / open 201；closeReason 计数 recorded 488、completed 128、aborted 48、
  duplicate 30、curated 146、dead_end 44、solved 14；校验 ok、重跑 0 变更。
- 回滚测试：清掉 674 条 migrated，保留 224 条 auto；全为 migrated 的图回到 v1。
- 未迁移真实工作区、未发布。

## 0.28.0 — 2026-11-04

### 新增（P1 写入端状态原因）

- **Node 增加可选 `closeReason` / `resolutionBy`**：关闭时记录原因
  （solved / completed / dead_end / superseded / duplicate / curated / aborted / recorded）与结束者
  （human / auto / migrated）；`open/active` 强制清空，`reopen` 清空，`merge` 默认
  duplicate + auto。`graph.json` 的 `version` 仍为 1，旧图不加字段。
- **工具 close 收紧**：question/hypothesis 必须显式 `solved` 或 `dead_end`；其他 kind
  省略时按类型取默认（goal/topic→solved，step/action→completed，记录类→recorded，
  dead_end→dead_end）。`add`/`update` 接受两字段；`merge` 可指定 duplicate/superseded。
- **自动提取**：新增节点按 kind/status 写默认原因；工具失败不再逐条建 dead_end，改为聚合进
  本轮 step 摘要（最多 20 条、错误截 300 字）；轮次中断不再造「轮次中断」死路，step/action
  标 abandoned + aborted。
- **hygiene 收敛**：`planOpenCleanup` 的 abandon 自动写 `closeReason:'curated'`、
  `resolutionBy:'auto'`。
- **快照**：`serializeNode` 增加 `resolutionBy`，与 `phase`/`closeReason` 一起供面板显示；
  旧图缺失字段仍由 `inferCloseReason` 兜底，P0 六主桶计数不变。

### 验证

- `npm test`：214 项 / 13 suites 全过（新增 graph/status/host 的 P1 用例；extract 的
  「工具失败建 dead_end」断言改为聚合进 step 摘要）。
- 冻结快照复算：1167 节点仍是待办 184（可见 164、折叠 20；强 38 / 自动 126）、进行中 75、
  已记录 498、已收束 142、真死路 44；`reconciled=true`。
- 未迁移旧图、未改 schema 版本、未发布；P2 再做回填。

## 0.27.0 — 2026-11-03

### 新增（P0 状态口径统一，只读）

- **8 种「未决」口径收敛为 6 个主桶 + 4 个尾桶**：新增 `src/core/status.js` 纯函数
  `phaseOf` / `statusDigest` / `formatDigest`，所有面板与工具共用同一套派生，不再各自
  按 kind/status 拼数字。1167 节点对账为：待办 184（可见 164、折叠 20；强 38 / 自动 126）、
  进行中 75、已记录 498、已收束 142（完成 128 + 关闭 14）、真死路 44、已收敛 176
  （自动收敛 146 + 合并 30）；尾桶另有工具失败 44、中断 4。
- **快照增加只读展示字段**：`serializeNode` 为每个节点补 `phase` 与 `closeReason`
  （由 kind + status + 标签派生，不写回 `graph.json`）；`snapshotFor` 新增可选
  `sessionId`，同时返回会话 digest 与全图 `workspaceDigest`；HTTP
  `/explore-tree/snapshot` 接受 `session=` / `sessionId=`。
- **口径接入所有表面**：`overview` / `brief` / `trunk` / `frontier` / 右侧栏预览 /
  主面板顶栏统一显示「待办 · N · 本会话/全图（共 T；强 S / 自动 W；折叠 H）」；
  `onlyOpen` 过滤改为按 `phase === 'todo'`，卡片与详情显示语义阶段而非原始 status。

### 修复（点击「研究轨迹」自动弹出右侧栏）

- 删除 `ExploreTreePanel` 内「首次进入会话自动 `openTab`」的 effect，以及
  `sidebarPreviewAutoOpened` / `sidebarPreviewPending` 全局状态和导航晚到补开逻辑。
  右侧栏现在只由工具栏「右侧栏」按钮显式打开；插件缺失时按钮保持禁用。
- `test/unit/client.test.js` 新增 3 个回归用例（挂载/切换会话不弹、导航晚到不补开、
  插件缺失无副作用），并用旧 bundle 验证回归用例会失败。

### 验证

- `npm test`：210 项 / 13 suites 全过；`npm run check` 通过。
- 冻结快照复算（1167 节点 / 46 关系）：workspace digest 与报告六主桶逐项一致，
  `reconciled=true`；临时工作区真实 `snapshotFor` payload 1,130,478 B（每节点
  `phase`/`closeReason` 增加约 28.5 KB）。
- 未改 `graph.json` schema，未回填旧节点；P1 才写 `closeReason`/`resolutionBy` 并迁移。

## 0.26.3 — 2026-11-03

### 修复（右侧栏「开始」页整页空白）

- **根因**：v0.26 注册右侧栏 tab 时，`guide` 条目的 `title` / `description` 写成了字符串；
  宿主 `GuideBody` 直接调用 `entry.title()` 与 `entry.description?.()`，渲染第一个条目就抛
  `TypeError: entry.title is not a function`，导致整个「开始」页（不只是研究轨迹卡片）空白。
  用户装的 `dsh-better-sidebar` 自己的文件/Git/任务等卡片也一起被这次异常挡住。
- **修复**：`lib/client.js` 的 guide 条目改为函数：`title: function () { return '研究轨迹'; }`、
  `description: function () { return '当前会话的研究树目标、未决与下一步'; }`。
- **回归**：`test/unit/client.test.js` 的注册用例改为断言 `guide[0].title` 与
  `guide[0].description` 都是函数且返回值正确，防止再次退回字符串。

### 验证

- 真实 DSH Web（`explore-scratch`，3099）headless 复现：修复前右栏 guide 为空，控制台
  `TypeError: entry.title is not a function`；修复后 guide 同时列出「文件 / 研究轨迹 / Git /
  新建终端 / 任务管理 / 侧边对话」，控制台无异常。
- `npm test`：203 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。

### 边界

- 只影响右侧栏 guide 的注册数据，不改变主「研究轨迹」页签与预览内容。
- 宿主右侧栏插件未安装时仍只注册会话页签与设置分区。

## 0.26.2 — 2026-11-03

### 修复（右侧栏注册韧性）

- **导航与页签拆分可选注入**：原先把 `sidebarRightTabs` 与 `sidebarRight` 合成一个
  `ctx.inject`，导航服务暂时不可用或 HMR 重载时整个回调都不执行，旧页签留下来、body
  却没注册，表现为「研究轨迹」页签点开整片空白。现在拆成两个独立注入：页签类型与 body
  只依赖 `sidebarRightTabs`，导航控制器单独注入。
- **body 先于页签类型注册**：`sidebarRightTabs.register` 对重复 id 会抛错；body 若在其后
  注册就会缺失。现在先注册 `sidebar.right.pane.tab`，再注册类型；重复 id 只保留旧 bundle
  的页签定义，不再让 body 消失。
- **导航服务晚到也补开**：面板先挂载、`sidebarRight` 后就绪时，记录待展开会话，服务到位后
  补开右侧栏一次，不再因为首次 effect 跑在导航之前而永远不展开。

### 验证

- `npm test`：203 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。
- `test/unit/client.test.js`：10 项，新增「页签类型 id 已被旧 bundle 占用时仍注册右侧栏 body，
  不留空白页签」；注册断言改为两个独立可选注入。

### 边界

- 重复 id 时旧 bundle 的 title/guide 定义保留到下次刷新；body 使用新代码。
- 宿主始终没有 `sidebarRightTabs` 时仍只注册会话页签与设置分区，不影响主面板。
- 导航服务始终不可用时工具栏按钮禁用，但已打开的页签仍能渲染 body。

## 0.26.1 — 2026-11-03

### 修复（右侧栏预览不可见）

- **右侧栏预览有了明确入口**：右栏 tab 类型注册后只会出现在右栏的 guide 里，右栏收起或
  停在其他页时用户看不到「研究轨迹」。主面板工具栏在「最新」后新增「右侧栏」按钮，
  调用宿主 `ctx.sidebarRight.openTab('research-tree')`：右栏会展开并切到预览页。
  宿主缺少 `openTab` 时按钮禁用并提示「右侧栏插件不可用」，不影响 tab 类型注册。
- **首次进入会话的研究轨迹页自动展开一次**：`ExploreTreePanel` 挂载时按 `sessionId`
  记录，只在第一次自动打开预览；用户关掉后同一会话不再强制展开，仍可用工具栏按钮重开。
- 右侧栏注册的可选注入从 `['sidebarRightTabs']` 扩为
  `['sidebarRightTabs', 'sidebarRight']`，只多取导航控制器，缺一个都不会让主面板失败。

### 验证

- `npm test`：202 项 / 13 suites 全过；`npm run check` 通过；`git diff --check` 通过。
- `test/unit/client.test.js`：9 项，新增「工具栏的『右侧栏』按钮调用 sidebarRight.openTab」；
  注册断言改为两个可选注入；右侧栏预览空状态仍覆盖。

### 边界

- 自动展开只发生在打开「研究轨迹」页签的会话，不会在普通「对话」页强行展开右栏。
- 同一会话关掉预览后不再自动打开；切换会话会按新会话首次进入再展开一次。
- 预览内容仍是快照只读，不替代完整画布；右栏宽度/分屏由宿主右侧栏插件管理。

## 0.26.0 — 2026-11-03

### 新增（与 Agent Teams 协作 + 右侧栏研究轨迹预览）

- **`team` 从独立任务板改为 Agent Teams 协作视图**：
  - 插件通过可选 `ctx.inject(['agentTeams'])` 接入宿主 TeamService；`teamContext(exec)`
    用当前执行者的 exact live Agent 调 `listMembers/listTasks`，读取真实成员与任务。
  - Team 任务的 `description` 若含 `[explore-tree:n12]` 标记，会解析为节点关联；
    `team` 输出已关联/未关联任务、成员状态，并保留树侧我的主题/待认领/租约过期/冲突。
  - 不再生成第二套任务列表；只对「没有同节点任务」的可认领主题输出 `taskSuggestions`
    与 `team_task_create` 命令模板，任务仍由 Team 插件创建，树与任务不双写状态。
  - 没有 Team 插件或调用失败时返回 `available:false` 并降级为树侧租约，不伪造任务。
- **右侧栏预览**：新增 `sidebar.right.pane.tab` 槽位（tab id `research-tree`）。
  可选注入 `sidebarRightTabs`，只在宿主装有右侧栏插件时注册；
  预览按当前会话工作区读取 snapshot，显示当前目标、节点/未决/关系计数、可见未决前 3 项
  （可展开摘要）与第一条 frontier 建议，底部提示完整视图在会话上方的「研究轨迹」页签。
- `topicTaskPayload` 增加 `marker` 字段，description 首行写节点标记；新增
  `teamTaskMarker` / `parseTeamTaskMarker` 纯函数。

### 验证

- `npm test`：201 项 / 13 suites 全过；`npm run check` 通过；`git diff --check` 通过。
- 新增/更新测试：`test/unit/navigate.test.js` 覆盖真实 Team 合并、标记挂回节点、
  deleted 任务过滤、已有任务不重复建议、无 Team 降级；`test/unit/host.test.js` 覆盖
  `attachAgentTeams` 后的真实成员/任务读取；`test/unit/client.test.js` 覆盖三槽位注册、
  tab 定义、右侧栏预览空状态。
- 现场图（v0.25 时约 1069 节点）仍可只读调用 walk/team；team 在无 Team 服务时输出
  「Agent Teams：未接入」。

### 边界

- Team 调用要求 exact live Agent；无 `exec.agent` 时返回「缺少调用者 Agent」。
- 标记只做展示关联，不校验节点是否存在；找不到节点时任务进 `unlinked`，不删除任务。
- 任务创建/认领/完成仍用 Team 插件工具；树侧 `assign` 与 Team owner 不自动同步。
- 右侧栏预览依赖宿主右侧栏客户端插件；缺失时不注册、不影响会话页签与设置页。

## 0.25.0 — 2026-11-03

### 新增（辅助 AI 沿树展开 + 多 agent 协作板）

- **`explore_tree action=walk`**：沿当前分支展开。优先用显式 `id`/`focus`，否则用会话游标
  （`activeNodeId` → `goalId` → 最新 goal → 根），不再落到最新一条 action。返回：
  - 根路径、焦点、父级、兄弟分支、子节点（子树规模/未决后代/是否还有子节点）；
  - 当前子树的未决叶（最多 `limit` 条）；
  - 缺口：无主题、主题无叶、主题超宽、主题冲突、摘要过期、主题未认领、问题无假设、
    假设无证据/被反驳、决策无依据、step 时间桶、开放叶子未展开；
  - 下一步：`descend`（沿开放子节点）、`expand`（开放叶子）、`branch`（最近开放兄弟）、
    `resume`（同主题其他未决叶）或 `stopped`；`expand` 附带按 kind 生成的
    `explore_tree_record add` 模板，可直接执行；
  - 局部建议：验证/收敛/认领/拆主题/迁移 step 下语义节点/死路 reopen；
  - 显式 `id`/`focus` 不存在时返回 `ok:false`，不静默回退到会话游标。
- **`explore_tree action=team`**：多 agent 协作板。按 `actor` 汇总：
  - 我的主题（含租约/优先级/未决叶/冲突/摘要过期）、他人主题、未认领、租约过期、可认领；
  - 每个可认领 topic 的 `topicTaskPayload`（subject/description/tags），可直接映射
    `team_task_create`；`writeScopes` 仍需调用方按实际文件补；
  - 建议：续租、认领、裁决冲突、重算摘要、拆分超宽主题；`assign` 命令使用当前 actor；
  - 长列表在文本头部标注「显示 N/总数」，避免把限量条数当全量。
- 新模块 `src/core/navigate.js`：纯函数 `resolveWalkFocus` / `computeWalk` /
  `renderWalk` / `computeTeamBoard` / `renderTeamBoard`，不读文件、不写图、不调模型。
  `frontier.js` 导出 `hasEvidence` / `hasContradiction` 供复用。
- `src/host/tools.js`：只读 action 增加 `walk` / `team`；read 参数增加 `actor`；
  工具描述与静态提示段补使用约定（沿树推进用 walk；认领/交接前先 team）。

### 验证

- `npm test`：199 项 / 13 suites 全过；`npm run check` 新增 `src/core/navigate.js` 语法检查。
- 新增 `test/unit/navigate.test.js` 9 项：焦点解析、路径/子节点/未决叶/下一步、开放叶子的
  expand 模板、关闭焦点转向兄弟、主题超宽缺口与 split 建议、空图 seed、team 的
  mine/unowned/expired/others/claimable/tasks/suggestions、空图提示。
- `test/unit/host.test.js` 增加工具集成：walk 沿 topic 展开并给 descend；assign 后 team 识别
  「我的主题」；不存在的 id 返回 `ok:false`。
- 现场图 1069 节点/26 active topic 冒烟：walk 1ms、team 9ms，文本分别约 0.9KB/1.5KB。

### 边界

- 两个 action 都只读；返回的命令是模板，不自动执行，也不自动创建/改写 Team 任务。
- `team` 的「我的主题」按显式 actor 或会话 id 过滤；租约状态只按当前时间计算，不做抢占。
- `walk` 的未决叶与子节点有上限（默认 6/8，limit 最大 12/20），超出只显示计数；
  深树/宽主题的遍历按焦点子树计算，不返回整棵树。
- `walk` 的下一步以「开放子节点优先」为启发式，不替代完整 frontier；全局换方向仍用
  `frontier`/`overview`。
## 0.24.0 — 2026-11-03

### 改进（提取内容更准确、更必要，关系更合理）

- **分类质量门**：分类器不再「命中关键词就落节点」，按 kind 做二次校验；被拒候选降为
  `note`（`features.qualityGate` 带原因），只进轮次摘要，不再变成永久 open 的未决。
  - `question` 必须是真疑问句，拒绝行动指令（Look/Check/Read…）、「What about」「How about」
    与过短标题；
  - `hypothesis` 拒绝计划句与短标题，且必须有推测/条件/因果等机制信号；显式「假设：」标签豁免；
  - `decision` 必须有明确取舍（决定/选择/采用/改为/rather than/instead of…），单独的 need/should/plan 不算；
  - `evidence` 把 Given/Since 开头的推理前提折叠，普通句要有观察信号或具体数字；显式「证据：」标签豁免；
  - `conclusion` 拒绝 Fine/Plan/Next 等泛化标题，以及 should/need/maybe 开头的行动句。
  - `cleanTitle` 去掉 And/But/However/Given/Perhaps 等前缀与破折号开头的 if/then/so。
- **关系**：
  - 删除「无相似候选就挂本轮最近 approach」的回退；依赖型 claim 只有相似度达到
    `intraTurnLinkThreshold`，或与同段最后一条 approach（中间可夹 note）同段时才挂到它下面，
    否则回 step/topic 本身。修复「无关证据被挂在旧假设下」。
  - 新增同轮 typed edge（`#linkTurnEdges`）：新节点与同轮更早节点只连一条最相关关系，父子分数按 1；
    evidence→hypothesis/question/decision 为 supports（含否定词为 contradicts）、conclusion→hypothesis
    supports / decision 与 conclusion refines、dead_end→hypothesis contradicts、decision→decision replaces /
    question 与 hypothesis refines、hypothesis→hypothesis/decision/conclusion refines、question related。
    跨轮 `#linkThreadEdges` 与同轮都先用 `#edgeExists` 去重。
- **主题意图漂移**：新增 `topicIntentThreshold`（默认 0.12）。`#turnIntentText` 取最近真人消息的
  首句/首分句（否则 step 标题，截断到 80 字），避免整段长消息稀释 Jaccard；
  `#topicIntentScore` 取主题标题/digest 与现有 open 叶根标题的最大词面相似度。
  `#pickTurnTopic` 只复用「未关闭、未满仓、与意图相关」的主题，并按相关度降序选择；
  `activeTopic` 满仓/关闭/无关时立即清空。已有主题有容量但均不相关时，`#maybeSeedTopic`
  要求本轮至少 2 条想法才另起候选主题，避免新请求继续塞进旧主题。
- **结论**：新增 `GENERIC_CONCLUSION_TITLE` 过滤，结论句只有 Fine/Plan/好的/完成 等标题时不再建节点。
- **修复分类假阳性**：`selectClaims` 构造候选时漏复制 `block`，`#claimParentId` 的
  「同段紧邻」判断把不同段落当成相邻，导致证据错挂；现在 `block` 作为轮级段落号跨
  assistant.reasoning 事件延续，并补跨事件回归。
- **清理**：删除已无引用的 `#latestTopicLeafRoot`。

### 验证

- `npm test`：189 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。
- 新增回归：分类质量门（计划句/泛化确认/推理前提折叠为 note，显式标签保留）、无关证据不再错挂、
  跨 assistant.reasoning 事件也不算同段紧邻、同段紧邻证据挂假设并连 supports 边、
  typed edge 按语义选择目标（父子不成立时仍连边）、长用户消息用首句复用主题、
  topic 意图漂移另起主题、泛化结论不建节点、`topicIntentThreshold` 配置归一化与透传。
- 用 20 条真实坏句做人工诊断：Need likely… / Package check includes maybe / That's 2 instead of 3 /
  Plan / Fine / Given… / What about… 均落 note；However npm pack… 判 evidence；This proves… 判 conclusion。

### 边界

- 质量门与同轮 typed edge 只作用于默认的 `ranked` 路径；`chronological` 仍走旧的
  `classifyThought`，不经过质量门。
- 同轮/跨轮关系每个新节点最多连一条，只表达最强关系，不做全量图推理。
- 主题漂移用词面相似度，换一种说法可能判为无关并另起主题；阈值可调，主题也可在面板改名/合并。

## 0.23.2 — 2026-11-03

### 修复（v0.23.1 审查遗留）

- **陈旧锁二次确认加入 token 比对**：清理前除 mtime/size 外再比对锁内容里的 token，
  能挡住同尺寸、同 mtime 粒度的替换；读-删之间仍有极窄窗口，文档不再声称「完全防止」。
- **锁等待超时复位竞争标记**：超时抛错或下一次取锁入口清零 lockContended，避免后续
  正常释放多睡 0–3ms。
- **设置页偏好改为单项 localStorage key**：每个布尔偏好写 explore-tree.prefs.v1.<key>，
  整对象只作为旧版本镜像；两个标签页同时改不同项不再互相覆盖，storage 事件按前缀刷新。
- **HTTP 快照少一次 canonical**：/explore-tree/snapshot 把原始路径交给 allowsRoot/
  snapshotFor，不再在 handler 里额外同步 realpathSync。
- **文档修正**：docs/design.md 中 v0.23.0 历史条目改回当时的 172 项；README 更新测试计数
  与锁清理的 token 语义。

### 验证

- npm test：179 项 / 13 suites 全过；npm run check、git diff --check 通过。
- 新增回归：store「陈旧锁 token 在二次确认时变化不得删除」「超时后复位 lockContended」；
  client「两个标签页改不同偏好不互相覆盖，storage 事件会同步」。

### 残余风险

- 锁清理的 TOCTOU 只能缩小、不能消除（读 token 与 rm 之间仍可能被替换）；这是 best-effort
  文件锁的边界，不承诺强一致。
- 释放让出只覆盖「本次取锁失败过」的进程；连续抢回的赢家没有等待者信号，16 writer 同机
  饱和时仍可能出现 2s 调度超时。

## 0.23.1 — 2026-11-03

### 修复（v0.23.0 Release 失败与并发锁竞争）

- **Windows 8.3/别名路径不再分裂工作区**：`ResearchTraceService.snapshotFor` 先用
  `canonicalWorkspaceRoot` 归一化再取 store；浏览器的短路径/别名访问与工具写入命中同一张图。
  host 测试的临时工作区统一返回 canonical 路径，并新增 junction 别名回归（快照 root、HTTP 节点数一致）。
- **graph.lock 竞争不再误删活锁**：`#acquireLock` 在 EEXIST 后 `stat` 瞬时失败/ENOENT 时
  不再删除锁文件（删除会删掉其他进程刚重建或仍持有的锁，导致重复 id、journal 覆盖与丢节点）；
  陈旧锁清理前二次 `stat` 核对 mtime/size，缩小观察后被新持有者替换的窗口（v0.23.2 再加 token 比对）。
- **锁等待公平性**：EEXIST 退避由固定 25ms 改为 5–15ms 随机；本次取锁发生过竞争的进程
  在释放后让出 0–3ms，避免快速 apply 循环连续抢回、把对手饿到 2s 超时。
- **release workflow 校验 tag 与版本**：推 `v*` tag 后先比较 `GITHUB_REF_NAME` 与
  `package.json` 版本，不一致在语法检查/测试前失败，避免打出错版本的 Release。
- **设置页偏好跨标签页同步**：监听 `storage` 事件刷新 `explore-tree.prefs.v1`；聚焦已关闭节点时
  保持其高亮，不再强制关闭「只看未决」。

### 验证

- 定向：`host.test.js` 32/32（含别名回归）、`store.test.js` 15/15（新增 2 条竞争窗口用例）、
  `client.test.js` 6/6。
- npm test：177 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。
- 说明：v0.23.0 的 Actions run 41474049905 在 Windows runner 上因 8.3 短路径 4 项 host 测试失败，
  未生成 Release；本版为修复后的重发版本。
- 残余风险：16 个 writer 同机饱和时，2s 锁等待仍可能出现调度超时（单工作区 2 writer×40 ops×50 轮
  零失败）；暂不把上限提到 5s，保留超时错误作为真实卡死的诊断信号。

## 0.23.0 — 2026-11-02

### 新增（设置页 + release workflow）

- **面板开关移入设置页**：新增 `settings.section`「研究轨迹」分区（id `explore-tree`，order 518），
  提供显示组（自动刷新、紧凑模式、大纲、详情栏）与过滤组（隐藏动作、隐藏产物、隐藏笔记、
  只看未决、仅本会话）以及「恢复默认」。偏好存 `localStorage` 的 `explore-tree.prefs.v1`，
  面板与设置页通过订阅实时同步；面板工具栏只保留主干/研究、折叠/展开、适应宽度、最新、缩放、
  刷新、搜索与轮次定位，并提示设置入口。
- **GitHub Actions release**：新增 `.github/workflows/release.yml`，推 `v*` tag 时在
  `windows-latest` 上依次执行 `npm run check`、`npm test`、`npm pack`，由
  `softprops/action-gh-release@v2` 创建 Release 并附带 `*.tgz`。

### 验证

- `client.test.js` 扩展为双槽位注册、面板不再含已移走的开关、设置分区渲染断言。
- npm test：172 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。

## 0.22.1 — 2026-11-02

### 修复（对 0.21.0 未决卫生的审查收口）

- **无 topic 的旧图不再把真实未决全部折叠**：`isActionableOpenNode` 把直接父节点为 `step`/`goal`
  的未决视为当前行动项，只有嵌套在想法节点下才归 `detail`；旧图与新工作区前几轮的问题重新进入首屏。
- **疑问句先于计划句判定**：`isReasoningNoiseText` 遇到 `isQuestionText` 直接放行；
  `isQuestionText` 同步覆盖 But/Also/Interesting 开头、is there、did/does/do + 双词主语、
  should + 名词主语与中文中置疑问词，真问题不再被当过程旁白丢弃。
- **问号被 `cleanTitle` 剥掉后仍按疑问句保留**：`isSubstantiveOpenNode` 对 `question` 且
  `isQuestionText` 为真的节点直接视为实质未决，不再因标题末尾标点丢失而被 done topic 判 stale。
- **blocker 在分类与收敛两侧都豁免**：新增 `hasBlockerTag`，`isReasoningNoiseNode`/
  `isSubstantiveOpenNode` 放行，`planOpenCleanup` 跳过 blocker 节点。
- **自动收敛项不再伪装死路**：`frontier` 的 `deadEnds`、`overview` 的死路统计与轮首增量里的
  「放弃」都排除 `auto-curated`，避免自动收敛的伪死路进入 `revive`/`avoid`。
- **主题满仓后单条想法也能另起候选主题**：`#maybeSeedTopic` 先看容量，只有「一个 topic 都没有」
  才要求 `topicSeedMinClaims`；已有主题全部满仓/关闭时不再把新问题永久留在 step 下。
- **顶栏未决计数与面板一致**：改用 `stats.openUnresolved`，悬停显示 `openHidden` 折叠数。
- **宽度隐藏只动自动完成项**：人工 done 叶根不再因主题超宽被 `archived`；自动隐藏项补
  `auto-curated` 标签，可按标签审计。

### 验证

- 新增/扩展回归：无 topic 时 step 下的未决仍可见、closed topic 下英文问句仍 current、blocker 豁免、
  人工 done 不被宽度隐藏、已有主题满仓时单条想法另起主题、`auto-curated` 不进入 avoid。
- npm test：171 项 / 13 suites 全过；`npm run check`（新增 select/compact/frontier 语法门禁）、
  `git diff --check` 通过。
- 现场图只读核对（879 节点）：open 95，可见 86，折叠 9（旁白 3 / 旧主题 0 / 推理细节 6）；
  收敛干跑 open 95→92。

## 0.22.0 — 2026-11-02

### 新增（轮首增量简报）

- **有 goal 即注入**：轮首简报不再要求先有 topic；会话图上只要有 goal，就注入「目标/主干/未决/建议」。
- **首次完整、后续增量**：service 在首次注入时保存 `snapshotBriefState`（id/kind/title/status/parentId/updatedAt），
  之后只渲染 `renderBriefDelta`：新增关键节点（conclusion/decision/dead_end/topic/artifact 优先，最多 3 条）、
  完成/放弃、标题或父节点变化、合并/移除；总长仍 ≤400 字。
- **无变化跳过、不重复**：树没有值得说的变化时返回空串，同一轮不再补推；只有真正注入才更新快照，
  变化会留到下一轮增量。`compaction/end` 后仍强制补一次完整简报。
- **结构节点不打扰**：step/action 等结构节点的状态变化不计入增量，避免每轮都推送「完成：第 N 轮」。

### 验证

- 新增 `test/unit/trunk.test.js` 增量用例：无变化空串、step 完成被忽略、首次无快照退回完整简报；
  `test/unit/host.test.js` 覆盖「没有 goal 不注入 / 有 goal 无 topic 注入完整简报 / 下一轮只注入增量 /
  无变化跳过 / 同轮不重复 / compaction 补完整」。
- npm test：165 项 / 13 suites 全过；`npm run check`（新增 `trunk.js`、`host/service.js` 语法门禁）、
  `git diff --check` 通过。

## 0.21.0 — 2026-11-02

### 新增（未决卫生与主题平衡）

- **未决分类与折叠**：新增 `src/core/hygiene.js`，把 `question/hypothesis/decision` 的 open/active 节点
  分成「当前未决、推理旁白、旧主题陈旧项、嵌套推理细节」四类。`overview` 与宿主快照只优先展示
  人工写入、blocker、或直接挂在 topic 下的当前未决；自动过程句与已关闭主题下的旧项折叠计数，
  不再占满首屏。
- **自动提取收紧**：被分类成 `question` 但不像疑问句的陈述句只计轮次旁白；过程计划句同样不落
  未决节点。`topic` 增加 `maxOpenLeavesPerTopic`（默认 9）水位线：优先把新想法挂到未决叶根最少的
  主题，满仓时另起候选主题，避免单主题长成几十个子节点的巨仓。
- **可审计收敛**：`planOpenCleanup` 产出逐条变更计划，只改 `status/tags/summary`，不删除节点；
  自动收敛项带 `auto-curated` 与 `reasoning-noise`/`stale-topic`/`archived` 标签，summary 写明原因，
  可人工回滚。主题叶根超宽时只隐藏最旧的已完成/已放弃叶根，不动真正未决。
- **面板**：未决计数改用「可见未决」而不是全部 open/active；折叠提示显示旁白/旧主题/推理细节数量。

### 验证与现场清理

- 新增 `test/unit/hygiene.test.js` 10 条，覆盖过程句/片段、when 从句、假设信号、人工假设豁免、
  三分类、折叠计数、主题宽度平衡；select/extract/frontier/host 同步补回归。
- npm test：162 项 / 13 suites 全过；`npm run check`、`git diff --check` 通过。
- 现场图（850 节点）分三次收敛：open 217 → 82（可见 46 + 推理细节 36），140 条自动旁白/陈旧项
  标 abandoned，12 条已完成/已放弃叶根隐藏；节点数不变，清理完成时另有 3 条新旁白由进行中的
  会话继续产生。清理前快照备份在 `.explore-tree/graph.backup-2026-11-02T12-35-41-334Z.json`、
  `.explore-tree/graph.backup-2026-11-02T12-41-59-256Z.json` 与
  `.explore-tree/graph.backup-2026-11-02T12-49-39-302Z.json`。

## 0.20.5 — 2026-11-02

### 修复（轮次状态与锁等待的边界）

- **重复/迟到的 `turn.start` 不再重置轮级状态**：新增 `runtime.startedTurn`，只有该轮尚未初始化时
  才清空 `autoCount/warned/claims/claimCreatedNodes` 等轮级字段；重复投递同一轮的 `turn.start`
  只复用 step。`user.message` 先把 `runtime.turn` 抬到新轮、`turn.start` 后到的宿主顺序仍会正常
  重置；迟到的旧轮 `turn.start` 只返回已有 step，不回退 `runtime.turn`。轮首同时清空
  `activeActionId`，避免迟到的 `tool.end` 更新上一轮的 action 节点。
- **锁等待不再热循环**：`#acquireLock` 的超时判定移到循环顶部；拿不到锁文件且非 `EEXIST`、以及
  陈旧锁清理失败的分支在重试前退避 5ms；陈旧锁清理成功后立即重试一次，不因刚好跨过 2s 截止时间
  而误报超时。
- **语法门禁覆盖核心文件**：`npm run check` 追加 `node --check src/core/extract.js` 与
  `src/core/store.js`。

### 验证

- 新增/强化 2 条回归：重复 `turn.start` 不重置预算/告警、`user.message` 先到的新轮仍重置、迟到
  旧轮不回退；持续 EPERM 的取锁次数有界（断言 <1000）。
- 修复前定向复现失败：旧实现重复轮把 `autoCount` 清零（`0 !== 1`），持续 EPERM 在 2s 内热循环
  4,983 次 `open`；修复后 extract+store 57/57。
- npm test：147 项 / 12 suites 全过（连跑两次）；npm run check、git diff --check 通过。

## 0.20.4 — 2026-11-02

### 修复（自动提取与跨进程锁）

- **跨轮 adopted 节点不再被误删**：`#flushClaims` 的增量替换只删除「本轮新建」的 claim 节点；
  指纹命中上一轮的历史节点落选时仅解除本轮 `claimNodes` 映射，保留在图中。新增
  `runtime.claimCreatedNodes` 记录本轮新建节点（轮首重置），`autoCount` 只在真删除时回退。
- **工具路径共享 `maxAutoNodesPerTurn`**：工具聚合 `action`、失败 `dead_end`、artifact、
  deliverable 与轮末中断统一走新的 `#addBudgetedNode`；指纹命中只累加 `hits`，不重复占预算；
  预算耗尽每轮最多一条告警（`runtime.warned` 轮首清空）。删除旧 `#consumeBudget`
  （先自增再判断，会误吃预算）与 `sawLimitWarning`。`step`/`goal` 结构节点仍不占预算。
- **`graph.lock` 瞬时错误重试**：`open('wx')` 遇到 `EPERM/EACCES/EBUSY/ENOENT` 时按竞争重试
  （`EEXIST` 语义不变，陈旧清理仍保留）；所有分支仍受 2s 等待上界，超时错误追加
  「最后一次错误码」并带 `cause`，便于定位 Windows 删除挂起/共享冲突。

### 验证

- 新增 8 条回归：跨轮 adopted 不被删、本轮新建仍增量替换、工具聚合/失败/轮末中断共享预算、
  artifact/deliverable 去重与预算、每轮告警重置、锁等待/陈旧清理/瞬时 EPERM/持续 EPERM 超时。
- 修复前定向测试复现失败（跨轮节点被删；预算断言 7 !== 1、4 !== 2；旧锁实现 2 条失败）。
- npm test：146 项 / 12 suites 全过（extract 43、store 13）；npm run check、git diff --check 通过。

## 0.20.3 — 2026-11-02

### 修复（长轮次候选池）

- ranked 提取不再在累计出现 60 次后停止接收推理：重复候选只累加 hits，不消耗新候选序号。
- 默认最多驻留 60 条候选；池满后淘汰未发布候选中最低分（同分最早）的一条，
  继续接纳晚到的新方向与结论。已发布节点不会因池淘汰被移除，仍由原有配额/MMR 决定是否入选。
- 大配额配置的池上限为 max(60, clamp(maxThoughtNodesPerTurn, 0, 500) + 1)，
  为探索留一个额外槽；不新增配置，不改变 chronological 路径，不迁移已有图。
- 被淘汰的 note 仍计入轮末「过程观察」摘要，计数按轮重置。
- 这是有界在线近似：被淘汰的未入选候选不保留全文，不等价于全历史离线 top-K；
  再次出现的已淘汰片段作为新候选处理。

### 验证

- 两项新增回归先在旧实现复现失败，修复后通过：65 次重复后接收结论；
  超过 60 个不同候选后仍接收新假设/结论，并验证池大小、早期节点保留和折叠计数。
- 独立代码复核无阻断问题；按复核建议强化新假设文本断言，并新增大配额探索槽/同分最早淘汰测试。
- npm test：138 项 / 12 suites 全过；npm run check、git diff --check 通过。

## 0.20.2 — 2026-11-02

### 修复（自动提取 churn）

- **工具聚合节点不再逐调用重写**：ResearchExtractor.#recordToolAggregate 在轮内只创建一次
  action 节点，标题固定为「工具调用（本轮）」，每次 tool start/end 不再调用 updateNode；
  轮末 #onTurnEnd 用一次更新定稿为「工具调用 ×N（read、grep…）」并写各工具次数。
  聚合节点自身的 update 从 O(工具调用数) 降到 1（另有首次 add）；历史 n943 的 306 次 update 不再产生。
- 失败路径仍单独写 dead_end；产物仍直接挂 step；toolCallMode=nodes/off 行为不变。
- 兼容性：轮内读取者看到稳定标题「工具调用（本轮）」，轮末才看到 ×N；已有图无需迁移。
- **stats 增加 per-actor 分布**：graphStats 新增 byCreator / byUpdater，explore_tree({action:'stats'})
  多两行「创建者」「最近更新」，便于区分 extractor 与显式 agent 的写入。
- **brief 未决排序优先显式节点**：leafRootImportance 给非 auto 节点 +4，减少自动提取的旧疑问
  占满「未决」行；auto 节点仍作为兜底保留。

### 测试

- npm test 135 项 / 12 suites 全过（新增聚合节点 churn 回归、per-actor 统计、叶根排序用例）。

## 0.20.1 — 2026-11-02

### 新增（brief 跨 goal 可见性）

- **`briefScope` 配置**（默认 `workspace`）：研究简报除了当前会话 goal 的主干，还列一行
  「其他主干：…」，带同工作区其他 goal 的 topic、digest 与 `@owner`（最多 2 条）。
  `briefScope: 'goal'` 退回旧的单 goal 视图。
- `renderBrief({ scope })` 新增 `workspace|goal`；`explore_tree({action:'brief', scope:'goal'})`
  可按次覆盖；自动注入读服务配置。过滤已归档 topic 与当前 goal 的子树，避免把子主题误列成其他主干。
- 这对应多 agent 实验 H4 的已知瓶颈：teammate 只看到自己 goal 下的自动种子，跨 goal 的共享主干不可见。

### 测试

- `npm test` 132 项 / 12 suites 全过（新增 `renderBrief` workspace/goal 范围用例）。

## 0.20.0 — 2026-11-02

### 新增（P5.4 交接与冲突可见性 / P5.6 自动提取归属）

- **handoff（P5.4）**：`explore_tree_record({action:'handoff', id, actor, toActor, leaseUntil?})`
  在同一个 `handoff` 图操作里完成「租约转移 + 交接包落节点」，避免半状态。
  - topic 的 `owner/leaseUntil/leaseEpoch/nodeVersion` 一起更新；旧 owner 之后写入返回 `OUT_OF_SCOPE`。
  - 在 topic 下写一条 `kind:conclusion, tags:['handoff','from:<actor>','to:<toActor>']` 的节点，
    摘要含当前 digest、未决叶根和最近关键节点；该节点被排除在叶根/进度之外，不污染主干。
  - 交接记录作为单条 journal 操作重放；`store.apply` 返回 `{topic,node}`，工具回 `handoffId`。
- **topic 级冲突（P5.4）**：`contradicts` 边只要两端最近 topic 相同，就计入该 topic 的 `conflicts`。
  `trunk` 行显示 `⚠冲突`，`brief` 增加「冲突：…」，`trunkFrontier` 给 `resolve` 建议，
  `renderHandoff` 把冲突带进交接包；冲突只标记，不自动改状态。
- **自动提取归属（P5.6）**：`ResearchExtractor` 写节点时带 `actor:'extractor'`，自动生成的 goal/step/想法
  现在都有 `createdBy/updatedBy`，journal 写事件可区分「系统提取」与「agent 显式写」。
  自动提取仍直接走 store 的兼容路径，不启用租约写域；归属用于审计与后续统计。

### 兼容性

- `store.apply` 对普通操作仍返回 op；只有 `handoff` 返回 `{topic,node}`，其他调用方不受影响。
- 旧图没有 handoff 节点/冲突字段时按 0 处理，无需迁移。

### 测试

- `npm test` 131 项 / 12 suites 全过（新增 extractor actor、handoff 工具、handoff journal 重放、topic 冲突可见性用例）。

## 0.19.1 — 2026-11-02

### 修复

- 租约拒绝错误（`OUT_OF_SCOPE`/`LEASE_EXPIRED`/`LEASE_HELD`）回给工具调用方时，
  `id` 取 `LeaseError.id` 但该类没有 `id` 字段，返回对象里的 `undefined` 触发宿主的
  “not lossless JSON” 错误，agent 拿不到结构化 code。现在 `id` 回退到 `topicId`
  （再回退 `null`），`topicId/owner/leaseUntil` 也统一归一化为可序列化值；
  `test/unit/host.test.js` 增加越界写返回 `id/topicId` 的断言。
- 该问题由多 agent 实验的 T4b 独立验证发现；实验数据基于 0.19.0，不受影响。

### 测试

- `npm test` 127 项 / 12 suites 全过。

## 0.19.0 — 2026-11-02

### 新增（P5：多 agent 同树写安全）

- **actor（P5.0）**：`explore_tree_record` 新增 `actor`；节点记录 `createdBy/updatedBy`，
  `node` 详情与 HTTP 快照都显示最后写者；journal 重放保留 actor。
- **节点 CAS（P5.1）**：节点新增 `nodeVersion`（与 digest 的 `revision` 分开），所有写动作支持
  `expectedRevision`；不匹配返回 `STALE_REVISION`，带 `currentVersion/currentDigest/updatedBy`，
  调用方读 `node` 后带新版本重试。`move/merge/assign` 同样走版本校验。
- **租约写校验 + fencing（P5.2）**：`assign` 只接受 topic；新增 `renew`（续租）、`steal`（lead/curator 抢占）、
  `expectedRevision`；认领/续租/释放都推进 `leaseEpoch`。显式传入 `actor` 时，写自己租约之外的子树返回
  `OUT_OF_SCOPE`，租约过期返回 `LEASE_EXPIRED`；抢占/换人返回 `LEASE_HELD/NOT_OWNER` 等可判别 code。
- **写域（P5.3，显式 actor 路径）**：由最近的已认领 topic 推导；`add` 校验父节点，`move` 校验新旧父节点，
  `merge` 校验双端；`lead/curator` 例外。自动提取仍走无 actor 的 legacy 路径，归属约束留待 P5.6。
- **跨进程一致性（P5.5）**：`graph.lock`（O_CREAT|O_EXCL + token，15s stale，2s 等待）串行化写；
  锁内先重读快照/journal 再应用；`journalOffset` 改为真实文件字节数；半行/坏行告警并停在可重试点；
  快照与 journal 在同一锁窗口落盘。双进程各写 20 个节点，重载 40/40 全保留。
- 快照 `serializeNode` 增加 `nodeVersion/leaseEpoch/createdBy/updatedBy`，面板与 HTTP 客户端可读到 CAS 版本。

### 兼容性

- 不传 `actor` 时保持 0.18 的旧行为（不启用写域/租约校验），只有显式 actor 才进入严格模式。
- `assign {id}` 仍然释放；认领自己用 `owner` 或 `renew:true`。
- 旧快照缺 `nodeVersion/leaseEpoch/createdBy/updatedBy` 时默认 `1/0/null`，可直接打开。

### 测试

- `npm test` 127 项 / 12 suites 全过（新增 graph CAS/lease、store 真实 offset/半行/recordEvent 刷新/双进程 40/40、host 写域与 CAS 用例）。
- `npm run check` 通过。

## 0.18.0 — 2026-11-01

### 面板滚动与拖动

- 指针拖动平移：按住卡片或空白拖动即可平移画布（左键/中键），4px 阈值内视为点击，拖动后抑制一次 click，避免误选中。
- 滚轮：默认纵向滚动，`Shift+滚轮` 横向滚动，`Ctrl/⌘+滚轮` 以指针位置为锚点缩放；画布 `overscroll-behavior:contain`，滚到边界不穿透页面。
- 缩放锚点：工具栏缩放围绕视口中心、`适应宽度` 回到左上角、滚轮缩放围绕指针；缩放后按比例回填滚动位置，不跳动。
- 选中定位改为手算 `scrollLeft/scrollTop`，不再用 `scrollIntoView` 带动整页滚动；双击空白处适应宽度。
- 测试 121 项 / 9 suites。

## 0.17.1 — 2026-11-01

### 修复

- 人工摘要（digestSource=human）没有 basis 时不再误报「摘要过期」；digest 动作会同时写入 digestBasis，子节点变化后仍能正确提示刷新。
- 测试 121 项 / 9 suites。

## 0.17.0 — 2026-11-01

### 新增（P4：归档 / 摘要版本 / 检索）

- 归档：`explore_tree_record archive` 给完成叶根打 `archived` + `done`，`trunk` 与面板主干视图默认隐藏，
  `trunk({archived:true})` 可查看；`unarchive:true` 恢复。
- 摘要版本：digest 变化自动写入 `digestHistory`（≤20 版，含 revision/source/时间）；
  `rollback {id, version}` 回滚到历史版本（0=最新历史），并标记为人工摘要。
- 检索：`find` 的命中范围加入 digest，标题/digest 命中优先。
- 面板：详情栏 topic 显示最近 3 个摘要版本；主干视图隐藏已归档节点。

### 测试

- `npm test` 120 项 / 9 suites 全过（新增归档隐藏/archived 查询、digest 历史与回滚、find 按 digest 命中 3 组断言）。

## 0.16.0 — 2026-11-01

### 新增（P3：LLM 摘要 + 多 agent 租约/Team 映射）

- LLM digest（可选，默认关闭）：`llm.digest=true` 时轮末把 topic 子节点标题/摘要交给宿主 `ctx.llm`
  重写 digest（≤120 字）；失败回退模板摘要，`human` 摘要不覆盖。
- 租约：`assign` 默认 30 分钟租约；`leaseStatus` / `claimableTopics` 判定未认领/有效/过期；
  到期后重新可认领；`frontier` 对过期租约给 `claim` 建议，`trunk` / `brief` 输出「可认领：…」。
- Team 映射：`topicTaskPayload(topic)` 产出 `{subject, description, tags}`，可直接作为
  `team_task_create` 入参；`writeScopes` 由调用方补文件前缀，状态不双写。

### 测试

- `npm test` 119 项 / 9 suites 全过（新增 digest 写手与截断、租约/Team payload、摘要 human 保护 3 项）。

## 0.15.0 — 2026-11-01

### P2：旧图迁移、自动种子与提升建议

- 新增 `scripts/migrate-trunk.mjs`：把仍直接挂在 step 下的语义节点迁到 topic/叶根
  （按文本相似度选主题，approach 成为叶根，dependent 跟随同 step 叶根；补 stepId、打 trunk-migrated、
  重算摘要）。默认 dry-run，`--apply` 先探测宿主并备份 graph.json。
- 新增 `src/core/migrate.js`（plan/apply 纯函数，可测试）。
- 自动种子：goal 下没有 topic、单轮想法 ≥ `extract.topicSeedMinClaims`（默认 5）时，
  自动建候选主题并把本轮想法迁到 topic/叶根；配置 `extract.autoSeedTopic`（默认 true）。
- `trunkFrontier` 新增 `promote` 建议：叶根细节 ≥6 且跨 ≥2 轮时建议提升为子主题。
- npm script：`npm run migrate-trunk`。

### 测试

- `npm test` 116 项 / 9 suites 全过（新增 migrate 4 项、自动种子 1 项、promote 1 项）。

### 升级说明

- 宿主重启后自动种子/自动挂载生效；旧图迁移需停 dsh web 后跑 `migrate-trunk --apply`。

## 0.14.0 — 2026-11-01

### P1：自动挂载、轮首简报与两级 frontier

- 自动挂载：goal 下有 topic 时，自动提取的 approach 直接挂到 `activeTopic`（成为叶根），
  dependent 挂同轮最近的 approach / topic 下最近的叶根；`stepId` 保留时间线，语义节点不再堆在 step 下。
- 轮首简报：`agent/pre-step` 追加一条 `source.kind=explore-tree-context` 的 user 消息
  （目标 / 主干 digest / 未决叶根 / 主干建议，≤400 字）；同一轮只注入一次，`compaction/end` 后强制补一次；
  没有 topic 时不注入。配置 `injectBrief`（默认 true）。
- 两级 frontier：有 topic 时，`frontier` 先给「主干建议」（推进/认领/刷新摘要），再给叶子级验证/收敛建议；
  `brief` 同时带主干与叶子建议。
- 工具返回 `stepId`、`owner` 等新字段；面板「主干 / 研究」视图沿用。

### 测试

- `npm test` 110 项 / 9 suites 全过（新增自动挂载、brief 注入、compaction 补注入、主干 frontier 用例）。

### 升级说明

- 宿主侧重启 DSH 后新提取逻辑与简报注入生效；已有旧图不会自动补迁移（叶根仍在 step 下，audit 会 WARN）。

## 0.13.0 — 2026-11-01

### 新增：摘要主干与叶节点（P0，v0.13）

- 新 kind `topic`（摘要主干）：父节点是子节点摘要的摘要；新增字段 `digest` / `digestSource` /
  `digestBasis` / `owner` / `leaseUntil` / `priority` / `stepId` / `revision`（时间轴不再当父节点）。
- 工具：`explore_tree({action:"trunk"|"brief"})`；`explore_tree_record` 新增 `promote`（叶根→topic）、
  `assign`（认领 owner/租约）、`digest`（人工修订摘要）；`add` 支持 topic 字段与自动挂到 goal。
- 摘要：模板 digest（只读子节点标题/摘要/状态，≤120 字），子节点变化后自动向上重算；人工摘要不被覆盖。
- 面板：新增「主干 / 研究」切换；主干视图只画 goal/topic/叶根，卡片显示 digest、主题进度与 owner；
  详情栏显示摘要；左侧大纲在主干模式切为主干树。
- 审计：`audit-graph` 增加 topic 父/子/缺摘要（FAIL）与叶根错位、主干宽度/深度/摘要长度（WARN）。

### 测试

- `npm test` 106 项 / 9 suites 全过（新增 `test/unit/trunk.test.js` 5 项与 host 主干用例 1 项）。

### 升级说明

- 宿主侧新增工具 action 与节点字段，需重启 DSH 生效；面板刷新即可看到主干/研究切换。

## 0.12.0 — 2026-11-01

### 改进（界面收尾 + LLM 辅助）

- 面板：卡片底部重排（状态 + 子树聚合 + 折叠按钮，meta 只留 id/命中）；摘要收为 1 行、卡片 262×128
  （紧凑 196×88）；详情栏长摘要默认折叠为「摘要 + 展开全文 · N 字」，旧 step 的原始 reasoning 不再撑满侧栏；
  LLM 节点带 `AI` 标记。
- LLM 辅助提取（`config.llm`）：默认关闭；显式 `provider` + `model` 后，轮末异步调用宿主 `ctx.llm`，
  把推理摘录转成结构化 claim（kind/title/summary/parentId），走指纹去重落库，失败只记日志、不阻塞主链路。
- 配置新增：`llm.provider` / `llm.model` / `llm.maxClaims`(6) / `llm.maxInputChars`(12000) /
  `llm.timeoutMs`(20000) / `llm.maxOutputTokens`(1200)。

### 测试

- `npm test` 100 项 / 9 suites 全过（新增 `test/unit/llm.test.js` 5 项、`test/unit/llm-extract.test.js` 2 项）。

### 升级说明

- 宿主侧新增 llm 注入与轮末任务，需重启 DSH 生效；面板刷新即可。

## 0.11.0 — 2026-11-01

### 改进（P4：工具与面板的可用性）

- `explore_tree_record` 的 `add` 支持 `children`：一次建一层子节点（≤20），返回
  `{id, children:[{id,kind,title}]}`，AI 搭 3 层树不再需要 5+ 次顺序往返。
- `explore_tree` 的 `overview` 只汇总**当前会话**的节点（树跨会话共享，别的会话历史不再重贴）；
  目标标题截到 60 字。`find` 标题命中优先于摘要/标签/引用，摘要命中时附 80 字片段。
- 面板第二行新增 `本会话` 过滤（纯前端按 `sessionId`，轮次 chips、大纲、搜索、未决都跟随过滤）。
- 案例报告 `docs/case-study.md` §5 更新为已落地项。

### 测试

- `npm test` 93 项 / 9 suites 全过（新增：children 批量建树、overview 按会话过滤、find 摘要片段）。

### 升级说明

- 工具面 schema 有新增字段，需重启 DSH 进程后生效；面板刷新页面即可看到「本会话」。

## 0.10.0 — 2026-11-01

### 改进（可观察性 + 逻辑深度）

- 面板：左侧新增**大纲**（目标 + 每轮标题与子树计数，点击定位）；工具栏加 `最新` `大纲`；
  未手动缩放时按画布宽度**自动适应**（20%–160%）；画布改为固定高度、横纵滚动。
- 布局从「同层一行铺开」改为**打包行**：单个父节点的子卡超过一行（约 920px）时换行堆叠，
  多根纵向堆叠；卡片高度扩到 258×142（紧凑 192×100），摘要 2 行截断。
- 卡片显示**子树聚合**（`子树 12 · 假设 3 证据 2`），一眼看出哪棵子树值得展开。
- 提取器新增 `extract.intraTurnLinkThreshold`（默认 `0.15`）：同轮依赖型 claim（证据/结论/决策/后续假设）
  会挂到同轮更早的相关想法下，形成「假设 → 子假设 → 证据」的多层链，而不是全部平铺在 step 下；
  `decision → decision` 不嵌套（并列行动，避免假层级）。

### 新增（案例）

- `docs/case-study.md` + `docs/assets/case-study.png`：独立 AI 会话只用本插件的两个工具修复
  LRU 淘汰顺序 bug，记录了 5 层节点（4 条边）的研究树，并附 5 条真实可用性反馈。

### 测试

- `npm test` 90 项 / 9 suites 全过（新增「同轮相关 claim 形成子假设/证据链（逻辑深度 ≥4）」用例）。

### 升级说明

- 面板刷新页面生效；提取器新逻辑需重启 DSH 进程后才对后续事件生效（旧图不回溯补层级）。

## 0.9.0 — 2026-11-01

### 新增（P3：旧图体检与修复）

- `scripts/audit-graph.mjs`：只读体检 + 可机读断言。FAIL：根不是 goal、假 goal、被注入消息污染的 step 标题、
  同 session+turn 重复 step、父节点悬空；WARN：edges=0、note 占想法节点 >30%、最大深度 <3。
  支持 `--json` 与 `--no-fail`，可直接接 CI。
- `scripts/rebuild.mjs`：旧图离线重建。默认 dry-run 打印改动；`--apply` 前探测 3080 端口宿主是否在跑
  （宿主会用自己的内存状态覆盖文件），写回前备份 `graph.rebuild-backup-*.json`。修复项：假 goal 用会话
  首条真实用户消息回填、污染/占位 step 标题回填「第 N 轮：意图」、artifact 根挂回会话 goal、
  重复 step 合并子树与边、旧 note 打 `legacy-note` 标签。
- 面板新增「隐藏笔记」（默认开启）：旧图的 note 多为过程旁白，不再占视野，需要时可在工具栏取消。

### 本工作区清理结果

- 3 个假 goal（Time sampled / background job / approval policy）已回填为真实用户意图；
- 6 个 artifact 根（graph.json / design.md / package.json×2 / report.md / chart.png）挂回所属 goal；
- 11 个 step 标题回填为「第 N 轮：意图」；根节点 9 → 3，重复 step 0；
- `node scripts/audit-graph.mjs`：PASS（仅 edges=0、note 占比 50.5% 两条 WARN，旧图不回溯补边）。

### 测试

- `npm test` 89 项 / 9 suites 全过（两个脚本为只读/dry-run，不纳入单测）。

### 升级说明

- `rebuild.mjs --apply` 必须先停掉 dsh web，否则宿主会覆盖写回结果。

## 0.8.0 — 2026-11-01

### 新增（P2 结构语义）

- 跨轮关系边：同会话新 `step` 与上一轮 `step` 自动建 `continues`；新想法与往轮节点按相似度
  （`extract.threadLinkThreshold`，默认 `0.55`）建 `supports` / `refines` / `replaces` / `contradicts` 边。
- 同轮「子方法/子假设」嵌套：approach 与同轮更早的 approach 足够相似时挂成其子节点，而不是全部平铺在 step 下。
- `frontier` 改为用边判断：指向假设的 `supports`/`refines` 边被视为已有依据（不再提示 verify）；
  `contradicts` 边参与互斥假设判断与 revive 理由；notes 输出 supports 边与冲突证据统计。
- 轮末收束摘要：ranked 模式在 `step.summary` 追加「关键：」「结果：」两行（不覆盖人工摘要）。
- 面板：跨轮关系画成按 kind 着色的虚线（选中端点高亮）；详情栏新增可点击的「关系」列表。

### 配置

- 新增 `extract.threadLinkThreshold`（默认 `0.55`；越大越保守，关系少而稳）。

### 测试

- `npm test` 89 项 / 9 suites 全过；新增跨轮 `continues`/`supports` 边、轮摘要、frontier 看边用例。

### 升级说明

- 旧图不会自动补边；只对之后产生的事件生成关系。宿主侧代码需重启 DSH 进程后生效。

## 0.7.0 — 2026-11-01

### 改进（面板可观察性）

- 重写 `lib/client.js` 的会话上栏面板：三行工具栏（统计 + 折叠/展开/适应宽度/缩放/紧凑/详情/刷新/自动刷新；
  搜索与「下一个」+ 隐藏动作/隐藏产物/只看未决 + 轮次 chips；按 kind 的图例过滤）。
- 画布支持 20%–160% 缩放、横向滚动、选中路径高亮、选中卡自动居中；合并卡片扩为「标题 2 行 + 摘要 1 行」。
- 右侧详情栏可收起；无选中时显示图概况（节点/关系/层深/未验证假设、类型分布、未决、根节点）。
- `frontier` 建议与 `avoid` 死路移到详情栏底部折叠显示，不再固定占用 340px 全高。
- 3s 轮询保留缩放、选中、搜索、折叠与过滤状态；子节点超过 8 个默认折叠。

### 修复

- `GET /explore-tree/snapshot` 在 frontier 计算时抛 `TypeError: object is not iterable`（影响所有工作区）：
  `duplicateGroups` 返回 `{fingerprint, nodes}` 对象，`computeFrontier` 误写成 `const [first] = duplicates[0]`，
  改为 `const first = duplicates[0]`，并新增 `consolidate` 建议回归用例。
- 面板 CSS 拼写（`overview` → `overflow`）、紧凑模式子节点摘要溢出、`折叠全部` 的 O(n²) 遍历等细节。

### 测试

- 测试增至 87 项 / 9 suite（新增 frontier 重复指纹回归）。
- 静态预览：用真实 253 节点快照 + esm.sh React 在 headless Chrome 里渲染新旧 bundle 对比截图。

### 升级说明

- 面板 bundle 刷新页面即生效；**宿主侧 frontier 修复需要重启 DSH 进程**后 `/explore-tree/snapshot` 才能恢复。
- 旧图（v0.5 之前）的假 goal / 污染标题不会自动清理；新事件已按来源过滤。

## 0.6.0 — 2026-10-31

### 改进（P1 取舍，对应 docs/extractor-optimization.md §4–§6）

- **多特征分类**：`classifyClaim` 用 question/failure/hypothesis/evidence/decision/conclusion
  六组特征 + 具体性/命题性加权矩阵取代「首个正则命中」；top1 分数或 top1-top2 差值不足时折叠为 note，
  标题改成「触发该 kind 的那一句」。
- **句级切分**：idea 单元再按句末切分（`#claimSegments`，一句一 claim，短句并回上句，一段最多 4 条），
  避免 400 字段落里「前面旁白、后面结论」把分类和标题带偏；英文按「句号+空白」切，不切开 `v0.4.0`。
- **过程旁白过滤**：Let me / 我先 / 接下来 等过程句不建节点，计入 step 摘要的「过程观察 ×N」。
- **候选池取舍**：`src/core/select.js` 新增轮内近似去重（Jaccard）、MMR 去冗余、
  分层配额（`thoughtQuotas`）与结论预留槽；单轮想法上限从 24 降到 10，一条 reasoning 最多 8 个候选。
- **note 折叠**：默认 `noteNodeMode:'fold'`，note 不再单独占节点；`node` 可回退旧行为。
- **旧行为回退**：`extract.selectionStrategy='chronological'` 保留按事件顺序 + `minThoughtScore` 的模式。

### 新增配置

`extract.selectionStrategy`、`thoughtQuotas`、`dedupeSimThreshold`、`mmrLambda`、
`reserveConclusionSlots`、`claimMinConfidence`、`claimMargin`、`noteNodeMode`。

### 测试与验证

- 测试增至 86 项 / 9 suite（新增 `select.test.js`；extract 增加 ranked 配额/层级与 chronological 回退）。
- 真机回放（同一 1200 事件窗口，ranked vs 旧 24/12/node 行为）：
  主会话想法 49→16、本会话 52→23；note 节点 20/15→0；每轮想法收敛到 ≤10。

### 升级说明

- 宿主侧新代码需要重启 DSH 进程后才生效。
- 旧图不迁移：新规则只影响后续事件；需要重训历史的会话可删 `graph.json` 后依赖回放重建。

## 0.5.0 — 2026-10-31

### 修复（P0 正确性，对应 docs/extractor-optimization.md）

- **假 goal**：现在只有 `source.kind === 'user'`（或旧事件缺省 source）才算真人消息；
  时间采样、审批策略、工具通知等注入消息只更新运行时上下文，不建 goal、不参与轮次标题。
- **轮次标题污染**：`turn/start` 不再借用上一轮用户文本；step 标题先占位，真实用户消息到达后
  回填「第 N 轮：意图」（用户消息先到时暂存 pending 意图，建 step 时再落）。
- **重复 step**：中途接入补建的 midway step 被后续 `turn/start` 复用并升级为正常轮次指纹；
  新增 `extract.mergeDuplicateSteps` 迁移，旧图同会话同轮的重复 step 首次读取时合并。
- **artifact 误判**：产物只认 `deliverables/presented` 事件，以及写类工具
  （write / edit / str_replace_editor）参数里真实存在、扩展名白名单内的文件；
  读文件、列表、回显文本里的路径不再算产物。
- **事件透传**：translate 现在带 `sourceKind/sourceForm`、`turn/step/seq`，并记录
  callId→工具名/参数，tool/result 不再依赖宿主缺失的 `name` 字段。

### 新增

- `deliverable.presented` 内部事件，落 `artifact`（`tags: ['deliverable']`）。
- 配置 `extract.mergeDuplicateSteps`（默认 `true`）。
- 测试增至 75 项 / 9 suite（来源过滤、轮次锚点回填、midway 复用、重复 step 迁移、交付物）。

### 升级说明

- 宿主侧新代码需要重启 DSH 进程后才生效；live GUI 不重启时仍按 0.4.0 行为运行。
- client bundle 无改动，无需重新构建。

## 0.4.0 — 2026-10-31

### 修复

- **reasoning 块没有被提取成节点**（用户反馈：temp2 的轮次其实有 reasoning，树却只有 3 个节点）。
  根因有三层：
  1. 旧逻辑只读 reasoning 的前 4,800 字符，正好停在任务复述与公式碎片上；
  2. `splitThoughts` 把公式与续行拆成孤立的 `is invertible…` 之类碎片，`scoreThought`
     又只认中文线索，英文数学推理得分全为 0 或负，被 `minThoughtScore=2` 全量过滤；
  3. `normalizeConfig/extractConfigOf` 漏了 `minThoughtScore`/`maxThoughtSourceChars`，
     宿主配置改不动提取器阈值。
- 现在：
  - `thoughtSource`：超长 reasoning 取「头 + 尾」（默认 60,000 字符），末尾结论不再丢失；
  - `splitThoughts` 重写：bullet 独立、段落合并、续行/公式碎片并回上一段、显示公式整块保留；
  - `scoreThought` 重写：中英文规则对称，数学/分支/机制/连接词加分，基础分 1，只过滤过程旁白；
  - `#connectStep` 增加「同 session+turn 最近 step」回退；`turn/start` 重复投递用 `#addOrHit`
    防重复 step；
  - 配置键贯通 `minThoughtScore/maxThoughtSourceChars`，默认 `maxThoughtNodesPerTurn=24`、
    `maxThoughtUnitsPerBlock=12`、`maxThoughtChars=400`。

### 新增

- **旧会话补建**：进入一个本工作区还没有图的会话时，`session/created` →
  `backfillSession` 回放 `session.snapshotEvents()`（最近 1,200 条），从 reasoning 重建整棵树；
  已有 step 的会话跳过；宿主未发 `session/created` 时首个事件也会触发同一回放。
  配置 `extract.backfillHistory`（默认 `true`）。
- 用真实 temp2 会话回放验证：goal → step → 12 个想法节点（evidence/question/hypothesis/
  decision/note，假设下挂证据形成多层）→ conclusion。
- 测试增至 64 项 / 7 suite（英文/数学推理评分、公式续行合并、thoughtSource、重复轮次、
  历史回放补建幂等）。

## 0.3.2 — 2026-10-31

### 修复

- **单轮文本会话没有树**（用户反馈）：根因是宿主真实事件顺序为 `turn/start` 先于 `user/message`，
  旧提取器先建 step 成根、后建 goal，两个根并列；且没有 reasoning/工具事件时只产出一个
  `conclusion`。现在：
  - `#adoptRootSteps`：goal 落库后把同会话的孤立 root step 归到目标下（新会话立即修复）；
  - 旧图迁移 `adopt-orphan-steps`：首次读取时把错挂成根的 step 归位；
  - **长回答兜底拆段**：无推理链时按 Markdown 标题/加粗小标题拆成推导节点，标题并列挂 step、
    加粗小标题作为当前阶段的子论点；结论标题落 `conclusion`；旧图用 `expand-conclusion-sections`
    迁移展开已有长结论；
  - 新增配置 `captureAnswerSections/minAnswerChars/minSectionChars/maxAnswerSections/
    repairOrphanSteps/expandLegacyAnswers`。
- 测试增至 58 项 / 6 suite（事件顺序归位、长回答拆段、旧图迁移）。

## 0.3.1 — 2026-10-31

### 变更

- **简化可视化入口**（用户反馈）：删除顶栏常驻「研究轨迹」按钮与全帧弹层，只保留会话上栏
  `conversation.view` 页签（`order=45`，排在记忆与预览之间）。
- **精简面板顶行**：去掉工作区下拉与工作目录路径输入；页签自动跟随当前会话工作区
  （`session.cwd`），顶部只留标题、工作区名、节点统计、更新时间、刷新、隐藏动作、自动刷新。
- **修复首帧空白**：数据到达前显示「正在读取研究图…」，画布对空快照防御，不再整块空白。
- 测试与文档同步（52 项 / 6 suites）；新增 `docs/tree-review.md` 记录当前树结构审计。

## 0.3.0 — 2026-10-31

### 新增

- **上栏全局入口 + 弹层**：`conversation.header.leading` 常驻「研究轨迹」按钮（无会话、重启后也能点），
  `shell.overlay` 全帧弹层（Escape/遮罩/× 关闭）。解决「必须先开对话才能看到研究轨迹」。
- **可以打开任意已有图**：顶部新增工作目录路径输入；宿主维护全局索引
  `$DSH_HOME/explore-tree/workspaces.json`，打开过的图重启后仍在下拉里。
- **只取关键想法**：新增 `scoreThought` 信息量评分与 `minThoughtScore: 2` 默认门槛，
  「Let me run npm test / Remaining tasks…」这类过程旁白不再建节点；决定/证据/失败/结论/引用加分。
- **多层想法树**：假设/问题/决策作为「思路节点」挂 step，后续证据/观察/结论优先挂到思路上。
- **读树返回缩略树**：`explore_tree` 新增 `subtree` 与 `depth`（tree/subtree 默认 3 层、受节点数上限约束），
  工具描述明确「返回缩略视图而不是整棵树」。
- **卡片树自动折叠**：子节点超过 8 个默认折叠，先给关键节点总览；用户展开后按会话记住。
- 单测增至 52 项 / 6 suite；新增评分、层级、无会话全局索引用例。

### 变更

- 想法预算默认收紧：`maxThoughtNodesPerTurn: 10`、`maxThoughtUnitsPerBlock: 5`。
- 面板弹层模式下画布/详情各自滚动，页签模式仍交给宿主滚动。

### 已知限制

- 后台 LLM 辅助提取（`config.llm.enabled`）为预留开关，未实现。
- 多宿主进程同写一个工作区按最后写入者赢，不做分布式锁。
- 宿主侧代码（提取规则/索引）需重启 DSH 后生效；client bundle 由 HMR 即时生效。

## 0.2.0 — 2026-10-31

### 变更

- **可视化位置改为会话上栏页签**：从 `sidebar.panellist` + `main`（左栏）改为
  `conversation.view`（对话/轨迹/上下文 那一行，order=45）。页签默认绑定当前会话工作区，
  并按会话记住选择。
- **修复「看不到图」**：首帧快照未到时不再渲染画布，改为「正在读取研究图…」加载态；
  画布对空数据防御，避免瞬时无数据导致整块面板崩溃空白。
- **布局契约对齐宿主**：根节点不再自建纵向滚动层（交由宿主 scrollBody），画布只横向滚动。
- **建树以推理链为主**：`extract.js` 新增 `splitThoughts` / `classifyThought` / `thoughtTitle`，
  把 reasoning 切成有信息量的想法并按句式线索分成 question / hypothesis / evidence /
  decision / dead_end / conclusion / note 节点，挂在 step 下；对错都留痕，节点不做好坏判定。
  工具调用降级为动作/产物旁证。
- **推理节点预算与去重**：`maxThoughtNodesPerTurn`、`maxThoughtUnitsPerBlock`、
  `minThoughtChars` / `maxThoughtChars`；同指纹想法只累计 `hits`。
- **配置新增**：`extract.captureReasoningNodes` 与 6 个想法切分键（README/设计文档已同步）。
- **减少数据量**：工具调用默认按轮汇总为一个 `action` 节点（`toolCallMode: aggregate|nodes|off`），
  失败/产物直接挂 step；旧图首次读取时自动压缩历史逐调用动作节点（`compactLegacyActions`）。
- **卡片树可视化**：自上而下的卡片 + 虚线连接（父卡居中于子卡行），支持折叠子树与
  「隐藏动作」开关；不再用横向缩进列表。
- 单测增至 48 项；`client.test.js` 改为断言 conversation.view 注册与首帧加载态。

### 已知限制

- 后台 LLM 辅助提取（`config.llm.enabled`）为预留开关，未实现。
- 多宿主进程同写一个工作区按最后写入者赢，不做分布式锁。
- 面板只读，无缩放/拖拽/折叠。
- 宿主侧代码（提取规则）需重启 DSH 后生效；client bundle 由 HMR 即时生效。
## 0.1.0 — 2026-10-31

首个可用版本。

### 新增

- **树模型**：`Node`（11 种 kind、4 种 status、refs/tags/confidence/fingerprint/hits/order）、
  旁支 `Edge`（8 种关系）、会话游标；单父禁环、`validateGraph` 校验。
- **持久化**：每工作区 `.explore-tree/`：原子快照 `graph.json` + 追加式 `journal.jsonl`
  + 归档 `archive.jsonl`；journal 重放恢复、损坏隔离、写入串行、250ms debounce flush。
- **自动提取**：旁路订阅 `session/event`，确定性规则生成 goal/step/action/dead_end/artifact/
  conclusion；指纹去重（hits）、每轮预算、忽略插件自身工具、中途接入容器 step。
- **工具**：`explore_tree`（overview/frontier/stats/find/node/path/tree）与
  `explore_tree_record`（add/update/move/link/close/reopen/merge）。
- **探索建议**：`frontier` 混合建议（seed/stop/verify/resolve/branch/deepen/consolidate/revive）
  + `avoid` 死路 + 过度自信标记，保证含验证/收敛类。
- **前缀稳定**：静态系统提示段（order 4900）、固定工具面、动态状态只走工具返回值；
  `test/unit/prefix.test.js` 回归。
- **Web 可视化**：手写 `__ModuleLoader__` bundle，侧栏「研究轨迹」图标 + 主面板
  （SVG 树、节点详情、frontier/avoid、3s 轮询、工作区下拉）。
- **HTTP 端点**（仅本机 GET）：`/explore-tree/health|workspaces|snapshot`。
- **工程化**：`scripts/install|status|smoke|uninstall`（scratch profile e2e、备份、回滚、
  `--help`、`--port 0`、`--base` 线上只读体检、`--restore-lockfile`）、
  42 项单测、README、设计文档、标题/摘要/建议的截断策略。

### 已知限制

- 后台 LLM 辅助提取（`config.llm.enabled`）为预留开关，未实现。
- 多宿主进程同写一个工作区按最后写入者赢，不做分布式锁。
- 面板只读，无缩放/拖拽/折叠。

