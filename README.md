# dsh-jenkins

输入框下方的 Jenkins 入口 + 对话里 `@` 选 job（DSH 插件）：选 job、按参数触发构建、看队列与构建结果、读 console 日志尾部。

- 胶囊位置：`conversation.composer.dock`
- `@` 来源：`inputTriggers`（trigger `@`、name `jenkins`），中文名 + 原名、固定/最近使用分组；选中发 `<jenkins-job name="…" title="…"/>`
- 构建链：面板「排到链里」，或工具 `chain_start`；Host 侧按顺序执行，失败默认即停（并行暂未开放）
- Host 路由：`POST /api/dsh-jenkins`（`state` / `job` / `trigger` / `progress` / `log` / `lastParams` / `config` / `cancel` / `chainStart` / `chainStatus` / `chainStop`）
- 工具：`jenkins`（与面板同一套实现）
- 配置：`~/.dsh/jenkins/config.json`（首次可从 `~/.agents/skills/jenkins-trigger/jenkins-user-config.json` 迁移）

详细说明见 [docs/DETAIL.md](docs/DETAIL.md)。

自检（都不会触发构建；首次运行会把凭据从 jenkins-trigger skill 迁到 `~/.dsh/jenkins/config.json`）：

```powershell
node scripts/selftest.mjs        # Host：认证 / job / 参数 / 日志
node scripts/mention-test.mjs    # 浏览器：@ 候选 / 分组 / 序列化 / chip
```