import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { listRunsRpc, markRunsReadRpc } from "../../shared/rpc";
import { formatDurationMs, formatTimeHM, getLocalDateKey, shiftDateKey } from "../../shared/schedule-time";
import type { AutomationRun, RunFilter } from "../../shared/schema";
import { getProviderDisplayName } from "../../shared/trigger";
import {
  ActionButton,
  errorMessage,
  getArchiveStatusLabel,
  getErrorKindLabel,
  getTriggerLabel,
  OpenAgentSessionButton,
  RunArchiveNotice,
  RunErrorBox,
  RunRawLogBox,
  SectionTitle,
  useAutoMarkRunsRead,
  useRunLogViewer,
} from "../components/primitives";
import { RunStatusDot } from "../components/status-dots";
import { useAppTranslation } from "../messages";

export type HistoryFilter = RunFilter;
export interface HistoryFilterRequest {
  filter: HistoryFilter;
  seq: number;
}

const FILTER_OPTIONS = [
  { key: "all", labelKey: "history.filter.all" },
  { key: "success", labelKey: "history.filter.success" },
  { key: "failed", labelKey: "history.filter.failed" },
] as const;

const NO_RUNS: AutomationRun[] = [];

export function HistoryView({
  timeZone,
  nowIso,
  theme,
  compact,
  navigation,
  hostId,
  filterRequest,
  liveJobIds,
  onSelectJob,
  onReadChanged,
}: {
  timeZone: string;
  nowIso: string;
  theme: PluginScreenProps["theme"];
  compact: boolean;
  navigation: PluginScreenProps["navigation"];
  hostId: string;
  filterRequest?: HistoryFilterRequest;
  liveJobIds: ReadonlySet<string> | null;
  onSelectJob: (jobId: string) => void;
  onReadChanged: () => void;
}) {
  const { t } = useAppTranslation();
  const toast = useToast();
  const listRuns = useRpc(listRunsRpc);
  const markRunsRead = useRpc(markRunsReadRpc);

  const [filter, setFilter] = useState<HistoryFilter>(filterRequest?.filter ?? "all");
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [markingAllRead, setMarkingAllRead] = useState(false);

  useEffect(() => {
    if (filterRequest) setFilter(filterRequest.filter);
  }, [filterRequest]);
  useEffect(() => {
    setExpandedRunId(null);
  }, [hostId]);

  const query = useQuery({
    queryKey: ["automations", "runs", hostId, filter],
    queryFn: () => listRuns({ filter, limit: 150 }),
  });

  const runs = query.data?.runs ?? NO_RUNS;
  const unreadFailureCount = query.data?.unreadFailureCount ?? 0;
  const isSourceDeleted = (run: AutomationRun) => liveJobIds !== null && !liveJobIds.has(run.jobId);
  const openSourceDetail = (run: AutomationRun) => onSelectJob(run.jobId);

  const { getLog, isLoadingLog, toggleLog } = useRunLogViewer(runs, hostId, t("history.emptyLog"));
  const expandedRun = expandedRunId ? runs.find((r) => r.id === expandedRunId) ?? null : null;
  useAutoMarkRunsRead(expandedRun ? [expandedRun] : [], onReadChanged);

  const groupedByDate = useMemo(() => {
    const todayKey = getLocalDateKey(new Date(nowIso), timeZone);
    const yesterdayKey = shiftDateKey(todayKey, -1);
    const map = new Map<string, AutomationRun[]>();
    for (const run of runs) {
      const key = getLocalDateKey(new Date(run.startedAt), timeZone);
      const list = map.get(key) ?? [];
      list.push(run);
      map.set(key, list);
    }
    return [...map.entries()].map(([dateKey, items]) => ({
      dateKey,
      label: dateKey === todayKey ? t("common.today") : dateKey === yesterdayKey ? t("common.yesterday") : dateKey,
      items,
    }));
  }, [runs, timeZone, nowIso, t]);

  const handleMarkAllRead = async () => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await markRunsRead({});
      toast.show(t("history.markedAllRead"), { variant: "success" });
      onReadChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setMarkingAllRead(false);
    }
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 16 : 24, gap: 18 }}>
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: compact ? 20 : 24, fontWeight: "600" }}>
            {t("history.title")}
          </Text>
          {unreadFailureCount > 0 ? (
            <ActionButton
              label={t("history.markAllRead", { count: unreadFailureCount })}
              disabled={markingAllRead}
              onPress={() => void handleMarkAllRead()}
              theme={theme}
            />
          ) : null}
        </View>

        <View
          style={{
            flexDirection: "row",
            backgroundColor: theme.colors.surface1,
            borderRadius: 8,
            padding: 3,
            alignSelf: "flex-start",
          }}
        >
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.key;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                onPress={() => setFilter(opt.key)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {t(opt.labelKey)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {query.isLoading && runs.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("history.loading")}</Text>
      ) : query.error && runs.length === 0 ? (
        <View style={{ paddingVertical: 24, gap: 10, alignItems: "flex-start" }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
            {t("history.loadError", { error: errorMessage(query.error) })}
          </Text>
          <ActionButton label={t("common.retry")} onPress={() => void query.refetch()} theme={theme} />
        </View>
      ) : groupedByDate.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 24 }}>
          {filter === "failed"
            ? t("history.emptyFailed")
            : filter === "success"
              ? t("history.emptySuccess")
              : t("history.emptyAll")}
        </Text>
      ) : (
        groupedByDate.map((group) => (
          <View key={group.dateKey} style={{ gap: 6 }}>
            <SectionTitle theme={theme} style={{ marginBottom: 2 }}>{group.label}</SectionTitle>
            {group.items.map((run) => {
              const expanded = expandedRunId === run.id;
              const isUnreadFailure = run.status === "failed" && run.readAt === null;
              const loadingLog = isLoadingLog(run.id);
              const runLog = getLog(run.id);
              return (
                <View
                  key={run.id}
                  style={{
                    borderRadius: 9,
                    backgroundColor: expanded ? theme.colors.surface1 : "transparent",
                    paddingHorizontal: 10,
                    paddingVertical: 9,
                    gap: 8,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setExpandedRunId(expanded ? null : run.id)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 10 }}
                  >
                    <View style={{ width: 12, alignItems: "center" }}>
                      <RunStatusDot status={run.status} theme={theme} size={8} />
                    </View>
                    <View style={{ flex: 1, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 14,
                            fontWeight: isUnreadFailure ? "600" : "400",
                            flexShrink: 1,
                          }}
                        >
                          {run.jobName}
                        </Text>
                        <Icon
                          name={run.mode === "script" ? "Terminal" : "Sparkles"}
                          size={12}
                          color={theme.colors.foregroundMuted}
                        />
                        {isSourceDeleted(run) ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("history.jobDeletedBadge")}
                          </Text>
                        ) : null}
                        {isUnreadFailure ? (
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                            {t("history.unread")}
                          </Text>
                        ) : null}
                        {run.archiveStatus === "blocked" || run.archiveStatus === "failed" ? (
                          <Text
                            style={{
                              color:
                                run.archiveStatus === "failed"
                                  ? theme.colors.statusDanger
                                  : theme.colors.statusWarning,
                              fontSize: 11,
                            }}
                          >
                            {run.archiveStatus === "blocked"
                              ? t("history.archiveBlockedBadge")
                              : t("history.archiveFailedBadge")}
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        numberOfLines={expanded ? 3 : 1}
                        style={{
                          color: run.status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                          fontSize: 12,
                        }}
                      >
                        {run.summary}
                      </Text>
                    </View>
                    <View style={{ alignItems: "flex-end", gap: 2 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {formatTimeHM(new Date(run.startedAt), timeZone)}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {formatDurationMs(run.durationMs)}
                      </Text>
                    </View>
                  </Pressable>

                  {expanded ? (
                    <View
                      style={{
                        paddingLeft: 22,
                        gap: 10,
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.border,
                        paddingTop: 10,
                      }}
                    >
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {t("history.trigger", { trigger: getTriggerLabel(t, run.trigger) })}
                        </Text>
                        {run.triggerEvent ? (
                          <Text style={{ color: theme.colors.accent, fontSize: 11 }}>
                            {t("triggers.detail.eventBadge", {
                              provider: getProviderDisplayName(run.triggerEvent.provider),
                              repo: run.triggerEvent.repository,
                              event: run.triggerEvent.eventType,
                            })}
                          </Text>
                        ) : null}
                        {run.status === "failed" && run.errorKind ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("history.errorKind", { kind: getErrorKindLabel(t, run.errorKind) })}
                          </Text>
                        ) : null}
                        {run.exitCode != null ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("history.exitCode", { code: run.exitCode })}
                          </Text>
                        ) : null}
                        {run.skipReason ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("history.skipReason", { reason: run.skipReason })}
                          </Text>
                        ) : null}
                        {run.archiveStatus === "archived" || run.archiveStatus === "kept" ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {t("history.archiveStatus", { status: getArchiveStatusLabel(t, run.archiveStatus) })}
                          </Text>
                        ) : null}
                      </View>

                      <RunArchiveNotice
                        archiveStatus={run.archiveStatus}
                        archiveNote={run.archiveNote}
                        t={t}
                        theme={theme}
                        borderRadius={7}
                      />

                      {run.error ? <RunErrorBox error={run.error} theme={theme} borderRadius={7} /> : null}
                      {run.resultText ? <Markdown>{run.resultText}</Markdown> : null}

                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14, alignItems: "center" }}>
                        {isSourceDeleted(run) ? null : (
                          <Pressable accessibilityRole="button" onPress={() => openSourceDetail(run)}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                              {t("history.viewJob")}
                            </Text>
                          </Pressable>
                        )}
                        <Pressable
                          accessibilityRole="button"
                          disabled={loadingLog}
                          onPress={() => void toggleLog(run)}
                          style={{ opacity: loadingLog ? 0.5 : 1 }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                            {loadingLog
                              ? t("detail.loadingLog")
                              : runLog !== undefined
                                ? t("history.hideLog")
                                : t("history.viewLog")}
                          </Text>
                        </Pressable>
                        <OpenAgentSessionButton
                          navigation={navigation}
                          hostId={hostId}
                          agentId={run.agentId}
                          label={t("history.openSession")}
                          theme={theme}
                        />
                      </View>

                      {runLog !== undefined ? <RunRawLogBox content={runLog} theme={theme} borderRadius={7} /> : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ))
      )}
    </ScrollView>
  );
}
