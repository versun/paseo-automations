# Automations

Manage local scheduled scripts, AI agent tasks, and repository event triggers in one workspace inside Paseo.

## What it does

- **Unified schedules:** Run 5-field timezone-aware `cron` jobs, fixed-minute `interval` jobs, one-shot `once` reminders (auto-disabled after running), and repository `event` jobs from the same job list.
- **Script jobs:** Execute local commands with zero token usage, configurable timeouts, skip exit codes (default `2`), and empty-output suppression when notifications are enabled.
- **Agent jobs:** Launch Paseo agent sessions on schedule or on event, with optional zero-token `preRun` gate scripts, `silentWhenIdle` suppression when notifications are enabled (reporting only when the agent calls `automation_notify`), and three session modes:
  - `fresh` — new background session per run; supports workspace `isolation` (`"local"` default, or `"worktree"` with optional `baseBranch`) and `archiveOnFinish` (default `true`: archives the temporary workspace/session without `force` across completed, silent-idle, failed, and cancelled runs while keeping the recurring job enabled and History/logs preserved)
  - `reuse_own` — persistent job-owned session reused across runs
  - `existing_agent` — continue an existing interactive Paseo session
  - Interaction mode — new background sessions use the per-job `modeId` override or the global mode in Settings; Auto prefers a provider mode marked unattended or named Full/YOLO when available, otherwise the provider default stays in control
  - Clean launch — optional per-job `cleanLaunch` (off by default, `fresh` and `reuse_own`) uses Paseo's `launchWrap` hook to launch the provider CLI with clean flags (full CLI isolation on Pi via `--no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp`; best-effort flags on Antigravity, Devin, Claude, and OMP; passthrough on other providers) while keeping Paseo session management and tools intact
- **Self-retiring jobs:** With the per-job `allowSelfDelete` switch (off by default), `fresh` and `reuse_own` runs can delete or pause their own job through `automation_finish_self`; the reason is kept in History and pushed when job notifications are on.
- **Repository event triggers:** Poll GitHub, Gitea, and GitLab (including self-hosted instances) for issues, pull/merge requests, CI runs, and releases, filtered by state, labels, branches, CI conclusions, bot authors, drafts, and comments.
- **Workspace & AI tools:** Provides Today, Upcoming, All, and History views with all/success/failed filters and inline editing, exposes `automations_*` tools to interactive agents, and offers one-click takeover as Paseo's default schedule module while keeping native heartbeats intact.

## How it works

The plugin runs inside the Paseo daemon's plugin subprocess and connects to the local daemon (plugin IPC first, local socket fallback) so unattended jobs run even when no app window is open.

All state—jobs, run history, poll cursors, logs, `status-summary.json`, and trigger credentials—is stored as JSON files under `$PASEO_HOME/plugin-data/paseo-automations/` on the daemon host.

## Setup

- **Requirements:** Paseo `>= 0.18.0` with daemon plugins enabled, Node.js `>= 22.18.0`, and `npm` available on the daemon host to fetch the runtime client dependency on first build.
- **Plugin settings:** Configure the default agent provider, model, thinking level, and interaction mode; the default script directory (`~/Automation/scripts`), default timezone (`Asia/Shanghai`), catch-up window (default `720` minutes / 12 hours), run history retention (`200` runs per job; `30` days for deleted jobs), and whether `automations_*` tools are exposed to agents (`exposeToAgents`).
- **Event trigger connections:** Add a GitHub personal access token, Gitea access token, or GitLab personal access token under trigger connections in Settings. Provide a custom base URL for self-hosted Gitea or GitLab instances.
- **Default scheduler (optional):** Use the one-click toggle or copyable `~/.paseo/config.json` snippet in Settings to route scheduling requests from interactive agents to `automations_*` (disables the 9 native `*_schedule` tools while keeping native heartbeats intact; existing native schedules are not auto-migrated, and native-only `maxRuns` / `expiresIn` caps are not yet mirrored).

## Data access and limits

- **Daemon uptime:** Jobs only fire while the Paseo daemon is running. Missed runs inside the catch-up window execute once when the daemon resumes; older missed runs are skipped.
- **Credentials:** Platform API tokens are stored unencrypted with `0o600` file permissions in `$PASEO_HOME/plugin-data/paseo-automations/trigger-credentials.json` and sent only to the configured platform API. Token values are redacted from request URLs in logs.
- **AI & shell access:** Agent prompts (including matched event titles/metadata) are sent to the job's configured AI provider like any Paseo agent session. Script jobs run local commands under the daemon user's OS permissions. Auto interaction mode is intended for unattended scheduling and may select a provider mode that does not ask for interactive confirmation (for example Full/YOLO); exact capabilities depend on the provider, and Settings can pin a more restrictive global mode.
- **Workspace archive safeguards:** Automatic `archiveOnFinish` cleanup for `fresh` runs never passes `force: true`. If Paseo reports archive warnings (for example uncommitted worktree changes, active processes, or plugin `workspace.archive.before` hooks), the workspace stays unarchived and the warning is recorded in History and the run log (`archiveStatus: "blocked"`). On older Paseo hosts where an archived workspace preserves its directory (`directoryLeftBehind`), the note is similarly recorded in History and the run log. Set `archiveOnFinish: false` on a `fresh` job to keep its workspaces intentionally.
- **Notifications:** Run outcomes and agent alerts appear in the History view and sidebar unread badge. Native Paseo push notifications can deliver to desktop, web, and mobile apps and are togglable globally in Settings and per job (`notifyPolicy: "on_result"` when enabled, `"history_only"` when disabled). Turning job notifications off also disables empty-output and silent-when-idle suppression for that job. Third-party external notification channels are not included yet.
