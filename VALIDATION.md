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
