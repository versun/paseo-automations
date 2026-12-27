import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { describeEffectiveAgentModel } from "../../shared/provider-models";
import {
  cancelRunRpc,
  deleteJobRpc,
  pollJobNowRpc,
  resetJobSessionRpc,
  runJobNowRpc,
  toggleJobRpc,
} from "../../shared/rpc";
import {
  formatDateTimeShort,
  formatDurationMs,
  formatRelativeTime,
  formatScheduleHuman,
  getNextRunAt,
} from "../../shared/schedule-time";
import {
  isEventJob,
  isNotifyEnabled,
  isPaseoNotificationsEnabled,
  resolveAgentSessionMode,
  type AutomationJob,
  type AutomationRun,
  type PluginSettings,
} from "../../shared/schema";
import {
  formatPollIntervalHuman,
  getProviderDisplayName,
  type TriggerActionConclusion,
  type TriggerConnection,
  type TriggerItemState,
} from "../../shared/trigger";
import { getTriggerResourceFlags } from "./TriggerScheduleFields";
import { useAppTranslation } from "../messages";
import { usePaseoProviderCatalog } from "./AgentModelPicker";
import {
  AdvancedToggleRow,
  DraftAdvancedPanel,
  DraftExecutionInput,
  DraftModeSeg,
  DraftNotesInput,
  DraftScheduleEditor,
  DraftTitleInput,
  parseCommaList,
  resolveDisplayPollMinutes,
  useJobDraftForm,
  validateTriggerConfig,
  type EditorFormState,
  type PaseoPushState,
  type SchedulePreset,
} from "./JobDraftEditor";
import {
  ActionButton,
  errorMessage,
  getArchiveStatusLabel,
  getErrorKindLabel,
  getSessionModeLabel,
  getStatusLabel,
  getTriggerLabel,
  OpenAgentSessionButton,
  OverlayHost,
  RunArchiveNotice,
  RunErrorBox,
  RunRawLogBox,
  SectionTitle,
  useAutoMarkRunsRead,
  useRunLogViewer,
} from "./primitives";
import { deriveJobVisualState, JobStatusDot, RunStatusDot } from "./status-dots";

export interface FocusRunRequest {
  runId: string;
  seq: number;
}

export interface AutomationDetailPaneProps {
  job: AutomationJob;
  recentRuns: AutomationRun[];
  focusRunRequest?: FocusRunRequest;
  timeZone: string;
  nowIso: string;
  settings: PluginSettings;
  paseoPushAvailable?: boolean;
  triggerConnections: TriggerConnection[];
  theme: PluginScreenProps["theme"];
  layout: PluginScreenProps["layout"];
  navigation: PluginScreenProps["navigation"];
  hostId: string;
  flushFnRef: React.MutableRefObject<(() => void) | null>;
  /** Parent-owned parking lot for drafts whose flush save failed or was invalid. */
  abandonedDraftsRef: React.MutableRefObject<Map<string, EditorFormState>>;
  onClose: (opts?: { flush?: boolean }) => void;
  onMutated: () => void;
  onSavedJob: (job: AutomationJob) => void;
  onOpenSettings: () => void;
}

export function AutomationDetailPane({
  job,
  recentRuns,
  focusRunRequest,
  timeZone,
  nowIso,
  settings,
  paseoPushAvailable = true,
  triggerConnections,
  theme,
  layout,
  navigation,
  hostId,
  flushFnRef,
  abandonedDraftsRef,
  onClose,
  onMutated,
  onSavedJob,
  onOpenSettings,
}: AutomationDetailPaneProps) {
  const { t, locale } = useAppTranslation();
  const toast = useToast();
  const runJobNow = useRpc(runJobNowRpc);
  const pollJobNow = useRpc(pollJobNowRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const toggleJob = useRpc(toggleJobRpc);
  const deleteJob = useRpc(deleteJobRpc);
  const resetJobSession = useRpc(resetJobSessionRpc);

  const isSavedEventJob = isEventJob(job);
  const entityKey = `${hostId}:job:${job.id}`;
  const parkKey = entityKey;
  const suppressFlushRef = useRef(false);
  const [parkedDraft] = useState(() => abandonedDraftsRef.current.get(parkKey) ?? null);
  useEffect(() => {
    if (abandonedDraftsRef.current.has(parkKey)) abandonedDraftsRef.current.delete(parkKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parkKey]);

  // ---- Modeless draft form: the pane itself is the editor ----
  const form = useJobDraftForm({
    entity: job,
    connections: triggerConnections,
    defaultTimeZone: settings.defaultTimeZone,
    restoredDraft: parkedDraft,
    isFlushSuppressed: () => suppressFlushRef.current,
    onSaved: (savedJob) => {
      abandonedDraftsRef.current.delete(parkKey);
      onSavedJob(savedJob);
    },
    onAbandoned: (abandonedValues, opts) => {
      abandonedDraftsRef.current.set(parkKey, abandonedValues);
      toast.error(
        opts.invalid
          ? t("detail.abandonedInvalidToast")
          : t("detail.abandonedFailedToast"),
      );
    },
  });

  // Register the auto-save-on-switch flush: the hook silently saves valid
  // dirty drafts (chaining after any in-flight save) and parks the rest.
  // The wrapper reads the latest form at call time, so registration is stable.
  const formRef = useRef(form);
  formRef.current = form;
  useEffect(() => {
    const fn = () => {
      if (suppressFlushRef.current) return;
      formRef.current.flush();
    };
    flushFnRef.current = fn;
    return () => {
      if (flushFnRef.current === fn) flushFnRef.current = null;
    };
  }, [flushFnRef]);

  const handleDiscard = () => {
    abandonedDraftsRef.current.delete(parkKey);
    form.discard();
  };

  const agentSessionMode = job.mode === "agent" ? resolveAgentSessionMode(job.agent) : "fresh";
  const draftSessionMode = form.values.agentSessionMode;
  const providerCatalog = usePaseoProviderCatalog(
    hostId,
    form.values.mode === "agent" && draftSessionMode !== "existing_agent",
  );
  const { getLog, isLoadingLog, toggleLog } = useRunLogViewer(
    recentRuns,
    job.id,
    t("detail.emptyLog"),
  );

  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>(() =>
    focusRunRequest?.runId ? { [focusRunRequest.runId]: true } : {},
  );
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const activeKeyRef = useRef<string | null>(entityKey);
  const initialFocusRunIdRef = useRef<string | null>(focusRunRequest?.runId ?? null);
  initialFocusRunIdRef.current = focusRunRequest?.runId ?? null;

  useEffect(() => {
    activeKeyRef.current = entityKey;
    suppressFlushRef.current = false;
    setConfirmDelete(false);
    setExpandedRunIds(initialFocusRunIdRef.current ? { [initialFocusRunIdRef.current]: true } : {});
    setSchedOpen(false);
    setShowAdvanced(false);
    return () => {
      activeKeyRef.current = null;
    };
  }, [entityKey]);

  useEffect(() => {
    if (!focusRunRequest?.runId) return;
    setExpandedRunIds((prev) => (prev[focusRunRequest.runId] ? prev : { ...prev, [focusRunRequest.runId]: true }));
  }, [focusRunRequest?.runId, focusRunRequest?.seq]);

  const activeRun = recentRuns.find((r) => r.status === "running") ?? null;
  const latestRun = recentRuns[0] ?? null;
  const showContextOverflowResetHint =
    job.mode === "agent" &&
    agentSessionMode === "reuse_own" &&
    Boolean(job.persistentAgentId) &&
    latestRun?.status === "failed" &&
    latestRun.errorKind === "context_overflow";
  const expandedRuns = useMemo(
    () => recentRuns.filter((r) => expandedRunIds[r.id]),
    [recentRuns, expandedRunIds],
  );
  useAutoMarkRunsRead(expandedRuns, onMutated);

  const visualState = deriveJobVisualState(job, recentRuns);
  const nowDate = useMemo(() => new Date(nowIso), [nowIso]);
  // The schedule row reflects the in-progress draft when it is valid, so
  // editing the schedule and reading the summary never disagree.
  const displayRule = useMemo(() => {
    if (form.isTriggerMode) return null;
    if (form.scheduleResult.ok && form.scheduleResult.rule) return form.scheduleResult.rule;
    return !isSavedEventJob ? job.schedule : null;
  }, [form.isTriggerMode, form.scheduleResult, isSavedEventJob, job.schedule]);
  const nextRun = useMemo(
    () =>
      job.enabled && displayRule
        ? getNextRunAt(displayRule, nowDate, job.lastScheduledAt, job.createdAt)
        : null,
    [job.enabled, displayRule, nowDate, job.lastScheduledAt, job.createdAt],
  );

  const runAction = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckNow = async () => {
    if (!isSavedEventJob || checking || busy) return;
    const targetKey = entityKey;
    setChecking(true);
    try {
      const res = await pollJobNow({ jobId: job.id });
      if (res.error) {
        toast.error(t("triggers.detail.checkedErrorToast", { error: res.error }));
      } else if (res.initialized) {
        toast.show(t("triggers.detail.checkedInitializedToast"), { variant: "info" });
      } else if (res.matchedCount > 0) {
        if (res.run && activeKeyRef.current === targetKey) {
          setExpandedRunIds((prev) => ({ ...prev, [res.run!.id]: true }));
        }
        toast.show(t("triggers.detail.checkedMatchedToast", { count: res.matchedCount }), {
          variant: "success",
        });
      } else {
        toast.show(t("triggers.detail.checkedNoneToast"), { variant: "info" });
      }
      onMutated();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setChecking(false);
    }
  };

  const handleRunNow = () => {
    const targetKey = entityKey;
    return runAction(async () => {
      const { run } = await runJobNow({ jobId: job.id });
      if (activeKeyRef.current === targetKey) {
        setExpandedRunIds((prev) => ({ ...prev, [run.id]: true }));
      }
      if (run.status === "skipped") {
        toast.show(
          run.skipReason === "busy"
            ? t("detail.busySkipped", { name: job.name })
            : run.summary || t("detail.skippedToast", { name: job.name }),
          { variant: "info" },
        );
      } else {
        toast.show(
          isSavedEventJob
            ? t("triggers.detail.triggeredToast", { name: job.name })
            : t("detail.triggered", { name: job.name }),
          { variant: "info" },
        );
      }
      onMutated();
    });
  };

  const handleCancel = () => {
    if (!activeRun) return;
    void runAction(async () => {
      await cancelRun({ jobId: job.id, runId: activeRun.id });
      toast.show(t("detail.cancelRequested"), { variant: "info" });
      onMutated();
    });
  };

  const handleToggle = () =>
    runAction(async () => {
      await toggleJob({ jobId: job.id, enabled: !job.enabled });
      toast.show(job.enabled ? t("detail.pausedToast") : t("detail.resumedToast"), {
        variant: "success",
      });
      onMutated();
    });

  const handleDelete = () => {
    if (busy || form.saving) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const targetKey = entityKey;
    void runAction(async () => {
      suppressFlushRef.current = true;
      abandonedDraftsRef.current.delete(parkKey);
      try {
        await deleteJob({ jobId: job.id });
      } catch (error) {
        suppressFlushRef.current = false;
        throw error;
      }
      toast.show(t("detail.deletedToast", { name: job.name }), { variant: "success" });
      if (activeKeyRef.current === targetKey) onClose({ flush: false });
      onMutated();
    });
  };

  const handleResetSession = () =>
    runAction(async () => {
      await resetJobSession({ jobId: job.id });
      toast.show(t("detail.resetSessionToast"), { variant: "success" });
      onMutated();
    });

  const handleToggleRun = (runId: string) =>
    setExpandedRunIds((prev) => {
      if (!prev[runId]) return { ...prev, [runId]: true };
      const { [runId]: _, ...rest } = prev;
      return rest;
    });

  const pad = layout.compact ? 16 : 22;

  // Filter summary reflects the draft, gated by the same resource flags the
  // save path applies, so the preview never shows filters that would be dropped.
  const filterSummaryParts: string[] = [];
  if (form.isTriggerMode) {
    const v = form.values;
    const { hasIssueOrPr, hasActions, hasBranchResource } = getTriggerResourceFlags(v.triggerResources);
    if (hasIssueOrPr && v.triggerStates.length) {
      filterSummaryParts.push(v.triggerStates.map((s: TriggerItemState) => t(`triggers.state.${s}`)).join("/"));
    }
    if (hasActions && v.triggerActionConclusions.length) {
      filterSummaryParts.push(v.triggerActionConclusions.map((c: TriggerActionConclusion) => t(`triggers.conclusion.${c}`)).join("/"));
    }
    const draftLabels = hasIssueOrPr ? parseCommaList(v.triggerLabelsText) : [];
    const draftBranches = hasBranchResource ? parseCommaList(v.triggerBranchesText) : [];
    if (draftLabels.length) filterSummaryParts.push(t("triggers.detail.filterLabels", { labels: draftLabels.join(", ") }));
    if (draftBranches.length) filterSummaryParts.push(t("triggers.detail.filterBranches", { branches: draftBranches.join(", ") }));
    if (v.triggerIgnoreDrafts) filterSummaryParts.push(t("triggers.detail.filterIgnoreDrafts"));
    if (hasIssueOrPr && v.triggerIncludeComments) filterSummaryParts.push(t("triggers.detail.filterIncludeComments"));
  }

  const statusSubtitle = !job.enabled
    ? t("detail.paused")
    : nextRun
      ? t("detail.nextRun", {
          relative: formatRelativeTime(nextRun.toISOString(), nowDate, timeZone, locale),
          datetime: formatDateTimeShort(nextRun.toISOString(), timeZone),
        })
      : t("detail.noNextRun");

  const chipPillStyle = {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: theme.colors.surface2,
  };

  const triggerConfigError = useMemo(() => {
    if (!form.isTriggerMode) return null;
    const check = validateTriggerConfig(form.values, triggerConnections, t, locale);
    return check.ok ? null : check.error;
  }, [form.isTriggerMode, form.values, triggerConnections, t, locale]);

  const displayConnection = form.isTriggerMode ? form.selectedConnection : null;

  const draftModelSummary = useMemo(() => {
    if (form.values.mode !== "agent") return "";
    return describeEffectiveAgentModel(
      {
        provider: form.values.agentProvider || undefined,
        model: form.values.agentModel || undefined,
        thinking: form.values.agentThinking || undefined,
      },
      settings.defaultAgent,
      providerCatalog.entries,
      providerCatalog.preferredProviders,
      locale,
    );
  }, [
    form.values.mode,
    form.values.agentProvider,
    form.values.agentModel,
    form.values.agentThinking,
    settings.defaultAgent,
    providerCatalog.entries,
    providerCatalog.preferredProviders,
    locale,
  ]);

  const paseoPushState: PaseoPushState = !paseoPushAvailable
    ? "unavailable"
    : isPaseoNotificationsEnabled(settings)
      ? "enabled"
      : "disabled";

  const collapseButton = (onPress: () => void, a11y: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      onPress={onPress}
      hitSlop={6}
      style={{ padding: 3, borderRadius: 6 }}
    >
      <Icon name="ChevronUp" size={13} color={theme.colors.foregroundMuted} />
    </Pressable>
  );

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
        borderLeftWidth: layout.compact ? 0 : 1,
        borderLeftColor: theme.colors.border,
      }}
    >
      <OverlayHost>
        {/* Top bar */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: pad,
            paddingVertical: 14,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            gap: 8,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={layout.compact ? t("detail.backA11y") : t("detail.closeA11y")}
            onPress={() => onClose()}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2, flexShrink: 0 }}
          >
            <Icon name={layout.compact ? "ChevronLeft" : "X"} size={16} color={theme.colors.foregroundMuted} />
            {layout.compact ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("common.back")}</Text>
            ) : null}
          </Pressable>

          {form.dirty ? (
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.statusWarning }} />
                <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
                  {t("detail.unsavedBadge")}
                </Text>
              </View>
              <ActionButton
                label={t("detail.discard")}
                accessibilityLabel={t("detail.discardA11y")}
                disabled={form.saving}
                onPress={handleDiscard}
                theme={theme}
              />
              <ActionButton
                label={form.saving ? t("common.saving") : t("common.save")}
                accessibilityLabel={t("detail.saveA11y")}
                variant="primary"
                disabled={form.saving}
                onPress={() => void form.save()}
                theme={theme}
              />
            </View>
          ) : (
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 }}>
              <ActionButton
                label={job.enabled ? t("common.pause") : t("common.resume")}
                accessibilityLabel={job.enabled ? t("detail.pauseA11y") : t("detail.resumeA11y")}
                disabled={busy}
                onPress={() => void handleToggle()}
                theme={theme}
              />
              {isSavedEventJob ? (
                <ActionButton
                  label={checking ? t("triggers.detail.checking") : t("triggers.detail.checkNow")}
                  icon="RefreshCw"
                  variant="primary"
                  disabled={checking || busy}
                  onPress={() => void handleCheckNow()}
                  theme={theme}
                />
              ) : null}
              {activeRun ? (
                <ActionButton
                  label={t("common.stop")}
                  accessibilityLabel={t("detail.cancelA11y")}
                  variant="danger"
                  disabled={busy}
                  onPress={handleCancel}
                  theme={theme}
                />
              ) : (
                <ActionButton
                  label={isSavedEventJob ? t("triggers.detail.runNow") : t("common.runNow")}
                  accessibilityLabel={isSavedEventJob ? t("triggers.detail.runNow") : t("detail.runNowA11y")}
                  variant={isSavedEventJob ? "secondary" : "primary"}
                  disabled={busy}
                  onPress={() => void handleRunNow()}
                  theme={theme}
                />
              )}
            </View>
          )}
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: pad, gap: 16 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {/* Title + mode switch + notes (always editable) */}
          <View style={{ gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ width: 12, alignItems: "center", flexShrink: 0 }}>
                <JobStatusDot state={visualState} theme={theme} />
              </View>
              <DraftTitleInput form={form} theme={theme} style={job.enabled ? undefined : { opacity: 0.6 }} />
              <DraftModeSeg form={form} theme={theme} />
            </View>
            <View style={{ marginLeft: 20 }}>
              <DraftNotesInput form={form} theme={theme} />
            </View>
          </View>

          {/* Schedule / Event trigger: tap the summary to expand the unified inline editor */}
          {schedOpen ? (
            <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12 }}>
              <DraftScheduleEditor
                form={form}
                theme={theme}
                connections={triggerConnections}
                onOpenSettings={onOpenSettings}
                trailing={collapseButton(() => setSchedOpen(false), t("detail.collapseEditA11y"))}
              />
            </View>
          ) : form.isTriggerMode ? (
            <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12, gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("detail.configEditA11y")}
                onPress={() => setSchedOpen(true)}
                style={({ pressed }) => ({ gap: 8, opacity: pressed ? 0.75 : 1 })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    {getProviderDisplayName(form.activeTriggerProvider)}
                  </Text>
                  <Text
                    style={{
                      color: form.values.triggerRepository.trim()
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                      fontSize: 13,
                      fontWeight: "500",
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {form.values.triggerRepository.trim() ||
                      t(
                        form.activeTriggerProvider === "gitlab"
                          ? "triggers.editor.repoPlaceholderGitlab"
                          : form.activeTriggerProvider === "gitea"
                            ? "triggers.editor.repoPlaceholderGitea"
                            : "triggers.editor.repoPlaceholderGithub",
                      )}
                  </Text>
                  <Icon name="Pencil" size={11} color={theme.colors.foregroundMuted} />
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {displayConnection
                    ? `${displayConnection.name} (${displayConnection.baseUrl})`
                    : t("triggers.detail.connectionMissing")}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {form.values.triggerResources.map((res) => (
                    <View key={res} style={chipPillStyle}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t(`triggers.resource.${res}`)}
                      </Text>
                    </View>
                  ))}
                  <View style={chipPillStyle}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {formatPollIntervalHuman(
                        resolveDisplayPollMinutes(
                          form.values.triggerPollMinutes,
                          isSavedEventJob ? job.schedule.pollIntervalMinutes : 5,
                        ),
                        locale,
                      )}
                    </Text>
                  </View>
                </View>
                {triggerConfigError && form.dirty ? (
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                    {triggerConfigError}
                  </Text>
                ) : null}
              </Pressable>
              {isSavedEventJob ? (
                <>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {job.eventState?.initializedAt
                      ? t("triggers.detail.baselineReady")
                      : t("triggers.detail.baselinePending")}
                    {" · "}
                    {t("triggers.detail.lastPolled", {
                      time: job.eventState?.lastPolledAt
                        ? formatRelativeTime(job.eventState.lastPolledAt, nowDate, timeZone, locale)
                        : t("triggers.detail.never"),
                    })}
                  </Text>
                  {job.eventState?.lastEventAt ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("triggers.detail.lastEvent", {
                        time: formatDateTimeShort(job.eventState.lastEventAt, timeZone),
                      })}
                    </Text>
                  ) : null}
                </>
              ) : null}
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("triggers.detail.filtersLabel")}:{" "}
                {filterSummaryParts.length > 0 ? filterSummaryParts.join(" · ") : t("triggers.detail.filtersNone")}
              </Text>
            </View>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("detail.scheduleEditA11y")}
              onPress={() => setSchedOpen(true)}
              style={({ pressed }) => ({
                gap: 2,
                borderRadius: 8,
                marginHorizontal: -6,
                paddingHorizontal: 6,
                paddingVertical: 4,
                backgroundColor: pressed ? theme.colors.surface1 : "transparent",
              })}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Icon
                  name={form.values.mode === "script" ? "Terminal" : "Sparkles"}
                  size={13}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, flex: 1, minWidth: 0 }}>
                  {displayRule ? formatScheduleHuman(displayRule, timeZone, locale) : t("detail.scheduleEditA11y")}
                </Text>
                <Icon name="Pencil" size={11} color={theme.colors.foregroundMuted} />
              </View>
              {!form.scheduleResult.ok && form.dirty ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 11, marginLeft: 21 }}>
                  {form.scheduleResult.error}
                </Text>
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginLeft: 21 }}>{statusSubtitle}</Text>
              )}
            </Pressable>
          )}

          {isSavedEventJob && job.eventState?.lastPollError ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 11, fontWeight: "600" }}>
                {t("triggers.detail.pollErrorTitle")}
              </Text>
              <RunErrorBox error={job.eventState.lastPollError} theme={theme} />
            </View>
          ) : null}

          {/* Execution: the textarea is always editable; advanced fields fold away */}
          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12, gap: 8 }}>
            <SectionTitle theme={theme}>
              {form.values.mode === "script" ? t("detail.scriptSection") : t("detail.agentSection")}
            </SectionTitle>
            <DraftExecutionInput form={form} theme={theme} />

            {!showAdvanced ? (
              form.values.mode === "script" ? (
                form.values.scriptCwd.trim() ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("detail.cwd", { cwd: form.values.scriptCwd.trim() })}
                  </Text>
                ) : null
              ) : (
                <View style={{ gap: 4 }}>
                  {draftSessionMode !== "existing_agent" ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {t("detail.model", { model: draftModelSummary })}
                      {isNotifyEnabled(form.values.notifyPolicy) && form.values.silentWhenIdle
                        ? t("detail.silentWhenIdleSuffix")
                        : ""}
                      {draftSessionMode === "fresh" && form.values.agentIsolation === "worktree"
                        ? form.values.agentBaseBranch.trim()
                          ? t("detail.worktreeWithBranchSuffix", { branch: form.values.agentBaseBranch.trim() })
                          : t("detail.worktreeSuffix")
                        : ""}
                      {draftSessionMode === "fresh" && !form.values.agentArchiveOnFinish
                        ? t("detail.keepWorkspaceSuffix")
                        : ""}
                      {form.values.agentAllowSelfDelete ? t("detail.allowSelfDeleteSuffix") : ""}
                      {form.values.agentCleanLaunch ? t("detail.cleanLaunchSuffix") : ""}
                    </Text>
                  ) : null}
                  {draftSessionMode !== "fresh" ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {t("detail.sessionMode", { mode: getSessionModeLabel(t, draftSessionMode) })}
                    </Text>
                  ) : null}
                  {draftSessionMode === "reuse_own" ? (
                    agentSessionMode === "reuse_own" && job.persistentAgentId ? (
                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {t("detail.persistentSessionBound", { agentId: job.persistentAgentId })}
                        </Text>
                        <OpenAgentSessionButton
                          navigation={navigation}
                          hostId={hostId}
                          agentId={job.persistentAgentId}
                          label={t("detail.openBoundSession")}
                          theme={theme}
                        />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("detail.resetSessionA11y")}
                          disabled={busy}
                          onPress={() => void handleResetSession()}
                          style={{ flexDirection: "row", alignItems: "center", gap: 4, opacity: busy ? 0.5 : 1 }}
                        >
                          <Icon name="RotateCcw" size={12} color={theme.colors.foregroundMuted} />
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                            {t("detail.resetSession")}
                          </Text>
                        </Pressable>
                      </View>
                    ) : (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {t("detail.persistentSessionPending")}
                      </Text>
                    )
                  ) : null}
                  {draftSessionMode === "existing_agent" && form.values.agentTargetAgentId.trim() ? (
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {t("detail.targetSession", { agentId: form.values.agentTargetAgentId.trim() })}
                      </Text>
                      <OpenAgentSessionButton
                        navigation={navigation}
                        hostId={hostId}
                        agentId={form.values.agentTargetAgentId.trim()}
                        label={t("detail.openBoundSession")}
                        theme={theme}
                      />
                    </View>
                  ) : null}
                  {draftSessionMode !== "existing_agent" && form.values.agentCwd.trim() ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("detail.cwd", { cwd: form.values.agentCwd.trim() })}
                    </Text>
                  ) : null}
                  {form.values.preRunCommand.trim() ? (
                    <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("detail.preRun", { command: form.values.preRunCommand.trim() })}
                    </Text>
                  ) : null}
                </View>
              )
            ) : null}

            <AdvancedToggleRow
              open={showAdvanced}
              onToggle={() => setShowAdvanced((v) => !v)}
              notifyPolicy={form.values.notifyPolicy}
              paseoPushState={paseoPushState}
              theme={theme}
            />
          </View>

          {showAdvanced ? (
            <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12 }}>
              <DraftAdvancedPanel
                form={form}
                theme={theme}
                hostId={hostId}
                defaultAgent={settings.defaultAgent}
                scriptsDir={settings.scriptsDir}
                paseoPushState={paseoPushState}
              />
            </View>
          ) : null}

          {showContextOverflowResetHint ? (
            <View
              style={{
                backgroundColor: theme.colors.surface1,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                padding: 12,
                gap: 8,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                {t("detail.contextOverflowHint")}
              </Text>
              <View style={{ flexDirection: "row" }}>
                <ActionButton
                  label={t("detail.resetSession")}
                  accessibilityLabel={t("detail.resetSessionA11y")}
                  icon="RotateCcw"
                  disabled={busy}
                  onPress={() => void handleResetSession()}
                  theme={theme}
                />
              </View>
            </View>
          ) : null}

          {/* Recent runs collapsible list */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
              {t("detail.recentRuns", { count: recentRuns.length })}
            </Text>

            {recentRuns.length > 0 ? (
              <View style={{ gap: 4 }}>
                {recentRuns.map((run) => {
                  const expanded = Boolean(expandedRunIds[run.id]);
                  const loadingLog = isLoadingLog(run.id);
                  const runLog = getLog(run.id);
                  const isUnreadFailure = run.status === "failed" && run.readAt === null;
                  const isTriggerRun =
                    isSavedEventJob || Boolean(run.triggerEvent) || run.trigger === "trigger" || run.sourceKind === "trigger";
                  const statusLabel = getStatusLabel(t, run.status);
                  const triggerHeadline = isTriggerRun
                    ? run.triggerEvent
                      ? `[${run.triggerEvent.eventType}] ${run.triggerEvent.title}`
                      : run.summary || null
                    : null;
                  const timeSummary = `${formatDateTimeShort(run.startedAt, timeZone)} · ${formatDurationMs(run.durationMs)}`;
                  const rowSubtitle = isTriggerRun
                    ? `${statusLabel} · ${getTriggerLabel(t, run.trigger)} · ${formatDateTimeShort(run.startedAt, timeZone)}${run.durationMs !== null ? ` · ${formatDurationMs(run.durationMs)}` : ""}`
                    : timeSummary;
                  const rowA11yLabel = isTriggerRun
                    ? triggerHeadline
                      ? `${triggerHeadline} ${rowSubtitle}`
                      : rowSubtitle
                    : `${statusLabel} ${timeSummary}`;
                  return (
                    <View
                      key={run.id}
                      style={{
                        borderRadius: 9,
                        backgroundColor: expanded ? theme.colors.surface1 : "transparent",
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        gap: 10,
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded }}
                        accessibilityLabel={rowA11yLabel}
                        onPress={() => handleToggleRun(run.id)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          opacity: pressed ? 0.7 : 1,
                        })}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                          <View style={{ width: 12, alignItems: "center", justifyContent: "center" }}>
                            <RunStatusDot status={run.status} theme={theme} size={8} />
                          </View>
                          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                            {triggerHeadline ? (
                              <Text
                                numberOfLines={1}
                                style={{
                                  color: run.status === "failed" ? theme.colors.statusDanger : theme.colors.foreground,
                                  fontSize: 12,
                                  fontWeight: isUnreadFailure ? "600" : "500",
                                }}
                              >
                                {triggerHeadline}
                              </Text>
                            ) : null}
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                              <Text
                                numberOfLines={1}
                                style={{
                                  color: triggerHeadline ? theme.colors.foregroundMuted : theme.colors.foreground,
                                  fontSize: triggerHeadline ? 11 : 13,
                                  fontWeight: !triggerHeadline && isUnreadFailure ? "600" : "400",
                                  flexShrink: 1,
                                }}
                              >
                                {rowSubtitle}
                              </Text>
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
                          </View>
                        </View>
                        <Icon
                          name={expanded ? "ChevronDown" : "ChevronRight"}
                          size={13}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>

                      {expanded ? (
                        <View
                          style={{
                            borderTopWidth: 1,
                            borderTopColor: theme.colors.border,
                            paddingTop: 10,
                            gap: 10,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                            <Text
                              style={{
                                color: run.status === "failed" ? theme.colors.statusDanger : theme.colors.foreground,
                                fontSize: 12,
                                fontWeight: "600",
                              }}
                            >
                              {getStatusLabel(t, run.status)}
                            </Text>
                            {run.status === "failed" && run.errorKind ? (
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {t("detail.errorKindSuffix", { kind: getErrorKindLabel(t, run.errorKind) })}
                              </Text>
                            ) : null}
                            {run.trigger !== "schedule" ? (
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {` · ${getTriggerLabel(t, run.trigger)}`}
                              </Text>
                            ) : null}
                            {run.archiveStatus === "archived" || run.archiveStatus === "kept" ? (
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {` · ${t("history.archiveStatus", { status: getArchiveStatusLabel(t, run.archiveStatus) })}`}
                              </Text>
                            ) : null}
                          </View>

                          {run.summary ? (
                            <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
                              {run.summary}
                            </Text>
                          ) : null}

                          <RunArchiveNotice
                            archiveStatus={run.archiveStatus}
                            archiveNote={run.archiveNote}
                            t={t}
                            theme={theme}
                          />

                          {run.error ? <RunErrorBox error={run.error} theme={theme} /> : null}

                          {run.resultText ? (
                            <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
                              <Markdown>{run.resultText}</Markdown>
                            </View>
                          ) : null}

                          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10, marginTop: 2 }}>
                            <Pressable
                              accessibilityRole="button"
                              disabled={loadingLog}
                              onPress={() => void toggleLog(run)}
                              style={{ flexDirection: "row", alignItems: "center", gap: 4, opacity: loadingLog ? 0.5 : 1 }}
                            >
                              <Icon name="FileText" size={13} color={theme.colors.foregroundMuted} />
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
                              iconSize={13}
                            />

                            {run.status === "failed" &&
                            run.errorKind === "context_overflow" &&
                            agentSessionMode === "reuse_own" &&
                            job.persistentAgentId ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t("detail.resetSessionA11y")}
                                disabled={busy}
                                onPress={() => void handleResetSession()}
                                style={{ flexDirection: "row", alignItems: "center", gap: 4, opacity: busy ? 0.5 : 1 }}
                              >
                                <Icon name="RotateCcw" size={13} color={theme.colors.accent} />
                                <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                                  {t("detail.resetSession")}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>

                          {runLog !== undefined ? <RunRawLogBox content={runLog} theme={theme} /> : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("detail.noRuns")}</Text>
            )}
          </View>

          {/* Danger zone: subtle delete */}
          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              paddingTop: 14,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Pressable
              accessibilityRole="button"
              disabled={busy || form.saving}
              onPress={handleDelete}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingVertical: 4,
                opacity: busy || form.saving ? 0.5 : 1,
              }}
            >
              <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                {confirmDelete
                  ? activeRun
                    ? t("detail.confirmDeleteActive")
                    : t("detail.confirmDelete")
                  : t("detail.deleteJob")}
              </Text>
            </Pressable>
            {confirmDelete ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => setConfirmDelete(false)}
                style={{ opacity: busy ? 0.5 : 1 }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("common.cancel")}</Text>
              </Pressable>
            ) : null}
          </View>
        </ScrollView>
      </OverlayHost>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Creation pane: a new job/trigger starts as an empty detail pane — no modal.
// ---------------------------------------------------------------------------

export function JobCreationPane({
  preset,
  hostId,
  settings,
  paseoPushAvailable = true,
  triggerConnections,
  theme,
  layout,
  onCancel,
  onCreatedJob,
  onOpenSettings,
}: {
  preset: SchedulePreset | undefined;
  hostId: string;
  settings: PluginSettings;
  paseoPushAvailable?: boolean;
  triggerConnections: TriggerConnection[];
  theme: PluginScreenProps["theme"];
  layout: PluginScreenProps["layout"];
  onCancel: () => void;
  onCreatedJob: (job: AutomationJob) => void;
  onOpenSettings: () => void;
}) {
  const { t } = useAppTranslation();
  const [showAdvanced, setShowAdvanced] = useState(false);
  const pad = layout.compact ? 16 : 22;

  const form = useJobDraftForm({
    entity: null,
    creation: true,
    initialPreset: preset,
    connections: triggerConnections,
    defaultTimeZone: settings.defaultTimeZone,
    onSaved: onCreatedJob,
  });

  const paseoPushState: PaseoPushState = !paseoPushAvailable
    ? "unavailable"
    : isPaseoNotificationsEnabled(settings)
      ? "enabled"
      : "disabled";

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
        borderLeftWidth: layout.compact ? 0 : 1,
        borderLeftColor: theme.colors.border,
      }}
    >
      <OverlayHost>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: pad,
            paddingVertical: 14,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            gap: 8,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("common.cancel")}
            onPress={onCancel}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2, flexShrink: 0 }}
          >
            <Icon name={layout.compact ? "ChevronLeft" : "X"} size={16} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("common.cancel")}</Text>
          </Pressable>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600", flex: 1, textAlign: "center" }} numberOfLines={1}>
            {t("editor.titleNew")}
          </Text>
          <ActionButton
            label={form.saving ? t("common.saving") : t("editor.createJob")}
            accessibilityLabel={t("detail.createA11y")}
            variant="primary"
            disabled={form.saving}
            onPress={() => void form.save()}
            theme={theme}
          />
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: pad, gap: 16 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          <View style={{ gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <DraftTitleInput form={form} theme={theme} />
              <DraftModeSeg form={form} theme={theme} />
            </View>
            <DraftNotesInput form={form} theme={theme} />
          </View>

          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12 }}>
            <DraftScheduleEditor
              form={form}
              theme={theme}
              connections={triggerConnections}
              onOpenSettings={onOpenSettings}
            />
          </View>

          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12, gap: 8 }}>
            <SectionTitle theme={theme}>
              {form.values.mode === "script" ? t("detail.scriptSection") : t("detail.agentSection")}
            </SectionTitle>
            <DraftExecutionInput form={form} theme={theme} />
            <AdvancedToggleRow
              open={showAdvanced}
              onToggle={() => setShowAdvanced((v) => !v)}
              notifyPolicy={form.values.notifyPolicy}
              paseoPushState={paseoPushState}
              theme={theme}
            />
          </View>

          {showAdvanced ? (
            <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12 }}>
              <DraftAdvancedPanel
                form={form}
                theme={theme}
                hostId={hostId}
                defaultAgent={settings.defaultAgent}
                scriptsDir={settings.scriptsDir}
                paseoPushState={paseoPushState}
              />
            </View>
          ) : null}
        </ScrollView>
      </OverlayHost>
    </View>
  );
}
