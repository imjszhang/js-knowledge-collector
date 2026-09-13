# 运行与配置

插件根目录含 `scripts/launch.mjs`。将下面的 `<plugin>` 替换为已安装插件的绝对路径；无需切换工作目录。

```sh
node <plugin>/scripts/launch.mjs cli doctor
node <plugin>/scripts/launch.mjs cli collect --path /absolute/article.md --no-summary
node <plugin>/scripts/launch.mjs cli search --keyword MCP
node <plugin>/scripts/launch.mjs worker --once
node <plugin>/scripts/launch.mjs worker
```

CLI stdout 是 `{ok,data}` 或 `{ok:false,error}` JSON。可用 `--json` 传完整工具参数对象；`--help` 显示当前参数。MCP 与 CLI 共用校验规则。

默认配置为 `~/.js-knowledge-collector/config.json`，也可设置 `KNOWLEDGE_CONFIG` 或使用 `--config /absolute/config.json`。默认数据目录为 `~/.js-knowledge-collector`；`KNOWLEDGE_DATA_DIR` 可覆盖。已有知识库通过 `dbPath` 或 `DB_PATH` 显式接入，不自动搬迁旧数据。

worker 使用同一配置及任务数据库。它是前台进程，退出后新任务等待下次启动；`--once` 处理当前可领取任务，具体行为以 worker 帮助为准。心跳显示离线时检查进程，不依据旧 PID 文件猜测运行状态。

摘要需要独立的 `LLM_API_BASE_URL`、`LLM_API_KEY`、可选 `LLM_API_MODEL`。配置文件也支持 `llm.baseURL/apiKey/model`。当前 Codex 会话不会自动充当总结 API。

查询不需要浏览器。网页抓取可使用 JS Eyes SDK 与运行中的浏览器服务；缺少该服务时根据错误提示配置它，或对适合普通 HTTP 提取的网页显式使用 `useBrowser:false`。

`knowledge_doctor` 不输出令牌或 API key。远端知识库失败时修复远端配置，不切换到空本地库。
