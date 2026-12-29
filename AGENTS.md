# Engineering & Verification Guide

Requires Node.js `>=22.18.0`.

## Verification
- Run `npm run check` before committing (runs `typecheck`, `lint` including 3-layer boundaries / mobile DOM / theme colors / manifest / i18n checks, and unit tests).
- Run `npm ci --omit=dev --ignore-scripts` to verify the production install step declared in `paseo-plugin.json`.
- Run `npm pack --dry-run --ignore-scripts` to confirm the published file list matches `package.json#files`.

## Architecture Guardrails
- Keep `shared/`, `client/`, and `server/` strictly separated (see `scripts/check-invariants.mjs` and `scripts/invariants.config.json`).
- Use React Native primitives and Paseo `theme.colors` in `client/` and `index.client.tsx`; never use Web DOM/HTML APIs or hardcoded colors.
- Do not use `setInterval()` in `server/scheduler.ts`; use boundary-aligned `setTimeout()`.
- Keep runtime dependencies limited to `@getpaseo/client`; update `scripts/invariants.config.json` only when intentionally changing allowed runtime deps.
- Do not put install commands (`paseo plugin add` / `npm install`) in `OVERVIEW.md` or `OVERVIEW.zh-CN.md`.

## Local Paseo Loop
- Reload after edits: `npm run typecheck && paseo plugin reload paseo-automations`
- Inspect daemon logs: `paseo plugin logs paseo-automations`
