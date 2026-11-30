# 结果通知 stale 修复实施计划

日期：2026-11-30。状态：**结果通知修复及后续通用路由合同补修已发布并部署；16:33:06（北京时间）本机恢复健康。当前为 SDK 0.18.0-alpha.2、longrun 0.2.0-alpha.8、skill 0.11.2，保留 schema 18、Collector 解耦及 30 分钟采集。路由字段纠错、分支提示和可信调用计数已通过完整 CI；14:09 原失败未自动重试，新版本的真实新输入与结果通知仍待验收。详见 VALIDATION.md；本机原生目录事件异常与已修复的组件路由问题分开记录，由原有 30 秒周期核对兜底。**

目标是让一个工单的结果通知不因其他工单的普通进展反复重算，同时保留权限、材料、执行身份和发送校验。Collector 与组件保持解耦，业务采集每 30 分钟一次。

## 1. 审查基线和已确认事实

- 已部署组合：js-superagent `0.17.0-alpha.0`、js-longrun `0.2.0-alpha.7`、js-superagent-skill `0.10.0`，状态 schema 17；SDK 发布源码 `d93cde3bc749fcaecfc8a5031fe8717985fb42b7`。实施前核对届时 main 与该基线的差异，不覆盖后续改动。
- Collector 本轮审查基线：`952b22bb97ba7c5c8c733ea159fea34c27a0ed2c`。
- 原型审查基线：`deepseek-ai/dsh-superagent-prototype@8c32a9dc5d72c033816c6a8110b37f40cf94fba4`。
- 本次真实网页已进入 Collector 队列，结果协调两次 stale 后第三次成功，飞书入队通知已回读。视频也已入队，入队通知首次协调成功。不能把通知重评写成业务入队失败。
- 隔离复现：生成结果事件期间插入一条无关 progress，第一次 pending/stale，第二次 completed；成功记录仍残留 error/failureKind。没有运行真实模型或发送真实消息。
- 相关现有测试 43/43 通过，但缺少上述无关事件并发回归。生产两次冲突没有提交瞬间的资源差异，不能逐次断言具体触发字段。

| 代码位置（SDK 路径，行号以审查基线为准） | 发现 |
| --- | --- |
| `src/index.mjs:1570`，`#coordinationContext` | 默认装载最多 100 张工单、20 条近期事件及允许的项目事实，整份投影取 hash |
| `src/index.mjs:1836–1877`；`src/runtime/coordination.mjs:278` | 模型返回后重算整份上下文，不同即 stale |
| `src/index.mjs:1156`，`#materialSessionScope` | 材料会话签名包含全项目材料工单观测，是另一个可能引起无关冲突的来源 |
| `src/index.mjs:1843–1859` | 通用协调会话复用，可携带当前投影之外的历史内容 |
| `src/runtime/coordination.mjs:285`；`src/index.mjs:1776` | 通用和明确路由成功分支均可能保留旧错误 |
| `src/runtime/coordination.mjs:295`；`src/index.mjs:1937–1938` | 失败历史缺完整原因；失败与 lastConflict 分两次写入 |
| `src/runtime/coordination.mjs:48`；`src/ui/app.js:891` | authority 分类未完整保留，字符串 stale 判断早于认证错误；界面无条件显示 error |

项目概览并非这次已证实的触发源：`#coordinationProjectFacts` 受操作者资格限制，普通宿主 result/report 通常得不到项目概览。工单卡片仍可能带入其他工单与历史 host facts。现有 host-facts 已对 sourceVersion/facts 做语义去重，不需为此重写 longrun 同步机制。

原型在 `src/app/notices.ts:108` 按工单接力结果，在 `src/core/replies.ts:64` 校验具体回复目的、目标与来源，再写 Outbox；没有比较全项目上下文。原型使用共享主 Session，不是每结果独立 Agent。采用其定向事件和动作核验思路，同时保留 SDK 特有的材料披露与读取证明；不能直接移除现有保护。

## 2. 范围和组件边界

| 所属 | 本轮改动 | 保持不变 |
| --- | --- | --- |
| js-superagent | 工作结果上下文合同、会话作用域、依赖提交校验、错误分类、状态诊断、公共查询与界面、迁移、测试文档 | 业务 URL 解析、Collector 队列、视频处理和 Flomo 不进入 SDK |
| js-superagent-skill | 准确版本/schema 矩阵、标准升级和诊断指引、相应检查测试 | 不新增常驻进程、消息消费者或状态镜像 |
| js-longrun | 新 SDK 的公开接口集成回归；仅在发布版本范围确实需要时调整 peer 和锁文件 | 调度、watcher、报告核对和业务结算逻辑不改 |
| Collector | 采用阶段必要的公开绑定兼容与验收文档；没有接口变化则适配代码不改 | 核心不导入 SDK/longrun，不读取其私有 kv，不自行解释或重试 stale |
| 视频归档项目 | 无实现改动；通过既有视频合同参与端到端验收 | 不重写准备、字幕、转写或导入流程 |

保持 `schedule.intervalMinutes=30`、native tick `intervalSeconds=1800`、报告核对 30 秒。核对不能开启业务批次，不修改 nextDueAt 推进、冻结批次成员、租约、pause/disabled 或跨批次视频等待规则。

本轮替换 `result/report` 及确实需要协调的 `ended` 工作事件的旧宽上下文处理，不提供新旧通知模式开关或失败后降级开关。仅 recorded 的事件仍只记账，不新增模型调用。operator 查询、明确请求路由、management、follow_up、subscription 保持各自现有职责和校验；统一状态/诊断修复覆盖它们共用的事件完成与失败入口。不得宣称本轮消除所有种类的 stale。

## 3. N0：冻结工作结果合同和失败回归

首先增加版本化、宿主选择的工作结果上下文合同，随后实现。合同标识、输入类型、持久记录、prompt、校验器一致使用；模型不能选择协议、校验范围或权限。

- 有 ticketId 的工作结果事件：初始投影只含原事件事实、对应工单/报告身份、必要的同源业务事实及通知目的地约束。带有 ticketId 但目标不存在或无权访问时明确拒绝，不能退回无目标模式。
- 按生产者已有结构化身份建立锚点：Worker 报告用 run/assignment，PR review 失败报告用 reviewRequestId/reviewActionId，ended 用领域终止记录。不能强制所有 report 都有 Worker run，也不能从文字猜身份。
- 检查各事件生产入口：新记录在产生时保存足够的 domain/报告归属。旧记录仅从已持久化的报告、派工或 review 关系恢复身份；无法唯一核对则进入 inspection，不用当前 domain 补造历史。合同标记与依赖元数据不改原事件事实 hash 或来源身份。
- 合法的无 ticketId 事件：初始只有该事件和既有授权允许的信息，需目标时经受限 reader 获取；不得猜测“最近工单”，也不能赋予操作者权限。
- 事件事实版本与 attempt/generation/错误历史等处理元数据分开。内部重试记账不能使本次事实自行失效；给模型的任何事实都必须有可验证来源。
- 保持 `handleEvent` 与现有结构化 actions；不是新增一套 Worker 或飞书发送器。冻结 `workEventContextVersion: 1` 能力和输入合同版本，由共享 turn assessor 声明、registry 校验能力形状，仅新工作结果入口要求支持。缺失或未知版本在该入口明确 unsupported，不走旧上下文、不自动换 Harness，也不因缺少该能力禁止自定义实现原有 assessment/operator 角色。自定义 assessor 需按新结果合同升级；不能声称未测试的第三方实现已支持。
- `result/report` 仍允许合法的 notify、note、requestStatus 等既有动作。禁止把全部报告裁成 notify-only，或给 Worker 报告增加 request、stop、answer 的人类权限。
- 先增加可重复失败的隔离测试：A 结果生成期间 B 的 progress/新建/结束不应让 A 重评；成功事件不能带当前 stale 错误。使用合成任务，不拷贝用户链接或生产报告。

## 4. N1：事件投影、受控读取和会话隔离

在 SDK 内提取可测试的工作结果投影与依赖记录模块；`src/index.mjs` 负责装配宿主事实和授权，避免继续扩展巨大的内联 hash 条件。

1. **原事件身份。** 固定 event version、原 ticket/domain、assignment/run、报告身份和原来源。历史报告与当前执行分开表示；同一 public ticket 重试后不能把新执行结果填进旧事件。
2. **目标信息。** 只提供通知及当前动作所需的字段。相关报告及业务事实采用稳定来源身份/版本；不把 unrelated updatedAt、进程心跳、全项目遗漏计数或全局近期事件窗口放入通知输入。
3. **宿主事实。** 按现有 ticketId/domainId/assignmentId 选择必要记录，明确历史/当前；run 由 SDK 原事件和执行记录关联。通用 host-facts 没有顶层 runId，不要求 longrun 加字段，也不解析宿主 facts 内部的业务字段猜归属。PR review/ended 使用各自结构化来源。无法可靠匹配时保留“未知”，不拿同标题或同 public ticket 的其他回合代替。若业务事实确实变化，仍应重新核验。
4. **读取依赖。** 宿主登记全部初始投影和扩读信息，而非信任模型返回的目标列表。复用 `coordination-context.mjs` 的有界读取，保留单项、搜索成员、缺失项、分页游标和权限的验证；显式读取全项目信息时，相应变化合理地成为依赖。
5. **会话隔离。** 工作结果会话按合同、event、generation 与当前身份/策略/prompt 作用域隔离；同一次尝试的读取及格式纠错可以续接。新的尝试不恢复旧宽上下文会话或上一尝试扩读历史。旧 session 记录保留，不删除 Worker 会话或其他用户对话。
6. **材料证明。** 当前路由/身份/授权与本次实际披露的内容版本分开验证。移除新路径对全项目其他工单材料观测的依赖；实际披露的原始、继承材料和扩读材料仍须逐项验证。提交及发送阶段继续保留 provenance 和撤权保护。

同时替换新路径在模型调用前后、read/checkpoint 回调和提交处使用的宽材料 scope，不能只改最终 hash 比较。会话 key 和是否允许读取某类资料是不同概念；reader 的权限判断必须显式沿用原授权规则，不能因新会话 key 非空而意外放宽或关闭资源。

每个发送给模型的字段必须明确属于固定事件事实或可校验依赖；不能“仍给宽上下文，但从 hash 中删掉易变字段”。observedAt 如果用于说明事实观察时点，应明确属于该条事实的已保存观察，不能用重新采样时间制造新事实。

主要涉及：`src/index.mjs`、`src/runtime/coordination-context.mjs`、新增工作结果上下文模块、`src/runtime/turn-assessor.mjs`、`src/runtime/coordination.mjs`、`src/index.d.ts`、`src/harness/registry.mjs`；Codex/DSH/Cursor 的 adapter、示例和 fixture 同步声明及测试，不分别实现三套 stale 机制。

## 5. N2：提交、权限与 Outbox 边界

在同一 Store 事务中执行最终验证，全部动作验证成功后才写 Engine/Outbox 和事件 completed：

- 当前 owner token、event version/generation、暂停/停止状态、策略与合同身份必须有效。
- 重新核验本次初始投影及所有扩读依赖，产生可定位的冲突；新工作结果路径不再重算全项目上下文 hash。
- 目标换 domain/assignment、报告被替代、attention 已变化等情况，拒绝旧动作或按原期限有限重评。旧报告可以作为明确标注的历史事实说明，不能声称当前执行已完成或擅自开启新工作。
- 保留每种动作原有资格、原文和目标限制；跨工单 note/status 的目标必须先进入受控上下文，并检查材料流向。多动作任一失败全部回滚。
- 权限撤回、身份/目的地失效为不可自动重试的拒绝；公共 failureKind 增加 authority，结构化 code/retryable 保留。分类依次处理可信权限拒绝、预算耗尽、宿主证明的依赖变化、受支持的临时传输错误、未知 inspection；不让错误文案中的 stale 覆盖 AUTH/401/403，也不根据模型报告正文决定是否重试。
- 盘点现有普通 Error 形式的版本/策略/材料/恢复冲突，一并改为可信宿主类型；其他事件虽保留严格校验，也不能因移除字符串分类而丢掉正常有限重评。owner/generation 已失效的回调只被拒绝，不得记录成当前尝试的可重评冲突或覆盖新 owner 的状态。
- 格式纠错、扩读和自动重评共用原 deadline 和次数，不增加超时/重试次数，不靠重启续期。保持及时结果与清理时间的既有预算合同。
- 保留稳定 event/action/receipt ID、Feishu UUID、发送前授权及材料复核。事务内不发网络请求。投递失败或结果未知只沿既有 Outbox 处理，不重跑 Worker、Collector 入队、采集或 Flomo。

保留四种不同证据：业务成功、协调动作已提交、本地回执、飞书发送回执。只有平台实际送达证据才能写“飞书已发送”；平台回读不证明用户已读。

## 6. N3：统一状态与结构化诊断

引入统一事件完成/尝试结束处理，覆盖通用协调及明确路由成功分支；先归档证据，再清当前错误。

- `fail` 在同一事务保存有界的原因与冲突：event、attempt、generation、run、phase、failureKind/code、资源 ID、前后版本及 retryable。与代次校验一起提交，旧 callback 不能覆盖新尝试。
- 不再先 fail 再单独写 lastConflict；每次冲突进入历史，不仅保留最后一次。日志不包含材料正文、原始私聊正文或凭据。
- 新尝试区分运行状态与上次失败；成功清除当前 error/failureKind/lastConflict/nextAt，保留次数、历史、身份和 receipts。
- 次数或 deadline 耗尽归档为明确终止原因；不继续把先前 stale 显示为最终失败原因。
- SDK `coordinationStatus` 提供统一只读展示投影，CLI、HTTP、管理 UI 采用同一语义。旧 completed 中残留错误作为历史诊断呈现，不改写原历史，不补造当时未记录的字段。
- pending 但已停止当前尝试的重试等待，与正在处理的新尝试明确区分。UI 不因残留 error 把成功记录渲染成当前失败。
- `projectObserver` 当前不提供 coordination 查询，本轮不要求 Collector 读取私有库或增加一套状态同步接口来弥补展示问题。

主要涉及：`src/runtime/coordination.mjs`、`src/index.mjs`、`src/index.d.ts`、`bin/js-superagent.mjs`、`src/management.mjs`、`src/ui/app.js` 和对应文档/测试。

## 7. N4：旧状态、版本和迁移

新持久上下文合同与诊断语义采用 **schema 18** 作为旧写者屏障。实施时统一更新 Store 打开/写入检查、schema 升级、默认机器准备、只读 observer 支持范围、类型和技能准确矩阵；不能只改一个常量。若届时上游已占用该编号，整合时统一采用下一个编号并更新全部记录。

复用 `database-maintenance.mjs` 的一致备份、停止证明及事务升级；同时检查 `setup.mjs` 和 `upgradeRuntime()` 的返回类型。数据库 schema 与能力协议版本不同：现有 `materialCapabilities().schemaVersion === 15` 不因数据库升为 18 而机械修改，longrun 对材料能力的检查保持原合同。

- 停服并确认旧执行/协调进程退出后，通过 SDK 标准 upgrade 路径迁移；不由 Collector 或 skill 脚本直接修改私有事件。
- 旧 completed/recorded 保留，不重算、不补发；旧 failed/unsupported 不因升级恢复。
- 旧 pending 结果事件在下一次合法 begin 时采用新合同和新会话，保留原 ID、来源、attempts、cycleAttempts、deadline、nextAt 和已有回执。已有尝试过期则正常结束，不能重置额度来完成升级验收。
- 中断的活动尝试沿既有 owner/guardian 恢复规则处理；不伪造 attemptActive、删除锁或沿用旧回调。绑定新合同必须先验证旧 owner 已退出。
- 已提交但尚未送达的 Outbox 仍使用原 receipt、路由和材料证明；不重新生成文本或换 ID 发信。
- 删除上述工作结果事件的旧宽上下文执行分支；保留历史读取解释，不提供自动 fallback。其他事件的原处理路径因职责不同继续存在。
- 旧包拒绝写 schema 18。产生新输入、迁移后执行或外发事实后，不覆盖旧库或仅降级包；保全新事实并前向修复。

## 8. 测试与通过条件

| 场景 | 必须证明 |
| --- | --- |
| A 通知期间 B progress、新建、完成、近期事件增删 | A 一次协调提交，不发生无关 stale |
| 无关材料工单观测变化 | A 不受影响；实际依赖材料变化仍被发现 |
| 初始目标/报告和业务事实变化 | 结构化冲突或明确历史语义，不冒充当前成功 |
| 扩读目标、搜索新增/删除、缺失变存在、分页变化 | 读取依赖校验完整，不能绕过 |
| 跨事件和跨尝试模型会话 | 不恢复旧宽上下文；同尝试读取/纠错保持有效 |
| 默认材料、继承材料、内容更新、撤权及路由替换 | 提交前与发送前均保护；不泄露其他任务资料 |
| 无 ticketId、目标丢失、PR review、业务 blocked、notify+note/status | 原合法能力保留；不同生产者身份正确，缺目标不能降级 |
| ended 需要协调与仅 recorded；follow_up/operator/management/explicit | 只处理原需协调的事件；原动作边界、停止、答案、恢复无回归 |
| stale/transient 后成功，generic 与 explicit | 无当前错误；每次失败及次数仍可查，唯一动作/回执 |
| authority 与 stale 同时出现；预算耗尽 | 撤权优先、不自动重试；截止不被刷新，终止原因准确 |
| 多动作中途失败、旧 generation callback | 全事务回滚，迟到回调不能改当前状态 |
| 提交后崩溃、重复事件、发送失败/未知 | 不重复业务动作，不换 receipt/UUID，不重新入队 |
| 本地 sent、飞书 pending/failed | 查询和界面不声称飞书已送达 |
| schema 17 升级与旧包打开 schema 18 | 身份/历史/额度保留；旧写者明确拒绝 |
| 旧 completed、failed、pending 和中断尝试 | 查询无写入；不补发、不自动恢复，pending 不续期 |
| Codex、DSH、Cursor 与自定义 handleEvent | 同一宿主合同；缺失必要能力显式失败，不换执行器或走旧结果分支 |

先运行相关目标测试，随后执行 SDK 要求的类型、core、Node、SQLite、包边界与发布检查；在最低支持 Node 22.13 和当前 Node 24 验证。补充负例和故障注入，不以放松测试来消除原保护。Skill 运行自己的测试；longrun 运行与新 SDK 的实际集成测试，若有包修改则完成其规定检查。Collector 运行既有队列/适配和路由验收，确认核心未引入组件依赖。

## 9. 实施顺序与交付门槛

| 阶段 | 交付 | 进入下一阶段的条件 |
| --- | --- | --- |
| N0 | 合同、类型与失败回归 | 范围、历史报告语义、会话/依赖边界确定 |
| N1 | 事件投影、受限读取、会话和材料作用域 | 无关变化不冲突，相关信息不漏校验 |
| N2 | 事务提交与错误分类 | 权限/动作/Outbox/预算负例通过 |
| N3 | 状态归一化、逐次诊断、CLI/HTTP/UI | 成功和历史错误准确区分，诊断原子持久 |
| N4 | schema 与旧状态迁移、内置/自定义 Harness 合同 | 无旧结果执行 fallback，无历史重放 |
| N5 | 完整回归、组件文档和独立审查 | SDK 全部必需检查及干净消费者安装通过 |
| N6 | 正式发布、准确绑定和本机升级 | 来源可核验、停服备份、旧进程退出、恢复健康 |
| N7 | 用户新输入及自然批次验收 | 逐环节证据齐全，失败和人工恢复分别记账 |

N1/N2/N4 是一组完整的行为与安全边界，不能发布只有“去掉 hash”的半成品。N3 可独立开发，但整合后必须覆盖明确路由和通用协调；它不能代替 N1/N2。

组件公开文档使用通用合成示例；Collector 的业务事实与本机验收只留在本项目文档。SDK 更新 README、CHANGELOG、新工作结果上下文/诊断说明、`docs/explicit-routing.md`、`docs/execution-budget.md`、`docs/project-observer.md`、Harness 和升级文档。skill 在其源仓库更新 routing/context-facts/operations、准确兼容矩阵及测试，经正式安装更新本项目副本，不手改安装副本制造兼容。Collector 更新本计划入口、MIGRATION 和 VALIDATION，阶段状态写清楚，不把计划当成果。

## 10. 发布、采用和真实验收

用户已授权实施本计划。按以下顺序完成代码、验证、发布和部署，分别记录证据；真实新输入仍由用户发送。

1. SDK 从干净隔离分支实现，检查通过后按仓库要求走 PR、CI 和 GitHub trusted publishing，不从本地 npm publish。核验准确版本、integrity、来源证明、标签和干净消费者安装。
2. skill 更新准确兼容组合后发布；longrun 只有在 peer 范围或接口确实需要时发布兼容更新，不为了本问题改调度逻辑。新 schema 的 SDK observer 是 longrun 读取兼容验收的一部分。
3. 升级前盘点共享全局组件的所有使用者、在线任务和发送中的回执；待在途工作到安全边界，停止受影响服务并确认所属进程退出，保存一致备份。不能覆盖运行中全局包或复制孤立 SQLite 主文件充当完整备份。
4. 准确安装、标准重绑，仅在状态版本需要时执行 SDK 标准迁移，再恢复原运行意图；核对 App、操作者、来源游标、明确路由、材料授权、Worker/profile、业务队列及 `30 / 1800 / 30` 配置。新旧写者不共存；alpha.0→alpha.1 保留 schema 18，不再次初始化或迁移。
5. 按用户最新选择，真实链接由用户私聊发送，lark-cli 只读核验；不再把 CLI 用户发送 OAuth 当作验收前提。使用新网页和有足够语音的视频，连续发送以覆盖并发；不重放历史失败消息，不用 bot 自发消息代替用户入口。
6. 核对原消息→唯一工单→唯一 Collector job→入队通知。记录每次协调的合同、尝试与冲突；如果确有实际依赖变化，应可解释，而不是要求所有场景零 stale。
7. 等自然 30 分钟批次；视频必要时跨下一自然批次。分别核对字幕/ASR、正文入库、摘要门槛、Flomo API 回执、批次报告同步、唯一飞书发送及平台回读，不手动 collect/tick 冒充自然执行。
8. 保存观察时间与未完成项。没有新增链接、素材无可用语音、平台受限或尚未到下一批时，标为待验收/业务限制；不通过补发或改数据制造通过。若需人工恢复，另记录授权和恢复事实，不计作自动链路成功。

完成标准：组件回归、准确安装、状态语义、权限/幂等和真实链路分别有证据；Collector 核心与业务调度无耦合新增，原队列和历史没有重放。当前两条已入队样本的后续业务验收属于此前在途验收，不因本计划自动重试或重新创建。

## 11. N7 补充：同一执行提交结果后的清理边界

四条真实结果通知的冲突记录均可精确重建：目标卡片只改变 running/completed 就匹配 previous/current 两个版本。结合已发布代码的执行锁优先级，定位到终态结果提交与同一 producer 清理退出的交叠；历史锁已释放，不补造当时进程时序证据。

SDK PR #39 仅对已核实的终态 Worker 锚点、原 domain/assignment/run、`resultCommitted=true` 且没有保留后台工作的执行占位作结果通知投影处理。扫描同工单所有 lane，其他执行仍显示 running；取消、失败、等待等业务优先级沿用原逻辑。公开执行观察、权限、材料、实际扩读、动作事务及 Outbox 校验不变。没有扩大重试次数或新增 Collector 私有状态读取。

新增 17 项回归，完整 CI 2039 项及最低 Node 合同 225 项通过；正式发布、准确消费者、本机停态零数据差异及后续验收详见 [VALIDATION.md](VALIDATION.md)。本补丁只升级 SDK 和 skill，longrun 原发布包不变。

## 12. alpha.2 真实验收进度

接单分支字段合同及纠错诊断补丁已作为 SDK **0.18.0-alpha.2**、skill **0.11.2** 发布并在本机采用；longrun 仍为 **0.2.0-alpha.8**。升级后用户连续发送的新网页与新视频均首次接单、各新增一个 Collector job，入队结果和首批报告均首次协调完成，无历史 stale；接单、入队和首批批次通知均经平台回读。网页已在自然批次完成新入库及真实 Flomo 发送。

视频本轮新 ASR 技术执行完成，但 26.36 秒素材仅得到一段 9 字符转写；用户确认原视频无语音，因此这是无效 ASR 文本，**内容质量未通过**。用户选择继续原流程后，第二自然批次保存了该正文及来源信息，摘要因过短失败，Flomo 未发送；批次报告首次协调成功，平台回读准确说明这些结果，无 stale。执行成功不替代内容验收。用户随后授权 Archive 修复无语音过滤，隔离验证与原样本结果分开记录；Collector 与组件保持解耦，业务频率仍为 30 分钟。详细时点和证据见 [VALIDATION.md](VALIDATION.md)。
