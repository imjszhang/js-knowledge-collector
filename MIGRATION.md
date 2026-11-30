# 从 OpenClaw 迁移到标准 Project Agent

本项目使用 js-superagent-skill 的原生飞书通道、工单、隔离 Worker、受信命令 profile 和操作者通知；周期工作通过 js-longrun 的宿主业务路由执行。不会另起飞书监听器，也不依赖 Worker 自动继承桌面的 MCP 插件。

2026-11-30 13:35:14（北京时间）已采用 SDK `0.18.0-alpha.1`、longrun `0.2.0-alpha.8`、skill `0.11.1`，保留 schema 18。工作结果通知由 SDK 校验相关事件与实际读取的信息，并区分同一执行已提交结果后的进程清理；Collector 不解释或恢复组件的 stale，也不读取其私有状态。停服一致备份和标准重绑后，SDK 全表与 Collector 业务基线无变化；此次补丁不再初始化或迁移状态。旧事件、Outbox、业务队列、权限和知识保持，原成功记录的错误只作历史展示。采集仍每 30 分钟，报告核对仍每 30 秒；升级不重放旧请求。验证详情见 [VALIDATION.md](VALIDATION.md)。新输入验收由用户本人向机器人私聊发送链接，已完成的旧版本样本与补丁验收分开记录。

```mermaid
flowchart LR
    A[飞书明确收藏请求] --> B[Superagent 短接单工单]
    B --> C[knowledge-intake 受信命令]
    C --> D[(SQLite 采集队列)]
    C --> E[原通道回复已入队]
    F[js-longrun 每 30 分钟检查] --> G[冻结一批并串行采集]
    D --> G
    G --> H[(原文章库与批次历史)]
    H --> I[短报告工单]
    I --> J[Superagent 原生操作者私信]
```

## 边界

- 入队只保存请求。批次启动时冻结成员；本轮运行时的新链接下轮处理，每个任务每轮最多尝试一次。
- SQLite 原子领取和租约保护多个入口；旧持续 worker 在 scheduled 模式被拒绝。调度允许恢复中断的同一批，不能并行开两批。
- 每轮结果冻结在 `collection_batches` / `collection_batch_items`。采集失败、摘要失败、Flomo 不确定分别呈现；发送状态不确定时不自动重发。
- js-longrun 定时器负责唤起；业务路由负责 30 分钟到期判断。机器休眠会延迟，不补跑积压的多个时间槽。`timeZone` 用于展示，实际间隔按时间戳计算，不是固定整点 cron。
- `collection-schedule.db` 只保存业务到期时间和报告回执，采集任务唯一来源仍是 `jobs.db`。报告提交结果不明时保持待核对，凭精确 hostReference 恢复，不盲目再发一张工单。
- 已有报告的状态通过公共只读 observer 和 longrun 通用 `reconcile` 路由同步。文件事件只作快速提示，独立 30 秒核对补偿静默遗漏；它不会调用采集、转写或 Flomo，Collector 核心不依赖这套组件。
- 组内即时入队回执与批次汇总不同；批次汇总发给配置的项目 operator，未实现任意群群发。工单完成不等于消息已送达，后者查 Superagent replies 诊断。
- `tags`、`note`、`autoTags` 保留在任务和批次快照，不新增文章标签表或自动打标能力。

## 安装与绑定

当前核验并部署组合：skill `v0.10.0`，js-superagent `0.17.0-alpha.0`，js-longrun `0.2.0-alpha.7`，飞书 SDK `1.76.0`。本机于 2026-11-30 **01:46:21**（北京时间）完成停服备份、准确发布包替换及公开预算配置迁移，状态 schema 17，保留原 `routingMode: explicit`；Superagent 与 longrun 均 healthy。来源记录在 `.agents/skill-sources.json`，发布、状态比对和验收分别见 [VALIDATION.md](VALIDATION.md)。采集仍为每 30 分钟，原生 tick 1800 秒、独立状态核对 30 秒；停服点的队列、批次、回执、知识、身份和业务配置均保留。绑定保存于用户运行目录，不提交到 Git。

上一轮的网页自然批次、入库、Flomo 和批次通知成功，以及视频未入队、通用结果通知 stale 的历史事实保留。阶段预算版本移除了阻断视频首次工具调用的旧 60 秒窗口，不自动恢复历史请求，也没有将通用结果通知 stale 纳入该预算修复。

2026-11-30 用户改为本人私聊发送新网页和视频，二者均成功入队，入队通知已平台回读；网页结果协调两次 stale 后成功，视频结果协调首次成功。lark-cli 用户发送 OAuth 不再是验收前提。09:06（北京时间）的只读观察仍为两项等待自然批次，不能据入队通知宣称已转写、入库或推送 Flomo。新的 [结果通知 stale 修复计划](COORDINATION_RESULT_STALE_PLAN.md) 尚未实施，后续按其标准升级及独立验收，不修改业务周期。

明确请求路由、stale 依赖校验、进程清理和执行阶段预算由 SDK 实现；longrun 仅调整公共 peer 兼容，Collector 核心没有改动。Collector 通过公开配置采用，自己的队列、批次与 Flomo 不依赖组件内部实现。新正式绑定下完整回归 **172/172**、`test:routing` **1/1** 通过且无跳过。后者在临时项目调用实际固定入队命令，核对队列 ID、Flomo 默认/显式关闭、消息重放和报告权限；旧 SDK 会明确失败，不静默跳过。它不运行采集、真实模型或外发消息。

首次采用明确路由时，在服务停止且已有一致备份后，通过公开 `configureCoordinator({ routingMode: 'explicit' }, { expectedRevision })` 切换；读取当前 `coordinatorStatus().settings.revision`，不重写原 assessor、策略或业务配置。此操作要求支持 version-1 路由的 assessor；该合同从 schema 16 引入，当前组合使用 schema 17，切换路由不会降低 schema。普通安装不自动启用明确路由。新路由回执只证明已建工单，Worker 读到 `knowledge.receipt.json` 的成功结果及任务 ID 后才证明已入队。采集仍等待自然 30 分钟批次，报告状态独立每 30 秒核对。旧失败工单不因升级自动重试。

```sh
npm ci
npm install -g js-superagent@0.17.0-alpha.0 js-longrun@0.2.0-alpha.7 @larksuiteoapi/node-sdk@1.76.0
node .agents/skills/js-superagent-skill/scripts/components.mjs --project "$PWD" bind --source global
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" init --workspace auto --driver codex-app-server --codex-path /absolute/compatible/codex
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" upgrade
node adapters/configure-superagent.mjs --config /absolute/config.json --codex-path /absolute/compatible/codex
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" knowledge sync
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" setup check --check-connections
```

以上命令为首次部署示例，普通安装的路由仍为 legacy；明确路由按上文的公开修订接口单独启用。首次部署的 CLI `init` 不用于重建已有项目。升级共享包前停止受影响服务、核验退出并一致备份，再用原绑定正式卸载服务注册；准确版本安装完成后以 `bind --source global --replace` 重绑，按原 wrapper、环境及参数重装，核验状态后恢复原运行意图。首次 `init` 不代表观察能力已经就绪，仍须通过公开 `upgrade` 完成所用版本要求的状态与身份升级（当前 schema 17）后再同步技能知识，不能手改 schema 或技能兼容表。

Codex 必须支持 Superagent 要求的隔离能力。实测 Homebrew Codex 0.135.0 缺少 `plugin_discovery_prefetch` 标志，模型调用前即被拒绝；本机 ChatGPT 附带的 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex` 0.171.0-alpha.13.2 已通过隔离入队实测。其他机器以实际能力检查为准，不移除隔离要求。

setup 使用公共 SDK 修订接口，配置固定的 `knowledge-intake` profile、Worker 的业务合同，以及项目运行目录 `knowledge/project.md`（已有文件保留）。后台使用技能的 `project-agent.mjs` 包装入口在启动前同步协调者知识。原生 worktree 来源于已提交版本；入队脚本由受信 profile 的绝对路径指向宿主安装，不依赖未提交代码出现在 worktree 中。

## 阶段预算迁移（2026-11-30 已部署）

skill `0.10.0`、js-superagent `0.17.0-alpha.0`、js-longrun `0.2.0-alpha.7` 均已正式发布、核验并在本机采用。本次通过公开修订接口将 jobs settings revision 5→6，删除旧字段，推进 schema 16→17；以下步骤保留为同类部署的维护流程。部署健康与真实采集验收分别记录。

SDK 移除从作业管理器创建时开始倒计时的 `limits.maxDurationMs`。新执行只有阶段明确的限制：本轮有效执行预算、命令从进入启动阶段计算的 profile 超时（包含启动与归属登记）、允许跨轮任务的后台收尾期限和人工预览 lease。Collector 核心不接入这些时钟；接单命令仍只保存业务队列并返回回执，profile 超时保持 30 秒。

新配置使用 `backgroundTimeoutMs` 和 `maxPreviewTtlMs`，默认各 1800000 毫秒；它们不决定采集周期。迁移将旧 `maxDurationMs` 删除，新后台收尾期限使用默认 1800000 毫秒，原值单独保存为 `maxPreviewTtlMs`，避免无意放宽已有预览权限。旧作业、失败记录及已经保存的绝对 `deadlineAt` 不会被重写。运行时没有旧预算模式开关；新旧字段混合的配置需要先检查，迁移不会猜测覆盖。

部署时：

1. 先盘点共享 SDK 的使用者和在途任务，停止受影响服务并确认进程归属已经清理；保留业务配置、SDK 状态、绑定、服务注册和队列/回执的一致备份。
2. 仅在候选已发布且完整性、准确组合测试通过后，更新 skill 与组件，使用标准绑定重绑，保留原 wrapper、环境、App、策略、操作者及运行意图。不重跑首次部署的 CLI `init` 或完整 `configure-superagent.mjs`；迁移为公开配置写入打开既有运行时，不重建项目身份。
3. 在停止状态用以下只读预览检查预算差异，再把输出中的 revision 传给 apply。预览只调用 SDK 公开 observer；apply 只通过 `configureJobs` 变更预算配置并推进 schema 17，不重配 executor、profile、提示词或知识。

```sh
node adapters/migrate-managed-jobs.mjs
node adapters/migrate-managed-jobs.mjs --apply --expected-revision REVISION_FROM_PREVIEW
```

4. 重复预览应返回 `unchanged`。核对固定入队命令仍为 30 秒、原 profiles/paths/并发/深度/子执行器不变，既有 deadline 与通知事实未重写，然后按原运行意图恢复服务。
5. 核对 `schedule.intervalMinutes=30`、原生 tick 1800 秒、报告 reconcile 30 秒、原 `nextDueAt` 不变。用新请求验证实际入队与自然批次；升级不自动重放旧视频、重转写、重发 Flomo 或历史通知。

schema 17 是新写者屏障，旧 SDK 不能继续写入。恢复服务前且尚无新事实时，可按一致备份回退整组版本、绑定和状态；收到新输入或形成外发事实后，不能直接覆盖旧数据库或只降级 npm 包，需要保留新事实并采用受支持的前向修复。知识同步能识别 schema 17 不代表自动迁移或可安全降级。

## 独立配置

复用已有 `dbPath`，不复制或清空文章库。例子：

```json
{
  "dbPath": "/absolute/existing/data.db",
  "dataDir": "/absolute/private/knowledge",
  "worker": { "mode": "scheduled", "maxAttempts": 3, "leaseMs": 30000 },
  "schedule": { "enabled": false, "notify": false, "intervalMinutes": 30, "timeZone": "Asia/Shanghai", "batchLimit": 100 },
  "flomo": { "defaultEnabled": false }
}
```

保留实际 `llm`、`remote`、`browser` 和 `flomo.apiUrl` 配置，私有配置文件权限设为 0600。宿主适配器只读取 profile/service 固定的绝对 JSON 配置，不接受 Worker 环境变量覆盖数据库和输出路径；需要的凭据必须在该受信配置内。CLI/MCP 仍保留原环境变量覆盖合同。

`flomo.defaultEnabled` 是飞书入队的已保存默认授权；原 OpenClaw `defaultFlomo` 可显式迁入此字段。单条请求 `flomo:false` 优先。默认未开启，不因存在 Webhook 自动推送。

## 旧队列迁移

1. 停止本项目旧消费/定时入口，确认没有在途写入；不要停止其他项目的 worker。备份独立配置与队列库，旧文章库继续原路径使用。
2. 只读预览，原队列可能位于旧 workspace 的 `.openclaw/link-collector`。旧配置默认推送选择必须显式提供，不能把 `flomo:null` 猜成 false。

```sh
node cli/migrate-queue.js --config /absolute/config.json --queue-dir /absolute/old/link-collector --default-flomo true
```

3. 核对输出的 sourceDigest、计数、已有成功任务对照和待复核项。正式导入绑定这份源摘要：

```sh
node cli/migrate-queue.js --config /absolute/config.json --queue-dir /absolute/old/link-collector --default-flomo true --apply --expected-digest PREVIEW_DIGEST
```

导入保留原文件，另存私有源快照和 manifest；事务保存导入身份，重复执行返回原结果。源变化后拒绝再次追加，需另行核对。历史归档不复活；inbox 与批次中的重试副本合并。旧 processing 进入 `needs_review`。对已有成功任务，仅在时间、文章记录和实际选项证据一致时关联完成事实；Flomo 等差异进入待复核并保留采集检查点，不改写原成功任务。

```sh
node cli/knowledge.js queue-list --status needs_review --config /absolute/config.json
node cli/knowledge.js job-status JOB_ID --config /absolute/config.json
node cli/knowledge.js queue-review JOB_ID --action cancel --reason "已核对原完成记录，结束旧请求" --config /absolute/config.json
```

确需重试时用 `--action retry` 并说明理由，默认关闭 Flomo；只有确认尚未发送且继续要求推送才显式加 `--flomo true`。保存过的采集检查点会复用。标签/备注可通过 queue-update 修改，已冻结的批次不可编辑。

## 飞书与服务

先选择本项目专用 App；复用旧机器人前必须确认它已退出原项目且专用于本项目。不要猜多个旧账号中的一个，也不要把密钥放进仓库或对话。按上游 [飞书接入](.agents/skills/js-superagent-skill/references/feishu.md) 核对 App、租户、机器人 open_id、目标群、允许成员 open_id，以及 bot 的权限和真实历史读取。

飞书配置通过 SDK `configureV2({feishu: ...})`；本版没有 `--feishu-*` CLI 配置参数。必须配置 `appSecretPath` 私有文件、真实 `chats`、精确 `policy.sourceRows` 和允许成员。群入口使用 group/mentions，本文后面给出了私聊 p2p/all 的配置。操作者私信还需 `operator.openId`、Codex assessor 和 `workflowMode:"continuous"`。不能只配置 operator 而留空 chats；私信历史补收需将获授权的真实 p2p chat 列入配置。

将以下两个对象分别保存为私有 JSON，替换示例标识。密钥文件仅存 App Secret 原文，权限 0600；用户 ID 为此 App 下的 open_id。

```json
{
  "feishu": {
    "enabled": true,
    "appId": "cli_PROJECT_APP",
    "appSecretPath": "/absolute/private/feishu-app-secret",
    "botOpenId": "ou_BOT",
    "tenantKey": "TENANT",
    "chats": [{ "chatId": "oc_GROUP", "type": "group", "mode": "mentions" }],
    "operator": { "openId": "ou_OPERATOR" }
  }
}
```

```json
{
  "workflowMode": "continuous",
  "assessor": { "driver": "codex-app-server", "executable": "/absolute/compatible/codex" },
  "policy": {
    "mode": "off", "rules": [],
    "sourceRows": [{
      "id": "knowledge-feishu-group", "source": "feishu",
      "scope": { "tenantKey": "TENANT", "chatId": "oc_GROUP" },
      "actors": ["ou_OPERATOR"], "bots": [],
      "admission": { "listedUnaddressed": "ignore", "unlistedAddressed": "ignore", "unlistedUnaddressed": "ignore" }
    }]
  }
}
```

`policy.mode:off` 关闭推断式观察；列名真人 @ 的显式准入仍有效。先通过 `feishu binding status` 核对 App 专属归属并停止本项目服务，然后在项目目录调用公开 API：

```js
import fs from 'node:fs';
import { importComponent } from './.agents/skills/js-superagent-skill/scripts/components.mjs';
const sdk = await importComponent(process.cwd(), 'js-superagent');
const agent = sdk.createProjectAgent({ projectRoot: process.cwd() }).init();
try {
  agent.configureV2(JSON.parse(fs.readFileSync('/absolute/private/feishu.json', 'utf8')));
  agent.configureCoordinator(JSON.parse(fs.readFileSync('/absolute/private/coordinator.json', 'utf8')),
    { expectedRevision: agent.coordinatorStatus().settings.revision });
} finally { await agent.stop(); agent.close(); }
```

这段代码用于明确配置，不能作为只读诊断。然后用上游技能包装入口 `knowledge sync` 和 `setup check --check-connections` 核验。飞书开放平台还需 bot 读取群历史、私聊及发送消息权限、长连接消息事件与卡片回调，发布并完成审核后进行真实链路验收。

在已核验的 js-superagent `0.15.0-alpha.19` 及 `0.15.0-alpha.21` 中，`setup check` 的 `feishu-policy` 仍读取旧 `policy:current`，可能对通过 `configureCoordinator` 正确保存的准入行误报缺失。用公开 `coordinator status` 核对实际 `settings.policy.sourceRows`，再结合原生服务健康和真实消息验收判断；不要手写旧状态或修改共享包只为消除警告。

仅使用操作者私聊时，可以把 `chats` 配为真实的 `{ "chatId": "oc_PRIVATE_CHAT", "type": "p2p", "mode": "all" }`，sourceRows 同样精确限定这个会话和操作者。它同时提供私聊历史补收，不需要为了满足非空 chats 而创建一个无用群。通过已授权的连接测试消息可以取得实际 `chat_id`，同 App 的消息详情 `sender.tenant_key` 可核对租户；不必只为读取该标识额外申请企业信息权限。私聊不需要群历史权限，但消息历史读取仍应以 bot 身份实际验证。操作者表单/按钮回调另行验收，普通消息接通不代表卡片回调已经接通。

先安装，安装不会启动：

```sh
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" service install
node adapters/longrun.mjs --config /absolute/config.json service install --interval-seconds 1800 --reconcile-interval-seconds 30 --open-rounds true
```

longrun wrapper 会固定自身入口、项目路径、配置路径和绑定的 Node；不能替换为没有业务路由的通用 CLI。js-longrun 从 `0.2.0-alpha.4` 起支持通用任务 `intervalMinutes` / `minIntervalMinutes`，最小 5 分钟，并兼容原小时字段；`0.2.0-alpha.5` 增加独立报告状态核对。本项目的采集业务路由继续使用 `schedule.intervalMinutes:30`，原生业务 tick 间隔为 1800 秒，状态核对为 30 秒。

完成飞书实测后设置 `schedule.enabled:true`；需要操作者批次通知时同时设 `schedule.notify:true`。然后：

```sh
node adapters/longrun.mjs --config /absolute/config.json enable knowledge-collection
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" service start
node adapters/longrun.mjs --config /absolute/config.json service start
```

首次启用后下次定时检查可处理当前待处理队列。仅本机采集也可以关闭 notify 独立启用；飞书未配置时不能声称聊天入口已可用。

## 运维与验收

```sh
node cli/knowledge.js queue-status --config /absolute/config.json
node cli/knowledge.js batch-list --config /absolute/config.json
node adapters/longrun.mjs --config /absolute/config.json status knowledge-collection
node adapters/longrun.mjs --config /absolute/config.json service health
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" service health
node .agents/skills/js-superagent-skill/scripts/project-agent.mjs --project "$PWD" diagnostics replies
```

日常暂停后续批次：`longrun.mjs ... pause knowledge-collection`，当前项目处理完成后停；恢复使用 `resume knowledge-collection`。`service stop` 停止该后台并关闭自动启动，`service start` 才重新启用。停止 longrun 不会撤回已提交的报告工单。

暂停或禁用采集不会阻止 watcher 核对已有报告；`notify:false` 阻止新报告提交，已提交报告的回执仍继续核对。核对失败与采集失败分别显示：心跳存活不等于状态新鲜，健康检查会分别呈现事件源错误、完整核对时间和派生同步结果。数据库身份变更或观察会话失效会进入原 CLI 的排空退出及服务重启流程；缺库、身份冲突仍需公开恢复，不能用诊断 `.init()` 补建。Collector 不增设另一条轮询循环。

`node cli/batch.js --config ...` 是明确手动处理一批，绕过到期判断；不要为状态查询执行它。`LONGRUN_OPEN_ROUNDS=1 node adapters/longrun.mjs --config ... tick knowledge-collection` 会检查业务是否启用和到期；手动 tick 通过不等于系统定时器已经验证。

验收应包含一次飞书多链接消息 → 仅入队回执 → 系统定时触发 → 冻结批次 → 原文章库保存 → 操作者实际收到报告，并在采集中追加链接验证它进入下一批。当前自动测试使用隔离目录，不操作个人文章或发送外部消息。

回退前停止两个新服务。若新队列尚无业务写入，可恢复备份配置；有新任务/答案/发送事实时先对账，不覆盖 SQLite、不恢复旧 JSONL 后直接重跑。旧 OpenClaw 代码保留用于兼容，不是新部署依赖。
