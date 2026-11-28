# 2026-11-28：Superagent / longrun 迁移验收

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

成功运行的临时证据目录：

`/var/folders/3b/8v_y5h1150zbc_f3yx4gg_500000gn/T/knowledge codex acceptance L0XW7I`

- `events.jsonl`：真实 `knowledge_collect/search/get/export/enqueue/job_status` 调用及结果。
- `answer.md`：Codex 的验收回复。
- 临时 SQLite 文章数量为 3；导出 Markdown 存在。
- 后台任务 `8a3dc2bd-99ce-4831-9824-41da50d849bc` 达到 `succeeded/completed`。
- 当前搜索范围是标题和摘要；测试内容仅正文包含 MCP 时返回 0 条，改按标题“本地”搜索得到 1 条并读取正文。未声称支持全文或向量检索。

测试夹具允许清理，复验请重新运行脚本，不依赖这些随机 ID。

## 边界

本次验证了 macOS 本地源代码包安装；未声称已经在 Windows/Linux 真机验收。JS Eyes 登录态、真实第三方网站、真实 LLM 和 Flomo 账户未纳入自动化验收；对应链路使用本地 HTTP 夹具验证，诊断会区分 SDK 安装与浏览器连接状态。未发布到公开市场，未安装系统常驻 worker。

## 本机安装

已使用 plugin-creator 默认个人 marketplace 流程创建登记，并执行 `codex plugin add js-knowledge-collector@personal`。

- 源插件：`/Users/jszhang/plugins/js-knowledge-collector`
- 安装缓存：`/Users/jszhang/.codex/plugins/cache/personal/js-knowledge-collector/1.1.0`
- marketplace：`/Users/jszhang/.agents/plugins/marketplace.json`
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
