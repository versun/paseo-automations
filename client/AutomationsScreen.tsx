import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PanResponder, Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { automationsWatchSub, getSnapshotRpc } from "../shared/rpc";
import { DEFAULT_PLUGIN_SETTINGS, PASEO_NOTIFIER_CHANNEL_ID, type AutomationJob } from "../shared/schema";
import { AutomationDetailPane, JobCreationPane, type FocusRunRequest } from "./components/JobDetailPane";
import type { EditorFormState, SchedulePreset } from "./components/JobDraftEditor";
import { ActionButton, errorMessage, UnreadBadge, useLiveNow } from "./components/primitives";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { useAppTranslation } from "./messages";
import { AllJobsView } from "./views/AllJobsView";
import { HistoryView, type HistoryFilter, type HistoryFilterRequest } from "./views/HistoryView";
import { TodayView } from "./views/TodayView";
import { UpcomingView } from "./views/UpcomingView";

type ActiveTab = "today" | "upcoming" | "all" | "history";
type NavLabelKey = "nav.today" | "nav.upcoming" | "nav.all" | "nav.history";

const NAV_ITEMS: ReadonlyArray<{ key: ActiveTab; labelKey: NavLabelKey; icon: string }> = [
  { key: "today", labelKey: "nav.today", icon: "Sun" },
  { key: "upcoming", labelKey: "nav.upcoming", icon: "Calendar" },
  { key: "all", labelKey: "nav.all", icon: "Layers" },
  { key: "history", labelKey: "nav.history", icon: "BookOpen" },
];

const SIDEBAR_WIDTH = 210;
const DETAIL_MIN_WIDTH = 320;
const DETAIL_MAX_RATIO = 0.75;
const clampDetailWidth = (width: number, containerWidth: number) => {
  if (containerWidth <= 0) return DETAIL_MIN_WIDTH;
  const minWidth = Math.min(DETAIL_MIN_WIDTH, containerWidth);
  const maxWidth = Math.min(containerWidth, Math.max(minWidth, Math.floor(containerWidth * DETAIL_MAX_RATIO)));
  return Math.min(maxWidth, Math.max(minWidth, Math.round(width)));
};

function DetailResizeHandle({
  accentColor,
  onResizeStart,
  onResizeMove,
  onResizeEnd,
}: {
  accentColor: string;
  onResizeStart: () => void;
  onResizeMove: (dx: number) => void;
  onResizeEnd: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const callbacksRef = useRef({ onResizeStart, onResizeMove, onResizeEnd });
  callbacksRef.current = { onResizeStart, onResizeMove, onResizeEnd };

  useEffect(() => () => callbacksRef.current.onResizeEnd(), []);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          setDragging(true);
          callbacksRef.current.onResizeStart();
        },
        onPanResponderMove: (_evt, gesture) => {
          callbacksRef.current.onResizeMove(gesture.dx);
        },
        onPanResponderRelease: () => {
          setDragging(false);
          callbacksRef.current.onResizeEnd();
        },
        onPanResponderTerminate: () => {
          setDragging(false);
          callbacksRef.current.onResizeEnd();
        },
      }),
    [],
  );

  return (
    <View
      accessible={false}
      {...panResponder.panHandlers}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[
        {
          width: 9,
          marginLeft: -4,
          marginRight: -5,
          zIndex: 1,
          alignItems: "center",
        },
        Platform.OS === "web" ? ({ cursor: "col-resize" } as unknown as ViewStyle) : undefined,
      ]}
    >
      <View
        pointerEvents="none"
        style={{
          width: 3,
          flex: 1,
          backgroundColor: hovered || dragging ? accentColor : "transparent",
        }}
      />
    </View>
  );
}

const isValidTab = (v?: string): v is ActiveTab =>
  v === "today" || v === "upcoming" || v === "all" || v === "history";
const isValidHistoryFilter = (v?: string): v is HistoryFilter =>
  v === "meaningful" || v === "failed" || v === "all";

export function AutomationsScreen({ theme, host, layout, params, navigation }: PluginScreenProps) {
  const { t } = useAppTranslation();
  const queryClient = useQueryClient();
  const getSnapshot = useRpc(getSnapshotRpc);

  const [activeTab, setActiveTab] = useState<ActiveTab>(isValidTab(params.view) ? params.view : "today");
  const [historyFilterRequest, setHistoryFilterRequest] = useState<HistoryFilterRequest | undefined>(() =>
    params.view === "history" && isValidHistoryFilter(params.filter) ? { filter: params.filter, seq: 1 } : undefined,
  );
  const [selectedJobId, setSelectedJobId] = useState<string | null>(() =>
    params.jobId?.trim() ? params.jobId.trim() : null,
  );
  const [focusRunRequest, setFocusRunRequest] = useState<FocusRunRequest | undefined>(() =>
    params.jobId?.trim() && params.runId?.trim() ? { runId: params.runId.trim(), seq: 1 } : undefined,
  );
  // Detail pane width: null means half of the container, measured on first layout.
  const [detailWidth, setDetailWidth] = useState<number | null>(null);
  const [isResizingDetail, setIsResizingDetail] = useState(false);
  const detailWidthRef = useRef<number | null>(null);
  const dragStartWidthRef = useRef(0);
  const containerWidthRef = useRef(0);
  const updateDetailWidth = (next: number) => {
    detailWidthRef.current = next;
    setDetailWidth(next);
  };
  const [creating, setCreating] = useState<{ preset?: SchedulePreset } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  // Flush hook published by the detail pane: switching away auto-saves a valid
  // dirty draft before the selection changes. Drafts that cannot be saved are
  // parked here (keyed by `${hostId}:job:${id}`) and restored on reopen.
  const paneFlushRef = useRef<(() => void) | null>(null);
  const flushPaneDraft = () => paneFlushRef.current?.();
  const abandonedDraftsRef = useRef(new Map<string, EditorFormState>());

  const handledViewKeyRef = useRef<string | null>(
    isValidTab(params.view) ? `${params.view}:${params.filter ?? ""}:${params.nonce ?? ""}` : null,
  );
  const handledActionKeyRef = useRef<string | null>(null);
  const handledTargetKeyRef = useRef<string | null>(
    params.jobId?.trim()
      ? `${params.jobId.trim()}:${params.runId?.trim() ?? ""}:${params.nonce ?? ""}`
      : null,
  );
  const pendingDeepLinkJobIdRef = useRef<string | null>(
    params.jobId?.trim() ? params.jobId.trim() : null,
  );
  const filterSeqRef = useRef(1);
  const focusRunSeqRef = useRef(1);
  const seenInitialWatchRef = useRef(false);

  // Flush any dirty draft before switching hosts or unmounting the screen.
  // Layout cleanup runs before child passive unmount cleanups clear paneFlushRef.
  useLayoutEffect(
    () => () => {
      flushPaneDraft();
    },
    [host.id],
  );

  const prevHostIdRef = useRef(host.id);
  useEffect(() => {
    if (prevHostIdRef.current === host.id) return;
    prevHostIdRef.current = host.id;
    seenInitialWatchRef.current = false;
    pendingDeepLinkJobIdRef.current = null;
    setSelectedJobId(null);
    setFocusRunRequest(undefined);
    setCreating(null);
    setSettingsOpen(false);
  }, [host.id]);

  const handleSelectJob = (jobId: string | null) => {
    // Re-selecting the already-open job must not flush (no navigation).
    if (jobId !== selectedJobId || creating) flushPaneDraft();
    pendingDeepLinkJobIdRef.current = null;
    setCreating(null);
    setFocusRunRequest(undefined);
    setSelectedJobId(jobId);
  };
  const selectTab = (tab: ActiveTab) => {
    setHistoryFilterRequest(undefined);
    setActiveTab(tab);
  };
  const openHistoryWithFilter = (filter: HistoryFilter) => {
    filterSeqRef.current += 1;
    setHistoryFilterRequest({ filter, seq: filterSeqRef.current });
    setActiveTab("history");
  };
  const startCreating = (preset?: SchedulePreset) => {
    flushPaneDraft();
    pendingDeepLinkJobIdRef.current = null;
    setSettingsOpen(false);
    setSelectedJobId(null);
    setFocusRunRequest(undefined);
    setCreating({ preset });
  };
  const openSettings = (tab: SettingsTab = "general") => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  };

  useEffect(() => {
    if (isValidTab(params.view)) {
      const viewKey = `${params.view}:${params.filter ?? ""}:${params.nonce ?? ""}`;
      if (handledViewKeyRef.current !== viewKey) {
        handledViewKeyRef.current = viewKey;
        flushPaneDraft();
        pendingDeepLinkJobIdRef.current = null;
        if (params.view === "history" && isValidHistoryFilter(params.filter)) openHistoryWithFilter(params.filter);
        else selectTab(params.view);
        setCreating(null);
        setSelectedJobId(null);
        setFocusRunRequest(undefined);
      }
    }
    if (params.action === "new" || params.action === "new-trigger") {
      const actionKey = `${params.action}:${params.nonce ?? ""}`;
      if (handledActionKeyRef.current !== actionKey) {
        handledActionKeyRef.current = actionKey;
        if (params.action === "new-trigger") {
          setActiveTab("all");
          startCreating("trigger");
        } else {
          startCreating();
        }
      }
    }
    const targetJobId = params.jobId?.trim();
    if (targetJobId) {
      const targetRunId = params.runId?.trim();
      const targetKey = `${targetJobId}:${targetRunId ?? ""}:${params.nonce ?? ""}`;
      if (handledTargetKeyRef.current !== targetKey) {
        handledTargetKeyRef.current = targetKey;
        pendingDeepLinkJobIdRef.current = targetJobId;
        if (targetJobId !== selectedJobId || creating) flushPaneDraft();
        setSettingsOpen(false);
        setCreating(null);
        setSelectedJobId(targetJobId);
        if (targetRunId) {
          focusRunSeqRef.current += 1;
          setFocusRunRequest({ runId: targetRunId, seq: focusRunSeqRef.current });
        } else {
          setFocusRunRequest(undefined);
        }
      }
    } else {
      handledTargetKeyRef.current = null;
    }
  }, [params.view, params.filter, params.action, params.jobId, params.runId, params.nonce]);

  const snapshotQuery = useQuery({
    queryKey: ["automations", "snapshot", host.id],
    queryFn: () => getSnapshot({}),
  });
  const snapshot = snapshotQuery.data;

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["automations", "snapshot", host.id] });
    void queryClient.invalidateQueries({ queryKey: ["automations", "runs", host.id] });
  };

  useSubscription(automationsWatchSub, {}, (event) => {
    if (event.reason === "initial" && !seenInitialWatchRef.current) {
      seenInitialWatchRef.current = true;
      if (
        !snapshot ||
        (snapshot.unreadFailureCount === event.unreadFailureCount &&
          snapshot.runningCount === event.runningCount)
      ) {
        return;
      }
    }
    refreshAll();
  });

  const liveNow = useLiveNow(snapshot?.now, snapshotQuery.dataUpdatedAt);
  const liveNowIso = liveNow.toISOString();
  const jobs = snapshot?.jobs ?? [];
  const triggerConnections = snapshot?.triggerConnections ?? [];
  // null until the snapshot loads, so history rows are not mislabelled as deleted.
  const liveJobIds = useMemo(() => (snapshot ? new Set(snapshot.jobs.map((j) => j.id)) : null), [snapshot]);
  const settings = snapshot?.settings ?? DEFAULT_PLUGIN_SETTINGS;
  const paseoChannel = snapshot?.channels?.find((ch) => ch.id === PASEO_NOTIFIER_CHANNEL_ID);
  const paseoPushAvailable = paseoChannel ? (paseoChannel.available ?? true) : true;
  const recentRunsByJob = snapshot?.recentRunsByJob ?? {};
  const unreadFailureCount = snapshot?.unreadFailureCount ?? 0;
  const timeZone = settings.defaultTimeZone;

  const selectedJob = useMemo(
    () => (selectedJobId ? jobs.find((j) => j.id === selectedJobId) ?? null : null),
    [jobs, selectedJobId],
  );

  useEffect(() => {
    if (!snapshot || snapshotQuery.isFetching) return;
    if (selectedJobId && !selectedJob) {
      if (pendingDeepLinkJobIdRef.current === selectedJobId) {
        pendingDeepLinkJobIdRef.current = null;
        openHistoryWithFilter("all");
      }
      setSelectedJobId(null);
      setFocusRunRequest(undefined);
    } else if (selectedJob && pendingDeepLinkJobIdRef.current === selectedJob.id) {
      pendingDeepLinkJobIdRef.current = null;
    }
  }, [selectedJobId, selectedJob, snapshot, snapshotQuery.isFetching]);

  const patchSnapshotJob = (job: AutomationJob) => {
    type SnapshotData = Awaited<ReturnType<typeof getSnapshot>>;
    const snapshotKey = ["automations", "snapshot", host.id];
    queryClient.setQueryData<SnapshotData>(
      snapshotKey,
      (prev) => {
        if (!prev) return prev;
        const exists = prev.jobs.some((entry) => entry.id === job.id);
        return {
          ...prev,
          jobs: exists ? prev.jobs.map((entry) => (entry.id === job.id ? job : entry)) : [...prev.jobs, job],
        };
      },
      { updatedAt: queryClient.getQueryState(snapshotKey)?.dataUpdatedAt },
    );
  };

  if (snapshotQuery.isLoading && !snapshot) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <Loading />
      </View>
    );
  }

  if (snapshotQuery.error && !snapshot) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: theme.colors.surface0,
          padding: 24,
          justifyContent: "center",
          alignItems: "center",
          gap: 10,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>
          {t("screen.loadError", { error: errorMessage(snapshotQuery.error) })}
        </Text>
        <ActionButton label={t("common.retry")} onPress={refreshAll} theme={theme} size="md" />
      </View>
    );
  }

  const sharedViewProps = {
    jobs,
    recentRunsByJob,
    timeZone,
    selectedJobId,
    theme,
    compact: layout.compact,
    onSelectJob: handleSelectJob,
  };

  const mainContent =
    activeTab === "today" ? (
      <TodayView
        {...sharedViewProps}
        unreadFailureCount={unreadFailureCount}
        nowIso={liveNowIso}
        onNewJob={() => startCreating()}
        onOpenFailedHistory={() => openHistoryWithFilter("failed")}
      />
    ) : activeTab === "upcoming" ? (
      <UpcomingView {...sharedViewProps} nowIso={liveNowIso} />
    ) : activeTab === "all" ? (
      <AllJobsView {...sharedViewProps} onNewJob={() => startCreating()} />
    ) : (
      <HistoryView
        timeZone={timeZone}
        nowIso={liveNowIso}
        theme={theme}
        compact={layout.compact}
        navigation={navigation}
        hostId={host.id}
        filterRequest={historyFilterRequest}
        liveJobIds={liveJobIds}
        onSelectJob={handleSelectJob}
        onReadChanged={refreshAll}
      />
    );

  const closeDetail = (opts?: { flush?: boolean }) => {
    if (opts?.flush !== false) flushPaneDraft();
    pendingDeepLinkJobIdRef.current = null;
    setSelectedJobId(null);
    setFocusRunRequest(undefined);
  };
  const handleSavedJob = (job: AutomationJob) => {
    patchSnapshotJob(job);
    refreshAll();
  };

  const detailPane = creating ? (
    <JobCreationPane
      key={`${host.id}:create:${creating.preset ?? "job"}`}
      preset={creating.preset}
      hostId={host.id}
      settings={settings}
      paseoPushAvailable={paseoPushAvailable}
      triggerConnections={triggerConnections}
      theme={theme}
      layout={layout}
      onCancel={() => setCreating(null)}
      onCreatedJob={(job) => {
        patchSnapshotJob(job);
        pendingDeepLinkJobIdRef.current = null;
        setCreating(null);
        setFocusRunRequest(undefined);
        setSelectedJobId(job.id);
        refreshAll();
      }}
      onOpenSettings={() => openSettings("connections")}
    />
  ) : selectedJob ? (
    <AutomationDetailPane
      key={`${host.id}:job:${selectedJob.id}`}
      job={selectedJob}
      recentRuns={recentRunsByJob[selectedJob.id] ?? []}
      focusRunRequest={focusRunRequest}
      timeZone={timeZone}
      nowIso={liveNowIso}
      settings={settings}
      paseoPushAvailable={paseoPushAvailable}
      triggerConnections={triggerConnections}
      theme={theme}
      layout={layout}
      navigation={navigation}
      hostId={host.id}
      flushFnRef={paneFlushRef}
      abandonedDraftsRef={abandonedDraftsRef}
      onClose={closeDetail}
      onMutated={refreshAll}
      onSavedJob={handleSavedJob}
      onOpenSettings={() => openSettings("connections")}
    />
  ) : null;

  const modals = (
    <>
      <SettingsModal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        initialTab={settingsInitialTab}
        hostId={host.id}
        settings={settings}
        channels={snapshot?.channels ?? []}
        triggerConnections={triggerConnections}
        daemonConnected={snapshot?.daemonConnected ?? false}
        daemonError={snapshot?.daemonError ?? null}
        theme={theme}
        onSaved={refreshAll}
      />
    </>
  );

  if (layout.compact) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        {detailPane ?? (
          <>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
                gap: 8,
              }}
            >
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flex: 1, minWidth: 0 }}
                contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
              >
                {NAV_ITEMS.map((item) => {
                  const active = activeTab === item.key;
                  const showBadge = item.key === "history" && unreadFailureCount > 0;
                  return (
                    <Pressable
                      key={item.key}
                      accessibilityRole="button"
                      onPress={() => selectTab(item.key)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 7,
                        backgroundColor: active ? theme.colors.surface2 : "transparent",
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 13,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {t(item.labelKey)}
                      </Text>
                      {showBadge ? (
                        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.statusDanger }} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </ScrollView>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("nav.settings")}
                  onPress={() => openSettings("general")}
                  style={{ padding: 6 }}
                >
                  <Icon name="Settings" size={16} color={theme.colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("nav.newJob")}
                  onPress={() => startCreating()}
                  style={{ padding: 6, borderRadius: 7, backgroundColor: theme.colors.accent }}
                >
                  <Icon name="Plus" size={16} color={theme.colors.accentForeground} />
                </Pressable>
              </View>
            </View>
            <View style={{ flex: 1 }}>{mainContent}</View>
          </>
        )}
        {modals}
      </View>
    );
  }

  return (
    <View
      style={[
        { flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 },
        Platform.OS === "web" && isResizingDetail ? ({ userSelect: "none" } as unknown as ViewStyle) : undefined,
      ]}
      onLayout={(e) => {
        const containerWidth = Math.max(0, e.nativeEvent.layout.width - SIDEBAR_WIDTH);
        containerWidthRef.current = containerWidth;
        if (containerWidth <= 0) return;
        const current = detailWidthRef.current;
        updateDetailWidth(clampDetailWidth(current ?? containerWidth / 2, containerWidth));
      }}
    >
      <View
        style={{
          width: SIDEBAR_WIDTH,
          backgroundColor: theme.colors.surface1,
          borderRightWidth: 1,
          borderRightColor: theme.colors.border,
          paddingHorizontal: 12,
          paddingVertical: 18,
          justifyContent: "space-between",
        }}
      >
        <View style={{ gap: 4 }}>
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.key;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                onPress={() => selectTab(item.key)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 10,
                  paddingVertical: 9,
                  borderRadius: 8,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Icon name={item.icon} size={15} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 13,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {t(item.labelKey)}
                  </Text>
                </View>
                {item.key === "history" ? <UnreadBadge count={unreadFailureCount} theme={theme} /> : null}
              </Pressable>
            );
          })}

          <Pressable
            accessibilityRole="button"
            onPress={() => startCreating()}
            style={{
              marginTop: 14,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Icon name="Plus" size={14} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
              {t("nav.newJob")}
            </Text>
          </Pressable>
        </View>

        <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 12, gap: 2 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => openSettings("general")}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 7 }}
          >
            <Icon name="Settings" size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("nav.settings")}</Text>
          </Pressable>
        </View>
      </View>

      <View style={{ flex: 1, minWidth: 0 }}>{mainContent}</View>
      {detailPane ? (
        <>
          <DetailResizeHandle
            accentColor={theme.colors.accent}
            onResizeStart={() => {
              setIsResizingDetail(true);
              const containerWidth = containerWidthRef.current;
              dragStartWidthRef.current =
                detailWidthRef.current ??
                (containerWidth > 0 ? clampDetailWidth(containerWidth / 2, containerWidth) : DETAIL_MIN_WIDTH);
            }}
            onResizeMove={(dx) => {
              const containerWidth = containerWidthRef.current;
              if (containerWidth <= 0) return;
              // Dragging left (negative dx) widens the right-hand pane.
              updateDetailWidth(clampDetailWidth(dragStartWidthRef.current - dx, containerWidth));
            }}
            onResizeEnd={() => setIsResizingDetail(false)}
          />
          <View style={{ width: detailWidth ?? undefined, flex: detailWidth === null ? 1 : undefined }}>{detailPane}</View>
        </>
      ) : null}
      {modals}
    </View>
  );
}
