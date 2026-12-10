# 自动化任务

在一个安静的工作区中统一管理本地定时脚本任务、Agent 任务，以及仓库事件触发的任务。

## 功能

- 运行零 token 消耗的纯本地脚本任务，支持跳过退出码（默认 `2`）与空输出静默。
- 运行定时 Paseo agent 任务，可选前置门禁脚本（`preRunCommand`）以及 silentWhenIdle 抑制（agent 默认安静完成，仅通过注入的 `automation_notify` 工具主动报告）；支持三种会话模式：每次运行全新后台会话、跨运行复用的任务专属持久会话、或继续已有的交互会话。
- 使用用户提供的 API token 轮询 GitHub、Gitea 与 GitLab（含自托管实例）的 issues、pull requests / merge requests、CI 流水线结果与 releases，命中匹配事件时运行脚本或 agent。过滤器涵盖条目状态、标签、分支、CI 结论、机器人作者、草稿与评论。
- 支持时区感知的 5 字段 cron 表达式、固定分钟间隔、运行后自动禁用的单次 `once` 提醒，以及与时间任务统一在同一任务模型中的事件驱动任务。
- 向交互式 Paseo AI 会话暴露 `automations_*` 管理工具（`exposeToAgents` 开启时），并在设置中提供一键接管 / 恢复按钮与可复制的 `~/.paseo/config.json` 片段，使 Automations 成为 Paseo 默认调度模块，同时保留原生 heartbeats。
- 保留每个任务的运行历史（默认每任务 200 条）、完整输出日志，以及 `$PASEO_HOME/plugin-data/paseo-automations/` 下 24 小时粒度的 `status-summary.json` 健康摘要。已删除任务的运行记录与日志默认保留 30 天，从每次运行的开始时间计起。

## 工作原理

插件运行在 Paseo daemon 的插件子进程中，并维持与本地 daemon 的连接（优先插件 IPC 通道，回退到本地 daemon socket），使无人值守的任务无需打开应用即可启动 agent 会话。定时执行仅在 daemon 运行期间发生；处于补跑窗口（默认 12 小时）内的错过运行会在恢复时补跑一次，更早的错过运行则跳过。

任务、运行历史、事件轮询游标与平台连接凭据均以纯 JSON 文件形式保存在 daemon 机器的 `$PASEO_HOME/plugin-data/paseo-automations/` 目录下。

## 安装前提与设置

- 需要 Paseo `>= 0.17.0` 且 daemon 已启用插件，daemon 主机命令路径上需要有 `npm`（安装后用于一次性获取运行时客户端库）。
- 默认脚本目录为 `~/Automation/scripts`，可在插件设置中修改；同样可配置默认时区、补跑窗口、运行历史上限，以及是否暴露 agent 工具。
- 事件触发任务需要目标平台的 API token：GitHub personal access token、Gitea access token 或 GitLab personal access token，在插件设置的触发器连接中填写。自托管 Gitea 与 GitLab 实例可通过自定义 base URL 支持。

## 数据访问与限制

- 平台 API token 以未加密形式保存在 daemon 机器的插件数据目录中，仅发送给其所属平台实例的 API。写入日志前，外发请求的 URL 会抹除 token 内容。
- Agent 任务的 prompt——包括 issue 或 pull request 标题等事件详情——会发送给该任务 agent 配置所使用的 AI 服务商，与任何其他 Paseo agent 会话相同。
- 脚本任务按设计会以 daemon 用户的权限执行任意本地命令。
- 通知保存在历史视图中；外部通知渠道暂未包含。
