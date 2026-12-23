# 自动化任务

在 Paseo 的单一工作区中统一管理本地定时脚本、AI Agent 任务以及仓库事件触发任务。

## 功能

- **统一调度模型**：在同一任务列表中管理时区感知的 5 字段 `cron` 定时、固定分钟 `interval` 间隔、运行后自动禁用的单次 `once` 提醒，以及仓库 `event` 事件触发任务。
- **脚本任务**：零 token 消耗执行本地命令，支持超时控制、跳过退出码（默认 `2`），以及在通知开启时的空输出静默。
- **Agent 任务**：按计划或事件启动 Paseo Agent 会话，可选零 token 的 `preRun` 前置门禁脚本与通知开启时的 `silentWhenIdle` 静默模式（仅当 Agent 调用 `automation_notify` 时才报告结果），并支持三种会话模式：
  - `fresh` — 每次运行创建全新后台会话
  - `reuse_own` — 跨运行复用的任务专属持久会话
  - `existing_agent` — 继续指定的已有交互式 Paseo 会话
  - 交互模式 — 新建后台会话使用设置中的全局模式；“自动”优先选择 Provider 标记为无人值守或名为 Full/YOLO 的模式，无可用项时交由 Provider 默认模式控制
- **任务自行退役**：开启任务的 `allowSelfDelete` 开关（默认关闭）后，`fresh` 与 `reuse_own` 运行可通过 `automation_finish_self` 删除或暂停自身任务；原因保留在 History 中，并在任务通知开启时推送。
- **仓库事件触发**：轮询 GitHub、Gitea 与 GitLab（含自托管实例）的 issues、PR/MR、CI 流水线结果与 releases，支持按状态、标签、分支、CI 结论、机器人作者、草稿及评论过滤。
- **工作区与 AI 工具**：提供 Today、Upcoming、All、History 视图（支持全部 / 成功 / 失败筛选）与内联编辑；向交互式 Agent 暴露 `automations_*` 工具；支持在设置中一键接管为 Paseo 默认调度模块（保留原生 heartbeats）。

## 工作原理

插件运行在 Paseo daemon 的插件子进程中，并通过本地 IPC（回退至本地 daemon socket）与 daemon 通信，无需打开应用窗口即可在后台执行无人值守任务。

所有数据——任务配置、运行历史、轮询游标、输出日志、`status-summary.json` 以及触发器凭据——均以 JSON 文件形式保存在 daemon 主机的 `$PASEO_HOME/plugin-data/paseo-automations/` 目录下。

## 配置前提

- **运行环境**：需要 Paseo `>= 0.18.0`（已启用 daemon 插件）、Node.js `>= 22.18.0`，且 daemon 主机路径中具备 `npm`（首次构建时用于拉取运行时客户端依赖）。
- **插件设置**：可配置默认 Agent provider、模型、思考级别与交互模式；默认脚本目录（`~/Automation/scripts`）、默认时区（`Asia/Shanghai`）、补跑窗口（默认 `720` 分钟 / 12 小时）、运行历史保留上限（每任务 `200` 条；已删除任务保留 `30` 天），以及是否向 Agent 暴露 `automations_*` 工具（`exposeToAgents`）。
- **触发器连接**：在设置的触发器连接中填写 GitHub personal access token、Gitea access token 或 GitLab personal access token；自托管 Gitea / GitLab 实例可填写自定义 base URL。
- **默认调度器（可选）**：可在设置中一键切换或复制 `~/.paseo/config.json` 配置片段，将交互式 Agent 的定时调度请求默认交由 `automations_*` 处理。

## 数据访问与限制

- **Daemon 在线要求**：仅在 Paseo daemon 运行期间触发执行。错过但仍在补跑窗口内的任务会在恢复时补跑一次，更早的错过运行则跳过。
- **凭据存储**：平台 API token 以未加密形式保存在 `$PASEO_HOME/plugin-data/paseo-automations/trigger-credentials.json`（文件权限 `0o600`），且仅发送至所属平台实例的 API；写入日志前会抹除请求 URL 中的 token 信息。
- **AI 与系统权限**：Agent 任务的 prompt（含命中的事件标题与元数据）会发送给该任务配置所使用的 AI 服务商；脚本任务会以 daemon 用户的系统权限执行本地命令。“自动”交互模式面向无人值守调度，可能选择不要求交互确认的 Provider 模式（例如 Full/YOLO）；具体能力取决于 Provider，可在设置中固定更严格的全局模式。
- **通知方式**：运行结果与 Agent 通知会保存在 History 视图及侧边栏未读徽标中。Paseo 原生推送可发送至桌面端、网页端和手机端，并支持在设置中全局开关及按任务单独开关（开启为 `notifyPolicy: "on_result"`，关闭为 `"history_only"`）。关闭任务通知时，该任务的空输出静默与无结果静默也会一并停用。第三方外部通知渠道暂未包含。
