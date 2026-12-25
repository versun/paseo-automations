import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  FALLBACK_THINKING_OPTIONS,
  describeEffectiveAgentModel,
  extractPreferredProviders,
  getModeDisplayLabel,
  getModelDisplayLabel,
  getProviderDisplayLabel,
  getSelectableModels,
  normalizeAgentModelFields,
  resolveEffectiveAgentConfig,
  resolvePaseoPrimaryTarget,
  resolvePreferredUnattendedMode,
  resolveProviderDefaultModel,
  supportsModeOption,
  supportsThinkingOption,
  type ProviderCatalogEntry,
  type ProviderModeOption,
} from "../../shared/provider-models";
import type { PluginSettings } from "../../shared/schema";
import { useAppTranslation } from "../messages";
import { FormSelect } from "./primitives";

const NO_ENTRIES: readonly ProviderCatalogEntry[] = [];
const NO_PREFERRED: readonly string[] = [];
const NO_MODES: readonly ProviderModeOption[] = [];

export interface PaseoProviderCatalog {
  entries: readonly ProviderCatalogEntry[];
  preferredProviders: readonly string[];
  primaryTarget: ReturnType<typeof resolvePaseoPrimaryTarget>;
  isLoading: boolean;
  isError: boolean;
}

export function usePaseoProviderCatalog(hostId: string, enabled = true): PaseoProviderCatalog {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["automations", "paseo-providers", hostId] as const, [hostId]);

  const query = useQuery({
    queryKey,
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const [snapshot, configResult] = await Promise.all([
        paseo.providers.snapshot(),
        paseo.config.get().catch(() => null),
      ]);
      return {
        entries: snapshot.entries as readonly ProviderCatalogEntry[],
        preferredProviders: extractPreferredProviders(configResult),
      };
    },
  });

  useEffect(() => {
    if (!enabled || typeof paseo.providers?.subscribe !== "function") return;
    return paseo.providers.subscribe((update) => {
      const payload = update as { cwd?: string; entries?: readonly ProviderCatalogEntry[] } | null | undefined;
      if (payload?.cwd !== undefined) return;
      if (Array.isArray(payload?.entries) && queryClient.getQueryData(queryKey)) {
        queryClient.setQueryData(
          queryKey,
          (prev: { entries: readonly ProviderCatalogEntry[]; preferredProviders: readonly string[] } | undefined) =>
            prev ? { ...prev, entries: payload.entries! } : prev,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }
    });
  }, [enabled, queryKey, paseo, queryClient]);

  const entries = query.data?.entries ?? NO_ENTRIES;
  const preferredProviders = query.data?.preferredProviders ?? NO_PREFERRED;
  const primaryTarget = useMemo(() => resolvePaseoPrimaryTarget(entries, preferredProviders), [entries, preferredProviders]);

  return { entries, preferredProviders, primaryTarget, isLoading: query.isLoading, isError: query.isError };
}

export function AgentModelPicker({
  scope,
  hostId,
  open = true,
  provider,
  model,
  thinking,
  modeId,
  defaultAgent,
  onChange,
  theme,
  compact = false,
}: {
  scope: "global" | "job";
  hostId: string;
  open?: boolean;
  provider: string;
  model: string;
  thinking: string;
  modeId?: string;
  defaultAgent?: PluginSettings["defaultAgent"];
  onChange: (next: { provider: string; model: string; thinking: string; modeId?: string }) => void;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const { t, locale } = useAppTranslation();
  const paseo = usePaseo();
  const catalog = usePaseoProviderCatalog(hostId, open);
  const showModePicker = scope === "global" || modeId !== undefined;
  const enabledEntries = useMemo(() => catalog.entries.filter((e) => e.enabled !== false), [catalog.entries]);
  const inheritedConfig = useMemo(
    () =>
      resolveEffectiveAgentConfig(
        { provider, model: "", thinking: "" },
        scope === "job" ? (defaultAgent ?? { provider: "" }) : { provider: "" },
        catalog.primaryTarget?.provider,
      ),
    [provider, scope, defaultAgent, catalog.primaryTarget?.provider],
  );
  const normalized = useMemo(() => normalizeAgentModelFields(provider, model), [provider, model]);
  const trimmedProvider = normalized.provider ?? "";
  const trimmedModel = normalized.model ?? "";
  const trimmedThinking = thinking.trim();
  const trimmedModeId = (modeId ?? "").trim();

  const effectiveProviderId = inheritedConfig.effectiveProvider || catalog.primaryTarget?.provider || "";
  const effectiveEntry = useMemo(
    () => catalog.entries.find((e) => e.provider === effectiveProviderId) ?? null,
    [catalog.entries, effectiveProviderId],
  );
  const snapshotModes = effectiveEntry?.modes;
  const hasSnapshotModes = Boolean(snapshotModes && snapshotModes.length > 0);
  const shouldFetchModesFallback =
    showModePicker &&
    open &&
    Boolean(effectiveProviderId) &&
    !hasSnapshotModes &&
    typeof paseo.providers?.listModes === "function";
  const modesFallbackQuery = useQuery({
    queryKey: ["automations", "paseo-provider-modes", hostId, effectiveProviderId] as const,
    enabled: shouldFetchModesFallback,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await paseo.providers.listModes(effectiveProviderId);
      return (res?.modes as readonly ProviderModeOption[] | undefined) ?? [];
    },
  });
  const effectiveModes = hasSnapshotModes ? snapshotModes! : (modesFallbackQuery.data ?? snapshotModes ?? NO_MODES);
  const modesKnown =
    hasSnapshotModes ||
    (shouldFetchModesFallback
      ? modesFallbackQuery.data !== undefined || modesFallbackQuery.isError
      : snapshotModes !== undefined);
  const preferredUnattendedMode = useMemo(() => resolvePreferredUnattendedMode(effectiveModes), [effectiveModes]);
  const providerDefaultMode = useMemo(() => {
    const defId = effectiveEntry?.defaultModeId?.trim();
    return defId ? effectiveModes.find((m) => m.id === defId) ?? null : null;
  }, [effectiveEntry?.defaultModeId, effectiveModes]);
  const selectableModels = useMemo(() => getSelectableModels(effectiveEntry), [effectiveEntry]);
  const providerDefaultModel = useMemo(() => resolveProviderDefaultModel(effectiveEntry?.models), [effectiveEntry]);

  const inheritedModelId = inheritedConfig.effectiveModel || providerDefaultModel?.id || "";
  const inheritedModelObj = useMemo(
    () => (inheritedModelId ? selectableModels.find((m) => m.id === inheritedModelId) ?? null : providerDefaultModel),
    [selectableModels, inheritedModelId, providerDefaultModel],
  );
  const activeModelObj = useMemo(
    () => (trimmedModel ? selectableModels.find((m) => m.id === trimmedModel) ?? null : inheritedModelObj),
    [selectableModels, trimmedModel, inheritedModelObj],
  );

  const providerOptions = useMemo(() => {
    const defaultLabel =
      scope === "global"
        ? catalog.primaryTarget
          ? t("modelPicker.autoPrimaryWithTarget", {
              provider: catalog.primaryTarget.providerLabel,
              model: catalog.primaryTarget.modelLabel,
            })
          : t("modelPicker.autoPrimary")
        : t("modelPicker.followGlobal", {
            summary: describeEffectiveAgentModel(
              undefined,
              defaultAgent ?? { provider: "" },
              catalog.entries,
              catalog.preferredProviders,
              locale,
            ),
          });
    const opts = [
      { label: defaultLabel, value: "" },
      ...enabledEntries.map((entry) => ({
        value: entry.provider,
        label: getProviderDisplayLabel(entry) + (entry.status && entry.status !== "ready" ? ` (${entry.status})` : ""),
      })),
    ];
    if (trimmedProvider && !opts.some((o) => o.value === trimmedProvider)) {
      opts.push({ value: trimmedProvider, label: t("modelPicker.unavailable", { name: trimmedProvider }) });
    }
    return opts;
  }, [scope, catalog.primaryTarget, catalog.entries, catalog.preferredProviders, defaultAgent, enabledEntries, trimmedProvider, t, locale]);

  const modelOptions = useMemo(() => {
    const defaultLabel =
      scope === "global"
        ? !trimmedProvider
          ? catalog.primaryTarget
            ? t("modelPicker.followPrimaryModelWithName", { model: catalog.primaryTarget.modelLabel })
            : t("modelPicker.followPrimaryModel")
          : providerDefaultModel
            ? t("modelPicker.followProviderDefaultWithName", { model: getModelDisplayLabel(providerDefaultModel) })
            : t("modelPicker.followProviderDefault")
        : inheritedModelObj
          ? t("modelPicker.followDefaultWithName", { model: getModelDisplayLabel(inheritedModelObj) })
          : inheritedModelId
            ? t("modelPicker.followDefaultWithName", { model: inheritedModelId })
            : t("modelPicker.followDefault");

    const labelCounts = new Map<string, number>();
    for (const m of selectableModels) {
      const lbl = getModelDisplayLabel(m);
      labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
    }
    const opts = [
      { label: defaultLabel, value: "" },
      ...selectableModels.map((m) => {
        const base = getModelDisplayLabel(m);
        const disambiguated = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${m.id})` : base;
        return {
          value: m.id,
          label: m.isDefault ? t("modelPicker.modelDefaultSuffix", { label: disambiguated }) : disambiguated,
        };
      }),
    ];
    if (trimmedModel && !opts.some((o) => o.value === trimmedModel)) {
      opts.push({ value: trimmedModel, label: t("modelPicker.unavailable", { name: trimmedModel }) });
    }
    return opts;
  }, [scope, trimmedProvider, trimmedModel, catalog.primaryTarget, providerDefaultModel, inheritedModelObj, inheritedModelId, selectableModels, t]);

  const thinkingOptionsList = useMemo(() => {
    const rawOptions = activeModelObj
      ? activeModelObj.thinkingOptions ?? []
      : catalog.entries.length > 0
        ? []
        : FALLBACK_THINKING_OPTIONS;
    const inheritedThinking =
      inheritedConfig.effectiveThinking &&
      (!activeModelObj || supportsThinkingOption(activeModelObj, inheritedConfig.effectiveThinking))
        ? inheritedConfig.effectiveThinking
        : "";
    const defaultLabel = inheritedThinking
      ? t("modelPicker.followGlobalThinking", { thinking: inheritedThinking })
      : activeModelObj?.defaultThinkingOptionId
        ? t("modelPicker.followModelDefaultThinking", { thinking: activeModelObj.defaultThinkingOptionId })
        : t("modelPicker.followModelDefault");
    const opts = [{ label: defaultLabel, value: "" }, ...rawOptions.map((o) => ({ value: o.id, label: o.label }))];
    if (trimmedThinking && !opts.some((o) => o.value === trimmedThinking)) {
      opts.push({ value: trimmedThinking, label: trimmedThinking });
    }
    return opts;
  }, [inheritedConfig.effectiveThinking, activeModelObj, catalog.entries.length, trimmedThinking, t]);

  const modeOptions = useMemo(() => {
    const inheritedModeId =
      scope === "job" &&
      inheritedConfig.effectiveModeId &&
      (!modesKnown || supportsModeOption(effectiveModes, inheritedConfig.effectiveModeId))
        ? inheritedConfig.effectiveModeId
        : "";
    const inheritedModeObj = inheritedModeId
      ? effectiveModes.find((m) => m.id === inheritedModeId) ?? null
      : null;
    const defaultLabel = inheritedModeId
      ? t("modelPicker.followGlobalMode", {
          mode: getModeDisplayLabel(inheritedModeObj, inheritedModeId),
        })
      : preferredUnattendedMode
        ? t("modelPicker.autoModeWithTarget", { mode: getModeDisplayLabel(preferredUnattendedMode) })
        : providerDefaultMode
          ? t("modelPicker.followProviderDefaultModeWithName", { mode: getModeDisplayLabel(providerDefaultMode) })
          : modesKnown && effectiveModes.length === 0
            ? t("modelPicker.autoModeNone")
            : t("modelPicker.autoMode");

    const labelCounts = new Map<string, number>();
    for (const m of effectiveModes) {
      const lbl = getModeDisplayLabel(m);
      labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
    }
    const opts = [
      { label: defaultLabel, value: "" },
      ...effectiveModes.map((m) => {
        const base = getModeDisplayLabel(m);
        const disambiguated = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${m.id})` : base;
        return {
          value: m.id,
          label:
            preferredUnattendedMode?.id === m.id
              ? t("modelPicker.modeRecommendedSuffix", { label: disambiguated })
              : disambiguated,
        };
      }),
    ];
    if (trimmedModeId && !opts.some((o) => o.value === trimmedModeId)) {
      opts.push({ value: trimmedModeId, label: t("modelPicker.unavailable", { name: trimmedModeId }) });
    }
    return opts;
  }, [
    scope,
    inheritedConfig.effectiveModeId,
    preferredUnattendedMode,
    providerDefaultMode,
    modesKnown,
    effectiveModes,
    trimmedModeId,
    t,
  ]);

  const [openField, setOpenField] = useState<"provider" | "model" | "thinking" | "mode" | null>(null);
  useEffect(() => {
    if (!open) setOpenField(null);
  }, [open]);

  const labelProps = (
    key: "modelPicker.providerLabel" | "modelPicker.modelLabel" | "modelPicker.thinkingLabel" | "modelPicker.modeLabel",
  ) => (compact ? { inlineLabel: t(key) } : { label: t(key) });

  const emitChange = (next: { provider: string; model: string; thinking: string; modeId?: string }) =>
    onChange(showModePicker ? { ...next, modeId: next.modeId ?? trimmedModeId } : next);

  return (
    <View style={{ gap: compact ? 8 : 10 }}>
      <FormSelect
        {...labelProps("modelPicker.providerLabel")}
        compact={compact}
        value={trimmedProvider}
        options={providerOptions}
        expanded={openField === "provider"}
        onToggle={() => setOpenField((c) => (c === "provider" ? null : "provider"))}
        onValueChange={(nextProvider) => {
          setOpenField(null);
          emitChange({ provider: nextProvider, model: "", thinking: "", modeId: "" });
        }}
        theme={theme}
      />

      <FormSelect
        {...labelProps("modelPicker.modelLabel")}
        compact={compact}
        value={trimmedModel}
        options={modelOptions}
        expanded={openField === "model"}
        onToggle={() => setOpenField((c) => (c === "model" ? null : "model"))}
        onValueChange={(nextModel) => {
          setOpenField(null);
          const nextProvider = nextModel && !trimmedProvider && effectiveProviderId ? effectiveProviderId : trimmedProvider;
          const targetModelObj = nextModel
            ? selectableModels.find((m) => m.id === nextModel) ?? null
            : inheritedModelObj;
          const keepThinking = !trimmedThinking || !targetModelObj || supportsThinkingOption(targetModelObj, trimmedThinking);
          emitChange({ provider: nextProvider, model: nextModel, thinking: keepThinking ? trimmedThinking : "" });
        }}
        theme={theme}
      />

      {thinkingOptionsList.length > 1 || Boolean(trimmedThinking) ? (
        <FormSelect
          {...labelProps("modelPicker.thinkingLabel")}
          compact={compact}
          value={trimmedThinking}
          options={thinkingOptionsList}
          expanded={openField === "thinking"}
          onToggle={() => setOpenField((c) => (c === "thinking" ? null : "thinking"))}
          onValueChange={(nextThinking) => {
            setOpenField(null);
            emitChange({ provider: trimmedProvider, model: trimmedModel, thinking: nextThinking });
          }}
          theme={theme}
        />
      ) : null}

      {showModePicker ? (
        <FormSelect
          {...labelProps("modelPicker.modeLabel")}
          compact={compact}
          value={trimmedModeId}
          options={modeOptions}
          expanded={openField === "mode"}
          onToggle={() => setOpenField((c) => (c === "mode" ? null : "mode"))}
          onValueChange={(nextModeId) => {
            setOpenField(null);
            emitChange({ provider: trimmedProvider, model: trimmedModel, thinking: trimmedThinking, modeId: nextModeId });
          }}
          theme={theme}
        />
      ) : null}

      {catalog.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("modelPicker.loading")}</Text>
      ) : catalog.isError ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>{t("modelPicker.loadError")}</Text>
      ) : null}
    </View>
  );
}
