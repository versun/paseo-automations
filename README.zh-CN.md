# paseo-automations

[English](README.md) | **中文**

**为 [Paseo](https://paseo.sh) 提供本地定时脚本、AI Agent 任务与仓库事件触发。** 在一个 Things 风格的安静工作区中统一管理 cron / interval / 单次提醒，以及 GitHub、Gitea、GitLab 事件驱动的任务——零 token 脚本、前置门禁的 Agent 任务、完整的运行历史。

<p align="center">
  <img src="assets/promo/zh-CN/01-workspace.png" alt="自动化任务今日工作区：定时脚本与 Agent 任务统一管理" width="49%" />
  <img src="assets/promo/zh-CN/02-triggers.png" alt="GitHub、Gitea、GitLab 仓库事件触发" width="49%" />
</p>
<p align="center">
  <img src="assets/promo/zh-CN/03-history.png" alt="运行历史：原始日志、未读红点与 Paseo 会话直达" width="49%" />
  <img src="assets/promo/zh-CN/04-scheduler.png" alt="AI 对话管理与一键接管默认调度器" width="49%" />
</p>

## 安装

需要 Paseo `>= 0.18.0`，且 daemon 已启用插件：

```bash
paseo plugin add git:versun/paseo-automations
```

Paseo 会自行编译 TypeScript 源码；克隆后只需 `npm ci`（已在 manifest 中声明）安装运行时客户端库。

## 亮点

- **一个安静的工作区** — Today / Upcoming / All / History 视图（支持全部 / 成功 / 失败筛选），Things 风格内联编辑，侧边栏未读徽标，以及 Command Center 快捷新建命令。
- **零 token 脚本任务** — 按计划运行本地命令或脚本，支持跳过退出码、随通知开关生效的空输出静默、超时与单任务并发控制。
- **带前置门禁的 Agent 任务** — 定时运行的 Paseo agent 会话，可由零 token 的 `preRunCommand` 或随通知开关生效的 silentWhenIdle 门控；支持三种会话模式：全新会话（支持 `local` / `worktree` 隔离与可选 `baseBranch`，以及默认开启的非强制 `archiveOnFinish` 自动归档，安全检查警告会记录在 History 与日志中）、任务专属持久会话、或继续已有交互会话。后台会话优先采用无人值守交互模式（可用时优先 Full/YOLO），支持全局与单任务 `modeId` 覆盖，并默认开启 `cleanLaunch` 干净启动。前两种会话始终启用 `automation_finish_self`，可在完成目标后自行删除或暂停自身任务。
- **仓库事件触发** — 轮询 GitHub / Gitea / GitLab（含自托管实例）的 issues、pull requests、CI 结果与 releases，命中时以事件详情触发脚本或 agent。
- **原生推送通知** — 运行结果先保存到 History，并可通过 Paseo 原生推送发送到桌面端、网页端和手机端；支持全局及按任务开关（`on_result` / `history_only`）。
- **AI 可操作** — 交互式 Paseo agent 可获得完整的 `automations_*` 工具族（`automations_create`、`automations_triggers_create` 等），并可一键接管为 Paseo 默认调度器（保留原生心跳；原生独有的 `maxRuns` / `expiresIn` 暂未镜像）。
- **数据本地优先** — 任务、运行历史与日志保存在 `$PASEO_HOME/plugin-data/paseo-automations/`；平台 token 不会离开你的 daemon 机器。

完整参考见 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)。

## 开发

```bash
npm install
npm run check   # 类型检查 + 架构/i18n lint + 移动端审计 + 测试
```

插件遵循标准 [Paseo 插件布局](https://paseo.sh/docs/plugins)：根目录为运行时入口 `index.server.ts` / `index.client.tsx`，daemon 端逻辑在 `server/`，应用 UI 在 `client/`，Zod 契约在 `shared/`。

## 许可证

[MIT](LICENSE)
