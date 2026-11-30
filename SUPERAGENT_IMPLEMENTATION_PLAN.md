# 当前计划：结果通知 stale 修复（2026-11-30）

完整实施计划见 [结果通知 stale 修复实施计划](COORDINATION_RESULT_STALE_PLAN.md)。**N0–N6 及 N7 暴露的同一执行清理边界均已实现、测试、发布；2026-11-30 13:35:14（北京时间）本机升级并恢复健康。** 当前部署组合为 SDK `0.18.0-alpha.1`、longrun `0.2.0-alpha.8`、skill `0.11.1`，保留 schema 18。终态结果已提交但原执行仍在收尾时，结果通知使用经身份核实的业务状态；公开进程观察与权限、材料、动作和实际扩读校验保留。Collector 核心与组件保持解耦，采集仍每 30 分钟一次。

验收由用户本人私聊发送链接，lark-cli 只读核验。12:18 发送的两条样本已在 alpha.0 自然批次完成：网页新入库并收到本轮 Flomo 成功回执；视频复用已有 Whisper 转写和文章，Flomo 按重复收藏规则跳过。两条入队回执和两批通知均实际回读，四条结果各一次历史 stale 保留。该证据不能替代 alpha.1 的新输入验收，也不证明本次执行了新 ASR 或视频新推送；详细记录见 [VALIDATION.md](VALIDATION.md)。

14:09 再次收到一条新网页链接，但 SDK 在显式接单路由阶段因 `defer` 携带非空 triggerId 拒绝输出；一次协调中三次模型调用均正常完成，包含两次格式纠错。未创建工单或进入 Collector 队列，固定失败通知已实际回读。这是另一个通用路由提示／字段合同问题，结果通知 stale 的实测尚未触达；已询问是否扩展修复和恢复原消息一次，当前未重试或变更生产。

以下为此前阶段的历史实施状态；“待 OAuth／尚未发链接”等描述是该阶段记录时点，不是当前阻塞。

---

# 阶段预算替换：历史实施状态（2026-11-30）

**本轮代码、测试和组件发布已完成；本机于 2026-11-30 01:46:21（北京时间）升级并恢复健康，新链接真实验收尚未执行。** SDK [PR #35](https://github.com/imjszhang/js-superagent/pull/35)、longrun [PR #9](https://github.com/imjszhang/js-longrun/pull/9)、skill [PR #25](https://github.com/imjszhang/js-superagent-skill/pull/25) 均已合并；正式组合为 SDK `0.17.0-alpha.0`、longrun `0.2.0-alpha.7`、skill `0.10.0`。发布来源、签名／归档、状态迁移和安装后验证见 [VALIDATION.md](VALIDATION.md)。用户已授权使用 lark-cli 发新链接，但发送预检缺少 `im:message.send_as_user`，正在等待用户完成飞书 OAuth；不能以部署健康代替实际入队、Flomo 或飞书送达。

## 本轮已实现的机制与边界

本轮参考原型按阶段管理生命周期的思路，直接删除 `limits.maxDurationMs` 及“管理器创建即开始的工具调用窗口”，**不保留 legacy／新旧双执行模式，也不把 60 秒简单扩大成另一个总窗口**。此前视频没有进入 Collector 队列，是因为组件在调用入队命令之前拒绝了启动；本轮修复该执行边界，不修改 Collector 队列的业务语义。

| 阶段 | 已实现规则 |
| --- | --- |
| Worker 执行 | 普通 Worker 取得机器执行资格后确定本轮统一预算；首次业务排队、机器排队不消耗该预算。受管工具绑定当前 run 和尝试身份，本轮完成、取消或过期后不能再发起工具；旧尝试不能借下一次预算恢复。已开始的安全启动重试不延长截止时间。 |
| 命令与子任务 | 命令从进入启动阶段计算 profile timeout，包含进程启动和归属登记；活跃本轮仍受父执行期限和取消约束。Collector 入队命令继续保留 30 秒执行上限。子 Agent 的准备、准入、多轮续接和子孙任务沿用固定自身截止，不因重试或续接获得新期限。 |
| 后台收尾 | `turn` 生命周期随本轮清理；允许跨轮的 `assignment` 普通任务只有正常结束并有效交接才进入后台收尾，受自身期限与 `backgroundTimeoutMs` 双重约束。重复检查不刷新期限；新轮真正取得执行资格后才退出旧收尾阶段。超时、取消、撤权不能通过交接延长运行。 |
| 人工预览与进程清理 | `maxPreviewTtlMs` 独立管理已验证的预览租约，仍需可信 profile、进程身份和端口归属；普通命令不能自动变为预览。及时完成的原生结果可以等待清理，但清理完成前不提前释放归属或伪造成功；诊断持久化失败也不能阻断取消与清理。 |

新配置与新执行采用 **schema 17**，旧写者不得操作新状态；旧 `maxDurationMs` 配置必须停服后通过公开配置接口、准确 `expectedRevision` 明确替换，不以隐式默认值继续执行。历史工单、命令回执和原有期限保留，不重写历史成功状态，也不自动重放失败请求。

DSH 工具桥绑定升为 **bridgeVersion 2**，每轮带宿主生成的 `runToken`。旧桥会话不能自动换绑继续执行，需要走已有的显式会话更换流程；历史保留、请求不重放。活跃 DSH 后台交接仅接受 v2 lease，历史 v1 仅用于只读核验，不据此重建旧 owner。这些边界不要求把当前 Codex 会话误作 DSH 会话迁移。

## 组件与 Collector 的职责保持分离

- **js-superagent**：统一执行预算、工具许可、子任务、后台阶段、进程归属、错误分类、schema 和 DSH 会话边界；通用实现不加入 URL 收藏、视频、`knowledge-intake` 或 Flomo 特判。
- **js-superagent-skill / js-longrun**：负责标准组件绑定、配置替换指引、兼容验证与既有调度／报告核对；不接管 Collector 业务队列，不建立新的业务调度循环。
- **Collector**：仅在接入适配层采用新公开配置；核心继续独立负责链接入队、有限批次、视频接入、入库与 Flomo，不导入组件内部实现或读写其私有状态库。

采集配置继续保持 **`schedule.intervalMinutes=30`、native tick `intervalSeconds=1800`、报告核对每 30 秒**。报告核对不能开启采集批次；SDK 后台收尾时间与这些业务周期是不同配置。下一批采集及跨批次视频准备不计入接单 Worker 的执行时间。本轮不修改视频归档项目的采集合同，也不宣称此前通用结果通知的 `stale` 问题已随预算修复解决。

## 验证与后续交付状态

代码验证已覆盖管理器等待和已准入 AI 执行超过 60 秒后的首次工具调用、命令超时、父任务取消、子任务固定期限、跨轮后台收尾、旧尝试拒绝、诊断失败清理、DSH 桥与 lease、schema 和观察接口。最低支持版本 Node 22.13 的 325 项目标测试通过；managed jobs 专项 57 项通过，其中新增 15 项。组件 CI 已通过。上述均为代码与隔离验证证据，**不是 Flomo 或飞书真实送达证据**。

发布、停服备份、准确包替换、公开配置迁移和服务恢复均已完成，schema 17、原明确路由与 `30 / 1800 / 30` 节奏已核对。安装后 Collector 172/172 和实际固定入队命令 1/1 通过，均使用隔离状态。剩余验收是在用户完成飞书发送权限授权后，通过 lark-cli 发送新网页和新视频消息，逐项核对真实入队回执、自然批次、转写／入库、Flomo 回执及飞书批次通知。历史失败链接不自动重试，SDK 建工单不等同于 Collector 已入队，业务结果保存不等同于通知已送达。

**以下原计划和历史记录原样保留。** 其中旧版本、原 60 秒窗口、历史验收失败与发布状态仅描述各自记录时点；本节替代预算机制的当前实施安排，不改写历史事实。

---

# Superagent 明确请求路由、stale 与执行生命周期实施计划

2026-11-29 重新制定并获用户授权实施。**状态：B0–B6、C0 和 C5 已完成，组件已发布，2026-11-29 22:14:19（北京时间）本机完成标准升级并启用 explicit 路由；C6 已执行真实新输入验收但未全部通过：明确接单通过，网页自然批次/入库/Flomo 成功；视频被原 60 秒作业窗口阻断，网页入队结果通知仍遇到通用 stale。网页批次通知已从平台读回，C6 仍因上述两项失败保持未全部通过。** 本轮工作包含原型式明确请求路由、接单 `stale` 修复，以及原第二批 P2 进程监护、P3 执行预算。本文“历史计划与交付记录”以下保留过去的发布和验收事实；其中“R 独立排期、P2/P3 不进入本轮”等说法仅描述过去批次，由本节替代当前安排。

实施基线：SDK 远端 `main=f146fb3c0dea0abc92f131c27e816bf4a0c52e3e`，相对审计源码仅 README/发布文档变化；skill `main=b866d4aa43f4fab1b5e0024009398c6fffcc6646`。实施前安装清单为 SDK alpha.23、longrun alpha.5，绑定 Node 24.22.1；当前已采用 SDK 0.16.0-alpha.0、longrun 0.2.0-alpha.6、skill 0.9.0，Node 沿用原版。明确路由、P2、P3 各自在独立分支实现，最后进入单独整合分支；候选阶段未修改在线安装，正式发布核验后才按 C5 停机升级。

## 1. 目标、基线与职责

目标：连续收到独立请求时，不因另一工单的普通运行变化无谓重评；符合明确请求合同的输入，在一次语义路由后由宿主核验、建单，省去重复候选评估。真实权限、目标或材料变化仍拒绝旧决定或有限重评。减少固定清理等待，保证执行预算覆盖应计入的等待与准备。

| 核对对象 | 本轮基线与证据边界 |
| --- | --- |
| 原型 | `deepseek-ai/dsh-superagent-prototype@8c32a9dc5d72c033816c6a8110b37f40cf94fba4`；本轮直接阅读源码 |
| SDK | `0.15.0-alpha.23`；审计工作树 `79301d154f65609d901546469b7920b2a275d019`，对应已验证 alpha.23 代码候选；正式发布来源为 `7385b640f7c6bb9d862b5d97b12d3a93b1678a87`。实施从届时最新正式兼容基线建隔离分支，先比较后续差异 |
| Collector | `faf2a558510493f804bd010ff2fe38d6433c950e`；此前采用 skill `0.8.7`、longrun `0.2.0-alpha.5`。这是源码/部署记录基线，不是本轮新的在线健康检查 |
| 历史故障 | 两次连续输入中视频在接单阶段因 `stale` 失败，后经授权恢复才入队；相邻上下文存在变化，但未保存每次提交时的完整差异，不能断言每次都是某一个字段触发 |

组件与 Collector 的解耦是硬边界：SDK 负责消息身份、路由、领域决策、工单、执行与通知；skill 负责标准安装、绑定、配置及维护；longrun 维持公共调度/报告核对。Collector 核心继续负责自己的队列、有限批次、视频接入、入库、摘要与 Flomo。SDK 不加入 URL 收藏、`knowledge-intake`、视频或 Flomo 特判，Collector 核心不导入 SDK/longrun 或读写它们的私有数据库。仅在公开合同确需兼容时修改 Collector `adapters/`。

业务配置保持 `schedule.intervalMinutes=30`、native tick `intervalSeconds=1800`；独立报告核对仍每 30 秒。保留原 nextDueAt 推进、错过周期处理、pause/disabled、在途锁及冻结批次成员。30 秒核对只处理报告，不能开采集批次；模型 deadline 不覆盖等待下一批或跨批次视频准备的业务时间。

## 2. 原型做法与采用范围

| 原型事实 | 当前 SDK 差异 | 本轮决策 |
| --- | --- | --- |
| [dispatch](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/prompts/dispatch.md) 将 explicit 请求交给 route，inferred 接受仍走评估；不按主题相似关联旧单 | operator 先 `handleEvent`，其 `request` 再生成候选调用 `assess` | 明确请求增加版本化结构化路由；推断式请求保留评估；不凭“来自操作者”把问题、配置或跟进都视为新任务 |
| [route tool](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/tools/main.ts#L86) 调用 Engine，候选分别执行，单项拒绝不妨碍其他项 | 当前单协调事件的动作整体事务提交 | 首版按独立事件分别处理，保留单事件动作原子性；不新增跨事件 20 项部分成功 API，不将同一事件的回复与动作拆开提交 |
| [Evals](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/evals.ts#L131) 校验原 Trigger、已有决定、Eval、policy、explicit strength 与目标 | 当前协调层还要求所有工单/近期事件整包 context hash 不变 | 新路由采用原请求及动作所需前置条件；不得直接删除旧通用协调路径的全量 guard |
| [Passes](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/passes.ts) 在持久化后唤醒、合并调度 | alpha.20 已实现对应调度修复 | 复用已有 afterCommit/调度，不重写 P1，不新增 Collector 消息消费循环 |

原型没有可直接替换当前三种外部 CLI 的 guardian。P2/P3 是当前组件公共基础设施修复，不能标记为直接移植原型。原型的明确请求也可因权限、期限或目标失效而被拒绝，不承诺“绝不 stale”或“瞬时入队”。

## 3. R0：先冻结公共路由合同与兼容策略

先在 SDK 提交合同、类型、状态迁移说明及失败用例，再实施行为。公共配置采用 `routingMode: legacy | explicit`（默认 legacy），由带 revision 的既有配置接口管理；公开 HarnessAssessor 增加可选只读方法 `routeExplicit(input)` 和 `explicitRoutingVersion: 1` 能力，输入区分 operator intent 与 source candidate。名称在合同提交中统一冻结，不能散落到 driver 私有配置或 Collector 环境变量。同步修改 `CoordinatorRegistry` 版本 hash、configure/CLI/online setting、类型、schema、序列化及 registry 能力检查；切到 explicit 时缺能力或方法即拒绝配置。旧自定义 assessor 继续 legacy，旧 `handleEvent/request` 兼容，不自动替换 Harness。

公共模型输出增加独立的路由合同：`accept / attach / ignore / stop`，只引用本次宿主发出的 intent/candidate 引用及允许的目标。字段包含短标题/路由理由和必要目标引用；模型不能指定 actor、权限强度、执行配置、原文替代品、材料授权或任意 Trigger。明确问题、人工答案、恢复、管理、报告通知沿现有专用动作处理，不误建新单；推断式新工作回到正常 candidate assessment。

首版每个 operator event 最多一个主要路由决定，新接单回执由宿主根据成功提交结果生成，不允许窄路由直接携带任意 reply。新合同另有无领域/外发副作用的 `defer`：问题、答案、恢复、管理或无法确定的意图可切换到完整旧协调；source candidate 的 defer 切到现有 assess。每个协调周期最多切换一次，阶段及其版本持久化，沿同一 event/generation/有效截止继续；旧阶段迟到回调失效，不能来回切换。完整路径重建对应上下文并使用独立 session、原严格校验；不会将窄投影结果直接套入旧动作。模型错误、超时或宿主拒绝不自动触发 fallback。旧路径仍保留单事件动作整体事务，失败不得生成成功回执。

原型的一次 route 工具调用不等于本地保证只有一个模型 RPC：有界读取/格式纠错仍可多轮；验收证明的是符合条件时没有第二次候选语义评估。

新模式、提示、投影、事件运行输入和持久决定记录都带版本。首次认领时固定合同；旧在途/失败事件保留原合同与恢复规则，已完成事件不重跑。新记录至少能追溯 event/generation、原来源、代理 Trigger、决定、目标、依赖版本、结果与回执。R0 必须确定旧包对新记录的拒绝或兼容行为：若不能证明安全读取，则提升状态最低读取版本/采用既有 schema 迁移机制；不能仅凭 schema 数字未变允许降级。

## 4. R1：原请求身份与原子路由提交

当前飞书操作者私聊在 `src/index.mjs:#receiveOperatorMessage` 保存原 Trigger，但以 operator-conversation 处理，不直接进入领域候选。现有 `request` 动作建立 local/operator 代理，`assessment-origin` 再关联真实操作者。`basePolicy` 与 `isOperatorTicket` 依赖这一表示，关系到授权、人工问题和飞书通知。

首版沿用这个宿主代理表示，不迁移历史工单身份，不把原飞书 Trigger 生硬塞进只准入 local/operator 的领域路径，也不调用 `submit()` 伪造一条脱离原来源的新请求。

实现一个公共宿主内部 helper，完成“已认证 operator event → 可追溯领域请求”转换：

1. 接收阶段只保存既有原消息/CoordinationEvent；不提前 `receiveDomain`、不排一个会与路由竞争的 assessment。宿主根据项目和 event 身份生成稳定代理 ID，供本次路由引用。
2. 在同一个提交事务中重载原 event、原 Trigger、当前 App/operator/chat/来源绑定、原文、event version/generation/owner、暂停与配置版本、有效截止时间和材料证明。代理本身不形成独立授权，所有判断回溯原输入。
3. `accept` 成功提交时才创建或一致复用代理 Trigger，先写 origin 映射，随后 `receiveDomain → Engine.decide → #recordAccepted`，同时持久审计、结果和 Outbox。原文保留，标题不扩张 scope。事务结束时 pending 已被领域决定消费，afterCommit 唤醒不会再启动第二次 assessment。
4. `attach` 复用领域关联及目标验证，消耗原请求并保存出处；需要代理输入时在同一事务内建立，不能遗留可二次接单的候选。`stop` 复用授权取消、目标 domain/assignment 检查，不把一般讨论当停止。`ignore` 保存明确决定，不建立执行工单。
5. 始终走原有工单 metadata、材料绑定、执行准备/冻结、工作区、jobs profile、通知与人工输入路径。`#recordAccepted` 只是其中一环，不得用 new metadata 代替完整生命周期，也不得重冻旧工单。
6. 提交前检查已有 origin/legacy request receipt、领域决定及 disposition；如已有关联，按现状态复用或返回明确拒绝，不能新建第二个代理。相同消息、重启、旧 generation、提交后回执未发送再恢复，均不得重复建单或发送成功回执。

已有 native/source candidate 继续引用原 Trigger/Eval，不伪装成 operator。在 `#assess` 取得当前候选并按原语义处理 candidateDelivered 后，explicit 模式且候选 strength 为 explicit 时进入 `routeExplicit`；inferred 直接走现 assess，显式 defer 才在剩余预算内切至 assess。复用领域应用及 `#recordAccepted`，但拆开 `candidate-links.verify` 中的来源/Eval/目标身份校验与全卡片指纹：新路由验证真实投影/读集，不能原封套用全工单宽指纹重新引入无关 stale；legacy 保留原检查。

原型同一 Eval 可合并多个 Trigger：首版不将它们擅自拆为“一消息一单”，复核候选成员及每个来源、材料授权。动作粒度沿现有 Engine：accept 决定整批 Eval；attach 消费指定 Trigger、按领域规则重排剩余；`decideTrigger(ignore/unavailable)` 只关闭指定输入；stop 绑定明确授权输入与目标。操作使 Eval 失效后须重读或拒绝旧结果，不能沿旧快照继续提交其他候选动作。多个独立 operator event 仍各自提交；一条消息内多个链接可由一张入队工单处理。

相关文件：`src/index.mjs` 的 operator 接收、协调、assessment-origin、`#assess`、`#recordAccepted`；`src/coordinator.mjs` 的 applyAssessment；`src/runtime/operator-channel.mjs`、`coordination.mjs`；`src/policy.mjs`；`src/core/evals.ts`、Engine 的既有接口。优先提取并复用宿主校验，不改写已正确的领域核心。

## 5. S：与新路由配套的 stale 合同

不能用“模型最后选了 accept”倒推出其未依赖其他工单，也不能让模型自行声明读集。新路径须从输入开始采用可核验的宿主投影：

- 默认给原消息、同来源有界会话、项目规则和必要的工单身份/关联信息；普通进程观测、恢复令牌和全 domain 的宽 `stateVersion` 不进入新建路由默认卡片。需要状态、恢复、答案、停止时显式读取当前详情。
- 投影、提示、排序、截断和遗漏计数一起设计及版本化；不能只从 hash 移除仍提供给模型的字段。依赖包括查询匹配集合、成员新增/删除、“此前不存在”和分页版本，复用 `coordination-context.mjs` 的读集验证。
- 新模式使用独立、按事件/尝试隔离的决策 session；同尝试内读取/纠错可延续。不得恢复旧全量上下文 session；历史对话只经宿主受控投影提供。新来源/材料路由与新合同不能共享不明历史。
- 将全局材料配置/身份 revision 与本次实际暴露的 provenance/contentVersions 分开验证。现有 `#materialSessionScope` 聚合其他材料工单观测，不能直接沿用到新路径导致无关冲突，也不能放弃当前材料撤权、内容变化和目的地检查。
- `accept` 验证原请求、当前资格、所属候选及其成员、幂等决定和实际读取依赖；`attach/stop/answer/retry` 另验证目标 domain/assignment/mandate/attention/recovery token。事务内先验证全部动作再整体应用，不能半套提交。
- 旧通用 report/result/reply/manage 等路径仍沿现有严格 guard；本轮不把这些事件一并降为宽松路由。若改默认通用投影，须有独立合同和回归，不能顺手删除全量检查。

新增结构化冲突诊断：event/attempt、阶段、冲突类别、资源 ID、前后版本、是否可重评；区分 event generation、authority、policy、target、read-set、material、deadline。记录 ID/摘要，不复制私有材料正文或凭据。真实 stale 沿原有限次数和有效截止重评，不重置期限或循环重试；撤权/归属失效明确终止。失败保留原输入和可查结果，“已保存消息”不能写成“已入队”。

验收目标明确限定：A 发生新路由投影之外的进度变化时，B 的独立新请求可建单；B 实际读取且依赖 A 的状态时，A 变化仍必须正确重评。不能将全部自然语言输入都承诺为无冲突。

## 6. P2：进程监护与清理

按以下顺序实施，先正确性再性能：

1. 根进程在登记阶段固定 PID＋birth，必须在 ack-child/交付 prompt 前完成，无法验证时不交付工作；父侧 fallback 使用同份初始身份，不在崩溃后重新捕获，已观察后代同样记录身份。完整有效快照才更新跟踪状态。失败、超时、截断和无效解析为 unknown，不能当成空树；根/进程组确认消失后封存，不重新认领复用号码。
2. 新鲜扫描后向已核验受管对象 TERM；grace 内核验清空就返回，仍存活到期才 KILL 并继续确认。stop 幂等共用 promise，宽限期用单调时钟；unknown 保留 owner 并重试，不按陈旧集合盲目信号或报告完成。
3. `ps` 改为异步、单个监护器最多一次扫描在途。普通请求合并；清理停止普通轮询、等待在途扫描，再获取清理边界后的新快照。保留约 100ms 观察目标，不用大幅降频掩盖开销。
4. 返回执行结果必须同时满足进程树清空和 child close。不能先等 close 才清理，因为后代可能占住输出管道。Codex guardian 崩溃时 fallback promise 纳入完成链；DSH/Cursor 已有 fallback await，保留并加强身份交接。
5. 说明并测试 guardian 向宿主转交已观察身份的范围，覆盖后代脱离父进程、guardian 异常退出。DSH preview 增加崩溃夹具后补相同契约；有意 held/handoff/preview 仍按租约、close/collect/dispose 清理，等待人工审核不永久占执行槽。

修改覆盖：`src/drivers/posix-process-tree.mjs`、`app-server-supervisor.mjs`、`codex-supervisor.mjs`、`supervised-process.mjs`、`codex-app-server.mjs`、`dsh-native-preview.mjs` 及 `src/verification.mjs`。后者与旧 Codex guardian 仍被使用，不可漏改。异步化不等于消除重复扫描的所有 CPU 开销；ps＋kill 也不承诺找回从未观察到且主动隐藏的 daemon。

## 7. P3：统一有效执行预算

新增内部预算 helper 和可选运行输入 `deadlineAt`，保留 `timeoutMs/signal` 兼容。有效上限取现有截止与本轮局部上限较早者；在同一已生效尝试内，slot、read、格式纠错、stale、transient retry 不自行续期。预算用一致可注入时钟；执行耗尽与传输超时采用不同错误类别。

| 入口 | 应保留的时间语义 |
| --- | --- |
| operator 新路由/旧协调 | 首次 begin 的截止；认领后的等待计入，自动重评不续期，显式手动 retry 才建立新协调周期 |
| source candidate/Eval | 沿用首次 candidateDelivered 后生效的期限；尚未交付的占位截止不能直接当硬上限。暂停后按领域规则平移、到期有限 requeue 保留，旧尝试回调隔离 |
| 新 explicit 路由转入完整评估 | 已生效的 event 与 Eval 截止取较早上限，不因转阶段重新给满额；在原 origin/阶段元数据中持久保存预算来源及 cap，重启不可丢失。不改变 legacy request 原有独立评估周期；已正常接受的 Worker 仍使用自己的执行预算 |
| 普通 Worker | 维持取得执行资格后的执行预算，不突然把全部业务排队算入 timeout |
| 恢复 Worker/child | 使用已有 recovery/job deadline；嵌套、多轮与等待不续期。保留预算过期后的 completed-result 只读 inspection，以采纳已完成结果；它不得开启新执行 |
| continuation / DSH held resume | inspector 接受可选截止，无既有截止时保持自身计时；held resume 消耗 active-turn 上限，不能放宽后台 lease/preview TTL |

`machine-guard.takeSlot/model` 在入队、每次抢槽、获得槽、ready 前后检查，过期清除等待/归还空槽，模型调用数为零。新 `routeExplicit` 必须加入 `machine-guard.driver` 的受管方法集合，与 assess/handleEvent 使用相同 slot、取消和归属合同；不会开放 Worker 工具。一个调用超时不得取消其他调用共享的身份探测；不能简单 Promise.race 后释放仍在工作的 owner。

`turn-assessor`、bounded assessment/work-event 及新 routing turn 的读取、纠错、退避都继承同一上限，异步返回后再检查，迟到结果不提交。Codex timer 从 run 入口覆盖隔离预检，预检支持取消；RPC 取自身上限与总剩余较小值，保留现有 startup 配置。DSH/Cursor 已从版本探测前计时，补绝对上限、直接 SDK 与 held resume，不能机械增加 Codex 式启动 RPC 超时。移除实际执行中由 100/1000ms 参数下限引入的延期。

执行截止后仍等待工具/guardian 清理完成再释放归属和槽位。旧自定义 Harness 不支持新字段时仍使用 timeoutMs/signal；不能取消其任意 I/O 时拒绝迟到结果并保留实际归属。暂停、恢复和新 Eval 周期是领域状态转换，不以“所有 deadline 永不变化”破坏已有规则。

## 8. 提交顺序与发布门槛

| 阶段 | 交付 | 依赖及完成门槛 |
| --- | --- | --- |
| B0 | 更新基线、最小复现、合同/能力/schema/迁移及测试设计 | 固定原型和 SDK 来源；保持历史改动；先确定旧包遇到新状态的行为 |
| B1 | 原请求 helper、确定性映射、路由领域应用、材料/目标校验 | 幂等、权限及回滚测试先通过；不得新增第二次候选模型评估 |
| B2 | 新投影/读集/session、stale 诊断、三个内置 adapter schema/prompt 与旧 Harness 兼容 | 与 B1 组成完整路由 PR，未完成保护前不能启用；跨事件独立、单事件原子 |
| B3 | P2 身份与 unknown → 清理完成即返回 → 异步扫描 → fallback/preview | 独立 PR；进程退出证据及性能基准通过 |
| B4 | P3 helper/types → host/slot → assessor/routing → 三种 native driver/resume | 独立 PR；覆盖 B1/B2 新入口，依赖 P2 的正确清理完成条件 |
| B5 | SDK 完整检查、干净包、skill/longrun 通用合成消费者 | 路由、P2、P3 各自通过，整合后再全量；准确版本/peer；通用检查决定是否可发布 |
| C0（可并行） | Collector 隔离候选验收 | 准确绑定、native 合同 0 skip、核心独立运行；通过后才可采用 |
| B6 | SDK OIDC 发布、来源与包核验；skill 版本/用法更新 | 发布与部署分别记账；longrun 仅确有公共兼容改动才单独发版 |
| C5 | Collector 标准升级并通过公共 revision 配置启用路由 | C0 及准确正式包都已就绪；除明确启用路由和必要兼容迁移外，保留原配置/业务状态 |
| C6 | 新网页/视频连续输入、自然批次及真实送达验收 | 分别记录接单、入队、采集、Flomo、状态核对与飞书证据 |

B1/B2 共同完成明确请求与 stale 修复，不再将 R 排除在本轮外。P2/P3 可以在隔离分支准备，最终整合新路由入口后验收；不能用性能修复通过替代路由正确性。组件可在 B5 通过后发布，不依赖 Collector 私有环境或业务成功；Collector 特有失败阻止 C5，不自动阻止通用发布，若揭示公共合同缺陷则回到对应组件修复。本轮计划不包含进程池、自动换 Harness、新采集能力、FSEvents 专项或历史业务自动重放。

## 9. 必需测试与证据

组件测试使用合成项目、fake Harness/clock、隔离 SQLite、本地 Node 子进程，不依赖 Collector 代码、私有消息或生产账号。

| 验收组 | 必须证明 |
| --- | --- |
| 明确路由 | 明确新任务只经一次语义路由；问题/管理/人工答案不建单；inferred 仍评估；原文与来源不被标题重写；显式关联、人工停止与主题相似区分 |
| 连续输入 | A 运行观测持续变化时独立 B 正常提交；相同会话多请求分别推进；一个事件失败不阻塞另一个；原候选 batch 成员保持，不能丢消息或重复决定 |
| stale | 真实读集、查询新成员/缺失项、目标 assignment/attention、材料内容变化正确拒绝；投影外观测不触发新路由 stale；冲突可定位 |
| 权限 | App/operator/chat/来源变更、撤权、pause、材料撤回/目的地改变、PR 归属及 mandate 失效均不能提交旧决定；本地代理不扩大权限 |
| 原子与恢复 | 同消息重放、两个 owner、旧 generation、事务第二动作失败、崩溃在提交前/提交后/发送前；一份决定、一张预期工单、一份成功回执，无半套记录；legacy origin 可识别 |
| 跨实现 | Codex/DSH/Cursor 都走同一公共路由边界；旧自定义 assessor 继续 legacy，错误能力声明拒绝；defer 一次切换、独立上下文/会话、重启后 cap 保留、旧阶段无副作用；新投影不能复用旧 session；正常压缩事件兼容回归保留 |
| P2 | 自然退出、TERM 快速退出、抗 TERM/无继承管道后代、根先退出、PID 复用、scan unknown/慢扫描、重复 stop、guardian 崩溃；身份核验前不交付 prompt，崩溃不重新认领号码；driver promise 结束当下已清理，单次扫描在途且 IPC 可响应；held lease 不误杀 |
| P3 | 包括新 routeExplicit 的排队耗尽零模型启动、部分等待扣减、ready 共享探测、预检耗尽、读取/纠错/路由重评不续期、迟到结果拒绝；跨阶段/重启保留 cap，legacy 原语义、暂停 Eval/恢复结果 inspection/child/DSH resume 均保留 |
| 消费者隔离 | 不安装自动化体系仍能用 Collector CLI/MCP 入队及有限批次；候选包正确绑定且 native 合同 0 skip；SDK 通用测试不 import Collector |

针对现有测试扩展 `w2-coordination-runtime`、`w8-w11-coordination`、assessment/context/material/operator/Feishu/Harness 测试，新增明确路由与进程树单测；P2 扩展 Codex/DSH/Cursor、verification、preview、handoff；P3 扩展 machine/slots、identity refresh、recovery/jobs/continuation。按最终测试命名定位，不仅测试模型 JSON 形状。

SDK 执行完整 `npm run check`（含 core、类型、测试与 pack）；各组件按自身脚本执行检查。记录 Node 最低支持版本及部署版本。性能记录分接单、等槽、准备/启动、模型、清理；用确定性 fixture 证明无固定 grace 等待，用多次样本记录中位数/p95，不设苛刻毫秒门槛，不用总耗时推断模型限流原因。

## 10. Collector 采用、发布、回退与真实验收

候选消费者通过标准 skill binding 解析准确 SDK，验证 longrun peer 同样解析该包。`adapters/native-contract.test.mjs` 缺绑定会 skip，因此必须断言 0 skip，不能拿普通测试绿色代替候选兼容。通过固定受管命令向临时业务库实际入队，核对任务 ID/数量及选项，不仅检查模型回复。

保留 `adapters/configure-superagent.mjs` 的项目规则：裸链接是否收藏由项目知识决定；入队 Worker 写请求文件、使用固定 `knowledge-intake` profile、读取 durable receipt 成功后才报告入队。Collector 的请求幂等限定工作区，不能替 SDK 防止重复建单。批次报告提交继续 `managedJobs:false`、`operatorNotifications:true` 和固定 hostReference，不继承入队权限、不重新采集。Flomo 默认/显式关闭、视频跨批次等待、摘要门槛、发送 uncertain 处理不变。

组件源码、测试和通用文档分别提交所属仓库；Collector 仅提交适配必要改动、测试、采用计划及验证记录。SDK 按 `docs/releasing.md` 走 GitHub OIDC，核对 CI 源提交、registry integrity/provenance、干净安装及 Release；不从本机 npm publish。skill 更新准确组合及公共路由配置说明，不塞入 Collector 私有业务规则。

升级流程：盘点共享包使用者及实际服务/Node/可执行文件/env/wrapper；停止受影响服务和观察者，确认受管进程退出，一致备份并保存原运行意图；按既有标准流程卸载注册、安装准确正式包、重绑并按原参数重装。通过公开配置 revision 启用新路由；恢复前对比业务表、App/operator、游标、origin/receipt、旧工单冻结配置、nextDueAt、30/1800/30 参数。原 paused/disabled 不擅自启用，旧失败不因升级重试。

回退先判断新路由记录、schema/reader 版本、升级后输入与外发事实。尚无新写入且兼容已验证时才可恢复升级前一致状态；已有新输入、决定或消息后不能直接覆盖旧库/手改 action 或游标。保留事实并通过支持的兼容恢复或修复前进。即使 schema 未变，也不能假定旧包认识新 action。出现真实故障先定位所属层，不自动切换执行器或重放业务。

真实验收使用用户新发送的网页及有足够语音内容的视频链接，连续输入以覆盖本次问题；已有授权只按约定范围使用，不重放历史失败。追踪原消息 → 路由决定 → 工单 → managed job → Collector job 的唯一映射：

1. 接单阶段未执行采集/转写/Flomo；只有 Collector receipt 成功且有任务 ID 才称“已入队”。路由接受回执只称“已接单”。
2. 等待自然 1800 秒 tick；记录冻结成员、批次起止、nextDueAt 和新链接留待下批的行为，不手动 tick/collect/retry 冒充自然成功。
3. 视频可跨批次等待；分别核对字幕/转写正文、入库、摘要和 Flomo 实际 HTTP/业务回执。短转写导致摘要失败如实记录，不能改阈值凑成功。
4. 现有 watcher 的 30 秒核对独立推进报告状态；压制文件事件的隔离测试中仍能收敛且批次数不变。真实报告继续核验 hostReference/domain/assignment。
5. 每批通知核对唯一 Outbox 发送记录及同一 bot 平台读回；`ticket_completed` 不代替送达，平台读回不代表本人已读。未知发送不自动补发。

完成标准分四层记录：源码/测试通过、组件已发布、Collector 已采用、真实业务验收。任何一层失败不能写成另一层成功。制定计划时没有执行发布、升级、消息重试或采集；实施后的分阶段证据见 `VALIDATION.md`。历史 alpha.23 的测试数量与结果不作为本轮新实现的通过证据。

---

## 历史计划与交付记录（保留）

**此前 Superagent 调度修复与 Collector 接入实施计划**

**后续实施：报告工单状态可靠同步（2026-11-29，已发布并完成本机升级）**

本轮在既有 alpha.20 调度发布之后修复外部观察层。用户已确认实施，改动在隔离工作区进行；本文下方保留上一轮的历史计划与验收时间。当前在线采集保持 `intervalMinutes=30`、原生 tick `intervalSeconds=1800`，组件与 Collector 核心的职责分界不变。

| 阶段 | 所属仓库 | 交付与验收边界 | 状态 |
| --- | --- | --- | --- |
| S1 | js-superagent | 现存项目只读 observer、身份失效检查、必要纯投影与引用批查；不调用初始化、迁移、恢复或启动执行 | 已实现；SDK PR #27 已合并 |
| S2 | js-longrun | 默认 30 秒独立核对、通用 reconcile/partial 合同、只读 session 复用、事件源/心跳/核对/投影分层健康 | 已实现，213/213 候选测试通过 |
| C3 | Collector adapters | 活跃回执快速核对、多报告与单项失败隔离、轻量摘要、原绑定与幂等规则；采集核心不变 | 已实现，164/164 通过 |
| S3 | js-superagent-skill | 准确版本与公共能力组合、标准绑定、维护/恢复说明和合成消费者 | 已实现，Node 22.13 下 59/59 通过 |
| V1 | 各自仓库 | 漏事件、身份替换、空闲无写、多报告、默认审核兼容及独立消费者验收 | 最终干净候选组合已通过；SDK 发布 CI 通过 |
| R1 | 组件及 skill | 干净候选、CI、可信发布、registry 完整性与标准升级 | SDK alpha.21、longrun alpha.5、skill 0.8.5 已发布、验包，16:03:17 本机恢复运行 |
| C4 | 本项目 | 本机 30 秒核对和 1800 秒业务入口分别核验，跟踪自然批次；不手动补收冒充自动同步 | 两次自然批次完成，真实报告分别 17.614/3.294 秒内同步；网页 Flomo 成功，视频因 6 字转写未摘要/推送；两条原批次通知经人工恢复后平台回读确认 |
| S4 | SDK / skill | 用户另行纳入的 Codex contextCompaction 分类兼容；标准版本接入，业务周期不变 | alpha.23 / skill 0.8.7 已发布、验包并于 18:22:20 完成本机升级，SDK CI 1840/1840、skill registry 59/59及独立复核83项通过；两条原事件各恢复一次、各一条飞书发送回执及平台回读确认 |

参考原型 `deepseek-ai/dsh-superagent-prototype@8c32a9dc5d72c033816c6a8110b37f40cf94fba4` 的显式唤醒、持久队列和周期检查原则。原型每 2 秒处理内部到期事项；其面板通过 HTTP 定期读取同一 Runtime，并没有当前跨进程业务回执投影。此处保留各组件独立进程，通过公开 SDK 读取；文件事件是快速提示，longrun 的 30 秒核对负责静默漏事件的纠偏，不能用它开启采集批次。

快核对仅处理已有 `pending/submitting/uncertain/submitted` 回执，不每轮扫描 completed 批次和终态回执。历史补缺仍在启动、原业务 tick 和显式 collect 进行；批次已提交但回执尚未建立时崩溃，不纳入已有回执的秒级时效承诺。分页和单项失败不能饿死后续报告，读取失败不伪造业务失败，未知提交不自动重发，原 hostReference/domain/assignment 必须继续校验。

生产 CLI 已有 `WATCH_FAILED/WATCH_REOPEN_REQUIRED` 的排空退出与 launchd 重启路径。本轮加强静默遗漏下的核对与连接身份检查，沿用现有恢复，不另建 watcher、消息消费者、RPC 服务或业务轮询器。SDK 查询接口保持只读；确需提交或发布变化时仍走明确写接口，并在写入时重新校验。

进程心跳、完整核对及派生同步分别验收：心跳默认 5 秒写入、30 秒过期；完整核对默认 30 秒、90 秒未成功显示延迟；在途检查超过 300 秒再判检查超时。部分成功保留已提交变化，完整成功时间仅在覆盖全部本轮目标后更新。

最新调查补记：第二批报告实际于 **13:08:25.138** 自然更新为 `ticket_completed`，晚于协调者完成约 4 分 18 秒；13:13:58 是后续一次检查。此前 13:06 的 `submitted` 观察是当时事实，不应继续解释成永久未同步。详细验证记录见 [VALIDATION.md](VALIDATION.md)。

本机标准升级已完成：停止、核验退出、一致备份及卸载注册后安装准确发布版本，标准重绑并按原环境/参数重装；恢复前确认全部业务行和配置未变。16:04:39–16:07:12 的独立只读观察中，同一 watcher 的完整成功时间连续前进，原因均为 `periodic`，事件源无错误、观察 fresh、派生同步 complete；业务 round、tick 和报告数量未变。采集仍为每 30 分钟，状态核对独立每 30 秒。此项验收未注入新链接，也不以现有 `ticket_completed` 代替飞书送达证明。

新样本于 16:33:17 自然入批，首批报告完成后 17.614 秒内由周期核对收尾，验证了本轮状态同步修复。视频首次接单触发既有整体上下文 `stale` 校验，经用户授权仅恢复原请求一次后入队；该接单并发校验未纳入修改。首批通知则被旧 Codex 驱动误拒正常压缩事件，用户已另行授权 S4 修复：仅改 SDK 原生事件兼容及 skill 准确矩阵，不改 Collector 核心，不重跑采集或 Flomo。alpha.22 于 17:33:35 标准采用后，第一条原通知在 17:34:50.551 再次因无效压缩项失败，原失败历史完整保留。后续 alpha.23 按正式协议校验方法、类型、请求身份、当前会话归属及必要核心字段，允许未消费的可扩展元数据；候选 59/59、164/164 与正式发布验证通过，18:22:20 已采用，83 项独立复核通过。第一、第二条原通知分别于 18:23:12.934、18:26:09.991 在 alpha.23 下各恢复一次，均 completed、各唯一一条飞书发送回执且由同一 bot 平台回读确认，原关联与旧失败历史保留。

最终两次实网恢复未再次产生压缩事件；协议兼容的直接证据来自先前真实捕获帧的隔离回放及回归，实网证明原通知恢复和送达。视频 6 字转写触发既有摘要门槛、未发送 Flomo，以及首次接单 `stale`，均如实保留且未扩大本轮修复范围。业务数据及批次未重放，Collector 核心与组件继续解耦。

---

2026-11-29 修订。实施分成两条交付线：`js-superagent-skill` 及其组件交付启动超时补丁和通用调度修复；`js-knowledge-collector` 作为消费者，通过原有适配层验证并采用兼容版本。组件能够独立测试和发布，Collector 的业务规则与数据继续由项目自己管理。

本轮范围确定为发布批次 A：整理已有启动超时补丁 P0，完成宿主调度优化 P1，进行体系兼容验证 P4 和组件发布 P5；Collector 的候选验收 C0、升级 C1 与真实验收 C2 分别交付。进程监护 P2、执行预算 P3 和通用显式路由 R 是后续工作，不混入本轮实现或验收承诺。组件已正式发布、C0/C1 已完成，C2 真实业务链路通过，实时状态同步限制保留；下方状态记录区分源码、发布与本机采用，后文保留原实施边界。

**实施进度（2026-11-29）**

- A0～A3 已完成：[启动超时 PR #24](https://github.com/imjszhang/js-superagent/pull/24)、[通用调度 PR #25](https://github.com/imjszhang/js-superagent/pull/25) 均已通过 CI 并合并。正式版本包含原启动超时能力、提交后唤醒、SQL 筛选、空队列只读检查和通知按变化同步；默认兜底检查为 2 秒。
- A4/C0 已通过：最终候选源码 `308bd47fbdf4770f7f99bfc1614f9c138ea6e071` 对应的准确绑定组合，skill 59/59、Collector 151/151，均无跳过；longrun 实际 peer 解析到同一候选包。alpha.19/alpha.20 的离线配置与排队工单状态往返通过。Collector 核心在不安装自动化体系的隔离目录仍可通过 CLI/MCP 入队、有限批次处理与入库。
- A5 Runtime 已完成：[js-superagent 0.15.0-alpha.20](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.20) 经 [OIDC 发布工作流](https://github.com/imjszhang/js-superagent/actions/runs/46220988410) 发布，来源提交 `4e798d4c6a385a7065fd52d6cadb7712fab2ff85`。候选、CI、发布产物与 npm registry 包字节一致，签名、来源证明及干净安装均已核验。
- A5 Skill 已完成：[PR #19](https://github.com/imjszhang/js-superagent-skill/pull/19) 合并前两组 Node 22.13 CI 均为 59/59；[v0.8.4](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.4) 已发布，来源提交 `7ab7fb03348194c08ea21ce8560863fb31677309`，代码树与通过验证的候选一致。longrun 保持 0.2.0-alpha.4，无需业务兼容改动。
- C1 本机升级已完成：北京时间 11:55 停止服务、核验退出并一致备份，按旧绑定卸载后安装准确版本、标准重绑和原参数重装，11:57 恢复。11:58 核验 Superagent healthy、飞书 live ready/history healthy、longrun watch ready/tick loaded；原环境、入口参数、配置文件及知识库/任务库行值保持，30 分钟/1800 秒不变。
- C2 入队与首批自然执行已验证：新网页和视频各新增 1、重复 0，最终入队通知各实际送达一次；升级后的自然 tick 于 12:27:54.455 启动，12:30:34.539 完成，恰好处理这两项。网页已入库且 Flomo 返回 HTTP 200/code 0；首批飞书通知已实际回读，统计为成功 1、等待 1、失败 0。
- C2 真实业务链路通过：视频号下载与中文 Whisper 转写在首批后准备完成，由第二轮自然 tick（13:00:35.194～13:02:56.181）消费；视频入库正文逐字包含转写全文，原转写任务仅尝试一次，Flomo 返回 HTTP 200/code 0，13:04 的第二批飞书通知已实际回读。第二轮距首轮结束 1800.655 秒，30 分钟/1800 秒配置保留，按上轮完成时间安排下轮，非固定整点起跑。全程未手动 collect/tick/retry 或补发，13 条历史 `needs_review` 未动。
- 实时状态同步限制保留：两批报告工单均已完成，飞书平台送达均已确认；首批 Collector 报告工单回执在第二次自然 tick 补齐为 `ticket_completed`，第二批仍为 `submitted`，本机 watcher 的 `lastCheck` 仍为 12:03:38。既存文件事件环境限制尚未解决，不能据业务链路通过宣称全局状态实时同步正常。具体证据见 [VALIDATION.md](VALIDATION.md)。

**本轮执行清单**

| 顺序 | 在哪里做 | 具体交付 | 完成后可证明什么 |
| --- | --- | --- | --- |
| A0 | js-superagent | 核对基线，单独整理现有 startupTimeout 补丁和回归 | 正式版本保留已采用的启动上限，不丢失本地补丁 |
| A1 | js-superagent | SQL 查询/索引、Effects 只读预检、事务内领取与恢复 | 空队列不再为找任务创建领取事务或执行占位 |
| A2 | js-superagent | afterCommit、明确事件唤醒、合并调度、start/stop 生命周期 | 新工作提交后及时分派，连续输入不丢，旧回调不能在重启后复活 |
| A3 | js-superagent | 后台通知按变化同步、控制查询优化；完成时序回归后切换默认兜底 | 减少历史全表扫描，仍可补齐通知、处理管理请求和到期工作 |
| A4 | skill 体系 | 独立包检查、合成消费者、skill/longrun 组合与升级兼容 | 通用组件在没有 Collector 的环境中可安装、测试、发布 |
| A5 | 组件仓库 | 按发布流程产出准确版本和来源证据 | 组件已经发布；不据此宣称 Collector 已升级 |
| C0→C1→C2 | Collector 项目 | 候选合同验收、准确绑定升级、原入口真实业务观察 | 项目保留独立核心、原状态及 30 分钟规则，并逐项确认采用结果 |

A0 是独立补丁提交；A1～A3 构成调度 PR 的可审查提交。A4 是 A5 的前提；C0 可在候选包产生后并行，C1 必须等待 C0 和 A5，C2 在恢复原部署后观察自然批次。每一层的失败都记录在该层：组件测试失败阻止发布，Collector 兼容失败阻止本项目升级，业务外部依赖故障不能被写成组件发布失败或成功证据。

本轮预期收益限于减少宿主空转、改善新任务调度与通知检查开销。模型冷启动耗时、固定 grace 尾等待和重复语义评估仍按现状存在，分别由独立专项、P2 和 R 处理；本轮不承诺“发链接立即入队”或减少模型调用次数。

**1. 职责边界与检查基线**

这里把 skill、Superagent、longrun 及其它配套组件视为同一个自动化体系。解耦要求针对该体系与 Collector 之间的业务边界，不要求拆开体系内部已有依赖。

| 所属范围 | 职责与本轮改动 | 对外边界 |
| --- | --- | --- |
| 体系内 js-superagent | 本轮 P0/P1：既有启动补丁、调度、Effects、通用通知检查；保留内置与自定义 Harness 合同。进程监护和预算改造留待 P2/P3 | 公开 SDK/CLI、受管命令、通道与报告合同 |
| 体系内 js-superagent-skill | 安装、绑定、升级、恢复；按实际需要更新兼容矩阵、检查工具和说明 | Collector 继续使用标准组件加载和管理入口 |
| 体系内 js-longrun | 验证与新 Superagent 的 peer/API、watcher、宿主路由兼容；仅在发现通用兼容问题时修改 | 通用调度与宿主路由，不设置 Collector 专属默认值 |
| Collector 业务核心 | 维护自己的采集队列、有限批次、转写接入、入库、Flomo 和业务调度状态 | 核心 CLI/MCP/批处理不依赖上述自动化体系 |
| Collector 的 adapters | 连接受管入队命令、业务路由、报告与通知；必要时做公开接口兼容 | 使用标准绑定及公开接口，不访问组件私有状态 |
| yt-study-archive | 作为 Collector 的视频处理依赖参加相关业务回归 | 本次无新增视频业务能力或源码修改计划 |

| 本轮允许修改的位置 | 修改条件 |
| --- | --- |
| Superagent `src/store.mjs`、`src/effects.mjs`、`src/index.mjs`、coordination/owner-controls 及配套测试文档 | 调度、事务、恢复、通知与生命周期的通用修改 |
| Superagent Codex 配置/driver/adapter、类型与测试文档 | 仅整理既有 P0 启动超时补丁；新的进程监护和预算改造留待 P2/P3 |
| Skill 的绑定/兼容检查和维护说明，longrun 的公开对接与测试 | A4 发现通用兼容缺口时在所属组件修复，并重新验证组合 |
| Collector 的测试、验证/迁移/补丁说明和机器部署绑定 | 消费者验收与采用记录；公开接口兼容时不改业务源码 |
| Collector 的 `adapters/` | 仅在公开接口确需兼容调整时单独提交，不把组件内部实现移入项目 |

本轮不计划修改 Collector 的队列/采集/Flomo/视频业务规则，也不修改 archive 业务源码。若实施中发现这些业务自身的独立缺陷，保留复现并单独列项，不能以“组件升级适配”为名一起改动。

实施中遵守以下边界：

- `src/`、`test/` 和 Harness 类型修改，除非显式标注 Collector，均指 **js-superagent 仓库**。修复提交和通用验证记录进入所属组件仓库；本文件保存在 Collector 便于跟踪采用过程。
- Collector 的 `cli/`、`mcp/` 和业务存储不新增 skill、Superagent 或 longrun 的 import。对接依赖集中在 `adapters/`；沿用 `.agents/skills/js-superagent-skill/scripts/components.mjs` 是标准接入方式，不另拆加载库或绕过绑定校验。
- 通用组件源码和默认配置不加入 `knowledge-intake`、URL 收藏识别、Flomo、视频转写或 30 分钟批次的特殊分支。项目可以通过公开接口注入知识、profile、参数和结果，组件按通用合同处理。
- Collector 不直接读写 Superagent 的 SQLite 表、owner、内部锁或私有方法；组件不操作 Collector 的业务表。请求文件、receipt、公开 SDK/CLI 和 hostReference 承担对接。
- 每 30 分钟是 Collector 的业务设置；1800 秒是该部署传给 longrun 的检查间隔。两者均不成为通用组件的新默认值，Superagent 的工作兜底检查也不直接开启采集批次。
- 公开接口兼容时，Collector 只升级绑定、验证并更新记录。若发现适配问题，单独提交最小 adapter 兼容修改；不得把调度/监护修复复制到项目里作为旁路。

源码检查基于 `imjszhang/js-superagent` 的 `20b2b78b762df8d03371a0d0ff0094f927c1fe1f`，版本 `0.15.0-alpha.19`，另有本项目已部署的启动超时补丁。实施前重新核对远端基线，保留当前未提交改动，不能用重新检出覆盖补丁。

对照原型固定版本 `deepseek-ai/dsh-superagent-prototype@8c32a9dc5d72c033816c6a8110b37f40cf94fba4`：可借鉴 [Passes 的事件唤醒与合并调度](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/passes.ts)、[Effects 的到期筛选](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/effects.ts)、[Store 的事务提交后回调与活跃索引](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/store.ts)。原型主要依靠状态目录独占；当前实现的跨进程领取、机器租约和权限检查必须保留。原型没有可直接替换当前外部 CLI guardian 的实现。

此前只读安装核对：skill `0.8.3`、Superagent `0.15.0-alpha.19` 加本地补丁、longrun `0.2.0-alpha.4`、飞书 SDK `1.76.0`、绑定 Node `24.22.1`，组件绑定无漂移。实施与部署时重新核对准确版本、来源和兼容性；该记录不等于当前服务健康或真实消息验收。

本地启动超时补丁见 [patches/README.md](patches/README.md)。它将 Codex 的 `thread/start`、`thread/resume` 局部上限设为默认 120 秒；普通 RPC 仍是 30 秒。正式升级必须包含该能力，不能安装同名 registry 包后丢失补丁。

**2. 已确认的问题与保护边界**

| 位置 | 已确认行为 | 修复目标 |
| --- | --- | --- |
| `src/index.mjs` 的 `start/#runQueued` | 默认 100ms 全量检查；无工作时也可能写执行占位 | 提交后主动唤醒；无工作不占位 |
| `src/effects.mjs` 的 `runNext/recover` | 先开写事务、读取队列，再寻找可运行项 | 先只读筛选，再在事务内复核领取/恢复 |
| `src/store.mjs` | active/open 和 metadata 前缀读取全表后 JS 过滤 | SQL 筛选及匹配索引，保持返回语义 |
| `src/index.mjs` 的通知路径 | 后台反复扫描工单、同步 attention | 按变化更新，并保留补齐和失败退避 |
| `posix-process-tree.mjs` 的 `stop` | TERM 后无条件等待完整 grace | 确认进程全部退出即结束，grace 仅为最长等待 |
| guardian 与 verification | 每 100ms 同步执行整机 ps | 异步、同一监护器最多一次在途扫描 |
| `machine-guard.mjs` | 等待机器槽位后继续传旧的相对 timeout | 贯穿已有绝对截止点，过期不启动模型 |
| Codex driver | 总 timer 在隔离预检之后建立 | 预检与后续调用共同消耗总预算 |

额外代码风险：根 PID 的 birth 改变后，当前进程树遍历可能再次认领复用的 PID；扫描失败后仍可能对旧集合发送信号。此前读取当前源码的内存夹具已确认这两种行为，没有现场误杀证据，P2 应先把复现转成可提交的确定性测试。Codex guardian 异常退出时的 fallback 没有显式进入完成等待链，也需要补充精确回归。

P0～P3 保持现有 Coordinator → Assessor → Worker 流程。通用显式路由优化另列工作 R；它不等同于 Collector 的纯链接入队快捷路径。常驻进程池、自动切换 Harness 和 Codex 原生 FSEvents 专项不并入这些修复。调度优化本身不保证模型冷启动变快，也不减少模型判断轮次。

**3. 实施顺序与提交安排**

| 阶段 | 归属与交付物 | 本阶段完成标准 |
| --- | --- | --- |
| P0 基线与启动补丁 | Superagent：独立整理 startupTimeout 补丁，建立性能和行为基线 | 启动/恢复上限、普通 RPC、取消与原总时限合同回归；保存差异、版本和测量条件 |
| P1 调度 | Superagent：SQL/索引、afterCommit、空闲路径、合并唤醒、通知优化 | 空队列无领取/执行占位，允许必要心跳；唤醒不丢、领取不重、恢复/权限/暂停正确 |
| 后续 P2 监护 | Superagent：进程身份、提前结束清理、异步扫描、异常退出等待 | 取消固定 grace 尾等待，扫描不阻塞事件循环；完成时受管进程已核验退出，unknown 保留归属 |
| 后续 P3 预算 | Superagent：公共预算工具、宿主传播、内置适配器执行上限 | 过期不启模型、等待扣减、多轮不续期；旧 Harness 和不同任务计时语义兼容 |
| P4 体系兼容验证 | Skill 体系：干净候选包、通用消费者、longrun/skill 组合 | 不依赖 Collector 仓库或生产账号，标准绑定/管理和公开合同测试通过 |
| P5 组件发布 | 所属组件仓库：准确版本、来源和安装证据 | 完成该发布批次自己的回归、OIDC/对应发布流程、integrity/provenance 和干净安装核验 |
| C0 消费者候选验收 | Collector：隔离绑定候选包，业务合同回归 | 确实使用候选组件；入队、有限批次、报告和视频等待合同保留 |
| C1 消费者升级 | Collector 部署：安装已发布准确版本、重绑和恢复 | 状态、原入口、原运行意图及 30 分钟配置保留，服务检查通过 |
| C2 消费者真实验收 | Collector：真实链接、自然批次、业务结果及送达记录 | 分别核对队列任务、批次、入库、Flomo 与飞书，不自动重放历史失败 |
| R 后续通用路由 | Superagent：明确请求减少重复模型评估 | 独立设计/PR/验收，原消息、当前权限、材料和归属复核完整；首批不启用 |

发布批次 A：P0＋P1 → P4 → P5；Collector 的 C0 可在候选包产生后与 P4 并行，C1 必须等待 P5 和 C0 都完成，然后做 C2。组件发布成功与 Collector 升级成功分别记录，Collector 的真实 Flomo/视频结果不是通用组件的发布前提。

发布批次 B：P2＋P3 分别形成 PR，通过各自门槛后再走 P4/P5 及 C0/C1/C2；需要时可分别发布。P2、P3 可在隔离工作区并行，原生 driver 的交叉改动由同一整合分支处理。R 独立排期，不阻塞 A/B，也不用于宣称 A/B 已减少模型调用。

首批不以“无固定 grace 等待”或“排队耗尽不启动模型”作为新增修复完成条件：它们分别属于 P2、P3。所有批次仍须通过现有取消、归属和权限回归。若实施时 P0 已正式发布，引用包含它的准确提交/版本，不重复发布同一版本。

**4. P1 调度与查询的具体实施**

提交一修改 `store.mjs` 的查询与索引。将 `threads.active`、`tickets.open/active`、`decisions.byThread` 和 metadata 前缀筛选下推 SQL，优先使用现有 JSON 的表达式/部分索引。保留原有 rowid 排序、缺失/null 值语义、对象快照隔离与字面前缀匹配，特别测试大小写、Unicode、`%` 和 `_`。不将 active 偷换为“已经到期”，core 在回交评估结果时也使用 active。第一版不新增领域 JSON 字段；只读打开旧库不能创建索引或执行迁移。

提交二修改 Effects 和执行占位。提供只读就绪查询，条件为未领取、未取消、到期且 handler/lane 可处理；无候选直接返回。有候选时在事务内重新查询、核验资格并 claim，UPDATE 命中一行才执行。只读预检不替代授权、锁或机器归属复核。完成仍检查 `seq/token/generation`，保留取消、重入队与 Later/backoff 规则。

保留等待超过 60 秒的旧任务优先、人类 delivery 优先、seq 排序、humanReserve、后台占位与并发上限。不能先截取少量候选再做现有优先级排序。`#runQueued` 只有在本 lane 无工作、无到期自动恢复任务时才不写 execution reservation。

恢复分两类：死 owner 的 claim 恢复在启动及周期维护中仍获得机会，修改前事务复核；包含 native inspection 和 `engine.retryTicket` 的自动恢复继续位于原有执行占位内。不能让“无未领取任务”的快速返回挡住死 owner 恢复，也不能挡住尚未生成 effect 的到期评估。显式 `runNext()` 仍能独立执行，不依赖后台 start。

提交三增加 `afterCommit` 与合并唤醒。外层提交后才能运行回调；内层 SAVEPOINT 提交仅向父层合并，内层回滚丢弃自身回调，外层回滚丢弃全部。回调执行前事务深度恢复为零。回调异常单独记录，不能令已提交业务看起来回滚或失败。回调只通知调度，不在事务里运行 handler。

| 唤醒来源 | 接入方式 |
| --- | --- |
| 领域新输入 | 新增私有 `#receiveDomain` 包装现有 11 处 `engine.receive`；仅确实 stored 后提交通知 |
| Effects 变化 | enqueue、实际取消、执行完成/释放、重排及死 owner 恢复后通知 |
| CoordinationInbox | 新 pending、retry、再次 pending 后通知；材料绑定的原 `onEnqueue` 保持在事务内 |
| 管理操作 | OwnerControls 入队、resume、设置变化、machine ready、锁释放后通知 |
| 并发容量 | child lane 完成或容量释放时通知根调度器 |
| 通知业务 | question/answer/结果发生变化时标记对应 attention 待同步；outbox 沿 Effects 通知 |
| 未来到期及其它进程写库 | 周期兜底检查，不依赖本进程回调 |

不对每次 `threads/tickets.save` 或所有 metadata 写入自动唤醒。空 assessment/flush 完成也不无条件唤醒，防止形成持续微任务循环。只有发生真实状态进展才补下一轮。调度 pass 仅做短检查和分派，不等待模型、Worker 或整批通知结束；继续使用各分支的防重入状态。

默认工作兜底改为 2 秒，显式 `start({ intervalMs })` 继续有效，README 和架构文档同步说明新默认值。2 秒是健康事件循环下的一轮发现延迟，不是强实时保证；跨进程入队、到期重试和原来配置为 1 秒的来源轮询可能增加约一轮调度误差，负载/休眠时可能更长。独立 1 秒机器心跳和原生执行硬截止 timer 不调整。切换默认值前验证来源最小间隔、健康过期阈值和 preview/managed job 到期边界；需要更精确截止的路径保留独立到期触发，不能靠放宽过期判断通过测试。该计时不修改任何消费者的业务排期。

生命周期使用一次 start 对应的 generation/token。stop/close 使旧回调失效并清理 timer；旧回调在 stop 完成或重新 start 后也不能运行。暂停时继续处理允许的入站持久化和管理操作，业务执行、通知继续遵守原暂停规则。管理请求不能被 paused/linking 的业务 gate 挡住。

提交四收敛后台通知与 control 查询。后台 attention 按变化版本同步，仅成功提交才清除此版本标记；同步期间发生的新变化保留。失败保留标记并退避，不能紧密重试或绕过 outbox due。启动、启用渠道和周期 reconciliation 补齐遗漏；公开 `flushNotifications()` 保留显式全量补齐语义。OwnerControls 当前无 queued 时本来不写 claim，主要优化其只读待处理查询。

**5. 后续 P2 进程监护设计**

本节保留已核对的后续设计，不进入本轮 A0～A5 的实现清单。

先补身份和扫描结果语义，再做提前结束与异步化。`scan` 需要完整解析成功才能更新快照；ps 失败、超时、截断或无法验证均为 unknown。绑定根 PID 的 birth，根退出或身份改变后不能重新认领同号码的新进程；已观察后代仍按 PID＋birth 跟踪。原进程组确认消失后封存，发信号只使用可验证的当前受管目标。unknown 保留运行归属并重试，不能报告清理完成。

停止顺序为新扫描 → 仍存活时 TERM → grace 内确认清空即结束 → grace 到期仍活才 KILL → 持续核验。重复 stop 共用一个 promise，grace 使用单调时间计算。guardian 返回 result 前必须同时确认进程树清空与 child close；不能先等 close 才清理，因为孙进程可能一直持有输出管道。

之后将同步 ps 改成异步 execFile，保留超时和输出上限，每个监护器最多一个扫描在途。普通扫描请求合并，清理开始时停止普通轮询、等待在途扫描，再取得清理边界之后的新快照。保持现有约 100ms 观察目标，避免直接降低频率漏掉短命父进程留下的后代。异步化减少事件循环阻塞，不等于已经消除全部 ps CPU 开销。

| 调用者 | 必须处理的边界 |
| --- | --- |
| `drivers/posix-process-tree.mjs` | 身份、unknown、stop 幂等、异步扫描与新鲜性 |
| `drivers/app-server-supervisor.mjs` | 监测、清理、child close、result 的统一顺序 |
| `drivers/codex-supervisor.mjs`、`verification.mjs` | 仍在使用，必须一并适配异步 scan；父进程后备观察不可遗漏 |
| `drivers/supervised-process.mjs` | DSH/Cursor 已有 fallback 等待，保留并补齐身份传递回归 |
| `drivers/codex-app-server.mjs` | 将 guardian 异常退出的 fallback promise 纳入 closed 等待链 |
| `drivers/dsh-native-preview.mjs` | 补 guardian 崩溃夹具，依据复现修复后备清理；正常租约持有继续有效 |

异常退出用例必须在 driver promise 结束当下断言清理完成，不能先等 rejection 再轮询退出以掩盖提前返回。使用不继承输出管道、忽略 TERM 的后代验证。fallback 能追踪哪些已观察 detached 后代，必须由登记/快照交接合同说明，不能仅增加 await 就声称全部覆盖。

DSH 的 handoff/preview 是明确移交的存活租约。保留 `if (!held)` 的关闭边界，按 TTL、显式关闭、收集完成或 dispose 清理；不能把有意保留的进程当作残留，也不能让等待审核的 preview 永久占住 Worker 槽位。ps＋kill 属于协作式清理，不承诺找回从未观察到且主动脱离的 daemon。

**6. 后续 P3 执行预算设计**

本节保留已核对的后续设计，不进入本轮 A0～A5 的实现清单。

新增内部预算 helper 与可选运行输入 `deadlineAt?: string`，校验 UTC ISO 截止时间；使用现有 `timeoutMs` 作为兼容上限。有效截止点取已有截止点和本轮配置上限的较早者。每经过异步等待，重新计算剩余时间；零剩余时不启动下一轮，不用 100ms/1000ms 的参数下限变相延期。这是运行输入扩展，不新增用户配置或 CLI 参数，也不需要为截止点增加数据库字段。

| 调用链 | 预算起点与传播规则 |
| --- | --- |
| operator/协调事件 | 沿用首次 `CoordinationInbox.begin()` 的 deadline；认领后的 slot 等待计入，认领前 pending 不重新定义 |
| candidate assessment | 传播现有 Eval deadline，保留 `candidateDelivered()` 的计时语义 |
| 普通 Worker | 保持取得执行资格后的执行预算，不把所有业务排队/机器排队时间突然算入 timeout |
| 恢复 Worker | 传播已有 `recovery.deadlineAt`，等待与重试不续期 |
| child/嵌套作业 | `runtime/jobs.mjs` 传递已有 `record.deadlineAt`，多轮共享原总预算 |
| continuation inspection | 共享 assessor 接受可选 deadline；无现有截止点时仍从自身调用开始计时；机器槽准入另作独立审查 |
| DSH held session resume | `ownerControl.resume(next)` 也消费 active-turn 上限；不得覆盖或放宽后台 lease/preview 到期记录 |

`RuntimeMachineGuard.takeSlot/model` 在进入等待、每次抢槽、刚取得槽位、`ready()` 前后检查预算。过期清除等待项并归还已经取得的空槽，不调用模型。`ready()` 的 GitHub 身份验证可能被多个调用共享，单个请求过期不能取消其它调用的 probe；第一版在其前后检查，不以简单 Promise.race 释放仍有工作的 owner。

公共 assessor、bounded assessment/work event 中的上下文读取、纠错、既有 transient retry/backoff 共享同一截止点。迟到结果拒绝提交。预算耗尽使用明确错误类别，避免被当作可重试 transport TIMEOUT；不增加自动重试或 Harness fallback。自动重试沿用原截止点，已有显式手动 retry 才开启新的协调周期。

Codex 总计时从 run 进入开始，覆盖隔离预检；把预算取消信号传入预检，保留探测自身上限。每个 RPC 采用局部上限与总剩余的较小值，startupTimeout 补丁继续有效。DSH/Cursor 已从版本探测前计时，新增绝对上限还要覆盖直接 SDK 调用和 DSH resume 路径。三种原生协议的 ready 含义不同，不强行统一启动 RPC 超时。

旧自定义 Harness 保留原配置校验、timeoutMs 和 signal，新 deadline 字段可选。对不响应取消的自定义实现，宿主拒绝迟到结果并保留任务归属，不能承诺强制停止任意 I/O。执行超时与清理完成是两个时间点；清理、pending tools 和 guardian 核验可以晚于执行截止，但不能提前释放仍被使用的槽位或 owner。

P3 按“预算 helper/可选类型和错误类别 → host/child/recovery 传播与槽位检查 → assessor 多轮预算 → 三种 native driver 及 DSH resume”的顺序提交。类型、原生适配和公共合同测试一起更新，不让消费者自行计算或修补组件内部预算。

**7. R 通用显式路由的后续工作**

R 的目标是让已经明确表达的、被当前策略允许的请求，在一次语义判断后进入宿主决策，避免重复评估。对照原型显式 route 与推断式请求评估的区分，先提交通用动作合同和权限边界设计，再实现、测试和发布。接口名称与 schema 在 R 的设计提交中确定，不在 P1 中临时增加旁路。

协调者提出结构化路由动作，宿主必须重新核验已保存的原 Trigger、操作者/来源、当前 policy、材料授权、目标归属及状态版本，并复用领域决策和审计流程。不得直接采纳模型输出去写工单表。材料绑定、授权失效和过期结果处理从现有流程提取复用，不能通过删除 Assessor 一并删掉这些检查。

推断式请求继续完整评估；澄清、跟进、管理/停止和状态询问不得误建新单。相同输入的重放不能重复建单，等待处理期间撤权或归属变化必须拒绝旧动作。用合成请求分别验证 explicit/inferred、权限变化、材料失效、重放和模型调用次数；对符合条件的显式请求证明省去重复评估，不能声称所有请求都只需一个模型调用。

Collector 的 URL 识别、是否收藏、实际 enqueue_many 和入队回执仍属于项目规则与适配器。即使未来采用 R，工单已建立也不能被说成链接已入队；组件不因此新增 Collector 专用处理器。

**8. 组件验收矩阵与性能证据**

组件测试使用合成事件、fake clock、隔离 SQLite、fake Harness 和本地 Node 子进程，不依赖 Collector 仓库、采集数据或 Flomo/飞书生产账号。通用渠道用模拟传输验证；真实原生模型/通道的专项验收单独记录，不混入离线结论。独立包测试和发布不能 import Collector 的 adapters。

| 验收组 | 必须证明 |
| --- | --- |
| 事务与 SQL | 嵌套提交/回滚正确；回调错误不伪造失败；查询等价；只读旧库无迁移 |
| 空闲路径 | 空队列、未到期或其它 lane 工作不创建 execution reservation/claim；允许必要心跳和维护 |
| 竞争与恢复 | 跨进程单次领取、旧 token/generation 不覆盖新工作、unknown owner 不释放、只有死 claim 仍可恢复 |
| 调度 | burst 合并不丢输入、不产生微任务死循环；child 完成唤醒；跨进程和 future due 被发现 |
| 生命周期 | pause/control、stop→restart、close 后旧 wake、来源连接旧回调均符合原规则 |
| 优先级 | humanReserve、人类反馈、老任务、公平性和动态容量不退化 |
| 通知 | dirty 版本不丢、失败退避、显式全量补齐、撤权、发送结果未知不重发 |
| P2 进程 | 自然退出、抗 TERM、孤儿/后代、PID 复用、unknown、慢扫描单飞、guardian 崩溃及 host 退出 |
| P3 预算 | 等待耗尽调用模型零次；部分等待扣减；read/repair/retry 不续期；preflight 耗尽不开工作 turn |
| 分阶段原生适配 | P0 启动补丁；P2 清理和 handoff/preview 生命周期；P3 DSH resume 与预算；保留 Cursor 输入提交后的未知结果边界 |
| R 路由 | 明确请求减少重复评估；推断、澄清和管理语义保留；权限/归属/材料复核与幂等 |

现有回归入口包括 `storage/effects`、`scheduler-runtime/status-priority/owner-controls/online-settings/source-runtime/runtime-loops/feishu-lifecycle/operator-channel`，以及 `codex-app-server/dsh-driver/cursor-agent/verification/process-runtime`、`machine-coordination/multi-project-slots/assessment-repair/w2-coordination-runtime/jobs-runtime/w4-recovery-runtime/w28-native-handoff-runtime/w34-native-preview-runtime`。实现时新增 focused tests 放入相应文件；进程树与预算 helper 可新增独立测试文件。完整门槛为 `npm run check`，包含 core 来源、build、类型、Node/core/SQLite 测试和 package smoke；真实 native 脚本不包含在这项离线结论中。

本轮新增用例限定为 P0/P1；P2/P3/R 的新增断言随对应后续实现交付，现有全部回归继续运行。首批必须覆盖：嵌套事务回滚与回调异常、SQL 查询等价、空/未到期队列无领取、死 owner 恢复、跨进程 claim 与 generation、连续输入和容量释放、空完成不自唤醒、pause/stop/restart、通知脏版本与失败退避、候选包独立安装，以及原启动超时补丁回归。

性能对照使用相同 Node、硬件、队列规模、并发和 fake driver，覆盖空库、较多历史记录、连续两次合成入站及受控短进程。记录 atomic 调用数、实际写事务、execution reservation、claim、CPU、事件循环延迟及清理中位数/p95；不能把 atomic 调用数称作独立提交数。P1 的性能门槛是空闲无领取/占位，P2 是无固定完整 grace 等待，P3 是预算耗尽后无新增模型调用；每阶段均保留其正确性门槛。CPU 和真实模型耗时报告测量分布，不以一次快运行作提升保证。

P4 从候选提交构建干净 tarball，在不包含 Collector 源码的临时消费者中安装。检查公开导出、旧 Harness、Node 支持范围、longrun peer/实际解析路径，以及 skill 的标准发现、绑定、管理和升级行为。用合成宿主路由验证 tick/watch、宿主事实、hostReference 和结果回收；用组件自己的状态夹具核验升级/降级可读写范围，并在发布说明中写清回退限制。兼容失败优先修复体系内部公开合同或兼容工具；需要配套升级 skill/longrun 时明确组合版本、分别验证和发布，不让消费者绕过拒绝检查。

前轮已运行的现有代码基线：Superagent storage/effects 13 项通过；预算/合同相关 6 个文件共 57 项通过；Collector 入队、批次路由、batch-worker 共 27 项通过。`check:core` 验证 18 个记录摘要、3 个已有文档化扩展及 15 个核心文件依赖范围。这些是修改前基线，本次文档修订没有重跑测试，也不能据此证明拟议修复有效。

**9. C0 Collector 候选接入验收**

C0 是 Collector 采用新版本的前提，不是组件包可独立发布的前提。先在未安装 skill/运行组件的隔离核心环境验证 CLI/MCP 入队和有限 runBatch，证明核心没有新增依赖；再在另一隔离部署中通过现有 skill 入口绑定准确候选包，验证整条适配合同。两类验证不能只靠静态 import 搜索替代。

`adapters/native-contract.test.mjs` 默认使用已安装绑定，直接运行可能仍然验证旧包。候选验收需断言包根、版本、摘要及实际导入路径，保留绑定校验。项目 adapter 继续通过公开组件能力注册受管 profile、读取回执、调起业务 route 和提交报告，不开启第二个飞书监听器。

| Collector 验收对象 | 必须保留的行为 |
| --- | --- |
| 业务状态归属 | jobs.db 管任务和批次，collection-schedule.db 管业务到期和报告关联；知识记录及 Flomo 回执留在业务侧；组件管理工单/会话/通知 |
| 入队 | 连续两个不同链接各自持久入队；同来源请求重放返回原任务；有效 receipt 才能回复已入队 |
| 30 分钟批次 | 保留 intervalMinutes=30 和该部署的 intervalSeconds=1800、nextDueAt、冻结名单与单批租约；本轮开始后新入队的任务留给后续批次 |
| 视频 | 使用原 archive 接入；字幕/语音转写可跨批次等待，不阻塞网页，不提前报告入库，也不把正常等待记作失败 |
| Flomo | 原默认设置及显式 opt-out 保留；入库后才按规则推送；已有结果和 uncertain 不自动重发 |
| 报告与通知 | 工单完成、业务成果保存和平台送达各自核实；报告失败不重新采集，提交/发送结果未知沿原身份核对 |
| 生命周期 | status 不执行业务；pause/resume/重启保留原状态；空批次静默；原 wrapper 和知识加载链路保留 |

使用候选体系组合检查 watcher、宿主事实、报告 hostReference 和稳定工作区中的 request/receipt，运行 Collector 完整回归。网页和字幕/语音链路用本地夹具，Flomo/飞书使用模拟传输。archive 无源码变化时不扩展本次视频平台功能，也不将其下载器依赖加入组件包。

预计 Collector 变更限于测试、部署绑定和文档。如果公开接口兼容，不修改 adapters 业务逻辑；确需兼容修改时独立提交并说明接口变化，不改 collector 队列、采集和通知业务语义。组件 PR 使用独立虚构材料，项目账号、链接和验收记录仅留在本项目受控记录中。

**10. P5 发布与 C1 项目升级**

发布按 Superagent 的 `AGENTS.md` 和 [releasing.md](https://github.com/imjszhang/js-superagent/blob/20b2b78b762df8d03371a0d0ff0094f927c1fe1f/docs/releasing.md) 执行：更新版本/lock/changelog，完成检查，合并后通过 GitHub `publish.yml` 的 OIDC 流程发布准确版本。核验 workflow 提交、tarball integrity、provenance、干净消费者安装，再记录对应 tag/Release。版本号在发布前核对 registry 后确定；不本地 npm publish，不对不确定结果盲目重发。

组件发布记录只声明其已验证的通用能力、兼容范围和源码来源；Collector 的实际采用状态另行记录。C1 必须使用 P5 已发布的准确版本，并先通过 C0；若需要更新 skill/longrun，使用 P4 已验证的组合，不能只安装一个不兼容的新包。将实际发布产物及配套组合与 C0 的提交、版本和摘要对照；不一致时先解释差异并重做受影响的候选验收，不能沿用另一候选的通过结论。

Collector 部署升级按以下顺序执行：

1. 盘点共享包的全部使用者、原运行意图、活动作业和组件绑定，确定此次需要停止/重装的服务。保存实际启动 wrapper、Node、环境和参数。
2. 通过正式管理入口停止相关服务，确认包装进程、执行器、受管作业和租约退出；阻止安装窗口内新旧写者混用。
3. 使用支持的一致备份机制保存状态、配置、身份、知识、队列、调度及成果；保存原带补丁安装包和摘要。不能仅复制运行中的 SQLite 主文件。
4. 在原组件及绑定仍有效时正式移除受影响的旧服务注册，避免旧入口在安装窗口自动拉起。随后安装准确发布版本、核验 startupTimeout 能力及组合兼容性、更新组件绑定，再沿原 wrapper 和参数重装，按原运行意图恢复；不重建项目身份。
5. 核对 collector `intervalMinutes=30`、longrun `intervalSeconds=1800`、enabled/notify 与原一致；核对 nextDueAt、冻结批次、旧工单及会话绑定未被重置。默认无需重跑配置生成器。
6. 分别验证服务健康、飞书 live/history、待处理来源游标及业务状态。升级不自动 retry 历史失败或补发结果不明的外部消息。
7. 更新本项目 `VALIDATION.md`、`MIGRATION.md` 和补丁说明，记录发布包与部署包是否一致、测试层级及真实观察时间。

Collector 的回滚预案在 C1 部署前验证，可与 C0 并行；它不阻塞组件 P5 独立发布，组件自身的状态兼容检查归 P4。索引和可选输入扩展尽量不改变持久业务格式，但 schema 相同也不代表旧包一定能安全写入。发生回退时，先停止候选版本并保存升级后的输入、结果和回执，再依据已验证的兼容范围核对旧包能否继续处理当前状态。兼容时回到原准确带补丁包并按同样的停止、卸载注册、安装、重绑和重装顺序恢复；不兼容时保留新状态，执行受支持恢复或前向修复。不得直接恢复旧备份覆盖升级后新收到的链接，也不得删 owner、改游标或改成功状态制造恢复。失败时明确报告仍停止的服务和原因。

**11. C2 真实验收与分层完成条件**

沿已授权的真实入口跟踪两条连续发送的不同新链接，验收样本覆盖一条网页和一条有字幕或可语音转写的视频；已有成功链接不作为自动重放样本。分别记录来源持久化、协调/评估、Worker 启动、实际入队 receipt、清理和入队消息送达的时间。将模型等待与宿主处理耗时分开；缺失原生阶段证据时标为未观察，不能把进程登记当作模型会话就绪。

等待原定 30 分钟批次自然触发，核对冻结名单与新入队任务的归属；逐项验证正文或转写入库、Flomo 的保存回执以及飞书真实批次消息。视频正常 waiting 可跨批次，不算失败，也不能提前报告转写成功。空批次保持静默。真实验收按既有授权范围执行，诊断工具不另发替代通知，不手动 tick 后声称定时器成功。

如果首个自然批次的视频仍在下载/转写，记录该批 waiting 及对应通知，后续自然批次继续核对同一视频任务，直至出现最终业务结果。只有实际入库和按任务设置产生的推送回执成立，才把相应项标为成功；外部依赖失败或超出观察窗口时记录失败/待观察，不改为成功，也不自动重复提交。若已授权样本未覆盖视频，本轮真实视频项保留待验，使用已有隔离回归证明的范围须单独说明。

按来源消息/请求身份关联工单 ID、queue job ID、batch ID、知识记录 ID、Flomo 状态与飞书送达证据。多条链接按各自来源核对；记录只证明观察到的状态，不把“组件接收”替代“Collector 入队”或“通知已发送”。

| 完成状态 | 所需证据 |
| --- | --- |
| 某项组件修复完成 | 所属源码/文档已提交，该阶段新增与现有回归通过，性能证据与范围一致 |
| 组件版本已发布 | P4 通用组合验证通过，P5 准确版本、来源、integrity/provenance 与干净安装通过；不要求 Collector 已上线 |
| Collector 已升级 | C0 候选接入通过，C1 原服务意图恢复、准确绑定和业务数据/排期保留 |
| Collector 真实业务已验证 | C2 原入口、自然批次、入库、Flomo 和飞书证据逐项成立；未完成的环节明确记录 |
| 后续 R 已交付 | 独立路由合同和回归通过，实际模型调用次数满足 R 的范围；不能用 P1 性能结果代替 |

第一批交付报告只声明 P0＋P1 及该批次实际完成的 P4/P5/C0/C1/C2；第二批再声明 P2/P3。组件可以已经发布而 Collector 尚未采用，Collector 可以已升级而真实业务仍待下一自然批次。各状态独立，不以某一层成功推断其它层成功。
