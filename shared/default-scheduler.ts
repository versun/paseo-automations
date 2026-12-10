import type { ProviderCatalogEntry } from "./provider-models";

export const NATIVE_SCHEDULE_TOOLS = [
  "create_schedule", "list_schedules", "inspect_schedule", "pause_schedule", "resume_schedule",
  "update_schedule", "schedule_logs", "run_schedule_once", "delete_schedule",
] as const;

export const NATIVE_HEARTBEAT_TOOLS = ["create_heartbeat", "delete_heartbeat"] as const;

const NATIVE_SCHEDULE_TOOL_SET: ReadonlySet<string> = new Set(NATIVE_SCHEDULE_TOOLS);
const FALLBACK_SNIPPET_PROVIDERS = ["pi", "claude", "codex"] as const;
const CONFIGURABLE_PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;

export interface DaemonProviderConfigEntry {
  enabled?: boolean;
  paseoTools?: { enabled?: boolean; disabledTools?: readonly string[] };
}
export interface DaemonConfigLike {
  mcp?: { enabled?: boolean; injectIntoAgents?: boolean };
  providers?: Record<string, DaemonProviderConfigEntry | undefined>;
}
export type DefaultSchedulerPatch = {
  mcp?: { injectIntoAgents?: boolean };
  providers?: Record<string, { paseoTools: { enabled?: boolean; disabledTools: string[] } }>;
};
export interface ProviderTakeoverStatus {
  providerId: string; label: string; enabled: boolean; paseoToolsEnabled: boolean;
  disabledNativeCount: number; totalNativeCount: number; isTakenOver: boolean;
}
export type DefaultSchedulerState = "active" | "partial" | "inactive" | "mcp_disabled";
export interface DefaultSchedulerStatus {
  mcpEnabled: boolean; mcpInjectIntoAgents: boolean; providers: ProviderTakeoverStatus[];
  activeProvidersCount: number; takenOverActiveProvidersCount: number;
  hasDisabledPaseoToolsProvider: boolean; hasAnyDisabledNativeTools: boolean;
  canApplyTakeover: boolean; state: DefaultSchedulerState; configSnippet: string;
}

function collectProviderMap(
  daemonConfig: DaemonConfigLike | null | undefined,
  providerEntries: readonly ProviderCatalogEntry[] = [],
) {
  const map = new Map<string, { label: string; enabled: boolean; config?: DaemonProviderConfigEntry }>();
  const configProviders = daemonConfig?.providers ?? {};
  for (const entry of providerEntries) {
    const id = entry.provider.trim();
    if (!id) continue;
    const cfg = configProviders[id];
    if (!cfg && !CONFIGURABLE_PROVIDER_ID_RE.test(id)) continue;
    map.set(id, { label: entry.label?.trim() || id, enabled: entry.enabled !== false && cfg?.enabled !== false, config: cfg });
  }
  for (const [rawId, cfg] of Object.entries(configProviders)) {
    const id = rawId.trim();
    if (id && !map.has(id)) map.set(id, { label: id, enabled: cfg?.enabled !== false, config: cfg });
  }
  return map;
}

function buildConfigSnippet(providerIds: readonly string[]): string {
  const uniqueIds = [...new Set(providerIds.map((id) => id.trim()).filter(Boolean))];
  const providers = Object.fromEntries(
    (uniqueIds.length > 0 ? uniqueIds : FALLBACK_SNIPPET_PROVIDERS).map((id) => [
      id,
      { paseoTools: { disabledTools: [...NATIVE_SCHEDULE_TOOLS] } },
    ]),
  );
  return JSON.stringify({ daemon: { mcp: { injectIntoAgents: true } }, agents: { providers } }, null, 2);
}

export function inspectDefaultSchedulerStatus(
  daemonConfig: DaemonConfigLike | null | undefined,
  providerEntries: readonly ProviderCatalogEntry[] = [],
): DefaultSchedulerStatus {
  const mcpEnabled = daemonConfig?.mcp?.enabled !== false;
  const mcpInjectIntoAgents = daemonConfig?.mcp?.injectIntoAgents === true;
  const allStatuses: ProviderTakeoverStatus[] = [];
  let hasAnyDisabledNativeTools = false;

  for (const [providerId, info] of collectProviderMap(daemonConfig, providerEntries).entries()) {
    const disabledSet = new Set(info.config?.paseoTools?.disabledTools ?? []);
    const disabledNativeCount = NATIVE_SCHEDULE_TOOLS.filter((tool) => disabledSet.has(tool)).length;
    if (disabledNativeCount > 0) hasAnyDisabledNativeTools = true;
    const paseoToolsEnabled = info.config?.paseoTools?.enabled !== false;
    allStatuses.push({
      providerId,
      label: info.label,
      enabled: info.enabled,
      paseoToolsEnabled,
      disabledNativeCount,
      totalNativeCount: NATIVE_SCHEDULE_TOOLS.length,
      isTakenOver: paseoToolsEnabled && disabledNativeCount === NATIVE_SCHEDULE_TOOLS.length,
    });
  }

  const active = allStatuses.filter((p) => p.enabled);
  const takenOver = active.filter((p) => p.isTakenOver).length;
  const state: DefaultSchedulerState =
    !mcpEnabled || !mcpInjectIntoAgents
      ? "mcp_disabled"
      : active.length > 0 && takenOver === active.length
        ? "active"
        : active.some((p) => p.disabledNativeCount > 0)
          ? "partial"
          : "inactive";

  return {
    mcpEnabled,
    mcpInjectIntoAgents,
    providers: active,
    activeProvidersCount: active.length,
    takenOverActiveProvidersCount: takenOver,
    hasDisabledPaseoToolsProvider: active.some((p) => !p.paseoToolsEnabled),
    hasAnyDisabledNativeTools,
    canApplyTakeover:
      mcpEnabled && (!mcpInjectIntoAgents || active.some((p) => p.paseoToolsEnabled && p.disabledNativeCount < p.totalNativeCount)),
    state,
    configSnippet: buildConfigSnippet(active.map((p) => p.providerId)),
  };
}

export function buildEnableDefaultSchedulerPatch(
  daemonConfig: DaemonConfigLike | null | undefined,
  providerEntries: readonly ProviderCatalogEntry[] = [],
): DefaultSchedulerPatch {
  const providers: NonNullable<DefaultSchedulerPatch["providers"]> = {};
  for (const [id, info] of collectProviderMap(daemonConfig, providerEntries).entries()) {
    if (!info.enabled) continue;
    const enabled = info.config?.paseoTools?.enabled;
    providers[id] = {
      paseoTools: {
        ...(enabled !== undefined ? { enabled } : {}),
        disabledTools: [...new Set([...(info.config?.paseoTools?.disabledTools ?? []), ...NATIVE_SCHEDULE_TOOLS])],
      },
    };
  }
  return { mcp: { injectIntoAgents: true }, ...(Object.keys(providers).length > 0 ? { providers } : {}) };
}

export function buildRestoreNativeSchedulesPatch(
  daemonConfig: DaemonConfigLike | null | undefined,
  providerEntries: readonly ProviderCatalogEntry[] = [],
): DefaultSchedulerPatch {
  const providers: NonNullable<DefaultSchedulerPatch["providers"]> = {};
  for (const [id, info] of collectProviderMap(daemonConfig, providerEntries).entries()) {
    const existingTools = info.config?.paseoTools?.disabledTools;
    if (!existingTools?.some((tool) => NATIVE_SCHEDULE_TOOL_SET.has(tool))) continue;
    const enabled = info.config?.paseoTools?.enabled;
    providers[id] = {
      paseoTools: {
        ...(enabled !== undefined ? { enabled } : {}),
        disabledTools: existingTools.filter((tool) => !NATIVE_SCHEDULE_TOOL_SET.has(tool)),
      },
    };
  }
  return Object.keys(providers).length > 0 ? { providers } : {};
}
