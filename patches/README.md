# Superagent 启动超时补丁历史

以下按发生顺序保留当时状态，当前版本及最终验收见文末和 [VALIDATION.md](../VALIDATION.md) 末节。

`js-superagent-startup-timeout.patch` 基于上游 `imjszhang/js-superagent` 的提交 `20b2b78b762df8d03371a0d0ff0094f927c1fe1f`（`0.15.0-alpha.19`）。这是本项目先行部署的本机补丁。上游 [PR #24](https://github.com/imjszhang/js-superagent/pull/24) 已通过完整 CI 并合并，修复已包含在正式 [0.15.0-alpha.20](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.20) 中，发布来源提交为 `4e798d4c6a385a7065fd52d6cadb7712fab2ff85`。此 patch 保留为历史来源证据，不需要再次应用到 alpha.20；本机采用结果在项目验证记录中单独记录。

2026-11-29 11:57（北京时间）本机完成正式 alpha.20 与 skill v0.8.4 的标准升级恢复，随后 C2 网页、视频、Flomo 和飞书真实链路验证通过。16:03:17 已进一步标准升级至 SDK alpha.21、longrun alpha.5 和 skill v0.8.5，保留已发布的启动超时能力，无须重打本地补丁。原环境、入口参数和每 30 分钟设置保持；本轮自然状态核对与新链接验收范围详见 [VALIDATION.md](../VALIDATION.md)。

补丁 SHA-256：`adb6cb304d4ecaa0e00dd22c6efd9fa63d8305e6488d43ac2877589c217626a7`。

- `thread/start`、`thread/resume` 使用独立 `startupTimeoutMs`，默认 120000 ms；其他 RPC 保持 30000 ms。
- 总执行时限、取消、进程清理和原请求身份仍沿用运行库规则。没有自动增加重试次数。
- Worker 和协调者均支持该字段；省略字段的既有工单采用新默认值，不修改其冻结配置。
- 已通过 build、typecheck 和 69 项定向测试，包含真实本地子进程延迟 31 秒的启动／恢复，以及超时和取消后的退出验证。

先行部署时，安装包的 `package.json` 使用 `x-js-local-patches` 记录补丁及文件摘要；基础版本仍显示 `0.15.0-alpha.19`，不能据此将该本机包视为未修改的 registry 包。当时部署前已停止共享组件的全部已知使用者并备份，按标准服务卸载、组件重绑、原 wrapper 重装流程恢复。采集仍为每 30 分钟，模型设置未调整。

以下回退说明仅指当时 alpha.19 → alpha.20 切换：重新安装未修补的 alpha.19 npm 包会覆盖本机补丁。alpha.20 的发布包已经核验包含该修复；旧修补包的实物备份和补丁来源应保留。当时如需回退，应使用已备份的修补包，不能用同名 registry alpha.19 替代。当前 alpha.23 部署须依据本轮备份和组件兼容组合决定恢复方案，并按 skill 的停止、备份、重绑和恢复流程执行；不要在服务运行期间直接覆盖组件文件。

仅在复现历史补丁时，在原上游基线源码目录可用 `git apply --check <补丁路径>` 检查基线，再应用补丁并执行：

```sh
npm run build
npm run typecheck
node --import ./test/helpers/state-home.mjs --test \
  test/codex-app-server.test.mjs test/harness-registry.test.mjs \
  test/config.test.mjs test/harness-ui.test.mjs \
  test/harness-cli.test.mjs test/coordinator.test.mjs
```

真实接单恢复结果另见项目 `VALIDATION.md`；离线测试不等于生产消息已入队。

2026-11-29 **17:33:35** 已标准升级至 SDK [alpha.22](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.22) 与 skill [v0.8.6](https://github.com/imjszhang/js-superagent-skill/releases/tag/v0.8.6)，longrun 保持 alpha.5。alpha.22 在 SDK 内兼容 Codex 正常 `contextCompaction` 生命周期，本项目通过上游 skill 的准确兼容矩阵接入，没有新增 Collector 本机补丁。标准停止、备份、卸载、安装、重绑和恢复均完成；独立只读复核 83 项通过，业务 30 分钟、tick 1800 秒与状态核对 30 秒不变。第一条原失败批次通知的单次恢复再次被压缩项校验拒绝，尚未发送；第二条未恢复。该实际协议差异另行调查，详见 [VALIDATION.md](../VALIDATION.md)。

后续正式 SDK [alpha.23](https://github.com/imjszhang/js-superagent/releases/tag/v0.15.0-alpha.23) 已修正压缩项可扩展元数据边界并完成发布验真；配套 skill `0.8.7` 已通过准确 registry CI，正式 Release 下载回读已通过。本项目仅更新上游 skill 副本、来源账本和文档，继续标准接入，不增加宿主协议补丁。本机仍运行 alpha.22 / skill 0.8.6；alpha.23 升级与原通知恢复、实际送达需单独验收。

**18:22:20** 已完成 SDK alpha.23 / skill 0.8.7 的标准本机升级，原 longrun alpha.5 保持。四阶段维护及 83 项独立只读复核通过，原业务数据、失败事件、环境和 30 分钟采集设置均保留。第一、第二条原通知分别于 **18:23:12.934 / 18:26:09.991** 在 alpha.23 下各恢复一次，均由同一 bot 平台回读确认送达；alpha.22 下第一条恢复失败的历史仍保留。这两次实网会话未再次触发 compaction，压缩协议兼容由真实捕获帧的隔离回放和回归验证。未重跑采集或 Flomo；视频摘要门槛和首次接单 `stale` 不属于此补丁。最终验收见 [VALIDATION.md](../VALIDATION.md) 末节，以上历史阶段按当时状态保留。
