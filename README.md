# paseo-automations

**English** | [中文](README.zh-CN.md)

**Local scheduled scripts, AI agent tasks, and repository event triggers for [Paseo](https://paseo.sh).** A Things-style calm workspace for cron / interval / one-shot schedules plus GitHub, Gitea, and GitLab event-driven jobs — zero-token scripts, pre-run gated agent tasks, and full run history.

<p align="center">
  <img src="assets/today-workspace.png" alt="Automations Today view with due and completed jobs plus an inline-editing detail pane" width="100%" />
</p>
<p align="center">
  <img src="assets/event-triggers.png" alt="All jobs view listing script and agent jobs including GitHub, Gitea, and GitLab event triggers" width="49%" />
  <img src="assets/run-history.png" alt="History view with run outcomes, event-trigger origins, and expandable raw logs" width="49%" />
</p>

## Install

Requires Paseo `>= 0.17.0` with plugins enabled on the daemon:

```bash
paseo plugin add git:versun/paseo-automations
```

Paseo compiles the TypeScript sources itself; the clone needs only `npm ci` (declared in the manifest) for the runtime client library.

## Highlights

- **One calm workspace** — Today / Upcoming / All / History views with Things-style inline editing, a sidebar unread badge, and Command Center quick-create commands.
- **Zero-token script jobs** — Run local commands or scripts on a schedule with skip exit codes, empty-output suppression, timeouts, and per-job concurrency control.
- **Agent jobs with pre-run gating** — Scheduled Paseo agent sessions, optionally gated by a zero-token `preRunCommand` or by silentWhenIdle, with three session modes: fresh, job-owned persistent, or continuing an existing interactive session.
- **Repository event triggers** — Poll GitHub / Gitea / GitLab (including self-hosted) for issues, pull requests, CI results, and releases, and fire a script or an agent with the event details.
- **AI-operable** — Interactive Paseo agents get the full `automations_*` tool family (`automations_create`, `automations_triggers_create`, …) and can take over as Paseo's default scheduler in one click.
- **Local-first data** — Jobs, run history, and logs live under `$PASEO_HOME/plugin-data/paseo-automations/`; platform tokens never leave your daemon machine.

See [OVERVIEW.md](OVERVIEW.md) for the complete reference.

## Development

```bash
npm install
npm run check   # typecheck + architecture/i18n lint + mobile audit + tests
```

The plugin follows the standard [Paseo plugin layout](https://paseo.sh/docs/plugins): runtime entries `index.server.ts` / `index.client.tsx` at the root, daemon-side logic in `server/`, app UI in `client/`, and Zod contracts in `shared/`.

## License

[MIT](LICENSE)
