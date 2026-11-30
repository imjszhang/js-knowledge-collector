# 2026-11-28：Superagent / longrun 迁移验收

以下保留各阶段当时的状态；历史段落中的“尚未采用”或“待恢复”不代表当前状态。已部署基线见“alpha.23 本机采用与通知验收”；本轮明确路由的候选验收单独记录，不代表已替换部署。

以下是本次源码部署的结果；本文后面的插件安装记录属于此前独立验收，缓存插件没有被本次自动替换。

- `npm test`：130 项通过，覆盖有限批次、租约竞争/恢复、多链接事务幂等、入队与采集分离、旧 JSONL 迁移、已有成功记录对照、待复核处置、CLI/MCP 和上游业务路由。
- `npm run test:plugin`：2 项通过，真实独立安装、MCP 工具发现（18 项）、升级保留数据及可执行入口均通过。
- 真实隔离 Codex 工单：调用原生 `js_superagent_job_start` 执行固定 `knowledge-intake` profile，2 条虚构链接保持 pending、attempts=0；工单完成、无文章库、未接飞书、未外发消息。
- Homebrew Codex 0.135.0 不支持上游必需的隔离标志；已选用通过真实工单验收的本机 bundled Codex 0.171.0-alpha.13.2，未放松隔离策略。
- 初次隔离部署检查时，js-superagent 与 js-longrun 后台都实际启动到 healthy；当时 schedule.enabled=false，未触发采集，检查后均停止。随后完成下面的正式私聊部署。
- 实际旧队列：157 行归并为 146 个逻辑记录，133 条历史保留；13 个目标均已有真实文章，Flomo/元数据差异导入 needs_review 并附采集检查点，原 13 个 succeeded 不变。无 pending、无重抓、无 Flomo 发送。
- 旧采集插件已禁用；原 JSONL 保留，配置、队列库及源快照位于用户私有迁移目录。其他项目服务未停止。
- 已通过 lark-cli 新建项目专用 `js-collector` App，配置创建者本人的私聊为采集入口，限定租户、真实 p2p chat 和操作者身份；没有复用其他项目 App 或新增事件消费者。
- 已获授权并成功发送一次固定内容的私聊连接测试；同一 App 的 bot 身份实际读取了该消息和私聊历史，核验了租户身份。发布配置包含 WebSocket 和 `im.message.receive_v1`，所需私聊读取与机器人发送权限已生效。
- 2026-11-28 18:50（Asia/Shanghai）正式启用：Superagent 原生飞书 live/history 均健康；longrun watcher 与兜底定时器已加载，整体 healthy。`schedule.enabled/notify` 均为 true，每 30 分钟检查一批，上限 100 条；首次系统检查预计 19:20，休眠或退出登录可延后。
- App Secret 由准确版本的官方 lark-cli 凭据读取代码复制到用户私有文件（0600，父目录 0700），未出现在命令输出或仓库中；CLI 原凭据存储未改动。
- `setup check` 的 `feishu-policy` 在 js-superagent 0.15.0-alpha.19 中存在误报：检查器读取旧 `policy:current`，实际运行使用 `coordinator:settings.policy`。已通过公开 `coordinator status` 核对精确 sourceRows；未手改状态库或共享包消除告警。
- 随后完成真实单链接验收：用户私聊发送知乎链接，原生协调者建单并持久入队；19:20 系统定时器启动采集，19:22 正文与摘要完成，Flomo 状态 sent；19:23 批次通知由原生通道发送，并从飞书私聊历史读回。真实多链接、卡片回调仍待验收。

组件为 js-superagent-skill v0.8.2、js-superagent 0.15.0-alpha.19、js-longrun 0.2.0-alpha.3、飞书 SDK 1.76.0。复验从 [MIGRATION.md](MIGRATION.md) 的步骤进入；不要依赖临时目录或随机工单 ID。

## 2026-11-28：分钟间隔版本发布与本机升级

- js-longrun PR #5 与 js-superagent-skill PR #18 已合并，分别发布 `0.2.0-alpha.4` 和 `v0.8.3`。longrun 通过 GitHub trusted publishing 发布至 npm alpha，registry archive integrity 与工作流产物一致，来源证明绑定发布提交；干净消费者验证两包签名与 attestations。
- 发布检查覆盖 macOS/Linux、Node 22.13.0/24，分钟配置与旧小时定义兼容通过。准确 js-superagent `0.15.0-alpha.19` 的材料与宿主事实集成通过。技能候选检查 58 项通过。
- 本项目升级至 skill `v0.8.3`、longrun `0.2.0-alpha.4`，组件绑定无漂移，原宿主 wrapper 继续处理采集路由。`schedule.intervalMinutes=30`、后台 `intervalSeconds=1800`，采集与批次通知均启用。
- 停止并确认原进程退出后，在用户私有升级目录保存配置、身份、队列、调度、文章库与运行状态备份。升级后项目身份、配置、知识、队列和调度记录与备份一致；Superagent 原服务参数逐项一致。
- 升级后的 `npm test` 130 项全部通过。Superagent 和 longrun 均 healthy，飞书实时连接 ready、私聊历史读取 healthy。队列 succeeded=14、needs_review=13，pending/running=0。

# Codex 接入验收记录

版本：1.1.0。验收日期：2026-09-13。环境：macOS arm64、Node 24.18.1、Codex CLI 0.135.0。

## 计划完成映射

| 阶段 | 实现及证据 |
|---|---|
| P0 基线 | 改动前原 28 个测试全部通过；原 CLI / HTTP / OpenClaw 的回归继续保留 |
| P1 共享核心 | runtime-config、knowledge-service；外部缓存目录、每请求 LLM 配置、摘要状态、原子去重、HTTP PATCH；配置和采集集成测试 |
| P2 CLI / Skill | JSON CLI 与独立 Codex skill；独立代理实际验证阅读链接不收藏、立即入库、后台状态如实反馈 |
| P3 MCP | 10 个工具，官方 SDK 客户端通过真实 stdio 子进程调用；本地和认证 HTTP 数据源生命周期测试 |
| P4 任务 | 独立 SQLite jobs、worker 心跳与租约、终止恢复、重试上限、Flomo 检查点；实际杀死进程测试及 HTTP LLM/Flomo 夹具 |
| P5 打包 | 插件清单与 skill 验证通过；仓库外复制、独立 npm ci、含中文/空格路径、启动器、可执行软链接及重装保留数据测试 |
| P6 验收 | 83 项核心/兼容/MCP 测试、2 项包安装测试通过；真实 Codex 对话完成三篇文章、检索、全文读取、导出和后台任务 |

## 可复现命令

```sh
npm ci
npm test
npm run test:plugin
npm audit --omit=dev
npm run build:plugin
node dist/js-knowledge-collector/scripts/launch.mjs setup
npm run test:codex
git diff --check
```

`test:plugin` 会联网从注册表安装锁定依赖。`test:codex` 需要本机已登录的 Codex CLI，会使用账户模型额度；创建临时配置、网页和文件，启动测试 worker 并在结束后关闭。它不使用生产数据库、LLM 或 Flomo。

非交互 Codex 会把需要人工确认的工具调用取消。验收脚本仅在本次临时进程中为采集/入队测试工具设置预批准，不写用户 Codex 配置。插件本身保留真实工具写入标注及用户审批设置。最初两次非交互验收因此未完成写入；调整测试进程配置后的验收成功。

## 真实对话证据

成功运行的临时证据保存在本机私有验收目录；公开记录不包含个人目录或随机任务标识。

- `events.jsonl`：真实 `knowledge_collect/search/get/export/enqueue/job_status` 调用及结果。
- `answer.md`：Codex 的验收回复。
- 临时 SQLite 文章数量为 3；导出 Markdown 存在。
- 后台任务达到 `succeeded/completed`。
- 当前搜索范围是标题和摘要；测试内容仅正文包含 MCP 时返回 0 条，改按标题“本地”搜索得到 1 条并读取正文。未声称支持全文或向量检索。

测试夹具允许清理，复验请重新运行脚本，不依赖这些随机 ID。

## 边界

本次验证了 macOS 本地源代码包安装；未声称已经在 Windows/Linux 真机验收。JS Eyes 登录态、真实第三方网站、真实 LLM 和 Flomo 账户未纳入自动化验收；对应链路使用本地 HTTP 夹具验证，诊断会区分 SDK 安装与浏览器连接状态。未发布到公开市场，未安装系统常驻 worker。

## 本机安装

已使用 plugin-creator 默认个人 marketplace 流程创建登记，并执行 `codex plugin add js-knowledge-collector@personal`。

- 源插件位于用户私有插件目录；安装缓存对应 `personal/js-knowledge-collector/1.1.0`，登记在用户的个人 marketplace。
- 已从安装缓存执行 doctor，使用独立临时数据目录，数据库可用。未修改已有知识库或启动常驻 worker。
- 发行包：`dist/js-knowledge-collector-1.1.0.tgz`（源代码包，不含 node_modules；目标机器需 setup）。


## 2026-11-28 多平台视频接入

- collector 完整测试 146/146、插件可移植安装测试 2/2 通过；archive 完整测试 83/83 通过。
- 隔离字幕验收：生成本地 MP4 → archive 归档及 VTT → collector 提交任务 → archive prepare-worker → collector 入库；重复采集复用同一知识记录。
- 隔离语音验收：生成英文测试音视频，通过真实 yt-dlp 下载本机 HTTP 视频，真实 ffmpeg 提取及本机 Whisper（明确 en）转写；collector 第一批等待视频且完成另一条内容，第二批取回文本并完成入库，第三批无任务。摘要与 Flomo 使用本地模拟 HTTP 端，Flomo 收到一次请求；没有向生产 Flomo 或飞书发送测试内容。
- 回归覆盖：超过 maxAttempts 的正常等待、跨批次数据库重开、租约隔离、取消、批次快照、批量上限下的公平领取及已提交视频路由冻结。
- 已部署本机 archive prepare-worker LaunchAgent，collector 绑定本地 archive CLI；飞书入口已恢复，长期任务仍 enabled / intervalMinutes=30，定时入口 intervalSeconds=1800。
- 本机 Whisper 默认中文，生产保持显式 zh；auto 不能保证后端自动检测。视频号 MCP 只读连通检查 available=true。
- 此阶段未做所有外部平台逐一真实下载；随后的视频号真实链路验收见下一节。平台登录、cookies 和下载器支持仍是运行条件。

## 2026-11-28 视频号真实链路验收（北京时间）

本节保留真实观察结果；用户消息、私聊、任务和知识记录的内部标识只保存在本机运行记录中，不作为公开复验参数。

- 21:22 用户在机器人私聊提交视频号分享链接，原生入队回执成功，保存 `video:true / flomo:true`。
- 21:23 第一个定时批次交给 archive；飞书准确报告 `waiting:1`。
- 下载完成（10,401,297 字节）；macOS Downloads 授权等待由用户点允许解除，未绕过权限。
- archive 准备任务达到 `succeeded`；Whisper 中文正文 407 字、41 段时间戳，非仅视频简介。
- 21:53 原定下一批自动领取，未手动 tick/process-batch。
- 21:56:18 知识记录入库，随后通过 `get` 实际回读正文、摘要、digest 与归档引用。
- 21:56:19 Flomo 返回 HTTP 200 / `code:0` / `message:已记录`，已持久化 `result.flomoReceipt`。只有一次正式推送，无自动重发。
- 21:56 原完成通知已送达，但错误沿用初始 `queued` 视频检查点，造成一句“不能确认转写”的错误提示。修复报告优先采用已保存转写结果；完成检查点原子同步视频任务状态；旧记录查询依据匹配的已保存结果展示成功，不改写历史等待批次快照。
- 21:59 通过同一原生报告工单更正，实际回读飞书消息确认转写、入库、摘要和 Flomo 均成功；没有重跑采集或 Flomo。
- 每 30 分钟计划保持。此验收证明处理与送达链路，不代表逐字转写准确性或视频陈述的事实核查。

## 2026-11-28 提交前回归

Flomo 成功判定收紧为 HTTP 2xx 且业务码 `code:0`；持久化回执只包含 HTTP 状态、业务码、回执时间和可用的消息/memo ID。非零业务码、非 JSON 响应和发送结果未知均不自动重发。离线测试验证业务错误不会报告成功、真实服务到队列的回执保存，以及一次发送后不会重复投递。

通知回归覆盖完成状态替代初始 `queued`、任务 ID 匹配、租约隔离和历史等待快照保留。自动化测试使用隔离数据及本地 HTTP 夹具，不重新采集用户链接或向真实飞书/Flomo 发送内容。

- `npm test`：151/151 通过，包含通知状态与 Flomo 回执修复后的全部回归。并行依赖安装曾触发短租约夹具超时；将该测试租约放宽至 1500 ms、等待延长至 3200 ms 后通过，仍覆盖跨越两次租约的续租，生产租约配置不变。
- `npm run test:plugin`：2/2 通过，覆盖仓库外构建、锁定依赖安装、MCP 启动及重装数据保留。
- `git diff --check`：通过。

## 2026-11-29 知乎接单启动超时修复

- 00:58:06 和 00:58:27 的两条私聊链接均已被飞书入口保存。第一条建立工单后 `thread/start` 超时；第二条在协调阶段 `thread/resume` 超时，尚未建单。只读检查确认两条当时均未入采集队列。
- 第一条单独重试仍失败，重启接单服务后也复现，因此不能将问题归因于连续发送链接或采集队列并发。没有观察到数据库锁冲突。
- 在独立状态目录中测试原工作区、工具、策略、原生监督进程及后台环境，只执行启动，不发送业务 turn。后台探针到达启动 checkpoint 分别约 21.4 秒和 29.6 秒，说明原 30 秒上限余量很小；未证明每次生产超时的内部阻塞原因。成功探针也出现相同的原生日志尾部和空 sessions，不能用这些现象认定预热卡死。
- 本机部署 `js-superagent 0.15.0-alpha.19` 的显式本地补丁：`thread/start` 和 `thread/resume` 默认等待最多 120 秒，普通 RPC 仍为 30 秒，原总时限与取消规则保持。补丁来源、摘要、回归和重新安装边界见 [patches/README.md](patches/README.md)。这不是已发布的 npm 新版本。
- 上游源码候选 build、typecheck、69 项定向测试通过；受控子进程覆盖超过 30 秒的启动／恢复、普通 RPC 上限、启动预算、整轮超时及取消后的进程退出。未以这些离线测试冒充真实飞书验收。
- 安装前停止并核对所有已知共享组件使用者退出，保存原组件、部署配置及一致 SQLite 备份；通过正式卸载服务、重绑组件、原 wrapper 重装恢复。组件检查无漂移，模型未调整；`intervalMinutes=30`、`intervalSeconds=1800`、采集及通知均继续启用。一次性诊断 LaunchAgent 已卸载。
- 01:43 第一条沿原工单恢复，真实 `knowledge.receipt.json` 与 SQLite 均确认新增 1 条、重复 0 条，状态为 `pending/queued`；01:44 实际回读飞书确认入队回执送达。Flomo 在入队请求中启用，尚不能据此声称推送完成。
- 01:44 通过 `coordination retry` 恢复第二条原消息，保留来源、原文与失败历史；01:46 正常建单并完成入队，新增 1 条、重复 0 条；01:47 实际回读飞书确认第二条入队回执送达。SQLite 核对两条目标各只有一个任务，均等待定时批次，没有手动执行采集或重复推送 Flomo。
- 本次证明本机补丁部署后的原请求恢复与回执送达；未宣称已消除所有原生启动延迟原因。基础组件仍为带有来源记录的本地修补版本，正式上游 PR／npm 发布尚未进行。

## 2026-11-29 通用调度正式发布与 Collector 标准升级

本节更新上述先行补丁之后的上游交付事实；历史接单恢复记录保持原时间语义。Runtime 与 Skill 已正式发布，Collector 标准升级 C1 已完成；C2 的网页与视频真实业务链路通过，实时状态同步限制保留。

- [Runtime PR #24](https://github.com/imjszhang/js-superagent/pull/24) 与 [PR #25](https://github.com/imjszhang/js-superagent/pull/25) 均已通过 CI 并合并。`0.15.0-alpha.20` 包含默认 120 秒的 Codex 启动/恢复上限，以及提交后合并唤醒、SQL 筛选、空队列不领取/占位和通知按变化同步。普通 RPC 上限仍为 30 秒，工作兜底检查改为默认 2 秒。
- 正式全量 CI：Runtime 1811 项、core 154 项、SQLite 154 项全部通过，均为 0 失败；最低 Node 的定向检查及 skill/Collector 组合计数在下方分别记录。
- [OIDC 发布工作流](https://github.com/imjszhang/js-superagent/actions/runs/46220988410) 成功发布 npm `js-superagent@0.15.0-alpha.20`。发布提交及 annotated tag 指向 `4e798d4c6a385a7065fd52d6cadb7712fab2ff85`；[GitHub Release](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.20) 保留原始 tgz 和 manifest。registry integrity、签名、来源证明与干净消费者安装均核验通过；来源证明绑定该提交及官方发布工作流。
- 最终候选源码为 `308bd47fbdf4770f7f99bfc1614f9c138ea6e071`。候选、CI、发布工作流产物和 registry tgz 字节一致，SHA-256 为 `919b445911c50e448668997b7e7139bfcfd668bd46ce9ea1a107b20fb8f1cf60`。候选验证因此对应实际发布字节；不是仅按版本字符串推断采用了同一实现。
- P4/C0 在标准绑定下验证准确组合：通用 skill 测试 59/59、Collector 完整回归 151/151，均无跳过。实际导入路径及 longrun 的 peer 解析均指向被测 alpha.20 包。longrun 保持 `0.2.0-alpha.4`，飞书 SDK 保持 `1.76.0`。
- 最低 Node `22.13.0` 的候选组件绑定/公开 Harness 检查 1/1 通过；Store/Effects 定向组在 Node `22.13.0` 与 `24.22.1` 均为 29/29，包含 SQLite 返回含 NUL 键时的字面前缀兼容修复。这不是对所有测试在最低 Node 上执行过的声明。
- alpha.19 → alpha.20 → alpha.19 的离线状态往返通过，保留项目身份、排队工单、材料设置和协调者知识；采用标准组件替换绑定。此结果覆盖既有配置和排队工作，不代表活动原生会话或任意新配置可无条件降级；本机回退仍须保留实际修补过的 alpha.19 包。
- [Skill PR #19](https://github.com/imjszhang/js-superagent-skill/pull/19) 已合并，两组 Node `22.13.0` CI 均为 59/59；正式 [v0.8.4](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.4) 指向 `7ab7fb03348194c08ea21ce8560863fb31677309`，代码树与已验证候选一致。
- 后续上游文档 [PR #26](https://github.com/imjszhang/js-superagent/pull/26) 通过 CI 并合并为 `78f20fe50d4e3737df2866007c837be36f7aa511`；正式 alpha.20 发布 tag 仍指向上述 `4e798d4c` 提交，未重新打包。
- 本机环境限制另行保留：`fs.watch` 探针未收到事件，三个文件监视测试在原基线与新版本均失败；升级后最小探针等待 1.5 秒仍为 0 事件，正式 CI 全部通过。上述定向和隔离验证有成功证据，但不能将本机整套运行库测试描述为全绿，也不能以 watcher ready 代替文件事件验收。

Collector 的核心 CLI、MCP、队列、有限批次、入库、Flomo 和视频业务不依赖 skill、Superagent 或 longrun。隔离验证中，不安装该自动化体系仍可完成 CLI/MCP 入队、有限批次处理和入库；自动化依赖仅在标准适配层。此次没有增加 Collector 专用运行时分支，也没有更改采集业务源码或 archive 项目。每 30 分钟仍是 Collector 的业务设置，longrun 部署参数仍为 `intervalSeconds=1800`；Runtime 的 2 秒兜底不启动或缩短业务批次。

本轮只交付 P0/P1 及相关 P4/P5/C0/C1 和下述 C2 业务验收；进程监护 P2、绝对预算 P3、减少重复语义判断的路由 R 均未实施。上述发布、隔离验证和升级没有触发生产链接重抓、历史重试或额外外发测试。

### 本机采用（C1，北京时间）

- 11:55 停止服务并核验原进程退出；保存私有一致备份，包含实际修补过的 alpha.19 包并核对整树摘要，SQLite 使用 backup API 并通过 `quick_check`。随后先通过旧绑定卸载服务，再替换组件。
- 安装正式 npm `js-superagent@0.15.0-alpha.20` 与已发布 skill `v0.8.4`，通过标准 `bind --source global --replace` 重新绑定，再按原 wrapper、环境和选项重装；11:57 恢复原运行意图。安装绑定为 alpha.20、longrun `0.2.0-alpha.4`、飞书 SDK `1.76.0`，实际 longrun peer 解析到同一个全局 Runtime 包。
- 原服务环境、入口参数和配置文件摘要一致，`schedule.intervalMinutes=30`、`intervalSeconds=1800` 保持。业务知识库与任务库全部表的行值摘要均与维护备份一致；13 条历史 `needs_review` 未处理，`pending=0`。
- 11:58 服务检查为 healthy，服务 wrapper 与运行子进程均存活；飞书 live 为 ready、history 为 healthy，longrun watcher 为 ready、定时入口已加载。此项证明升级恢复与连接状态，不代替新业务批次验收。
- 独立部署复核通过 366 个检查项，其中 326 项为发布文件字节比对；此处为核对项数，不作为自动化测试数量。

### 真实业务（C2，真实业务链路通过，实时状态同步限制保留；北京时间）

以下状态滞后的记录截至 13:06。后续只读调查确认第二批回执在 **13:08:25.138** 自然更新为 `ticket_completed`，比协调者完成晚约 4 分 18 秒；watcher PID/runId 未变，`lastSettlementAt=13:08:25.139`。13:13:58 是后续检查时间，不是首次补齐时间。因此问题是同步延迟，不能描述成永久停摆，也不能倒推出最后一次唤醒来源。

2026-11-29 隔离调查复现：Node 22/24 在三个 APFS 路径的目录通知观察窗口均为 0 事件、0 错误，直接文件与 stat polling 可发现变化；绕过 Node 的两种原生 FSEvents API 在 12 秒内也未投递事件。此证据只定位该窗口的目录通知异常，不能证明 daemon 永久死锁。SDK 静默漏事件注入与 longrun 合成测试复现了无周期核对、单活动工单签名、多报告/失败状态和心跳健康边界；生产 CLI 的显式 watch 错误已有退出重启恢复。后续组件修复与真实采用结果另行记录，不能把本次诊断当作已经修复。

- 用户 11:59 通过原机器人私聊提交新的网页和视频链接。网页于 12:01:38.889、视频于 12:03:06.372 写入 Collector，各新增 1 条、重复 0 条；入队时两个任务均为 `pending/queued`，Flomo 已启用，等待自然批次。
- 网页 12:03、视频 12:04 的最终入队通知已通过 Lark 实际回读，各送达一次。框架对应飞书回执均为 `sent`，与实际消息一致；没有待发、失败、丢弃回执或残留通知 effect。此项确认的是入队及入队回执送达，不是采集完成通知。
- 网页结果协调曾因上下文变化进行两次 stale 重评，最终于 12:03:56.585 完成；视频结果协调于 12:04:15.591 完成。已观察到的回执延迟包含这段重评过程，最终通知没有丢失。多轮语义流程仍然保留，其优化属于未实施的后续 R。

- 升级后的首个自然 tick 于 12:27:54.455 启动，批次于 12:30:34.539 完成，恰好包含这两条新任务。网页取得正文 6921 字符、摘要 684 字符，于 12:30:33 入库；Flomo 返回 HTTP 200、业务 `code=0`，接收时间为 12:30:34.406。
- 视频号已下载本地视频 5,171,046 bytes，并取得 13 段、185 字符的中文 Whisper 转写；archive prepare 于 12:30:41.267 成功。该结果晚于首批结束，Collector 当时按异步有限批次规则保留 `waiting_video`，持久状态为 `retry_wait`，留待下一自然 tick 消费；首批证据不包含视频入库和 Flomo 推送成功。
- 首批报告 Worker 于 12:31:14.357 ready，协调者于 12:31:58.658 completed；框架记录唯一的飞书 `sent` 及平台回执。12:32 通过 Lark 实际回读到批次消息，统计为成功 1、等待 1、失败 0，内容为网页已入库及推送 Flomo、视频等待后续处理。报告反映 12:30:34 的批次快照，视频转写随后于 12:30:41 准备完成，与这条通知并不矛盾。
- 第二轮自然 tick 于 13:00:35.194 启动，13:02:56.181 完成，仅处理视频任务，结果为成功 1、其他计数均为 0。实际启动距首轮结束 1800.655 秒、距首轮启动 1960.739 秒；原生 service health 按 `finishedAt + 1800s` 估算下轮时间。此前按首轮启动时间推算下轮时间过早，现以实际执行记录更正：30 分钟配置保持，包含上轮执行耗时后，两轮启动间隔可以超过 30 分钟，并非固定整点起跑。
- 视频于 13:02:54.342 入库，正文 507 字符，逐字包含 archive prepare 的 185 字符转写全文；原 Whisper/zh 准备任务始终只有 `attempt=1`，未重新转写。视频 Flomo 返回 HTTP 200、业务 `code=0`，接收时间为 13:02:56.097。
- 第二批报告 Worker 于 13:03:21.201 ready，协调者于 13:04:07.164 completed；框架记录唯一的飞书 `sent` 及平台回执。13:04 通过 Lark 实际回读到第二批消息，成功 1、其他计数均为 0，确认视频入库、摘要及 Flomo 推送成功。至此，新网页与视频的入队、自然批处理、内容入库、Flomo 及飞书批次通知两条业务链路均通过，视频另有实际下载与语音转写证据。
- 批次完成、报告工单完成和平台送达分别记录：两批均有批次结果、协调者完成状态，以及飞书 `sent` 回执和实际消息回读。首批 Collector 报告工单回执在第二次自然 tick 中补齐为 `ticket_completed`；第二批仍为 `submitted`，本机 watcher 的 `lastCheck` 仍为 12:03:38。`ticket_completed` 表示报告工单完成，不表示飞书送达；因此不能据 `submitted` 判定通知未发送，也不能将业务链路通过扩展为全局状态实时同步正常。实时文件事件与自动报告工单状态同步尚未验收通过，既存环境限制继续单独保留。

全程未手动执行 collect/tick/retry、重放历史任务或补发消息；原 30 分钟计划不变，13 条历史 `needs_review` 未动。业务验收、视频正文比对及第二批通知链路的私有证据已留存。C1 检查时可见的定时观察为 11:48（03:48 UTC），早于本次升级，未计作升级后的自然 tick 成功证据。


## 报告工单可靠同步修复（2026-11-29）

本轮在隔离工作区实现 SDK 只读观察、longrun 独立安全核对和本项目适配层接入。Collector 的 `cli/`、`mcp/`、队列、视频、入库和 Flomo 业务实现未修改。已有 `intervalMinutes=30` / 原生 `intervalSeconds=1800` 保留；观察周期独立为 30 秒，不能开启采集批次。

首轮打包组合为 SDK `0.15.0-alpha.21`、longrun `0.2.0-alpha.5`、skill `0.8.5`。Collector 经标准 local 绑定运行全部 **164/164** 测试，skill 合成消费者 **59/59**，均无跳过。SDK 最低 Node 22.13 存储/Effects/observer **44/44**；新 observer 单项验证包括跨进程提交、全部提示丢失、主库静默替换、读事务一致性、批量引用与未变化事实无业务写入。longrun 审查修正后 **213/213** 候选测试通过，覆盖周期核对、partial 公平续页、全局失效停止后续操作、独立事件源/观察/投影健康与无 hook 的既有审核行为。最终干净 tarball 组合复验仍为 skill Node 22.13 下 **59/59**、Collector Node 24 下 **164/164**，两包 integrity 与安装 lock 一致。SDK [PR #27 发布 CI](https://github.com/imjszhang/js-superagent/actions/runs/46236050324) 已通过；本机 Core 与 SQLite 各 **154/154**、干净包验收单独通过。正式发布和本机采用记录见下文。

本机 SDK 全量并行检查原始结果为 1826 项中 1806 通过、9 失败、11 超时取消，未将其写成全绿。除 3 项依赖本机原生目录事件的已知失败外，其余 17 条失败/取消项所属的 13 个文件，以原超时串行复测 **100/100** 通过；未改期限或跳过用例。最终发布以独立 CI 和干净包校验为门槛。

本项目真实 `startProjectWatcher` 合同测试屏蔽全部文件事件：首条报告保持 running 时后条完成仍能收尾，首条失败也能收尾；`runBatch` 调用为零且 30 分钟设置不变。正常快速核对仅读活跃回执，历史缺漏仅在启动、原业务 tick 和显式 collect 补发现。50 条分页、协作式 2 秒预算在完整操作之间让出，不是取消在途写入的硬超时；单项故障不饿死后续回执。缺失身份保留原状态，明确绑定变化才记 `ticket_changed`，未知提交不重发。

`ticket_completed` 证明报告工单完成，不代替飞书平台送达证明。空闲无写仅指不初始化写运行时、不改 SDK 业务状态；正常心跳、诊断及 SQLite WAL/SHM 协调另计。本机文件事件故障本身没有被修复，30 秒周期核对提供静默漏事件的纠偏路径。实际同步时延还包括排队和执行耗时。

SDK 正式发布工作流首轮准备检查为 1825/1826，既有 `jobs.test.mjs` 的已完成子进程身份留存断言失败；该测试及其实现本轮未改。相同合并提交的 [main CI](https://github.com/imjszhang/js-superagent/actions/runs/46236670363) 完整通过，本机原用例文件定向复测 19/19。首轮 npm publish job 为 skipped，准确 registry 版本当时为 404；据此仅重跑失败的准备工作流，不绕过检查、不重复发送不确定的发布请求。后续最终结论以成功发布与独立验包记录为准。


### 组件发布与最终组合

SDK `0.15.0-alpha.21` 的 [OIDC 工作流](https://github.com/imjszhang/js-superagent/actions/runs/46236724997) 第二次准备及发布成功，来源 `e4b56c9750e70578fe67762d307e8c79e85c13ad`。本地候选、工作流归档与 registry 包逐字节一致，SHA-256 为 `6176d4760b9ef2e7099736ec52d6141dfe90322c79f447eacf7df4033e314676`。npm 签名 audit 的 invalid/missing 均为空；已经密码学验证的 SLSA 内容与 source、main、publish.yml、同 run/attempt 2 一致。干净 registry 安装、公开 observer v1、缺状态拒绝和 CLI 无初始化检查通过。`alpha` 指向 alpha.21，历史 `latest` 保持 alpha.0；固定标签和 [Release](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.21) 保留工作流原始归档与 manifest。发布记录补充 [PR #28](https://github.com/imjszhang/js-superagent/pull/28) 已经 CI 验证并合并，未移动固定发布标签或重新打包；本机采用另见下节。


longrun `0.2.0-alpha.5` 经 [PR #6](https://github.com/imjszhang/js-longrun/pull/6) 的 macOS/Ubuntu × Node 22.13/24 四项 CI 验证，通过 [OIDC 工作流](https://github.com/imjszhang/js-longrun/actions/runs/46238989946) 首次发布成功，来源 `0a7a8d7a2c9a3a71b1001179c5077242797c7571`。最终本地、工作流和 registry 包一致，SHA-256 为 `e87cb2f9c2ead6df0c5f581c4506b4619d9fabd865c298aba351fe70e7cc7f7a`。独立签名及来源证明通过；干净安装确实复用同一个正式 SDK alpha.21，公开 reconciliation/partial v1 能力和缺状态拒绝通过。`alpha` 指向 alpha.5，历史 `latest` 保持 `0.1.0-alpha.2`；[固定 Release](https://github.com/imjszhang/js-longrun/releases/tag/v0.2.0-alpha.5) 保存原始归档及 manifest。


skill [v0.8.5](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.5) 经 [PR #20](https://github.com/imjszhang/js-superagent-skill/pull/20) 发布，固定来源 `1778df354072fe83a43b42047422d155bb7dc105`；PR、main、tag CI 均通过，正式 registry 的 SDK alpha.21 + longrun alpha.5 组合 **59/59**，零跳过。Annotated tag、安装归档、SHA256SUMS 下载回验及 23 个安装源文件/模式全部一致。安装归档 SHA-256 为 `51616d848e2a2b89e3c1eed2ca2f6f63560419a5c75b65cc6a4b6468861e6e9c`。Collector 随仓库保存的 skill 副本与该发布内容一致，使用原有标准绑定入口；`.agents/skill-sources.json` 同步准确 tag/commit，并重新比对全部 23 个文件及执行位。

### 本机标准升级与自然核对验收

以下时间均为 2026-11-29 北京时间。Collector [PR #2](https://github.com/imjszhang/js-knowledge-collector/pull/2) 已合并为 `4aac96abfe9b8954cc81c955b4167ab4a446dff3`，本机代码采用该提交；最终候选与合并版本的业务代码一致。

- 16:01 完成原服务停止、进程退出及数据库占用核验，保存一致备份，再通过正式入口卸载服务注册。随后安装已验包的 SDK alpha.21、longrun alpha.5 和 skill v0.8.5，使用标准 `bind --source global --replace` 重绑。Node 24.22.1、飞书 SDK 1.76.0、原 wrapper、环境及运行身份均保留。
- 16:02:22 按原参数重装并保持停止，比较停机基线：运行库、文章库、任务库和调度库的业务行摘要一致，配置与环境一致。`schedule.intervalMinutes=30`、原生 `intervalSeconds=1800`、独立 `reconcileIntervalSeconds=30` 已分别核验。
- 16:03:17 恢复原来两个服务均运行的意图。部署及验收没有调用手动 tick、collect、retry、补发或重放历史链接；只读验收未调用 SDK `.init()`。

独立只读观察窗口为 **16:04:39–16:07:12**。三份快照均为同一个 watcher run/PID，完整核对成功时间依次为 **16:04:17.777 → 16:05:37.153 → 16:07:04.666**，三次采样的最后触发原因均为 `periodic`；这些是采样读到的最近成功时间，不是每次核对的完整时间序列。健康检查始终通过：事件源为 advisory 且无错误，观察状态为 fresh，派生同步为 complete。标准绑定准确版本、实际 ESM 解析为同一个 SDK peer、skill 版本及两个不同频率均通过复核。

16:08:41 另行通过公开 `service health` 复核 SDK 服务：healthy，心跳年龄约 3.6 秒、宿主及服务子进程均存活、活跃故障与模型等待均为 0；飞书 live 为 ready/healthy，history 为 healthy，失败范围为 0。该检查没有发送消息或触发历史回放；连接健康不代替指定消息的平台回执。

观察期间业务 round 保持 6，6 份已有报告均为 `ticket_completed`，原 tick 记录、业务 `lastCheckedAt`、`lastBatchId` 和 settlements 数均未变化。这证明自然快核对持续执行且没有提前开启采集批次；不证明新的报告状态变更或新通知已经送达。用户随后已提交新的网页和视频样本，本轮真实链路正在等待自然批次验证，上文 alpha.20 的成功记录保留其原验证范围。

一致备份、阶段回执和独立验收原始记录保存在本机私有维护目录 `~/.js-superagent-maintenance/collector-reconcile-alpha21-20261129/`；其中 `independent-readonly-validation/result.json` 记录上述检查。配置、凭据、运行库及原始私聊数据未提交到 Git。发布和离线候选证据与实际部署证据分别保留。

### 新样本与通知兼容修复（按发生时点记录）

用户在 16:10:12、16:10:43 通过原机器人私聊提交新的网页和视频。网页于 16:11:43.757 新增入队，视频首次接单因三次 `stale` 失败，尚未建工单或入队。相邻原生评估输入的变化来自前一网页工单的恢复版本、执行和报告状态；SDK 的整份协调上下文版本校验拒绝了旧评估结果。该校验与三次上限在 alpha.20 → alpha.21 未改；材料绑定为空、项目事实逐字不变，排除了本轮文档编辑与快速核对重写事实。提交瞬间的完整对照未持久化，不能逐次断言是哪一个执行检查点触发。这个既有接单并发问题没有混入本轮观察器修复。

用户随后明确允许恢复这条视频原请求一次。16:27:24 通过标准组件入口执行唯一一次 `coordination retry`；保留同一来源、原文、关联和三次失败历史。新评估于 16:27:52.253 成功，视频于 16:29:01.052 新增入队。两条任务均未重复命中，飞书入队通知均经同一机器人身份实际回读并匹配 Job ID。这是视频人工恢复后的成功，不是首次接单通过。

原生 tick 于 **16:33:17.486** 自然启动，批次 `80fd4e5b-516c-43ec-a38e-57c65c569515` 只冻结这两个新任务，于 **16:35:46.389** 完成本次 tick。网页于 16:35:44.529 入库，正文 2,811 字符、摘要 591 字符；Flomo 回执为 HTTP 200 / code 0，时间 16:35:46.276。视频在本批进入 `retry_wait/waiting_video`；archive 于 16:35:50.682 准备完成，晚于批次结束，因此留给下一自然批次。

视频下载为 1,002,417 bytes，ffprobe 核验时长 8.433 秒、H264 视频和 AAC 音频。catalog、meta、媒体文件和转写记录的媒体 SHA-256 一致；Whisper 返回中文 1 段、6 字符，prepare text 与 transcript segments 一致。此项证明得到关联正确的转写，不能仅凭元数据保证识别准确或完整，也不等于已入库或推送 Flomo。

第二自然 tick 于 **17:05:47.066–17:05:47.357** 执行，距上一 tick 结束 **1800.677 秒**，业务仍按前轮结束安排后续检查。批次 `d7e37430-1542-4bfa-ba9c-4ed460208ff2` 取回原转写并完成视频入库，正文 328 字符，其中前缀为逐字一致的 6 字转写，其余 322 字符为出处与归档元数据。任务状态 `succeeded` 只证明采集入库完成，不能代替摘要或 Flomo 成功。

这条视频没有推送 Flomo：有效转写少于既有 20 字符摘要门槛，生成摘要前即记录 `SUMMARY_FAILED`／“输入内容过短，无法生成总结”；元数据不参与凑长度。随后空摘要触发 `SUMMARY_MISSING`，结果记录 `FLOMO_SEND_FAILED`／`flomoStatus=failed`，没有摘要 LLM 请求，也没有视频的 Flomo HTTP 请求。这是现有短内容业务边界，不是授权或网络失败；本轮没有降低门槛、重试摘要或重发视频。该样本验证了视频下载、转写和入库，未覆盖视频摘要及 Flomo 成功路径。

首批报告工单的核心生命周期于 **16:36:20.643** 正式 completed，Collector 回执由同一个 watcher 在 **16:36:38.257** 自然更新为 `ticket_completed`，延迟 **17.614 秒**，触发原因明确为 `periodic`。独立公开 observer 读到 `status=completed`，并与核心结束事件交叉核验；没有把早于该时点的 Worker 执行结束当作工单终态，也没有等到下一次 30 分钟采集。

第二报告工单核心 completed 为 **17:06:20.872**，Collector 回执在 **17:06:24.166** 更新，延迟 **3.294 秒**。仍是同一个 watcher 的 `periodic`，settlements 由 1 增至 2。两个真实报告分别证明工单终态可独立快速收尾；服务健康不代表通知送达。

飞书首批通知另行失败：报告协调事件于 16:36:41.116 被归为 `inspection`。原始 App-server 帧证明触发项是当前 thread/turn 的正常 `item/started → contextCompaction`，被旧三项白名单误判为工具调用；不是实际工具调用。该驱动代码在 alpha.20 → alpha.21 未改。此报告事件没有协调动作回执、待发送 effect 或飞书/file 发送回执，正常 local 工单结果回执不算平台送达。当前保留原失败事件，未自动重试通知。

第二批通知于 17:06 同样因 `contextCompaction` 被拒绝，原始帧来自同一协调会话并匹配本轮 turn；该事件同样没有飞书/file 发送回执、待发送 effect 或协调动作回执。17:08 公开服务健康检查仍通过，进一步说明必须分别检查业务结果、派生回执和真实平台发送。

用户已明确将这个独立 SDK 兼容问题纳入本轮。修复位于 [SDK PR #29](https://github.com/imjszhang/js-superagent/pull/29)，`0.15.0-alpha.22` 允许经过 thread/turn、消息形状和无请求 ID 校验的正常压缩生命周期，仍拒绝工具、审批和未知执行项，并区分拒绝原因。Collector 不实现驱动补丁，longrun 保持 `0.2.0-alpha.5`；配套 skill `0.8.6` 只增加准确版本兼容。

干净候选来源 `d5a735209c41c5dd9678a1e0bc5bf45db94b500d`，SDK archive SHA-256 为 `4078e73d75c542376d5f0379e5a84e2cc54ab6df330b27705151ab01c92b7a80`。标准绑定的 skill Node 22.13 组合 **59/59**、Collector Node 24 组合 **164/164**，均无跳过，longrun 实际解析同一个候选 SDK。新增压缩回归在 Node 22.13 为 **12/12**；SDK 扩展定向 **52/52**，core / SQLite 各 **154/154**，干净包检查通过。本机 SDK 全量原始结果为 **1838 项、1818 通过、9 失败、11 超时取消**；14 个失败文件保持原期限串行复测 **104 项、101 通过、3 失败**，只剩本机既有原生文件事件测试。以上是候选验证，正式发布另按下述记录核验；本机尚未采用 alpha.22。

本轮真实证据保存在上述私有维护目录的 `new-input-acceptance/`，其中 `business-acceptance-summary.json` 和 `two-batch-sdk-watch-result.json` 汇总独立观察。自然采集与原视频请求的一次人工恢复分别记录；视频 Flomo 未发送是已确认的本次结果，兼容版本已正式发布；本机采用及原批次通知恢复继续跟踪，不将组件发布计为平台送达。

### contextCompaction 兼容版本正式发布

SDK [v0.15.0-alpha.22](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.22) 来源为 `98a40f2b8dffc15ba86fb2e3a103e879ab323489`；[PR #29 CI](https://github.com/imjszhang/js-superagent/actions/runs/46244855754) 和 [OIDC 发布 run 46245594286 / attempt 1](https://github.com/imjszhang/js-superagent/actions/runs/46245594286/attempts/1) 均成功。发布构件、registry 准确版本和干净安装逐层核验，npm 签名及 provenance 验证通过，来源与发布工作流一致；registry 包 SHA-256 为 `4078e73d75c542376d5f0379e5a84e2cc54ab6df330b27705151ab01c92b7a80`，与上述候选包相同。干净安装的公开 observer 能力通过，缺少项目状态时拒绝且未创建状态。longrun 继续使用已发布的 `0.2.0-alpha.5`。

配套 skill [v0.8.6](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.6) 经 [PR #21](https://github.com/imjszhang/js-superagent-skill/pull/21) 合并，来源 `011463a178ff663d909fb402c8263dde990525b6`，annotated tag 对象 `74161aa1a254f8efa88b66cb1ae432fa3022bc10`。[main CI](https://github.com/imjszhang/js-superagent-skill/actions/runs/46247004417) 与 [tag CI](https://github.com/imjszhang/js-superagent-skill/actions/runs/46247127243) 均成功，准确 registry SDK alpha.22 / longrun alpha.5 组合 **59/59**，无跳过。Release 下载回读校验包及校验文件，归档 SHA-256 为 `62ea9cbed02a2766b474854740a8e9a6cd00d4e367dfcacb2301d412dc08e7ee`；本项目所含 23 个安装文件与该 tag 的内容、可执行位逐项一致，来源账本同步到此 tag。

本次 Collector 配套提交仅更新上游 skill 安装副本、来源账本和文档，不修改核心、依赖或 adapter。上述候选的 **164/164** 结果保持其验证范围，文档更新不重复触发真实采集。发布验收完成后，本机仍为 SDK alpha.21 / skill 0.8.5；下一步按标准停机、一致备份、重绑和原参数恢复流程采用正式版本，保持业务 30 分钟、原生 tick 1800 秒及状态核对 30 秒。两条原失败报告事件继续保留；升级、恢复原通知与平台实际送达各自验收，不重跑采集或 Flomo。

### alpha.22 本机受控升级与独立复核

2026-11-29（以下均为北京时间），按已验证的单消费者维护流程完成四个独立阶段：**17:32:51.580** 完成排空、退出核验与一致备份；**17:33:09.626** 写入准确发布包及源码安装回执；**17:33:24.499** 完成原参数重新注册，服务仍保持停止；**17:33:35.542** 恢复原运行意图。安装阶段时间取 `installed.json` 写入时间，其余取阶段回执的 `at`。旧服务通过标准入口卸载，新版本标准重绑并按原 wrapper、环境和参数重装，没有初始化新项目或直接修补共享包。

本机 Collector 采用已合并来源 `57983eac4064eeee32d34c15b73df3af5c8ea039`，SDK 为 `0.15.0-alpha.22`，skill 为 `0.8.6`，longrun 仍为 `0.2.0-alpha.5`。停止后的 runtime、knowledge、jobs、schedule 全部非内部表行生成一致基线；安装和重新注册后、恢复服务前逐项一致，业务配置与原环境也未改变。每 30 分钟采集、原生 tick **1800 秒**及状态核对 **30 秒**均保留。此处的数据不变结论截至恢复服务前，后续正常服务写入另行核验。

**17:33:51.772** 独立只读复核 **83 项通过**：Collector 提交准确且工作区干净；组件实际版本、绑定 manifest、Node、wrapper 参数与原环境一致；skill 23 文件内容及可执行位匹配正式 tag；两项公开服务 health 均 healthy。已完成视频文章和任务整行、外部 archive 的 prepare/catalog 行、媒体及转写文件哈希均与升级前相同。两条原失败报告事件的原始 JSON 哈希亦完全相同，仍为 `failed` 且无活跃尝试。所有 SQLite 使用只读连接并在检查后关闭，未触发采集、转写、Flomo 或通知重试。

阶段回执、一致备份及独立复核证据保存在私有目录 `~/.js-superagent-maintenance/collector-compaction-alpha22-20261129/`，独立结果为 `independent-post-upgrade-review.json`。外部 yt-study-archive 不在本次升级写入范围，也未纳入 Collector 回滚备份；对应已完成行和素材通过独立哈希复核其未变化。

独立复核通过后，**17:34:10** 仅对第一条原失败报告事件调用一次标准人工恢复入口；**17:34:50.551** 该尝试再次以 `inspection` 失败，原因是 `Coordinator received an invalid App-server compaction item`，没有发送通知。第二条仍未恢复。alpha.22 的本机采用及健康检查通过，不等于真实通知恢复通过；实际压缩帧与校验规则的差异继续调查。此次操作没有新建采集批次或重发 Flomo，原失败历史继续保留。

### alpha.23 协议修正与发布验证（本机尚未采用）

后续对照本机 Codex 生成的正式协议 schema 和实际帧，确认压缩项是可扩展 object；alpha.22 的封闭字段白名单误拒了协议允许的元数据。[SDK PR #31](https://github.com/imjszhang/js-superagent/pull/31) 将边界收敛到实际消费的合同：method/type、无 RPC 请求 ID、当前 thread/turn 归属及必要核心字段继续严格校验，未消费的 metadata 不额外套封闭白名单；工具调用、审批和未知执行项仍拒绝。修复只在 SDK，Collector 核心、依赖与 adapter 均不改，也不通过重试业务或放宽安全边界绕开驱动错误。

精确失败帧来自实际运行的 Codex **0.171.0-alpha.13.2**：`item/completed` 的 `params` 包含合法扩展字段 **`contentTokenCount:null`**。alpha.22 虽允许 `contextCompaction` 类型，却把参数字段集合封闭，导致正常完成帧仍被拒绝。旧合成 fixture 未覆盖携带该元数据的 `item/completed`，因此当时的合成生命周期测试未暴露实际完成帧的差异。alpha.23 按完整生命周期补充回归，保留所有需要消费的身份与类型检查，不对未消费的可扩展元数据施加额外合同；本机安装的其他 Codex 版本不能代替上述真实运行版本。

干净候选来源 `79301d154f65609d901546469b7920b2a275d019`，SDK tar SHA-256 为 `4b5dc748f1dc464262676763b70f32bbc13d40b8b9676d04a32f181d38ccb5c1`。隔离标准绑定的 skill Node 22.13 **59/59**、Collector Node 24 **164/164**，均无失败、取消或跳过，longrun 的实际 peer 与所选 SDK 为同一安装。[PR CI](https://github.com/imjszhang/js-superagent/actions/runs/46249384888) 的 Node 全量 **1840/1840**，core / SQLite 各 **154/154**，最低 Node 检查 **44/44**，干净包检查通过；不以本机定向测试替代正式 CI。

SDK [v0.15.0-alpha.23](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.23) 正式来源为 `7385b640f7c6bb9d862b5d97b12d3a93b1678a87`，[OIDC 发布 run 46250171842 / attempt 1](https://github.com/imjszhang/js-superagent/actions/runs/46250171842/attempts/1) 成功，正式发布 workflow 同样通过 **1840/1840** 及 core / SQLite 各 **154/154**。构件、registry 和干净安装三阶段均通过，tar SHA-256 与候选一致，npm 签名及 provenance 已核验对应此源码与工作流；`alpha` 指向 alpha.23，`latest` 保持 `0.14.0-alpha.0`。公开 observer 能力通过，缺失项目状态时拒绝且未创建状态。

配套 skill [v0.8.7](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.7) 经 [PR #22](https://github.com/imjszhang/js-superagent-skill/pull/22) 合并，正式来源 `b866d4aa43f4fab1b5e0024009398c6fffcc6646`；[准确 registry CI](https://github.com/imjszhang/js-superagent-skill/actions/runs/46251236084) 在 Node 22.13 安装 SDK alpha.23 / longrun alpha.5，实际 **59/59**、无跳过。[main CI](https://github.com/imjszhang/js-superagent-skill/actions/runs/46251357816) 与 [tag CI](https://github.com/imjszhang/js-superagent-skill/actions/runs/46251467114) 均成功。Release 下载回读的归档 SHA-256 为 `f6af09bcc8e0cf375640a7cb17df9ecd0cce5197ec8b4761c271de541b029371`，校验文件与 tag 一致；本项目所含 23 个安装文件与正式来源逐字节及可执行位一致，来源账本同步为 `v0.8.7`。这些发布事实不等于本机已采用。

当前本机仍为 SDK alpha.22 / skill 0.8.6。17:44:17 的独立升级前基线中，第一条原通知为 `failed`、`attempts=2 / generation=3`，第二条为 `failed`、`1 / 1`，均无活跃尝试；完整事件 JSON 指纹已保留。视频文章、任务、外部 archive 行及媒体/转写均与前次维护基线一致。alpha.23 维护和两条原事件恢复将在发布验收后按原授权分开执行；采集继续 30 分钟、tick 1800 秒、核对 30 秒，不重跑采集或 Flomo。

### alpha.23 本机采用与通知验收（当前状态）

2026-11-29（北京时间）本机四阶段维护均成功：**18:20:58.322** 排空、核验退出并完成一致备份；**18:21:26.506** 写入准确发布包及源码安装回执；**18:21:50.913** 按原环境、wrapper 和参数重新注册且保持停止；**18:22:20.751** 恢复原运行意图。安装时间取 `installed.json` 写入时间，其余取阶段回执的 `at`。Collector 来源为 `8e780e08514c6415777cab32c2caddd103454604`，正式 SDK alpha.23、skill 0.8.7 与原 longrun alpha.5 均采用标准绑定，没有原地补丁、初始化新项目或重跑业务。

恢复服务前，runtime、knowledge、jobs、schedule 全部非内部表行与停止后的一致基线逐项相同，原配置及环境不变。**18:22:37.781** 独立只读复核 **83 项通过**：实际组件版本、skill tag/23 文件/可执行位、源码与干净工作区、Node、wrapper、环境和配置均准确；两项公开 health 均 healthy。第一条原失败通知仍为 `attempts=2 / generation=3`，第二条仍为 `1 / 1`，原始事件 JSON 指纹均未改变且无活跃尝试。视频文章、任务、外部 archive 的 prepare/catalog 行、媒体和转写哈希继续一致，所有只读 SQLite 连接均关闭。

业务采集仍为 **30 分钟**，原生 tick **1800 秒**，独立状态核对 **30 秒**。维护及复核未触发 collect、tick、转写、Flomo 或通知恢复；数据不变结论按各检查时点记录，不限制恢复服务后的正常状态更新。证据保存在 `~/.js-superagent-maintenance/collector-compaction-alpha23-20261129/`，独立结果为 `independent-post-upgrade-review.json`。

独立复核通过后，**18:23:12.934** 对第一条原失败报告事件调用 alpha.23 下唯一一次标准人工恢复入口。18:25:21 的独立验证确认原事件 completed，原关联与旧失败历史保留，飞书发送回执恰为 **1 条**、待发送 effect 为 **0**，并以同一 App 的 bot 身份实际读回消息。通知准确描述第一批的历史结果：知乎已入库并推送 Flomo，视频在该批仍等待转写；没有将第二批后来完成的视频结果写回第一批。这次成功不掩盖 alpha.22 下 17:34:50.551 的恢复失败。

第一条送达确认后，**18:26:09.991** 对第二条原失败报告事件调用唯一一次标准人工恢复入口。18:28:59 的独立验证确认原事件 completed，`attempts=2 / generation=3`，原关联及失败历史保留；同样只有 **1 条**飞书发送回执、待发送 effect 为 **0**。同一 bot 已在 **18:28:20** 从平台读回未删除的消息。消息明确说明视频已入库、摘要失败和 Flomo 失败，没有冒称推送成功。平台消息未展开“6 字转写过短”的原因，该原因由此前业务代码路径和持久结果另行证明。

这两次 alpha.23 实网恢复的原生会话分别记录 **179 / 162 帧，均没有再次出现 compaction 事件**。因此实网结果证明原通知可以恢复并送达，不能表述为“再次触发压缩并实网通过”。压缩兼容的直接证明来自此前捕获的真实帧、正式协议对照、隔离生命周期回放及回归测试。

**18:27:34** 的业务只读复核中，knowledge、jobs、schedule 全部非内部表行与本轮停机基线完全一致，涵盖两条任务、文章、批次及 Flomo 回执；外部 archive 的 prepare/catalog、媒体和转写哈希也一致。没有新增批次、业务重放或新增 Flomo 发送记录；这项检查证明持久业务结果未变，不声称监测了任意网络流量。最终两项公开服务 health 均 healthy，同一 watcher / PID 的 `periodic` 核对继续到 **18:28:48**，业务 **30 分钟 / tick 1800 秒 / 核对 30 秒**保持不变。

最终证据位于本轮私有目录的 `independent-notification-acceptance/`：`first-delivery-verification-safe.json`、`second-delivery-verification-safe.json`、`second-lark-readback-safe.json` 和 `business-preservation-safe.json`。所有观察连接已关闭，原消息正文、链接和凭据未提交。两条批次通知经明确人工恢复后成功送达；视频已转写入库但本次 Flomo 未发送、首次接单 `stale` 曾失败后人工恢复，均保留为独立业务边界，不列为本轮已修复事项。

## 2026-11-29：明确路由与执行生命周期候选

本轮按 `SUPERAGENT_IMPLEMENTATION_PLAN.md` 实施。以下先保留候选阶段记录，正式发布及本机采用结果见后文。候选阶段组合为 SDK `0.16.0-alpha.0`、skill `0.9.0`、longrun `0.2.0-alpha.6`，当时尚未发布或采用。SDK 拥有明确路由、实际读取依赖校验、进程监护与执行预算；longrun 仅调整 peer 兼容和测试；Collector 核心业务代码未改。

第一轮隔离包来自 SDK 整合提交 `b3a922c`（另含发布文档草稿），不是最终发布归档。标准技能绑定选择这一包和 longrun 候选，实际 peer 解析一致。Node 24.22.1 下：

- skill 完整检查 **60/60**，longrun 完整检查 **213/213**，均无跳过。包括 schema 16 知识同步、公开 observer 在文件事件全部丢失时继续核对，以及空闲核对不初始化写运行时。
- Collector `npm test` **164/164**；`npm run test:routing` **1/1**，均无跳过。新验收实际启动固定 `knowledge-intake` 命令，核实两条独立消息分别创建一张工单、一次 route、零次第二候选评估、两个业务任务 ID，重放原消息不重复建单或入队。Flomo 默认启用与明确关闭分别保留，两个任务均 pending，无文章采集；30 分钟调度状态未变化。
- 报告验收使用固定 hostReference、`managedJobs:false` 和关闭外发的合成工单；没有继承入队 profile。它只证明权限及宿主身份合同，不等于真实飞书通知送达。
- 不安装 SDK/longrun 的隔离消费者仍通过核心 CLI、采集和 MCP **137/137**。核心没有导入组件或操作组件私有数据库。

SDK 后续整合提交 `31e877f` 的路由、operator、candidate 和材料回归 **94/94**；最低 Node 22.13.0 的路由、预算、进程树与 observer 回归 **75/75**。这些为定向检查，完整组件检查及最终准确归档复验仍在进行，不能以这些计数替代最终发布检查。

截至北京时间 **20:37:55**，原部署只读健康检查显示 Superagent、longrun 均 healthy，longrun intent=running。`schedule.intervalMinutes=30`、native tick=1800 秒、报告核对=30 秒保持不变。本轮尚未停止或升级生产，未恢复旧失败、重放历史输入、调用真实模型或发送消息。正式版本、切换前后状态对照及用户新链接的自然批次验收将在完成后另补。

### 首个完整候选组合检查

SDK 干净候选 `7127adfa56b57f059dee022b59e5af72ce399b84`，归档 SHA-256 `1f6bd551cdf2c49cdb9959ec1252f86f32ca0cdda3062379b5b7d22f1de6a1d8`；longrun 干净候选 `5aad527a1eb3cb6c24aaae4b17f90d04e77bed47`，归档 SHA-256 `5f478be5e1bd7bbc4cf46bc13e961c9b2238815a1d396baaacc5415b447b6f8e`。skill `58aff0e5fec7ba399b5906f0a62d6324520105db` 的标准 binding 选择同一实际安装组合，longrun peer 没有解析到另一份 SDK。

最终候选复验：skill 在 Node 24.22.1 和 22.13.0 各 **60/60**；longrun 显式启用实际 SDK context/observer 集成后 `release:prepare` **213/213**，干净包安装通过；Collector `npm test` **164/164**、真实受管命令的 `test:routing` **1/1**。上述准确组合均无失败、取消或跳过，未调用真实模型或生产通道。

SDK 本地完整 Node 运行实际为 **1929/1935**，不记为通过。两处过期 schema 断言更新后相关文件 **14/14**；同时打包重建 `dist` 导致的一处导入失败，顺序构建重跑后 **4/4**。核心及 SQLite 各 **154/154**、干净包检查另行通过。其余三个未改动的目录事件测试在本机串行仍失败；裸 Node 22/24 探针均未收到目录事件、但可收到具体文件事件。这是本机环境限制，断言与测试保留，须由完整 macOS 发布 CI 另行通过。未把周期核对兜底测试当作原生事件已恢复。

### 完整 CI 暴露的登记边界补修

macOS CI 暴露了新的真实启动竞态：HTTP 已经就绪，而 command 的 PID/birth 登记尚未持久化，预览 API 提前拒绝。SDK 在 jobs manager 内增加登记屏障；等待消耗原 deadline，取消、退出和保存失败均能结束等待，之后重读权限、token、状态和持久进程身份，再走既有监听/HTTP 验证。7 项确定性回归通过 Node 22，相关预览/验证/运行时 31 项通过 Node 24；原 900ms 启动预算没有放宽。

本轮还将真实进程、Git 和工作区测试改为逐文件执行，以隔离 CI 资源竞争；测试本身的超时和成功断言保持原值。嵌套子任务增加已保存终态的即时诊断。独立慢预检及运行中超时探针均在原 5 秒预算后完成清理、归还槽位，但此前 CI 没有保存阶段证据，因此不把原来那次总超时断言为某个已确认原因。

补修后的干净 SDK 候选来源为 `b68bcaec0f5f4d4d5fd3e265c4818845353a8f07`，归档 SHA-256 `95fbd5bf9373e460ae05b494dbd6022bdd4170e213c470f3bf3286c8cb680641`。准确 SDK + 原 longrun 候选重新安装在同一消费者后，skill Node 22/24 各 **60/60**、longrun **213/213**、Collector **164/164** 和实际入队命令验收 **1/1** 全部通过，无跳过。skill 来源文档更新为 `ed923375c9fa30c24bd2c8d12ac3529f84d2b389`。这些仍是离线候选验证，完整 CI、发布及生产采用另行记录。

### SDK 完整 CI 与合并

[最终 PR CI 46266668386](https://github.com/imjszhang/js-superagent/actions/runs/46266668386) 对 `b68bcae` 通过 **1945/1945 Node 运行时测试、154/154 core、154/154 SQLite**、类型和干净包安装；最低 Node 22.13 的合同组 **109/109**，均无跳过。运行时文件采用串行执行，实际完整 Node 段约 12 分钟。此前本机目录事件限制和早期 CI 失败仍保留，不能用最终通过抹掉调查记录。

[SDK PR #33](https://github.com/imjszhang/js-superagent/pull/33) 已合并为 `3b7a42a8260cd5a95b4609ac73ac8834d6f785a4`；[OIDC run 46268054821](https://github.com/imjszhang/js-superagent/actions/runs/46268054821) 已触发一次。此时只确认已合并和发布流程开始，尚未据此宣称 registry 发布或本机采用成功。

### SDK 正式发布核验

上述唯一一次 OIDC run 的准备和发布均成功；正式来源 `3b7a42a8260cd5a95b4609ac73ac8834d6f785a4` 的主分支 CI 及发布准备再次通过完整 **1945/1945 Node、154/154 core、154/154 SQLite** 检查。[v0.16.0-alpha.0 Release](https://github.com/imjszhang/js-superagent/releases/tag/v0.16.0-alpha.0) 已建立，tag 指向该来源；npm `alpha` 更新为本版，历史 `latest` 保留。

发布 workflow 的原始归档与最终候选逐字节相同，SHA-256 为 `95fbd5bf9373e460ae05b494dbd6022bdd4170e213c470f3bf3286c8cb680641`。核验包括 GitHub artifact 的大小/摘要/来源、tarball/manifest、registry integrity、npm 签名、指向同一 workflow attempt 的 provenance，以及全新消费者中的实际安装、CLI/SDK 和只读 observer。Release 两个附件的服务端摘要也与已验证文件一致。首次常规 artifact 下载网络超时后改用 GitHub 官方下载接口完成核验，没有重复发布。


### Longrun、skill 发布与本机采用

[Longrun PR #7](https://github.com/imjszhang/js-longrun/pull/7) 合并来源 `bd90cd51d5cf3de5f3b81b4a4d261140137e6b8d`，四组 CI 各 **213/213**、无跳过；[唯一 OIDC run 46270382968](https://github.com/imjszhang/js-longrun/actions/runs/46270382968) 成功发布 `0.2.0-alpha.6`。workflow、registry 与 [Release](https://github.com/imjszhang/js-longrun/releases/tag/v0.2.0-alpha.6) 下载附件 SHA-256 均为 `5f478be5e1bd7bbc4cf46bc13e961c9b2238815a1d396baaacc5415b447b6f8e`；签名、provenance 和与 SDK 0.16 的单一 peer 干净消费者通过。仅修改 peer 兼容、检查和文档，没有更改 longrun 调度实现。

[Skill PR #23](https://github.com/imjszhang/js-superagent-skill/pull/23) 合并来源 `8a455f05eca8b89382d7376b45427d5ddda0951f`；[v0.9.0 Release](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.9.0) 的 annotated tag 固定该来源。主分支和 tag 的准确 registry 组合各 **60/60**、无跳过。24 个技能文件与 tag blobs、权限及下载归档逐项一致；归档 SHA-256 `4e64ea47503be7b7f199e6ae3c4187252e7cbbd7f1be4a0a52d0ec813396ee72`。SDK 发布文档 PR #34、longrun PR #8、skill PR #24 均在检查通过后合并，不移动已经发布的标签。

**22:07–22:10（北京时间）**，升级前独立飞书只读检查确认 CLI、后台、bot 与租户身份一致，所需 tenant 权限已授予；最近 24 小时私聊 28 条分页读取完成，6 条操作者消息全部有持久入站记录与协调事件，未发现该窗口内遗漏。当前没有群或话题订阅，其历史检查不适用。未发测试消息或推进历史游标，生产服务自行推进游标。

正式切换使用绑定的 Node 24.22.1，重新盘点所有共享组件使用者，仅此项目有一组注册。先停止 longrun 和 SDK，确认受管进程退出，通过 SQLite 一致备份和公开维护锁保存原状态，再正式卸载服务注册。准确 npm 包安装后逐文件校验 **337 个 SDK 文件、31 个 longrun 文件**及执行权限；仅安装 tag 对应技能树，通过标准 `bind --source global --replace` 重绑，实际 peer 与 Lark SDK 解析保持一致。

服务保持停止时，经公共 `configureCoordinator` 将 revision **1→2**、routing **legacy→explicit**，由 SDK 完成 schema **15→16**。与一致备份比对后，SDK 仅变更单调 clock、协调配置及对应 revision 快照、最低 reader 版本，增加一行 `explicit-routing-v1` 迁移；原迁移历史和其余表/键完全一致。Collector 三个业务数据库、冻结记录、配置、nextDueAt、知识与身份、相关 archive 资产指纹均与停机基线一致。没有手改运行状态或恢复旧失败。

按原 wrapper、环境、Node、目录和参数重装并恢复原运行意图，**22:14:19.432**（北京时间）Superagent 与 longrun 均 healthy；公开 observer 可正常读取 schema 16 的既有通知配置。业务周期 **30 分钟 / native tick 1800 秒 / 报告核对 30 秒**保持不变。该结论证明部署健康，不代替真实消息、转写或 Flomo 成功。

正式全局绑定下再次运行 Collector：`npm test` **164/164**，`npm run test:routing` **1/1**，均无失败、取消或跳过。测试均使用临时业务/组件状态，没有调用真实模型或生产外发。Collector 核心与依赖清单没有引入 SDK/longrun；新增的是适配层验收脚本、测试命令和已发布 skill 副本。升级证据存于私有 `~/.js-superagent-maintenance/collector-routing-alpha0-20261129/`；配置、消息正文及凭据不提交。

**22:18:39–22:19:14**（北京时间），升级后独立只读复核 **24/24** 通过：精确版本、单一 peer、绑定、三项注册、原入口/环境、schema 16 与 explicit revision 2 均符合预期；停机、安装后与运行中的业务指纹完全一致，85 项原工单/请求/作业记录未变。被动观察 35 秒，`periodic` 完整核对从 **22:18:19.836** 推进到 **22:18:49.901**，公开投影保持 fresh/complete，两个服务持续 healthy。运行后的连接、来源游标、时钟和健康记录自然推进，未将数据库字节不变当作验收条件。独立收据为私有 `independent-post-upgrade-review.json`。

在上述升级验收时，本轮真实新网页与有足够语音内容的视频仍待用户发送；后续实际结果见下一节。必须分别追踪原消息、路由、唯一工单/入队任务、自然 30 分钟批次、转写/入库、Flomo 回执和飞书平台读回；尚不声明实网 `stale` 已复测、Flomo 或新批次通知成功。


## 2026-11-29 23:37 起：真实新输入验收（部分通过）

用户确认已连续向机器人发送新的公众号网页及微信视频号链接。本次只读追踪原请求与自然批次，未注入请求、手动 tick/collect、恢复原工单、重发消息或修改预算配置。以下所有时间为北京时间，私有 ID、链接、正文和原生日志仅保存在本轮维护目录的 `fresh-input-acceptance-20261129/`。

### 接单路由与入队

平台消息时间为 **23:37:53.549 / 23:38:08.836**；宿主持久入站分别在约 **486 / 471ms** 后。两个独立 operator 事件均第一次完成，每条各有唯一原消息、代理 Trigger、领域决定、工单与 route 回执，没有第二次候选 assessment。两条固定“已接单”回执均有 SDK sent 记录及同一 bot 的平台读回；这证明明确接单成功，不代表已进入 Collector 队列。

网页受管入队命令 **23:38:41.528–23:38:42.971** 完成，生成唯一 Collector job。其后普通 result 协调在 **23:39:22.282、23:40:01.464、23:40:30.526** 连续三次 stale 并终态失败，未产生飞书业务入队结果通知。local 通道的结果记录不能算私聊送达。三次协调输入快照之间可见网页自身 running→completed、视频 queued→running/新增 progress，以及近期事件窗口变化；这些都进入旧通用路径的完整 context hash。没有保存失败提交瞬间的完整前后快照，不能把每一次 stale 唯一归因于第二工单。新 explicit 接单成功不表示这条通用通知路径也已修复。

### 视频停在入队前的原因

视频 Worker 已写入与原消息一致的请求文件，但首次 `js_superagent_job_start` 在 **23:40:02.543** 被宿主以 `Parent assignment is stopped or its job budget expired` 拒绝，12ms 返回；本 run 未创建任何 managed job。相同工作区与请求 ID 对应的 Collector request/item/job 均不存在，业务 receipt 文件不存在，Archive 也没有相应 prepare/catalog，因此本次没有开始下载、转写、入库或 Flomo。

| 时间约束 | 实际值 | 本次结论 |
| --- | --- | --- |
| Worker 执行预算 | 默认 600 秒 | 未耗尽，原生执行最终正常返回 blocked |
| 固定入队命令 timeout | 30 秒 | 命令没有启动，未消耗该命令运行时限 |
| managed-jobs 整轮窗口 | 60 秒 | 管理器在模型 driver 执行前创建并立即计时，首次工具调用前已到期 |

该 60 秒来自项目 `jobs:settings` revision 5，配置时间为 2026-11-28，与本轮升级备份完全一致；旧 alpha.23 同样在管理器创建时建立截止点，并非本轮 P3 新引入的计时起点。视频 assignment **23:38:58.460** 启动，最早原生帧 **23:39:01.287**，距首次入队工具已 **61.256 秒**。管理器一定更早创建，这个下界已足以证明窗口到期；精确创建时间未持久化，不能伪造精确分段耗时。数量/容量检查在期限检查之后，本次尚未到达；模型“预算或容量”概括不等于并发数量用满。

视频失败结果通知本身成功送达，并由同一 bot 从平台读回；它不是入队成功回执。修复需分别审视项目整轮作业窗口、组件期限诊断和通用结果通知校验；保留单命令 30 秒、权限/退出检查与业务 30 分钟周期，不能简单将公共预算起点移到首次 launch 或清理历史记录。此验收未实施这些后续修改，也未重试视频。

### 网页自然批次、入库与 Flomo

原生 timer 在 **23:44:20.524** 自然执行，批次于 **23:44:20.533** 冻结唯一网页成员，**23:46:42.338** 完成；业务任务 attempt=1，`total=1/succeeded=1`，其余等待、重试、失败和不确定计数均为零。tick **23:46:42.412** 完成、errors=0。未将未入队的视频算进本批。

文章库中存在新记录，正文 **1179 字符**、摘要 **537 字符**，summary complete；本次非重复收藏。Flomo 持久回执为 **HTTP 200、code=0、message=已记录，23:46:42.331**，任务 `flomo_status=sent`。正文哈希、原请求/队列/批次/文章映射及回执保存在私有业务快照。

批次报告工单通过完整 hostReference 精确对应本批，业务报告状态由独立 periodic 核对推进为 `ticket_completed`。其后通用结果协调曾在 **23:48:07.862** stale 一次，第 2 次自动重评 completed，有一条持久协调回执；没有人工恢复。**23:49:51** 的同一 bot 平台回读确认：恰好一条 Feishu receipt 为 sent，对应 **23:48** 的未删除批次消息，内容与 SDK 保存正文完全一致，完整 hostReference/domain/assignment 均匹配。通知准确报告唯一网页入库、摘要完成和 Flomo 已发送，未声称视频、字幕或转写成功。历史 `failureKind=stale` 保留不表示该事件当前仍失败；当前为 completed、attempts=2。这项批次通知成功与之前网页入队结果通知的终态失败分别记账，平台读回也不等于用户本人已读。

采集参数仍 **30 分钟 / native tick 1800 秒 / 报告核对 30 秒**。业务 round 由 8→9，nextDueAt 按原规则推进，无活动批次或业务错误；watcher 在 **23:49:08** 仍由 periodic 完整核对并刷新投影。两个接单 Worker 均已结束，未见其执行/受管作业归属残留；后来的协调进程属于新批次，不应误报为旧进程泄漏。

观察工具边界：系统 Python SQLite 在批次关闭 WAL 后两次只读查询返回 unable to open database file；改用项目绑定 Node 的 `DatabaseSync({readOnly:true})` 成功读取终态及文章，未改数据库或用 immutable 忽略 WAL。此为本次诊断工具现象，不作为 Collector 业务失败或数据丢失结论。
## 2026-11-30 阶段预算候选验证（未部署）

本轮移除组件中从 managed-job manager 创建时开始计时的工具调用窗口，改用执行、命令和后台收尾各阶段的约束。Collector 仅更新接入配置生成和显式迁移，不修改业务队列、视频转写、Flomo 或调度实现。新配置不保留旧 `maxDurationMs` 模式，历史作业 deadline 与失败证据保留。

候选版本为 js-superagent `0.17.0-alpha.0`、js-longrun `0.2.0-alpha.7`、skill `0.10.0`。目前本节仅记录候选实现及验收范围，不代表发布、安装或线上成功。新部署生成阶段配置；已有部署默认通过公开只读 observer 预览，apply 需要停止服务和明确的配置 revision，仅更新 job settings。

本地源码候选验证：Node 24.22.1 下 `npm test` 172/172（含 8 项新增配置/迁移检查）；独立临时消费者的 `explicit-routing.acceptance.mjs` 1/1，使用新 skill 解析准确 SDK/longrun，公开配置阶段预算、核对只读设置并实际执行固定入队命令。自定义测试 Harness 明确提供本轮 30 秒执行预算；入队只产生 pending 队列，不采集、不发信、不更改 schedule。skill 与 longrun 在 Node 24.22.1 / 最低 Node 22.13.0 的组合检查分别均为 60/60、213/213，无跳过；原锁定开发基线在两版 Node 下分别为 skill 56 通过/4 项显式候选跳过、longrun 211 通过/2 项候选跳过。独立合成项目还用已安装旧 SDK 创建 60 秒配置，再通过新 SDK 的公开 observer/迁移入口完成预览、revision 写入、幂等重跑及拒绝旧写者，两版 Node 均通过；没有读取或变更生产工单。以上为源码候选结果，最终干净归档和发布验证另行记录。

待完成：SDK 完整跨执行器与旧期限迁移回归、最终干净包检查、发布/本机升级，以及用新网页和视频追踪自然批次、正文/转写、Flomo、飞书实际送达。业务周期保持 30 分钟，原生 tick 1800 秒、报告核对 30 秒。历史视频不因升级自动恢复，历史通知不自动补发。

### 最终候选、完整 CI 与 SDK 合并

SDK 干净候选来源 `e074f0fb6545a57b23976875137e13668940f153`，归档 SHA-256 `54b88df1020a50ef7caab4aeda9221af2c679543821870f5639208959761658f`。与 longrun `90ea5c444b8aa0a3a5b40325ce7c3c6d2d74427c` 的干净归档（SHA-256 `6fd355c27a9371abcc26f2626c52ef525055f897f711e9e8cd9cb6135c6200cf`）安装在同一个临时消费者，逐项校验 SDK 339 个文件、longrun 31 个文件及权限；skill 60/60、longrun 213/213、Collector 172/172 和实际入队命令验收 1/1 全部通过，无跳过。此阶段仍只使用隔离业务状态。

[SDK PR #35](https://github.com/imjszhang/js-superagent/pull/35) 的 [完整 CI 46286765540](https://github.com/imjszhang/js-superagent/actions/runs/46286765540) 通过 **1973/1973 Node、154/154 core、154/154 SQLite**、类型和干净包检查，最低 Node 22.13 合同组 **160/160**，均无失败或跳过。原生目录事件测试原样在 GitHub macOS 环境通过；本机相同测试及未修改基线均观察不到目录事件的限制仍作为历史证据保留，不宣称本机环境已经修复。新增合同明确覆盖模型执行超过 60 秒后首次启动命令仍可用、命令自身期限、后台收尾、预览租期、迟到回调和取消清理。

PR 已合并为 `d93cde3bc749fcaecfc8a5031fe8717985fb42b7`，正式 OIDC [run 46288177760](https://github.com/imjszhang/js-superagent/actions/runs/46288177760) 已触发一次，尚待发布核验。本机仍为上一部署；本节不将 CI 或已触发发布记为部署/实网成功。用户已明确授权最后通过 lark-cli 发送新的网页和视频链接，后续将使用用户身份向 js-collector 私聊发送，按原自然批次追踪，不重放历史请求。

### 正式发布和准确制品核验

上述候选之后，三个版本均完成发布与核验；本节为后续事实，不改写先前候选阶段的状态。

| 组件 | 版本与准确发布来源 | 发布证据 |
| --- | --- | --- |
| SDK | `0.17.0-alpha.0`，`d93cde3bc749fcaecfc8a5031fe8717985fb42b7` | [唯一 OIDC run 46288177760](https://github.com/imjszhang/js-superagent/actions/runs/46288177760)、[Release](https://github.com/imjszhang/js-superagent/releases/tag/v0.17.0-alpha.0) |
| longrun | `0.2.0-alpha.7`，`f2c4b898cb0e6928d7e5c6402a135df82196749c` | [PR #9](https://github.com/imjszhang/js-longrun/pull/9)、[唯一 OIDC run 46290039559](https://github.com/imjszhang/js-longrun/actions/runs/46290039559)、[Release](https://github.com/imjszhang/js-longrun/releases/tag/v0.2.0-alpha.7) |
| skill | `v0.10.0`，`ae183f1f32c40a1526740b019a7c8aa24d926845` | [PR #25](https://github.com/imjszhang/js-superagent-skill/pull/25)、[Release](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.10.0) |

SDK 发布准备及同源主分支 CI 均通过；longrun 的 Ubuntu/macOS × Node 22.13/24 四组 CI 各 **213/213**，发布准备再次 **213/213**。两包的原始工作流制品、已测试候选与 npm registry 包逐字节一致，SHA-256 分别为 `54b88df1020a50ef7caab4aeda9221af2c679543821870f5639208959761658f`、`6fd355c27a9371abcc26f2626c52ef525055f897f711e9e8cd9cb6135c6200cf`。官方 API 下载的 artifact ZIP 来源、大小和摘要、包 integrity、npm 签名和 signed provenance 均核验通过；证明绑定准确仓库、源码、`publish.yml`、main ref 与同一次 workflow attempt。注册表可见前只等待和只读重查，没有重复发布。两个 `alpha` 已指向新版本，历史 `latest` 保留。

全新 registry 消费者确认 SDK/CLI/observer 可用、longrun 解析同一准确 SDK peer，缺失状态被拒绝且没有初始化运行状态。两个 annotated tag 指向原发布源码，Release 的 tgz 与 manifest 下载后仍与工作流原件一致。manifest 的 `published:false` 描述准备阶段，不代替实际发布回执。

skill 的主分支 [CI 46290722061](https://github.com/imjszhang/js-superagent-skill/actions/runs/46290722061) 与标签 [CI 46290775082](https://github.com/imjszhang/js-superagent-skill/actions/runs/46290775082) 均对最终 registry 组合通过 **60/60**，无跳过；旧开发基线的 56 通过／4 个显式可选跳过另记。安装归档仅含 24 个技能文件，Git blobs、权限、解压树、annotated tag 及 `SHA256SUMS` 全部一致，归档 SHA-256 `aad0eb012ff00e3217feae1edc9570201f3a3b0f9ce449ec4386f60b89ebc37e`。后续发布文档 [SDK PR #36](https://github.com/imjszhang/js-superagent/pull/36)、[longrun PR #10](https://github.com/imjszhang/js-longrun/pull/10)、[skill PR #26](https://github.com/imjszhang/js-superagent-skill/pull/26) 均经检查合并；发布标签和安装树没有随文档更新移动。

### 本机停服迁移及独立复核

**2026-11-30 01:43–01:46（北京时间）**，重新盘点共享组件仍只有本项目使用者。先通过正式管理入口停止 longrun 和 SDK，确认包装进程、执行归属及持久 owner 退出，完成一致备份并卸载旧服务注册。全局覆盖前再次检查注册清单、停态和已知路径进程，没有发现新增使用者或存活受影响进程。此检查不宣称能够发现所有未知动态加载者。

安装准确 registry 版本后，SDK **339/339**、longrun **31/31** 文件的内容、权限和文件集合与原发布包严格一致，无额外文件或差异。skill 从准确发布 tag 安装，24 个文件与已核验安装树一致。通过标准绑定替换，实际 Node **24.22.1**、Lark SDK **1.76.0**、包根、单一 peer 及原 wrapper/参数/环境保持一致。

服务停止时，通过公共预算迁移将 jobs settings **revision 5→6**：删除 `maxDurationMs=60000`，新增 `backgroundTimeoutMs=1800000`，将原预览上限独立保留为 `maxPreviewTtlMs=60000`。`maxJobs=10`、`maxActive=1`、`maxDepth=2` 及 limits 之外全部设置（包括 30 秒入队命令）一致。SDK 状态仅变更单调 clock、`jobs:settings`、最低 SDK 版本，并增加一行 `phased-job-lifecycle` schema **16→17** 迁移；旧迁移记录、其余表和键保留。schema 与配置变更并非一个跨表原子迁移承诺，实际停态差异经过单独审阅才启动。

Collector 三个业务数据库、配置、`nextDueAt`、冻结资料、归档引用、项目身份和知识均与停机基线一致。按原运行意图和入口重装恢复，**01:46:21.285** 两服务 healthy，schema 17、explicit 路由和 **30 分钟 / native tick 1800 秒 / 报告核对 30 秒** 均符合预期。没有手工 tick、重试历史视频、重转写、重发 Flomo 或补发历史通知。

新正式绑定下完整 Collector 回归 **172/172**、实际固定入队命令验收 **1/1** 全部通过，无失败、取消或跳过；均使用临时状态，没有调用真实模型或外发。独立只读复核进一步确认旧业务表（含 1687 篇文章）、19 个领域工单、30 个 triggers、30 个 dispositions、19 个 threads、19 个 decisions、75 个 receipts 及 28 项 SDK 工单／作业相关历史记录未被重置。被动观察 **35.163 秒**，核对时间由 **01:49:51.629→01:50:21.691** 自然推进，心跳推进、进程归属稳定，两组件持续健康。私有证据存于 `~/.js-superagent-maintenance/collector-phased-alpha0-20261130/`，包括 `independent-post-upgrade-review.json`；凭据、消息正文及授权 URL 不提交。

### 新链接真实验收：等待飞书用户发送权限

用户明确要求由 lark-cli 最后直接发链接测试。发送前的 `--dry-run` 以用户身份调用，返回 `missing_scope: im:message.send_as_user`；没有发送任何测试消息。已发起仅此权限的增量 OAuth，仍待用户完成。机器人身份发送给自身不等价于原操作者输入，因此没有用这种方式替代验收。

已只读确认待测网页与视频均为新目标，并准备原消息→明确路由→工单→真实入队回执→自然批次→字幕／ASR→入库→Flomo API 回执→飞书平台读回的观察工具。授权完成后才执行发送并记录实际结果；截至本节，不能宣称新视频已经转写、入库、推送 Flomo 或收到飞书批次通知。前轮通用结果通知 stale 的边界仍保留，不因预算修复或部署健康改记为已解决。

## 2026-11-30：用户新输入、结果通知 stale 调查与实施计划

用户随后选择本人向机器人私聊发送链接，已发送新网页与视频；该选择替代此前等待 CLI 用户发送 OAuth 的验收方式。没有以 bot 自发消息代替操作者输入，也没有重放历史请求。

- 网页于 **08:50:24** 成功进入 Collector 队列；对应结果协调于 **08:51:49、08:52:31** 两次 stale，第三次于 **08:52:50** completed，原入队通知实际送达。
- 视频于 **08:51:57** 成功进入 Collector 队列；结果协调首次于 **08:53:14** completed，原入队通知实际送达。
- lark-cli 以用户身份回读了准确的两条平台消息，均未删除，消息分别声明已入队、等待下批并启用 Flomo。平台消息存在不等于用户已读，也不等于业务已处理或 Flomo 已推送。
- **09:06:16** 的只读快照中，两项均为 pending/queued、attempts=0、flomo_status=pending，尚未关联新批次。配置仍为采集 30 分钟，报告核对与业务采集独立。这是该观察时点的事实，不推断之后的执行结果。
- 网页结果记录虽为 completed，仍残留 failureKind=stale 和旧 error；两次失败历史保留。缺少提交时结构化资源差异，不能逐次证明由哪一个字段引起。

在已发布 SDK 同版源码的隔离项目中，结果事件处理期间插入一条无关 progress，即可复现第一次 stale、第二次 completed 且旧错误残留；没有真实模型、飞书或业务外发。现有 `w2-coordination`、`w2-coordination-runtime`、`w8-w11-coordination`、`material-result-notification`、`material-coordination` 五组测试合计 **43/43** 通过。现有通过保护原来的权限、事务、读取和材料边界，并不能证明本问题已修复。

代码审查确认工作结果路径仍校验宽上下文，材料签名与共享会话也需一起收窄；成功分支、错误归档、分类及 UI 展示需要统一。原型采用定向结果接力及具体动作核验，但没有与 SDK 完全等价的材料权限模型，不能据此删除现有保护。

本轮 [实施计划](COORDINATION_RESULT_STALE_PLAN.md) 已形成，覆盖事件投影/会话/依赖、权限和 Outbox、结构化诊断、schema 迁移、组件测试与正式采用。本次只更新计划和核验记录，未修改组件运行代码、升级服务、手动触发采集或恢复旧失败。此前在途业务验收继续与该修复分开记录。

### 现网旧版本：首个自然批次与视频准备

**09:16:30.642–09:19:36.579**，原生服务自然开启并完成一批，冻结上述两个新任务，结果为成功 1、等待 1、失败 0。网页 attempt=1，入库正文 3,629 字符、摘要 744 字符；Flomo 于 **09:19:36.517** 返回 HTTP 200 / code 0，持久状态为 sent。

视频在首批结束时仍是 `retry_wait/waiting_video`，没有被当成失败或成功推送。archive 原准备任务随后于 **09:19:43.288** 成功，Whisper 中文转写 3 段、22 字符，attempt=1；等待后续自然批次导入。转写存在不等于摘要、入库或 Flomo 成功，内容门槛仍按既有规则检查。

首批报告工单于 **09:20:06.019** completed，准确关联本批 hostReference；飞书已有唯一平台发送回执，并通过 lark-cli 实际回读未删除消息，内容为网页已入库并推送 Flomo、视频仍在等待。这是本批结束时的快照，不与稍后准备完成矛盾。平台回读不证明用户已读。

以上均发生在仍部署 `0.17.0-alpha.0` 时，属于此前业务验收，不计作本轮结果上下文修复验收。全程保持 30 分钟 / 1800 秒 / 30 秒，未手动采集、重放或补发。新的修复分支、组件回归、发布与采用另行记录。

### 现网旧版本：视频自然导入与第二批通知完成

第二个自然批次于 **09:49:37.306–09:51:29.726** 处理唯一视频任务，成功 1、等待 0、失败 0；开始时间距前批结束 **1800.727 秒**。原 archive prepare 仍为 attempt=1，没有重新转写。独立只读比对确认入库正文 344 字符完整包含原 22 字符转写，摘要 424 字符；Flomo 于 **09:51:29.720** 返回 HTTP 200 / code 0，持久状态 sent。

报告 Worker 于 **09:51:59.422** completed，独立报告核对已推进为 `ticket_completed`。结果协调于 **09:52:20.048** stale 一次，第二次于 **09:52:41.983** completed，存在唯一飞书发送回执；**09:54** 通过 lark-cli 用户身份实际回读正确机器人、私聊和未删除的原消息，明确报告视频转写、正文、摘要及 Flomo 成功。首批通知结果协调也曾于 **09:20:24.804** stale 一次，第二次 **09:20:57.526** completed；两项旧成功记录残留的当前错误问题仍存在，未手改历史。

两条原样本的完整业务链路因此通过，通知存在旧机制的自动重评；这两种事实分开记录。原采集频率保持，未执行任何人工 retry、collect、tick 或补发。它们均在本轮 SDK 修复部署前完成，不能替代新版本的新输入验收。私有证据保留原事件、批次、Flomo 接收时间、内容哈希和平台消息关联。

## 2026-11-30 结果上下文与状态诊断修复：实现和最终包验证

SDK [PR #37](https://github.com/imjszhang/js-superagent/pull/37) 已合并为 `bc1fe2b3382ad3e7c72624d0c82b453c1bb3d490`，与最终候选 `522a46fc74f237f70dec971dae17ee4eb5624cfa` 树一致。[最终 PR CI](https://github.com/imjszhang/js-superagent/actions/runs/46337436062) 通过 **2022/2022 Node、154/154 core、154/154 SQLite、208/208 最低 Node 22.13 合同测试**，无失败或跳过；类型、包边界、上游核心与干净包检查通过。第一次 CI 的 future-schema fixture 仍把已支持的 18 当未来版本，修正为 19 后通过。原生目录事件测试在 CI 原样通过，本机同三项仍收不到原生事件的已知限制未被隐藏或更改断言。

工作结果路径使用 version-1 合同，只提供原事件、目标工单及必要宿主事实；实际初始信息与扩读逐项校验，模型会话按事件和尝试隔离。提交继续在一个事务中校验 owner、权限、材料和动作并写 Outbox。普通暂停／停机中断保留原截止与次数，真实撤权优先终止；旧 owner 不写入新尝试。成功清当前错误、保留有界诊断历史；旧成功记录只读展示，不改写旧原始行。状态 schema 18 形成旧写者屏障，历史失败不自动重放。

最终诊断归档：SDK SHA-256 `2607187f6bd1da7969825c9a65ae47a1f19c66a0ed2ebdc762955fb2fa8af376`；longrun SHA-256 `b1907ea874fde805a0307066f9e53f203493f5ef849c30c0d495fc87cb092281`。来源分别为上述 SDK 候选、longrun `10dd675`，skill 最终候选 `241be354b6cafef8689a894ca21c0d33dcdb43d6`。独立消费者安装后及测试后均逐字节核验 SDK 343、longrun 31 个文件与模式，唯一 SDK peer 一致。完整 skill 套件 **60/60**、longrun **213/213** 分别在 Node 24.22.1 和 22.13.0 通过；Collector **172/172**、路由与结果通知验收 **1/1** 通过，均无跳过。

Collector 本轮仅更新验收测试、文档和后续正式 skill 安装副本；队列、视频、Flomo 与调度实现不改。验收 Harness 明确声明新工作事件能力，使用隔离临时状态和模拟飞书接口，证明两条请求各产生一次真实本地入队、两条结果首次协调成功并各通知一次，重放不重复，且没有开启采集批次。该测试不是实际用户、原生模型或飞书送达证据。完整 skill 消费者测试补齐公开 trial 目录合同，CI 同步覆盖完整准确安装组合；没有改变组件运行时来迎合旧断言。

SDK [受信发布 run 46338752801](https://github.com/imjszhang/js-superagent/actions/runs/46338752801) 已仅触发一次，来源为准确合并提交；本节记录时仍在准备阶段。正式注册表、签名／来源证明、GitHub Release、本机采用及新输入实测另行记录，不能由上述隔离通过推断。采集配置保持 **30 分钟 / 1800 秒 / 30 秒**。

### 三组件正式发布与采用前核验

SDK [0.18.0-alpha.0](https://github.com/imjszhang/js-superagent/releases/tag/v0.18.0-alpha.0) 已由上述唯一受信 run 发布，来源 `bc1fe2b3382ad3e7c72624d0c82b453c1bb3d490`；[main CI 46338708458](https://github.com/imjszhang/js-superagent/actions/runs/46338708458) 通过。longrun [PR #11](https://github.com/imjszhang/js-longrun/pull/11) 合并为 `1f8a7feabb88d29edf323fa6682fab0ba3452703`，由唯一 [受信 run 46340559209](https://github.com/imjszhang/js-longrun/actions/runs/46340559209) 发布 [0.2.0-alpha.8](https://github.com/imjszhang/js-longrun/releases/tag/v0.2.0-alpha.8)；main/tag CI 均通过，macOS/Linux × Node 22/24 各通过 213 项。longrun 只更新 peer、包信息和集成验证，没有修改运行源码。

两个 npm 包的原 workflow artifact、registry 归档、签名、签名来源证明、准确 peer 的干净消费者和 GitHub Release 原始资产均独立核验通过，归档与上述最终候选逐字节相同；SDK 和 longrun 的历史 `latest` 分别保持 `0.14.0-alpha.0`、`0.1.0-alpha.2`，新版本进入 `alpha`。SDK manifest SHA-256 为 `242ff2af0947ee9d2c9428676a6717ed71bfd5d5c35ec67c0d5b77dc79e21dc7`，longrun manifest 为 `8c9c1a8e5a33092a0d1ec9a2acd51e1703b43e72dc187d64f4b0ad1836325e2d`。首次 registry 查询发生在原发布 job 尚未完成时返回 404，等待原 run 完成后验证通过，没有重新发布。

skill [PR #27](https://github.com/imjszhang/js-superagent-skill/pull/27) 合并为 `f2c546cd08c6b2631436e42bf5dfb60479d02a9e`，与最终候选树一致；[main CI 46341284443](https://github.com/imjszhang/js-superagent-skill/actions/runs/46341284443) 和 [tag CI 46341401248](https://github.com/imjszhang/js-superagent-skill/actions/runs/46341401248) 均通过。正式 [v0.11.0](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.11.0) 的 annotated tag、来源、24 个技能文件、权限、归档及 SHA256SUMS 已核验；归档 SHA-256 `82bc4055c3567ae4c76a292504b54bb4ffa395ed441f956c2e46938b06bcfdcf`。CI 对已发布准确组件运行完整 60/60 套件；旧开发基线的 56 通过、4 个显式可选跳过另记，不与新组合混合。

发布核验完成不代表本机已升级。停服前独立复核发现维护脚本原检查会遗漏活动协调者，并可能接受陈旧 idle 心跳；正在补齐新鲜健康状态、公开 owner 证据及停止 longrun 后的再次检查。此时生产尚未变更，业务仍由旧组合自然运行；不把这项维护工具修正混入 Collector 或组件运行源码。

### 本机采用：schema 18 与历史状态保留

**10:35–10:38（北京时间）**，本机完成标准停服升级。共享组件仍只有本项目一个登记使用者；实际进程盘点为原 SDK 包装、技能包装和 longrun 三个进程。维护工具已补齐两次新鲜健康与 owner 检查，9/9 隔离测试通过；只允许空闲 service loop 存活，其他活动或未知 owner 阻断。该检查是两个时点的证据，不宣称能原子阻止最后瞬间的新输入。停止 longrun 后再次确认无协调/Worker/外部准备工作，停止 SDK 并确认真实进程和持久 owner 退出，完成 SDK 公共一致备份及三个业务库、机器状态和文件备份，然后卸载服务注册。

覆盖全局包前再次确认无剩余服务注册或受影响进程。安装准确 registry 组合且禁用安装脚本；SDK **343/343**、longrun **31/31** 文件与发布归档的字节、权限和文件集合完全一致，skill **24** 个文件由准确 tag 安装并核验。迁移前维护工具的 CJS `require.resolve` 无法解析 SDK 的 import-only export，检查按预期停止，尚未重绑或迁移。改用准确 Node 的 ESM public resolver 后，4/4 隔离用例和真实只读 peer 检查通过；保留原失败回执，未修改安装包或放宽 peer 检查。

标准重绑保留 Node **24.22.1**、Lark SDK **1.76.0**、原包根、准确单一 SDK peer、wrapper/参数/环境与运行意图。通过公共 `upgradeRuntime()` 完成 schema **17→18**。停机差异仅为 `runtime:minimum-version` 更新及新增一条 `work-event-context-v1` migration；kv 仍 418 行，migration 15→16 行。原始与公开 jobs settings 完全相同，没有再次迁移预算配置。历史协调事件、工单、作业、材料、回执、domain/receipts/effects 表，Collector 三个业务数据库、到期状态、冻结文件、视频引用、授权身份和知识全部与一致备份后的停机基线相同。

**10:38:57.109** 两服务恢复 healthy，schema 18、explicit 路由与 **30 分钟 / native tick 1800 秒 / 报告核对 30 秒** 均通过。随后在本机准确绑定下再次运行 Collector **172/172**、路由与通知验收 **1/1**，无失败、取消或跳过；测试使用隔离状态和模拟通道，无真实模型或外发。独立只读复核确认 **38 条**旧 completed 原始记录逐字节未变，**10 条**残留错误经发布包共用的纯展示投影只作历史诊断。没有执行会初始化 runtime 的 CLI；这项证据不是公共 CLI 的实际运行测试，Collector 代码也未引入私有读取。

SDK [发布文档 PR #38](https://github.com/imjszhang/js-superagent/pull/38)、longrun [PR #12](https://github.com/imjszhang/js-longrun/pull/12)、skill [PR #28](https://github.com/imjszhang/js-superagent-skill/pull/28) 均经 CI 通过后合并，原发布 tag 和资产未移动。私有维护证据在 `~/.js-superagent-maintenance/collector-work-event-alpha0-20261130/`；凭据、原消息正文、数据库备份和授权 URL 不提交仓库。

独立复核进一步确认 **175 个**受保护 KV 记录、**7 个**领域／回执／effect 表的停机前后证据一致。首采样后 **51.004 秒**，同一 watcher 代次的 `lastSuccessfulReconcileAt` 从 **10:38:56.996→10:39:57.121** 自然推进，触发来源为 periodic，两次均健康。当前业务库、保留文件及业务到期状态仍无变化。这验证周期核对在运行，**不证明本机原生目录事件已实时到达**；本机原生事件测试限制继续保留，不能用周期成功覆盖它。

**N7 新输入验收仍待用户发送新网页和含语音的视频。** 旧两条样本此前在旧版本完成，不算作新修复真实验收。升级过程没有手动 tick/collect/retry、历史重放或补发；不能从服务健康和模拟通知通过推断真实转写、入库、Flomo 或飞书送达。

### N7 新输入验收：入队与首次通知

用户于 **12:18** 连续发送新网页和新视频，均在新版本下被明确路由首次接受，分别创建唯一工单。网页于 **12:19:21.820**、视频于 **12:20:08.666** 各新增一个 Collector job，均非历史复用；入队命令各执行一次。两条入队通知已通过 lark-cli 以用户身份回读正确机器人和私聊中的准确平台消息，均未删除，包含准确 job ID、等待批次及启用 Flomo 的说明，没有“未授权 Flomo”误提示。平台回读不证明用户已读，也不代表业务采集或推送完成。

两条 result 均使用 `work-event` version 1，第一次因同目标 ticket 版本变化自动重评，第二次 completed；成功记录没有当前 error/failureKind，保留各一次历史 stale。只读复核精确重建两个目标投影：仅将当前 `status=completed` 改为 `running`，即可分别得到记录中的 previousVersion；当前完整投影 hash 与 currentVersion 也一致。原因是终态报告已持久化时原执行锁尚未释放，投影沿用执行锁优先的状态，随后锁释放引起自身状态变化。两目标的 host facts 均为空；此次证据不支持“其他工单进展造成冲突”。该 SDK 收尾边界仍需补回归与修复，不能把第二次成功记作首次无冲突通过。

**12:20** 的只读快照中，两任务均 pending/queued、attempts=0、Flomo pending，视频尚无 archive prepare；无活动批次或采集租约。业务到期时间为 **12:20:10.544**，native tick 上次于 **12:08:58** 检查，下一自然检查估计 **12:38:58 左右**。到期时间不是即时触发承诺；继续等既有定时器，不手动 tick/collect。批次、转写、入库、Flomo 与批次通知另按真实结果续记。

自然批次实际于 **12:38:58.820–12:41:36.371** 运行，两条新 job 同批冻结，结果成功 1、等待 1、失败 0。网页首次采集完成，正文 **2,370** 字符、摘要 **759** 字符，Flomo 于 **12:41:36.304** 返回 HTTP 200 / code 0，状态 sent。视频建立唯一新 prepare task，于 **12:41:40.913** succeeded，attempt=1，取得 Whisper 中文转写 **407** 字符、**41** 段，待下一自然批次导入。随后发现同 videoId 存在 11 月 28 日的归档文章及转写资产；新 prepare 成功不能直接记作本轮新执行 ASR，缓存和本轮导入关系需单独核对。

首批报告 Worker 于 **12:42:02.822** completed，报告核对自动推进为 ticket_completed；结果协调首次 **12:42:03.604** stale，第二次 **12:42:48.678** completed，无当前错误且保留历史冲突。飞书唯一批次通知已实际回读，说明网页入库、摘要和 Flomo 成功，视频在批次结束时仍等待下载／转写。该文字是批次冻结结果的快照；prepare 在批次结束后约 4.5 秒成功，不改写原报告。

独立只读核验确认本次视频 prepare **复用了 11 月 28 日的 Whisper 转写缓存**：语言、媒体 SHA-256、41 段及合并正文逐项一致，转写资产的修改时间仍为原日期。新的 prepare 身份和成功时间不代表新执行 ASR；本轮媒体文件写入也不足以单独证明网络重新下载。同 videoId 的既有文章与历史 Flomo 成功记录保留；必须等当前 job 实际关联文章和返回去重结果，才能确认当前请求完成，不能拿旧文章和旧发送回执充作本轮新入库或新推送。

### N7 发现的同一执行清理冲突：补充修复

SDK [PR #39](https://github.com/imjszhang/js-superagent/pull/39) 的候选 `bd7895546705ea83881939650b5ba7c7dc70da1d` 将结果通知的业务状态与同一执行实例的进程清理状态区分。仅在已核实的终态 Worker 事件、原 domain/assignment/run 身份一致、结果已经提交且没有后台工作保留时，忽略该 producer 的清理占位；同工单的其他执行 lane 仍算运行中。实际业务状态仍保留取消、中断、失败、排队、等待和完成的原优先级，公开执行观察仍如实展示占位。权限、材料、扩读、原事件锚点和 Outbox 校验不变。

隔离原版复现为 **4 项保护测试通过、1 项清理竞争失败**；修复后新增回归 **17/17**、扩展 Node 24 测试 **289/289**、最低 Node 22.13 CI 选择 **225/225** 通过，core 与 SQLite 各 **154/154**、类型和干净包检查通过。完整 CI、准确包消费者与正式发布另行记录；本节时生产仍为 alpha.0，等待当前视频自然批次结束。补丁只改 SDK；skill 将用 0.11.1 核验精确组合，longrun 保持 0.2.0-alpha.8，Collector 业务代码与 **30 分钟 / 1800 秒 / 30 秒** 配置不变。

### N7 两条新输入验收终态：自然批次、缓存去重与平台回读

本节记录上述用户新发网页、视频消息的最终结果，实际运行组合仍为 SDK **0.18.0-alpha.0**、longrun **0.2.0-alpha.8**、skill **0.11.0**。两条消息均建立了本轮新工单和新 Collector job；视频内容则与既有归档相同，不能将“新输入”理解为此前从未采集的视频。以下结果不替代同一执行清理冲突补丁的发布、部署或后续验收。

网页在首个自然批次首次入库，正文 **2,370** 字符、摘要 **759** 字符，summary complete；业务 job attempt=1、succeeded。其本轮 Flomo 持久回执为 **12:41:36.304，HTTP 200 / code 0**，`sentToFlomo=true`、`flomo_status=sent`。这是网页本轮新推送的证据，与视频旧文章的历史发送回执分开记账。

视频的新 prepare 成功复用 **11 月 28 日**的 Whisper 中文转写缓存，正文 **407** 字符、**41** 段；转写资产的原修改时间未变，语言、媒体 SHA-256 与全部分段一致。第二个自然批次于 **13:11:37.109–13:11:37.228** 处理该 job，最终 attempt=1、succeeded，`cacheHit=true / existed=true / updated=false`，当前结果明确关联原有文章，文章创建与更新时间仍为 11 月 28 日。正文包含完整转写，原转写与文章前缀 SHA-256 均为 `7e75cf8c851b431e9d3b837b930bad1ccb0a5302f0d2c8888dc8387aa6d2cbd4`，结构化抓取记录的 41 段及本轮 prepare 身份也匹配。本次没有新执行 ASR、没有新增或改写文章。

视频本轮 `sentToFlomo=false`、`flomoStatus=skipped`，持久警告为 `FLOMO_DUPLICATE_SKIPPED`，没有本轮 Flomo receipt；这符合重复收藏不重复推送的规则。关联旧 job 的 HTTP 200 / code 0 回执属于 11 月 28 日，不能用作本轮视频新推送成功证明。第二批统计为 total=1、succeeded=1、skipped=1，其余等待、重试、失败和不确定计数均为零；此处 skipped 是 Flomo 去重，不表示视频 job 失败。

第二次 native tick 实际为 **13:11:37.102–13:11:37.288**，errors=0；距上一 tick 的结束时间 **12:41:36.432** 为 **1800.670 秒**。公共 health 的 `nextCheckEstimate` 按 `lastFinishedAt + 1800 秒` 估算，因此当时准确估计为 **13:11:36.432**。观察期间曾按上一轮开始时间估计约 **13:08**，该估计不准确，以本段实测更正。业务间隔仍为 **30 分钟 / native tick 1800 秒 / 报告核对 30 秒**；业务 due、健康估计与操作系统实际触发分别记录，不把配置间隔解释为固定墙钟时刻或严格相邻开始时间。

两批报告工单均自动完成，Collector 报告回执均为 `ticket_completed`。第二批结果协调于 **13:12:05.679** 保留一次历史 stale，随后第 2 次自动重评，于 **13:12:29.692** completed；当前 error、diagnostics 为空。连同两条入队结果和首批报告，本次四条结果协调均发生一次同目标状态变化冲突后成功，没有人工 retry。历史冲突没有被清除，也不能把最终成功写成首次无冲突通过；上述补充修复仍需独立采用与复核。

两批报告另经原始 history 与固定 **alpha.0** 投影的精确重建核实：当前卡片 hash 分别与各自记录的 `currentVersion`、成功尝试的 ticket dependency 完全一致；仅将 `status=completed` 改为 `running`，即可分别得到原 `previousVersion`，其余字段不变。两目标均只有一个 assignment，事件与持久 execution identity 的 domain／assignment／run 同源，host facts 与材料来源均为空。这证明两批与已核实的两条入队结果一样，投影冲突限定在本目标的 running→completed 状态变化；结合固定版本执行占位优先于已提交终态的规则，与同一执行收尾边界一致，并非仅凭 stale 分类归因。历史 execution 锁行已清理，未据此声称重建了当时的具体 PID 或精确清理时刻。重建证据保存在同私有维护目录的 `live-video-evidence/batch-result-projection-reconstruction.json`。

两条入队回执、首批通知及第二批通知均已从正确机器人私聊的平台消息实际回读。第二批于 **13:14:30.585** 完成只读核验：消息未删除，内容 SHA-256 与 SDK Outbox 完全一致，唯一对应通知为 sent、平台已接收。消息说明视频成功、摘要完成、Flomo 已跳过；它没有明确说明转写缓存和旧文章复用，缓存边界来自上述数据核验，不能扩张解释通知文字。平台回读证明平台消息存在并匹配，不证明用户本人已读。

本轮没有手动 tick、collect、retry、清缓存、重转写或历史通知补发。两只只读观察器均已停止。最终私有证据保存在 `~/.js-superagent-maintenance/collector-work-event-alpha0-20261130/live-video-evidence/video-observation-20261130T051314198736Z.json`（SHA-256 `51abe02fe3c3108f2784aa2d811d8e1f490a6bb6e666055e2b98d0eb646c121d`），平台回读核验保存在同维护目录的 `live-acceptance/batch2-platform-readback-verification.json`；原消息、正文、平台身份与授权 URL 不提交仓库。

### 同一执行清理补丁：正式发布与准确包验证

SDK [PR #39](https://github.com/imjszhang/js-superagent/pull/39) 合并为 `86f4e0492419c0036a0f2ed54512e2d73ffee0ba`，整树与冻结候选 `bd7895546705ea83881939650b5ba7c7dc70da1d` 一致。[PR CI 46356242285](https://github.com/imjszhang/js-superagent/actions/runs/46356242285) 通过 **2039/2039 Node、154/154 core、154/154 SQLite、225/225 最低 Node 22.13 合同测试**，无失败、取消或跳过；main CI 46357640721 也成功。只有完整检查完成后才合并并触发唯一 [受信发布 run 46357719381](https://github.com/imjszhang/js-superagent/actions/runs/46357719381)，没有本地 npm publish。

正式 [SDK 0.18.0-alpha.1](https://github.com/imjszhang/js-superagent/releases/tag/v0.18.0-alpha.1) 的 workflow artifact、registry 归档、npm 签名和签名来源证明、准确安装消费者、annotated tag 及两个原始 GitHub 附件均核验通过。归档 SHA-256 为 `352ee9e1a998721d3b58303f2490a32de52151f62ee648e754c9108073d6c71e`，manifest 为 `00941c8a9885efa08059ee1d4a7d8e8799e1011ea8ff7af75bdae767cc918483`；候选、workflow、registry 与 Release 归档逐字节一致。tag object `fedeaaa1056b3d566cccd692ce0f53d935a07396` 指向准确发布源。`alpha` 已指向 alpha.1，历史 `latest=0.14.0-alpha.0` 不变。发布 job 进行中的第一次查询曾返回 404，原 run 完成后版本可见；没有重复发布。

longrun 保持已发布的 **0.2.0-alpha.8**，没有修改、重新打包或重新发布。以原 source/run/artifact 建立新的 alpha.1 peer 验证身份，独立核验 registry、两包签名／来源、唯一实际 SDK peer、只读 observer、CLI 与不创建 runtime state；再用新验证收据重新下载核对原 tag 和 Release 附件，全部通过。归档仍为 `b1907ea874fde805a0307066f9e53f203493f5ef849c30c0d495fc87cb092281`。

skill [PR #29](https://github.com/imjszhang/js-superagent-skill/pull/29) 合并为 `b0e6e051556264c528178b6277f10b5e47ebccb3`，整树与 `b867b5ac27313c4fd91cb425d7619c8888431408` 候选相同；main CI **46359785424** 和 tag CI **46359972134** 均通过。正式 [v0.11.1](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.11.1) 的 annotated tag、准确来源、24 个安装文件与权限、归档和 SHA256SUMS 均核验通过，归档 SHA-256 `4ea879b92e7c2c409f58a54d4f7e9b4ce834b2540e503a476c055392dafff3e6`。tag object 为 `ce5a7b97f222ce5e567347a0aa6dc5a5d89042ef`。后续发布说明另行提交，不移动正式 tag 或替换附件。

最终准确包组合在 Node **24.22.1 / 22.13.0** 分别通过 skill **60/60**、longrun **213/213**；隔离 Collector **172/172** 和路由验收 **1/1** 通过。首次五套测试并行时，Collector 的既有 30 毫秒崩溃模拟租约在领取前过期，结果 171/172；保留该日志，其他套件结束后用同一标准命令独立重跑 172/172，未改源码、租约或断言。SDK **343**、longrun **31** 个归档文件在验证前后均为零字节／权限差异，唯一 peer 一致。冻结后补来的一行测试断言仅保存为私有 patch，未混入已测试发布源码或修改发布身份。

### 本机采用 alpha.1：保留 schema 18 和业务状态

待上述两条用户请求及全部结果通知自然结束后，**13:33–13:35（北京时间）**完成升级。只读盘点仍为本项目一个登记使用者和三个正常所属进程。维护工具通过两次新鲜健康、活动状态、owner 和外部视频准备核验，先停止 longrun，再确认 SDK 空闲后停止 SDK；确认进程与持久 owner 退出，一致备份 SDK、三个业务库及原配置／保留文件，再卸载原服务注册。覆盖全局包前重新核对零注册、零匹配所属进程；没有按裸 PID 停业务进程。

准确 registry 安装禁用生命周期脚本，SDK **343/343**、longrun **31/31** 文件内容、权限和集合与正式归档相同；skill **24** 个安装文件由准确发布 tag 生成并核验。标准重绑保持 Node **24.22.1**、Lark SDK **1.76.0**、原包根、唯一 ESM peer、入口、参数、环境、身份及原运行意图。

此次为 **schema 18→18** 补丁，不调用 runtime init、upgradeRuntime 或 configureJobs。停态独立比较确认 SDK **11 张表、504 条 KV** 的完整指纹相同，差异表为空；原 jobs／Coordinator 配置、业务工单、历史事件、材料、回执和 effects 保留。Collector 业务库、配置、due 状态、冻结文件、视频引用、授权身份和知识的完整基线相同。审阅零差异后才恢复原服务，没有历史重放或外发补偿。

**13:35:14.797** 两服务 healthy；实际组合为 SDK **0.18.0-alpha.1**、longrun **0.2.0-alpha.8**、skill **0.11.1**，schema 18、explicit 路由、**30 分钟 / 1800 秒 / 30 秒** 保持。随后按本机正式绑定运行 Collector **172/172** 和路由／结果通知验收 **1/1**，无失败、取消或跳过；测试只使用隔离状态和模拟通道，没有真实采集或发送。私有完整证据位于 `~/.js-superagent-maintenance/collector-work-event-alpha1-20261130/`。

上述安装和回归不能替代补丁部署后的真实新输入。此前四条结果均在 alpha.0 完成，保留它们的原失败历史；alpha.1 的首次真实通知与自然批次结果需另行核验。当前样本的视频缓存命中也不证明本轮新 ASR 或新 Flomo 发送。

独立只读复核再次确认准确文件／权限和唯一 peer，**499 项**受保护 KV、**86 个**原始协调事件（其中 **44 个 completed**）、**10 个**非 KV 表、三个业务库和保留文件／归档引用未变。两次采样相隔 **62.342 秒**，同一 SDK 进程及 watcher 持续健康，periodic 核对从 **13:37:58.680→13:38:58.807** 自然推进。此证据不证明本机原生文件事件实时到达，也不包含新模型或通道验收。

第二次采样首次检查为 `requires-review`，原因是恰好读到临时新增的 `source:feishu:owner`。准确 alpha.1 源码显示来源轮询取得该租约并在 finally 删除；当时 public owner 为 alive，随后两次只读查询该键均已消失。没有修改审计 allowlist 或覆盖原检查；另存分类证据，将唯一变化归为正常轮询租约，历史业务保护检查保持。最终独立复核证据为维护目录的 `independent-post-upgrade-review.json`，SHA-256 `30643564b55f6628246f1aa63320d781284021eed1fc4d7639188b12552e513b`。

skill 发布说明 [PR #30](https://github.com/imjszhang/js-superagent-skill/pull/30) 已经 CI 通过并合并为 `b7ca155f70270eb899f0cefec8eb9504fae477d5`，后续 main CI **46360723093** 成功，原发布 tag 和附件不变。SDK 发布说明 [PR #40](https://github.com/imjszhang/js-superagent/pull/40) 的完整 CI **46360700713** 两项成功后，于 **13:50:03** 合并为 `9d1957fd7962287b7443ea1e27f1dac80809440d`；仅改五份文档，原发布 tag 仍指向 `86f4e0492419c0036a0f2ed54512e2d73ffee0ba`，不替换正式包或当前部署。该文档合并后的 main CI 是另一次后续运行，不冒充已完成的 PR／发布源 CI。

已请用户在补丁部署后另发一条新网页链接，针对首次入队结果通知进行验收；此前样本不重放。最后一次只读采样 **13:48:54.076** 未发现部署后的新 operator 事件，真实验收保持 `pending-user-input`。额外观察器运行约 4 分 33 秒后已停止并核实进程退出，没有遗留轮询；证据为本轮维护目录的 `live-input-observation/observer-cleanup.json`。收到新输入后再继续原渠道实测。

### alpha.1 新输入：接单输出合同阻断，尚未进入结果通知验收

用户随后于 **14:09** 发送一条新的微信公众号链接，lark-cli 只读回查确认真实用户、原私聊、准确消息和未删除状态。SDK 于 **14:09:09.854** 保存原 operator 事件，外层协调 attempt=1；**14:10:33.138** 终止为 failed，phase=route、failureKind=inspection、code=`coordination_output`，错误为 **`Defer cannot carry an action`**。没有创建工单、Collector request 或 job；本轮没有正文采集、入库、Flomo 发送或批次报告，不能等待自然批次来补上尚未入队的请求。

原生轨迹确认同一协调尝试中共有 **3 次正常 completed 的模型调用**：首次加两次格式纠错，三次均无原生执行错误。每次都选择 `kind=defer`，同时填写原 `triggerId`，其余 `ticketId/title/read` 均为 null。v1 合同要求 defer 的 triggerId 也为 null，所以拒绝符合当前校验；外层 attempts=1 不等于没有纠错。这不是 App-server 启动超时、执行预算耗尽或结果通知 stale，也不是 Collector 队列失败。

检查实际发送的三份 prompt 确认，项目中“用户在已配置的收藏入口发送链接可按收藏意图处理”的说明完整存在。SDK 路由提示却无条件要求使用原 triggerId，没有明确 defer 分支应为空；两次纠错仅重复含糊的错误文本，没有点名 triggerId。schema 限制字段类型但未表达分支组合规则。模型对裸链接选择 defer 是意图判断；真正阻断的是它未按该分支的字段合同返回。该逻辑在 alpha.1 前已存在，本次结果清理补丁未修改它。

针对准确安装包的纯函数隔离复现得到相同结果：连续三次非法 defer 后抛 `coordination_output`；首次非法、第二次把 triggerId 改为 null 时，合法 defer 被接受。复现只用合成输入，没有初始化 runtime、调用模型、写生产状态或执行宿主业务。它证明字段合同和纠错次数，不证明完整协调随后一定会接单。

原固定故障通知已为 sent，并经 lark-cli 用户身份回读正确机器人和私聊的唯一消息，内容 SHA-256 与原 Outbox 相同；通知明确表示本次协调未完成、请求和已保存记录保留，没有误报入队。平台回读不证明用户已读。私有证据在本轮维护目录的 `live-acceptance-20261130T0609/`，包括原事件、来源与失败通知回读、`defer-contract-reproduction.json`；原消息、提示、身份和正文不提交仓库。

已向用户提出是否将这处接单合同修复及随后一次原消息恢复纳入范围。待确认前仅诊断与记录，没有修改 SDK、重启服务、人工 retry、重放链接或补发通知；采集配置仍为 **30 分钟 / 1800 秒 / 30 秒**。修复应统一 SDK 通用分支提示、字段反馈与有界纠错，保留严格校验和合法 defer 的原阶段转换；不得通过强制接单或让 Collector 读取组件私有状态兜底。入口来源事实与裸链接直接接单稳定性是另一个边界，不与本次字段阻断混为一谈。结果通知 stale 补丁的新输入实测目前是 **被前置接单失败阻断，尚未触达**。


### 路由合同修复 alpha.2：发布、升级与边界复核

2026-11-30，本轮修复集中在 SDK 通用路由层：统一各分支的字段合同，明确 defer 的 triggerId/ticketId/title/read 为 null；字段纠错点名问题，通用纠错保留原请求意图、授权与明确目标，允许主机要求的 defer/read/原 stop 分支变化。计数只在调用前预算检查通过后增加；最终失败原因被权限、期限或控制状态替换时，仍保留同一次可信路由异常的调用计数。没有增加 Collector 专用 URL 分流、队列读取或组件私有状态依赖。

复核发现的三处遗漏均已补修并测试：不完整输入与未读目标的纠错分支、首次/两次纠错开始前到期不虚增计数、暂停导致最终 stale 时计数保留及重开持久化；伪造错误属性不能注入计数。Node 24 相关回归 **128/128**、Node 22.13 **84/84** 通过。SDK [PR #41](https://github.com/imjszhang/js-superagent/pull/41) 完整 CI 通过 **2057/2057 Node、154/154 core、154/154 SQLite、243/243 最低 Node 合同测试**；准确合并源为 `653a62b425a9bda4c6404e2d2dd11fe8a4692dfd`，整树与已测候选相同。main 检查及唯一[受信发布流程](https://github.com/imjszhang/js-superagent/actions/runs/46378936537)均成功。

[SDK 0.18.0-alpha.2](https://github.com/imjszhang/js-superagent/releases/tag/v0.18.0-alpha.2) 的 workflow artifact、registry 字节与 SRI、npm 签名、签名来源证明、独立消费者、annotated tag 和 Release 附件均验证通过。归档 SHA-256 `3552305897680d2b52b9c15348aaa4542381210c27533818e72aaff7891d78f1`，manifest SHA-256 `2ee84fbb4659de1f296e677467339a473485026173dcfcbe9e251b9e0aacf46e`。longrun 保持 **0.2.0-alpha.8**，以新 alpha.2 peer 独立核验原发布包、签名/来源、实际唯一 SDK 解析及 Release 附件，未重新发布 longrun。

[skill 0.11.2](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.11.2) 经 [PR #31](https://github.com/imjszhang/js-superagent-skill/pull/31) 合并，准确来源 `1eb54f98115243ccaa7e9d9ba31435fb487f7ad9`，main CI **46381825892** 与 tag CI **46382034016** 成功。正式完整安装归档 SHA-256 `0095ca9197293673b786460521639e3e41b59289ee5f8c2b254e8101eeda99f8`；24 个安装文件、目录、权限、tag 和两个下载附件均核验。正式 registry 组合在 Node 24 / Node 22.13 各通过技能 **60/60**。隔离 Collector 使用新组合通过 **172/172** 及路由验收 **1/1**，验证后源码/组件文件与固定来源相同；测试只使用合成输入和模拟通道，不证明真实视频转写或外发。

**16:31–16:33（北京时间）**完成本机升级。飞书 bot 应用与生产配置匹配、所需消息 scope 有效、原私聊最新页实际可读；未发送测试消息，该单页不代表完整历史积压核验。切换前刷新唯一共享消费者盘点和两次空闲核验，先停 longrun，再停 SDK；确认所属进程/owner 退出，一致备份后卸载原服务。准确 registry 安装禁用 lifecycle scripts，SDK **343/343**、longrun **31/31** 文件集合、内容和权限与正式归档一致，skill 24 文件来自准确发布 tag。

标准重绑与原参数重装后，停态独立比较 SDK **11 张表**和完整 Collector 业务快照均相同，差异表为空；schema **18→18**，未调用 init、upgradeRuntime 或 configureJobs。原工单、历史事件、发送回执、业务数据、jobs/路由配置、知识与权限保留，审阅后才恢复原运行意图。**16:33:06.466** 两服务 healthy，准确版本为 SDK **0.18.0-alpha.2**、longrun **0.2.0-alpha.8**、skill **0.11.2**；explicit 路由及 **30 分钟业务采集 / 1800 秒 native tick / 30 秒状态核对**保持。

本机原生目录监听超时被独立实验隔离到 Node/macOS 目录事件交付：Node 24 和 Node 22 同一文件各写入四次，文件监听收到四次事件、目录监听零事件且未报错。底层原因尚未确定，未通过增加 SDK 轮询或削弱测试断言掩盖；原始 watcher 测试在 GitHub macOS 完整通过。此发布不能宣称本机实时目录事件已恢复，仍使用 longrun 原有周期核对。私有发布、备份、语义比对及升级证据位于 `~/.js-superagent-maintenance/collector-route-contract-alpha2-20261130/`。

本轮未手动 tick、collect、retry、重放原链接或补发通知。14:09 的原失败仍保留；新版本的真实新输入、自然批次、转写/入库、Flomo 和飞书通知需另行验收，不由发布、隔离测试或服务健康代替。


升级后的只读观察确认，原 watcher 在恢复后自然执行了一次 periodic 核对，完整观察与投影均为 fresh/complete，未手动 tick/collect。独立两次采样间隔 **55.154 秒**，同一 SDK 和 watcher 进程持续健康，periodic 成功时间从 **16:34:06.463→16:35:06.594** 自然推进。准确文件、peer、来源绑定、原环境/服务参数、全部业务库和保留文件、**87 个原协调事件**均复核不变，原失败没有重试。

独立审计首次显示 `requires-review`，原因是停服重启后增加了三条健康诊断 KV。保留原审计快照与 allowlist，逐条核实为已有飞书来源 `source-stale` 健康事件的 opened→resolved：**16:32:54.910** 打开、**16:33:02.915** 恢复；当时上次来源成功距今 **154.835 秒**超过 **120 秒**阈值。这是维护窗口的来源新鲜度记录，不是路由或结果协调 stale，未重写或清除。最终独立结论为 `passed-with-classified-health-history-changes`，证据 `independent-post-upgrade-review.json` SHA-256 `90ac500553e7297a4ed07dd8a9a14ebe9f462641976b2ed167981434b7c72aa3`。

skill 后续发布说明 [PR #32](https://github.com/imjszhang/js-superagent-skill/pull/32) 已合并为 `43db7570efb21a518d579bc49afd46879bd01595`，main CI **46382716984** 成功；原 v0.11.2 tag 和安装归档不变。SDK 发布说明单独维护，正式发布源和部署包始终是上述 `653a62b`。

SDK 发布说明 [PR #42](https://github.com/imjszhang/js-superagent/pull/42) 的完整 CI **46382197038** 两项均真实成功后，合并为 `6f7b0b41ed883d6905dc262ce04794cd36c39229`；仅四份文档，正式 tag 仍指向原发布源 `653a62b`，没有替换部署包。后续 docs-only main CI 是独立运行，不混作发布来源证据。最终只读健康采样 **16:42:49.840** 两服务持续 healthy，状态观察 fresh，最近自然核对为 **16:42:37.553**，周期仍为 **30 / 1800 / 30**。

### alpha.2 新输入：连续接单、首个自然批次及视频质量边界

用户在升级后连续发送新视频号链接和新微信公众号链接，SDK 分别于 **16:47:23.057**、**16:47:43.402** 保存原消息。两项明确路由均首次接受，各建立唯一工单；Collector 分别于 **16:48:44.968**、**16:49:41.693** 创建新 job，均未命中重复请求。两条入队结果协调均为 `completed`、attempts=1、history=[]，无当前错误或历史 stale；两条接单回执和两条入队通知都通过 lark-cli 在正确机器人和私聊中实际回读，匹配唯一 SDK 发送回执，未删除。入队通知正确声明 Flomo 已启用，没有再次出现“未授权 Flomo”。平台消息存在不证明用户已读。

网页请求合法使用 Worker runId 作为原 requestId，视频使用原 triggerId；两者都通过宿主命名空间形成 Collector 请求。临时观察脚本起初只按 triggerId 或可选 source.messageId 关联，随后补齐观察端关联，并独立核验原消息、工单、workspace request/receipt、request_items 和 job 的一致性。这是验收工具的读取遗漏，不是生产请求丢失；没有修改 Collector 入口合同或业务记录。

原生服务于 **17:03:06.149–17:05:45.070** 自然执行首批，结果成功 1、等待视频 1、失败 0。网页首次入库，正文 **7,329** 字符、摘要 **641** 字符，cacheHit/existed 均为 false；本轮 Flomo 于 **17:05:44.972** 返回 **HTTP 200 / code 0**，持久状态为 sent。这证明真实 API 接收成功，没有使用旧发送回执；未声称读取了 Flomo 客户端。首批报告自动推进为 `ticket_completed`，结果协调首次 completed、history=[]。**17:08** 已回读唯一飞书批次通知，准确说明网页已入库并推送，视频尚待后续批次，没有误报视频完成。

视频归档于 **17:03:12.536** 完成新 prepare，attempt=1。采集前无该来源的 prepare/catalog 记录及对应转写资产，新增媒体 **7,149,807 字节、26.36 秒**；媒体 SHA-256 与新 Whisper 转写的 mediaSha256 一致，资产时间和本机 ASR 服务记录相符。此轮转写非历史缓存，但仅有 **1 段、9 字符**“字幕提供者 李宗盛”。用户随后明确确认 **原视频本身没有语音**，因此应记录为无语音素材产生了无效 ASR 文本，不能算有效转写成功。接口执行完成与内容质量分别判断，不以技术状态 succeeded 覆盖质量问题；现有证据不能进一步定位模型为何输出该具体句子。

**17:12** 的只读快照中，视频仍为 `retry_wait/waiting_video`、attempts=0、Flomo pending，尚无 Collector 文章。Collector 当前只拒绝空转写，非空文本继续进入既有摘要/入库链路，没有针对署名句的质量门槛。向用户说明后，用户明确选择 **“继续原定流程，记录视频内容质量未通过”**。因此原视频继续等待下一自然批次，不取消、不重试、不重新转写；后续入库、Flomo 和第二批通知按实际结果另记，不预先判定通过。

只读代码核对确认质量判断应由 Archive 拥有：其 Whisper 适配只保存 start/end/text，未保留服务可能返回的无语音概率等诊断；转写、prepare 及缓存复用均以非空为主要门槛，没有无语音或低可信度结果状态。Collector 当前按公开 prepare 协议消费文本。后续若修复，应由 Archive 产出明确的无语音／无有效文本结果并规定旧缓存的评估方式，Collector 通过公开合同处理；js-superagent 和 longrun 不承担音频识别规则。该观察阶段只记录发现；用户随后授权的 Archive 修复与原流程验收分别记录。

本轮生产实现、业务队列和组件边界未改，仍为 **30 分钟 / 1800 秒 / 30 秒**。没有手动 tick/collect/retry、历史重放或补发。私有来源、完整回执、内容和哈希证据保留于本轮维护目录的 `live-alpha2-inputs/`，不提交原 URL、平台身份或正文。

### alpha.2 第二自然批次：原流程终态与修复验证分开

**17:35:45.724–17:35:45.956**，第二个原生批次自然完成，距上一 tick 完成 **1800.654 秒**，errors=0。视频新文章已入库，正文 **331** 字符精确由 **9** 字符无效转写与 **322** 字符来源信息构成；不是旧文章或去重跳过。摘要因“输入内容过短，无法生成总结”失败，摘要为空，没有扩写标题或虚构语音内容。Flomo 持久状态为 failed、sentToFlomo=false，原因 `Article has no summary to send`，未成功发送。job 的 succeeded 只表示正文保存步骤完成，不能记作完整视频采集成功。

第二批报告于 **17:36:28.538** 自动核对为 `ticket_completed`。结果协调首次 completed、attempts=1、history=[]；飞书有唯一 sent 回执，经平台实际回读确认正确机器人、原私聊、未删除且正文完全一致。通知明确区分“文章已入库”与“摘要生成失败、Flomo 推送失败”；其中“成功 1 条”是批次采集计数，没有误报推送成功。两条入队结果及两个批次结果本次均无 stale；不由这四条样本推断所有场景永远无冲突。

原样本验收至此结束，临时观察进程已全部退出。网页完整链路通过；视频只通过原定批次、记录保存和准确通知，**无语音素材的内容采集、摘要和 Flomo 未通过**。用户已授权在 yt-study-archive 修复无语音过滤；开发与验证使用隔离分支、私有媒体副本及测试库，不回写上述原任务，不删除文章或重放业务。隔离额外 ASR 用于故障验证，与原自然链路的新 ASR 事实分开计数。Collector 生产代码、组件和采集频率不变。

### Archive 无语音过滤修复及本机采用

yt-study-archive 实现提交 `22a228b` 增加独立 VAD、语音区间及 Whisper 诊断校验、绑定媒体/语言/固定策略的缓存和 prepare 公开结果检查。未检出可用语音时在 ASR 前返回非重试的 `TRANSCRIPT_NO_SPEECH`，不导出正文；缺乏新证据的历史成功结果明确拒绝消费，原数据库行不改写。模型进程的超时与退出独立管理，职责留在 Archive。

Archive 完整套件在 Node 24.22.1 / 22.13.0 各 **122/122** 通过。准确原视频的隔离副本经真实 ffmpeg、固定模型和新资料库处理，prepare 为 failed、ASR 调用 **0 次**；Collector **现有公开 CLI 桥**收到相同非重试错误并拒绝继续。合成短语音以真实 VAD、本地模拟 ASR 通过公开桥；模拟不充作真实模型识别证据。两项均不访问生产 Collector 队列、摘要或 Flomo，无需修改 Collector 实现。

**17:51–17:52** 停止空闲的 Archive worker，确认旧进程退出并一致备份后，采用准确实现和 lockfile，验证原生模型运行后恢复服务。停态及恢复后的 Archive 所有业务表、配置和服务注册均与备份一致。**17:52:25** 新 worker running，Collector 两服务 healthy，仍为 **30 分钟 / 1800 秒 / 30 秒**。本项目只更新文档，SDK/skill/longrun 版本和业务代码不改。原样本记录保留；新修复的真实入口验收不能由已结束的旧流程替代。
