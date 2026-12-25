import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  buildEnableDefaultSchedulerPatch,
  buildRestoreNativeSchedulesPatch,
  inspectDefaultSchedulerStatus,
  type DaemonConfigLike,
} from "../../shared/default-scheduler";
import type { ProviderCatalogEntry } from "../../shared/provider-models";
import { useAppTranslation } from "../messages";
import { ActionButton, errorMessage, ToggleSwitch } from "./primitives";

export function DefaultSchedulerCard({
  hostId,
  open,
  exposeToAgents,
  savedExposeToAgents,
  onEnsureExposeToAgents,
  theme,
}: {
  hostId: string;
  open: boolean;
  exposeToAgents: boolean;
  savedExposeToAgents: boolean;
  onEnsureExposeToAgents?: () => Promise<void>;
  theme: PluginTheme;
}) {
  const { t } = useAppTranslation();
  const toast = useToast();
  const paseo = usePaseo();
  const queryClient = useQueryClient();

  const [applyingAction, setApplyingAction] = useState<"enable" | "restore" | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [showSnippet, setShowSnippet] = useState(false);
  const busy = applyingAction !== null;

  useEffect(() => {
    if (!open) {
      setShowDetails(false);
      setShowSnippet(false);
    }
  }, [open, hostId]);

  const fetchDaemonSnapshot = async () => {
    const [configResult, snapshot] = await Promise.all([paseo.config.get(), paseo.providers.snapshot()]);
    return {
      daemonConfig: configResult.config as DaemonConfigLike,
      entries: snapshot.entries as readonly ProviderCatalogEntry[],
    };
  };

  const statusQuery = useQuery({
    queryKey: ["automations", "default-scheduler", hostId],
    enabled: open,
    staleTime: 15_000,
    queryFn: async () => {
      const { daemonConfig, entries } = await fetchDaemonSnapshot();
      return { status: inspectDefaultSchedulerStatus(daemonConfig, entries) };
    },
  });

  const refreshStatus = () =>
    queryClient.invalidateQueries({ queryKey: ["automations", "default-scheduler", hostId] });

  const runConfigAction = async (mode: "enable" | "restore") => {
    if (busy || !statusQuery.data || (mode === "enable" && !exposeToAgents)) return;
    setApplyingAction(mode);
    try {
      if (mode === "enable" && !savedExposeToAgents && onEnsureExposeToAgents) {
        await onEnsureExposeToAgents();
      }
      const { daemonConfig, entries } = await fetchDaemonSnapshot();
      const patch =
        mode === "enable"
          ? buildEnableDefaultSchedulerPatch(daemonConfig, entries)
          : buildRestoreNativeSchedulesPatch(daemonConfig, entries);
      if (mode === "enable" || (patch.providers && Object.keys(patch.providers).length > 0)) {
        await paseo.config.patch(patch);
      }
      await refreshStatus();
      toast.show(
        mode === "enable" ? t("settings.defaultScheduler.appliedToast") : t("settings.defaultScheduler.restoredToast"),
        { variant: "success" },
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setApplyingAction(null);
    }
  };

  const handleCopySnippet = async () => {
    if (!statusQuery.data) return;
    try {
      await copyText(statusQuery.data.status.configSnippet);
      toast.show(t("settings.defaultScheduler.copiedToast"), { variant: "success" });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const status = statusQuery.data?.status;
  const isActive = Boolean(exposeToAgents && status?.state === "active");
  const canToggle = Boolean(!busy && status && exposeToAgents && (status.state === "active" || status.canApplyTakeover));

  const pill = busy
    ? {
        color: theme.colors.foregroundMuted,
        label: applyingAction === "enable" ? t("settings.defaultScheduler.applying") : t("settings.defaultScheduler.restoring"),
      }
    : statusQuery.isError && !statusQuery.isFetching
      ? { color: theme.colors.statusDanger, label: t("settings.defaultScheduler.loadErrorBadge") }
      : !status
        ? { color: theme.colors.foregroundMuted, label: t("settings.defaultScheduler.loading") }
        : !exposeToAgents
          ? { color: theme.colors.statusWarning, label: t("settings.defaultScheduler.exposeOffBadge") }
          : status.state === "active"
            ? { color: theme.colors.statusSuccess, label: t("settings.defaultScheduler.stateActive") }
            : status.state === "partial"
              ? {
                  color: theme.colors.statusWarning,
                  label: t("settings.defaultScheduler.statePartial", {
                    covered: status.takenOverActiveProvidersCount,
                    total: status.activeProvidersCount,
                  }),
                }
              : status.state === "mcp_disabled"
                ? {
                    color: theme.colors.statusWarning,
                    label: status.mcpEnabled
                      ? t("settings.defaultScheduler.stateMcpDisabled")
                      : t("settings.defaultScheduler.stateMcpServerDisabled"),
                  }
                : { color: theme.colors.foregroundMuted, label: t("settings.defaultScheduler.stateInactive") };

  const showExposeOffDisabledWarning = Boolean(!exposeToAgents && status?.hasAnyDisabledNativeTools);
  const inlineWarning = statusQuery.isError
    ? t("settings.defaultScheduler.loadError", { error: errorMessage(statusQuery.error) })
    : showExposeOffDisabledWarning
      ? t("settings.defaultScheduler.exposeOffDisabledWarning")
      : status?.state === "mcp_disabled" && !status.mcpEnabled
        ? t("settings.defaultScheduler.mcpServerHint")
        : status?.hasDisabledPaseoToolsProvider
          ? t("settings.defaultScheduler.disabledPaseoToolsWarning")
          : null;

  return (
    <View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 11,
          gap: 10,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
            {t("settings.defaultScheduler.title")}
          </Text>
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 99, backgroundColor: theme.colors.surface2 }}>
            <Text style={{ color: pill.color, fontSize: 11, fontWeight: "500" }}>{pill.label}</Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
          {status ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.defaultScheduler.detailsToggle")}
              accessibilityState={{ expanded: showDetails }}
              hitSlop={6}
              onPress={() => setShowDetails((prev) => !prev)}
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: showDetails ? theme.colors.surface2 : "transparent",
              }}
            >
              <Icon name={showDetails ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}

          <ToggleSwitch
            value={isActive}
            disabled={!canToggle}
            onToggle={() => {
              if (!status || !canToggle) return;
              void runConfigAction(status.state === "active" ? "restore" : "enable");
            }}
            theme={theme}
            accessibilityLabel={t("settings.defaultScheduler.title")}
          />
        </View>
      </View>

      {inlineWarning ? (
        <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 6 }}>
          <Text
            style={{
              color: statusQuery.isError ? theme.colors.statusDanger : theme.colors.statusWarning,
              fontSize: 11,
              lineHeight: 16,
            }}
          >
            {inlineWarning}
          </Text>
          {statusQuery.isError ? (
            <ActionButton
              label={t("common.retry")}
              icon="RefreshCw"
              disabled={statusQuery.isFetching}
              onPress={() => void refreshStatus()}
              theme={theme}
              style={{ alignSelf: "flex-start" }}
            />
          ) : showExposeOffDisabledWarning ? (
            <ActionButton
              label={t("settings.defaultScheduler.restoreButton")}
              disabled={busy}
              onPress={() => void runConfigAction("restore")}
              theme={theme}
              style={{ alignSelf: "flex-start" }}
            />
          ) : null}
        </View>
      ) : null}

      {status && showDetails ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: 8,
          }}
        >
          {status.providers.length > 0 ? (
            <View style={{ gap: 5 }}>
              {status.providers.map((provider) => {
                const detailText = !provider.paseoToolsEnabled
                  ? t("settings.defaultScheduler.providerToolsDisabled")
                  : provider.isTakenOver
                    ? t("settings.defaultScheduler.providerTakenOver")
                    : provider.disabledNativeCount > 0
                      ? t("settings.defaultScheduler.providerPartial", {
                          disabled: provider.disabledNativeCount,
                          total: provider.totalNativeCount,
                        })
                      : t("settings.defaultScheduler.providerNativeActive");
                const detailColor = !provider.paseoToolsEnabled
                  ? theme.colors.statusWarning
                  : provider.isTakenOver
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted;
                return (
                  <View
                    key={provider.providerId}
                    style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>{provider.label}</Text>
                    <Text style={{ color: detailColor, fontSize: 11, flexShrink: 1 }}>{detailText}</Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {status.state === "partial" && status.canApplyTakeover ? (
              <ActionButton
                label={t("settings.defaultScheduler.applyRemaining")}
                variant="primary"
                disabled={busy || !exposeToAgents}
                onPress={() => void runConfigAction("enable")}
                theme={theme}
              />
            ) : null}
            {status.hasAnyDisabledNativeTools && !isActive ? (
              <ActionButton
                label={t("settings.defaultScheduler.restoreButton")}
                disabled={busy}
                onPress={() => void runConfigAction("restore")}
                theme={theme}
              />
            ) : null}
            <ActionButton
              label={t("settings.defaultScheduler.refresh")}
              icon="RefreshCw"
              onPress={() => void refreshStatus()}
              theme={theme}
            />
            <ActionButton
              label={t("settings.defaultScheduler.copySnippet")}
              icon="Copy"
              onPress={() => void handleCopySnippet()}
              theme={theme}
            />
            <ActionButton
              label={showSnippet ? t("settings.defaultScheduler.hideSnippet") : t("settings.defaultScheduler.viewSnippet")}
              onPress={() => setShowSnippet((prev) => !prev)}
              theme={theme}
            />
          </View>

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
            {t("settings.defaultScheduler.scopeNote")}
          </Text>

          {showSnippet ? (
            <View
              style={{
                backgroundColor: theme.colors.surface1,
                borderRadius: 7,
                padding: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text
                selectable
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
                  lineHeight: 16,
                }}
              >
                {status.configSnippet}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
