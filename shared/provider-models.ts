import { isZhLocale } from "./schedule-time";
import type { AgentExecution, PluginSettings } from "./schema";

export interface ProviderThinkingOption { id: string; label: string; description?: string; isDefault?: boolean }
export interface ProviderModeOption {
  id: string; label: string; description?: string; isUnattended?: boolean;
}
export interface ProviderModelOption {
  id: string; label: string; description?: string; isDefault?: boolean; isSelectable?: boolean;
  thinkingOptions?: readonly ProviderThinkingOption[]; defaultThinkingOptionId?: string;
}
export interface ProviderCatalogEntry {
  provider: string; label?: string; status?: string; enabled?: boolean;
  models?: readonly ProviderModelOption[];
  modes?: readonly ProviderModeOption[];
  defaultModeId?: string | null;
  launchWrap?: boolean;
}
export interface ResolvedModelTarget {
  provider: string; providerLabel: string; model: ProviderModelOption; modelId: string; modelLabel: string;
}
export interface EffectiveAgentConfig {
  jobProvider: string; settingsProvider: string; effectiveProvider: string; inheritsDefaultProvider: boolean;
  effectiveModel: string; effectiveThinking: string; thinkingInherited: boolean;
  effectiveModeId: string; modeInherited: boolean;
}

export const FALLBACK_THINKING_OPTIONS: readonly ProviderThinkingOption[] = [
  { id: "off", label: "Off" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
  { id: "max", label: "Max" },
];

export const extractPreferredProviders = (
  daemonConfig: { config?: { metadataGeneration?: { providers?: ReadonlyArray<{ provider?: string | null }> } } } | null | undefined,
): string[] =>
  daemonConfig?.config?.metadataGeneration?.providers
    ?.map((e) => e.provider?.trim())
    .filter((p): p is string => Boolean(p)) ?? [];

export function normalizeAgentModelFields(rawProvider?: string, rawModel?: string): { provider?: string; model?: string } {
  let provider = rawProvider?.trim() || undefined;
  let model = rawModel?.trim() || undefined;
  if (provider) {
    const slashIdx = provider.indexOf("/");
    if (slashIdx > 0) {
      const embedded = provider.slice(slashIdx + 1).trim();
      provider = provider.slice(0, slashIdx).trim() || undefined;
      if (!model && embedded) model = embedded;
    }
  }
  if (provider && model?.startsWith(`${provider}/`)) model = model.slice(provider.length + 1).trim() || undefined;
  return { provider, model };
}

export function resolveEffectiveAgentConfig(
  jobAgent: Pick<AgentExecution, "provider" | "model" | "thinking" | "modeId"> | undefined,
  defaultAgent: PluginSettings["defaultAgent"],
  primaryProvider?: string,
): EffectiveAgentConfig {
  const nj = normalizeAgentModelFields(jobAgent?.provider, jobAgent?.model);
  const nd = normalizeAgentModelFields(defaultAgent.provider, defaultAgent.model);
  const jobProvider = nj.provider ?? "";
  const settingsProvider = nd.provider ?? "";
  const resolvedDefaultProvider = settingsProvider || primaryProvider?.trim() || "";
  const effectiveProvider = jobProvider || settingsProvider;
  const inheritsDefaultProvider = !jobProvider || jobProvider === resolvedDefaultProvider;
  const effectiveModel =
    normalizeAgentModelFields(effectiveProvider || undefined, (nj.model ?? "") || (inheritsDefaultProvider ? nd.model ?? "" : "")).model ?? "";
  const jobThinking = jobAgent?.thinking?.trim() || "";
  const settingsThinking = inheritsDefaultProvider ? defaultAgent.thinking?.trim() || "" : "";
  const jobModeId = jobAgent?.modeId?.trim() || "";
  const settingsModeId = inheritsDefaultProvider ? defaultAgent.modeId?.trim() || "" : "";
  const effectiveModeId = jobModeId || settingsModeId;
  return {
    jobProvider,
    settingsProvider,
    effectiveProvider,
    inheritsDefaultProvider,
    effectiveModel,
    effectiveThinking: jobThinking || settingsThinking,
    thinkingInherited: !jobThinking && Boolean(settingsThinking),
    effectiveModeId,
    modeInherited: !jobModeId && Boolean(settingsModeId),
  };
}

const FULL_OR_YOLO_ID_RE = /^(?:full(?:[-_]?access)?|yolo)$/i;
const FULL_OR_YOLO_LABEL_RE = /\b(?:full[-_\s]?access|yolo)\b/i;
const BYPASS_ID_RE = /^(?:bypass(?:[-_]?permissions)?|dont[-_]?ask|dangerously[-_]?skip[-_]?permissions|unattended)$/i;
const BYPASS_LABEL_RE = /\b(?:bypass(?:\s+permissions)?|unattended|auto[-_\s]?accept)\b/i;

export const supportsModeOption = (
  modes: readonly ProviderModeOption[] | null | undefined,
  modeId: string,
) => Boolean(modeId.trim() && modes && modes.some((m) => m.id === modeId.trim()));

export const getModeDisplayLabel = (
  mode: Pick<ProviderModeOption, "id" | "label"> | null | undefined,
  fallback = "",
) => mode?.label?.trim() || mode?.id || fallback;

export function resolvePreferredUnattendedMode(
  modes: readonly ProviderModeOption[] | null | undefined,
): ProviderModeOption | null {
  if (!modes || modes.length === 0) return null;
  const unattended = modes.filter((m) => m.isUnattended === true);
  if (unattended.length > 0) {
    return (
      unattended.find((m) => FULL_OR_YOLO_ID_RE.test(m.id.trim()) || FULL_OR_YOLO_LABEL_RE.test(m.label)) ??
      unattended[0]!
    );
  }
  const candidates = modes.filter((m) => m.isUnattended !== false);
  return (
    candidates.find((m) => FULL_OR_YOLO_ID_RE.test(m.id.trim())) ??
    candidates.find((m) => FULL_OR_YOLO_LABEL_RE.test(m.label)) ??
    candidates.find((m) => BYPASS_ID_RE.test(m.id.trim())) ??
    candidates.find((m) => BYPASS_LABEL_RE.test(m.label)) ??
    null
  );
}

export function resolveEffectiveModeId(
  requestedModeId: string | undefined,
  modes: readonly ProviderModeOption[] | null | undefined,
): string {
  const explicit = requestedModeId?.trim() || "";
  if (modes && modes.length > 0) {
    if (explicit && supportsModeOption(modes, explicit)) return explicit;
    return resolvePreferredUnattendedMode(modes)?.id ?? "";
  }
  if (Array.isArray(modes)) return "";
  return explicit;
}

export const supportsThinkingOption = (
  model: Pick<ProviderModelOption, "thinkingOptions"> | null | undefined,
  thinkingId: string,
) => Boolean(thinkingId.trim() && model && (model.thinkingOptions ?? []).some((o) => o.id === thinkingId.trim()));

export const getSelectableModels = (entry: Pick<ProviderCatalogEntry, "models"> | null | undefined) =>
  (entry?.models ?? []).filter((m) => m.isSelectable !== false);

export function resolveProviderDefaultModel(models: readonly ProviderModelOption[] | null | undefined): ProviderModelOption | null {
  const selectable = getSelectableModels({ models: models ?? undefined });
  return selectable.find((m) => m.isDefault === true) ?? selectable[0] ?? null;
}

export const getProviderDisplayLabel = (entry: Pick<ProviderCatalogEntry, "provider" | "label"> | null | undefined, fallback = "") =>
  entry?.label?.trim() || entry?.provider || fallback;

export const getModelDisplayLabel = (model: Pick<ProviderModelOption, "id" | "label"> | null | undefined, fallback = "") =>
  model?.label?.trim() || model?.id || fallback;

export function resolvePaseoPrimaryTarget(
  entries: readonly ProviderCatalogEntry[],
  preferredProviders?: readonly string[],
): ResolvedModelTarget | null {
  const enabled = entries.filter((e) => e.enabled !== false);
  const ready = enabled.filter((e) => (e.status === undefined || e.status === "ready") && getSelectableModels(e).length > 0);
  const pool = ready.length > 0 ? ready : enabled.filter((e) => getSelectableModels(e).length > 0);
  if (pool.length === 0) return null;

  const pick = (entry: ProviderCatalogEntry): ResolvedModelTarget | null => {
    const model = resolveProviderDefaultModel(entry.models);
    return model
      ? { provider: entry.provider, providerLabel: getProviderDisplayLabel(entry), model, modelId: model.id, modelLabel: getModelDisplayLabel(model) }
      : null;
  };
  for (const rawPref of preferredProviders ?? []) {
    const found = rawPref.trim() ? pool.find((e) => e.provider === rawPref.trim()) : undefined;
    const resolved = found ? pick(found) : null;
    if (resolved) return resolved;
  }
  return pick(pool.find((e) => getSelectableModels(e).some((m) => m.isDefault === true)) ?? pool[0]!);
}

export function formatProviderSpec(provider: string, model: string): string {
  const p = provider.trim();
  const m = model.trim();
  if (!p) throw new Error("Agent provider 不能为空。");
  if (!m) throw new Error(`Provider "${p}" 未指定模型。`);
  return m.startsWith(`${p}/`) ? m : `${p}/${m}`;
}

export function describeEffectiveAgentModel(
  jobAgent: Pick<AgentExecution, "provider" | "model" | "thinking" | "modeId"> | undefined,
  defaultAgent: PluginSettings["defaultAgent"],
  entries: readonly ProviderCatalogEntry[] = [],
  preferredProviders?: readonly string[],
  locale = "zh-CN",
): string {
  const zh = isZhLocale(locale);
  const primary = resolvePaseoPrimaryTarget(entries, preferredProviders);
  const config = resolveEffectiveAgentConfig(jobAgent, defaultAgent, primary?.provider);
  const effectiveProvider = config.effectiveProvider || primary?.provider || "";
  const providerEntry = entries.find((e) => e.provider === effectiveProvider);
  const explicitModel = config.effectiveModel;
  const effectiveModelObj = explicitModel
    ? getSelectableModels(providerEntry).find((m) => m.id === explicitModel) ?? null
    : resolveProviderDefaultModel(providerEntry?.models);

  const providerText = effectiveProvider
    ? getProviderDisplayLabel(providerEntry, effectiveProvider)
    : zh ? "Paseo 主模型" : "Paseo Primary";
  const modelText = effectiveModelObj
    ? getModelDisplayLabel(effectiveModelObj)
    : explicitModel || (effectiveProvider === primary?.provider ? primary?.modelLabel : "") || "";

  let base = !effectiveProvider
    ? zh ? "Paseo 主模型（自动）" : "Paseo Primary (Auto)"
    : modelText
      ? `${providerText} / ${modelText}`
      : providerText;

  if (effectiveProvider) {
    const isPrimary = !config.jobProvider && !config.settingsProvider && !explicitModel;
    const isGlobal = !config.jobProvider && !jobAgent?.model?.trim() && Boolean(config.settingsProvider || defaultAgent.model?.trim());
    if (isPrimary) base += zh ? "（Paseo 主模型）" : " (Paseo Primary)";
    else if (isGlobal) base += zh ? "（全局默认）" : " (Global Default)";
    else if (!explicitModel) base += zh ? "（默认）" : " (Default)";
  }

  let thinking = config.effectiveThinking;
  if (thinking && effectiveModelObj && !supportsThinkingOption(effectiveModelObj, thinking)) thinking = "";
  if (thinking) base += ` · ${thinking}${config.thinkingInherited ? (zh ? "（默认）" : " (default)") : ""}`;
  return base;
}
