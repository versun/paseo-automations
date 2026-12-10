# Automations

Manage local scheduled script and agent jobs, plus repository event-triggered jobs, inside Paseo from a single quiet workspace.

## What it does

- Runs pure local script jobs with zero token usage, supporting skip exit codes (default `2`) and empty-output suppression.
- Runs scheduled Paseo agent jobs with optional pre-run gate scripts (`preRunCommand`) and silentWhenIdle suppression (the agent completes silently unless it explicitly reports through the injected `automation_notify` tool), in three session modes: a fresh background session per run, a job-owned persistent session reused across runs, or continuation of an existing interactive session.
- Polls GitHub, Gitea, and GitLab (including self-hosted instances) for issues, pull requests or merge requests, CI pipeline results, and releases using user-supplied API tokens, and runs a script or an agent when matching events appear. Filters cover item state, labels, branches, CI conclusions, bot authors, drafts, and comments.
- Supports timezone-aware 5-field cron schedules, fixed minute intervals, one-shot `once` reminders that automatically disable after running, and event-driven jobs unified into the same job model.
- Exposes the `automations_*` management tools to interactive Paseo AI sessions (when `exposeToAgents` is enabled) and provides one-click takeover / restore plus a copyable `~/.paseo/config.json` snippet in Settings to make Automations Paseo's default schedule module while preserving native heartbeats.
- Keeps a per-job run history (default 200 runs per job), full output logs, and a 24-hour `status-summary.json` health summary in `$PASEO_HOME/plugin-data/paseo-automations/`. Runs and logs of deleted jobs are kept for 30 days by default, counted from each run's start time.

## How it works

The plugin runs inside the Paseo daemon's plugin subprocess and maintains a connection to the local daemon (through the plugin IPC channel, falling back to the local daemon socket) so unattended jobs can launch agent sessions without an open app. Scheduled execution only happens while the daemon is running; missed runs within the configured catch-up window (default 12 hours) run once on resume, and older missed runs are skipped.

Jobs, run history, event poll cursors, and platform connection credentials are stored as plain JSON files under `$PASEO_HOME/plugin-data/paseo-automations/` on the daemon machine.

## Setup and requirements

- Requires Paseo `>= 0.17.0` with plugins enabled on the daemon, and `npm` on the daemon host's command path (used once after installation to fetch the runtime client library).
- The default script directory is `~/Automation/scripts` and can be changed in plugin settings, along with the default timezone, catch-up window, run-history limits, and whether agent tools are exposed.
- Event-triggered jobs need an API token for the target platform: a GitHub personal access token, a Gitea access token, or a GitLab personal access token, entered in the plugin's settings under trigger connections. Self-hosted Gitea and GitLab instances are supported through a custom base URL.

## Data access and limits

- Platform API tokens are stored unencrypted in the plugin's data directory on the daemon machine and are sent only to the API of the platform instance they belong to. Outgoing request URLs are redacted of token material before appearing in logs.
- Agent job prompts — including event details such as issue or pull request titles — are sent to whichever AI provider the job's agent configuration uses, the same as any other Paseo agent session.
- Script jobs execute arbitrary local commands with the daemon user's permissions, by design.
- Notifications are stored in the history view; external notification channels are not included yet.
