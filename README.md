# paseo-automations

**English** | [中文](README.zh-CN.md)

Local scheduled scripts, AI agent tasks, and repository event triggers for [Paseo](https://paseo.sh).

<p align="center">
  <img src="assets/promo/01-workspace.png" alt="Automations Today workspace with scheduled scripts and AI agents" width="49%" />
  <img src="assets/promo/02-triggers.png" alt="GitHub, Gitea, and GitLab repository event triggers" width="49%" />
</p>
<p align="center">
  <img src="assets/promo/03-history.png" alt="Run history with outcomes, raw logs, unread badge, and Paseo sessions" width="49%" />
  <img src="assets/promo/04-scheduler.png" alt="AI chat management and one-click default scheduler takeover" width="49%" />
</p>

## Install

Requires Paseo `>= 0.18.0` with daemon plugins enabled:

```bash
paseo plugin add git:versun/paseo-automations
```

## What's included

| Area | Capabilities |
| --- | --- |
| **Workspace** | **Today**, **Upcoming**, **All**, and **History** views with all/success/failed filters, inline detail editing, unread badge, and Command Center shortcuts. |
| **Schedules** | Timezone-aware 5-field **cron**, fixed **interval**, one-shot **once** reminders, and **event** triggers in one unified job list. |
| **Script jobs** | Zero-token local commands with skip exit codes (default `2`), empty-output suppression while job notifications are on, timeouts, and concurrency guards. |
| **Agent jobs** | Scheduled Paseo sessions with optional `preRun` gate scripts, `silentWhenIdle` (`automation_notify`) while job notifications are on, and `fresh`, `reuse_own`, or `existing_agent` session modes. `fresh` runs support `local` / `worktree` isolation (with optional `baseBranch`) and safe non-force `archiveOnFinish` (default `true`, recording safeguard warnings in History and logs). Background sessions prefer unattended interaction modes (Full/YOLO when available), with global and per-job `modeId` overrides, and default to `cleanLaunch: true`. `fresh`/`reuse_own` runs always have `automation_finish_self` enabled to delete or pause their own job when no longer needed. |
| **Event triggers** | Poll **GitHub**, **Gitea**, and **GitLab** (including self-hosted) for issues, PRs/MRs, CI runs, and releases with label, branch, state, draft, bot, and comment filters. |
| **Notifications** | History-first records plus native Paseo push notifications to desktop, web, and mobile, controlled globally and per job (`on_result` / `history_only`). |
| **AI integration** | Exposes the `automations_*` tools to interactive Paseo sessions and supports one-click takeover as Paseo's default scheduler (preserving native heartbeats; native-only `maxRuns` / `expiresIn` caps are not yet mirrored). |
| **Local storage** | Jobs, logs, run history, and credentials stay on your daemon machine under `$PASEO_HOME/plugin-data/paseo-automations/`. |

See [OVERVIEW.md](OVERVIEW.md) for full details on setup, settings, data handling, and limits.

## Development

```bash
npm install
npm run check   # typecheck + architecture/i18n lint + mobile audit + tests
```

Layout:
- `index.server.ts` / `server/` — daemon scheduler, runner, trigger poller, storage, and agent tools
- `index.client.tsx` / `client/` — cross-platform React Native UI and i18n (`en` / `zh-CN`)
- `shared/` — Zod schemas, RPC contracts, and schedule helpers

## License

[MIT](LICENSE)
