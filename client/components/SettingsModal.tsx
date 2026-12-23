import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { testNotificationRpc, updateSettingsRpc } from "../../shared/rpc";
import { isValidTimeZone } from "../../shared/schedule-time";
import {
  HISTORY_NOTIFIER_CHANNEL_ID,
  PASEO_NOTIFIER_CHANNEL_ID,
  isPaseoNotificationsEnabled,
  type NotifierChannelInfo,
  type PluginSettings,
} from "../../shared/schema";
import type { TriggerConnection } from "../../shared/trigger";
import { useAppTranslation } from "../messages";
import { AgentModelPicker } from "./AgentModelPicker";
import { DefaultSchedulerCard } from "./DefaultSchedulerCard";
import {
  ActionButton,
  ChipButton,
  CompactTextInput,
  createFormStyles,
  errorMessage,
  ModalFooterActions,
  OverlayHost,
  parseStrictInt,
  TimeZoneSelect,
  ToggleSwitch,
} from "./primitives";
import { TriggerConnectionsCard } from "./TriggerConnectionsCard";

export type SettingsTab = "general" | "connections" | "advanced";

interface SettingsFormState {
  scriptsDir: string;
  defaultTimeZone: string;
  provider: string;
  model: string;
  thinking: string;
  modeId: string;
  catchUpMinutes: string;
  maxRunsPerJob: string;
  deletedJobRunRetentionDays: string;
  exposeToAgents: boolean;
  paseoNotificationsEnabled: boolean;
}

const CATCHUP_RANGE = [0, 10080] as const;
const MAX_RUNS_RANGE = [10, 2000] as const;
const RETENTION_RANGE = [1, 3650] as const;
const CATCHUP_PRESETS = [0, 60, 720, 1440] as const;
const MAX_RUNS_PRESETS = [50, 200, 500] as const;
const RETENTION_PRESETS = [7, 30, 90] as const;

const buildSettingsForm = (s: PluginSettings): SettingsFormState => ({
  scriptsDir: s.scriptsDir,
  defaultTimeZone: s.defaultTimeZone,
  provider: s.defaultAgent.provider,
  model: s.defaultAgent.model ?? "",
  thinking: s.defaultAgent.thinking ?? "",
  modeId: s.defaultAgent.modeId ?? "",
  catchUpMinutes: String(s.catchUpWindowMinutes),
  maxRunsPerJob: String(s.maxRunsPerJob),
  deletedJobRunRetentionDays: String(s.deletedJobRunRetentionDays),
  exposeToAgents: s.exposeToAgents,
  paseoNotificationsEnabled: isPaseoNotificationsEnabled(s),
});

function isSettingsFormDirty(values: SettingsFormState, settings: PluginSettings): boolean {
  const base = buildSettingsForm(settings);
  return (
    values.exposeToAgents !== base.exposeToAgents ||
    values.paseoNotificationsEnabled !== base.paseoNotificationsEnabled ||
    (["scriptsDir", "defaultTimeZone", "provider", "model", "thinking", "modeId", "catchUpMinutes", "maxRunsPerJob", "deletedJobRunRetentionDays"] as const).some(
      (k) => values[k].trim() !== base[k].trim(),
    )
  );
}

function parseDisplayInt(raw: string, min: number, max: number) {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) ? { value, inRange: value >= min && value <= max } : null;
}

function formatNumberSummary(
  raw: string,
  min: number,
  max: number,
  format: (value: number) => string,
): { text: string; invalid: boolean } {
  const parsed = parseDisplayInt(raw, min, max);
  return !parsed || !parsed.inRange
    ? { text: "—", invalid: raw.trim().length > 0 }
    : { text: format(parsed.value), invalid: false };
}

function SectionHeading({ label, theme }: { label: string; theme: PluginTheme }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", paddingLeft: 2 }}>
      {label}
    </Text>
  );
}

function PresetNumberRow({
  label,
  summary,
  invalid = false,
  rangeHint,
  value,
  presets,
  customPlaceholder,
  accessibilityLabel,
  onChange,
  theme,
  topBorder = false,
}: {
  label: string;
  summary: string;
  invalid?: boolean;
  rangeHint: string;
  value: string;
  presets: ReadonlyArray<{ value: number; label: string }>;
  customPlaceholder: string;
  accessibilityLabel: string;
  onChange: (next: string) => void;
  theme: PluginTheme;
  topBorder?: boolean;
}) {
  const [editingCustom, setEditingCustom] = useState(false);
  const form = createFormStyles(theme);
  const trimmed = value.trim();
  const matchesPreset = presets.some((p) => String(p.value) === trimmed);
  const statusColor = invalid ? theme.colors.statusDanger : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: 11,
        gap: 8,
        borderTopWidth: topBorder ? 1 : 0,
        borderTopColor: theme.colors.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500", flexShrink: 1 }}>{label}</Text>
        <Text style={{ color: statusColor, fontSize: 12 }}>{summary}</Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {presets.map((preset) => (
          <ChipButton
            key={preset.value}
            size="sm"
            label={preset.label}
            active={trimmed === String(preset.value)}
            onPress={() => {
              setEditingCustom(false);
              onChange(String(preset.value));
            }}
            theme={theme}
            style={{ paddingHorizontal: 10, paddingVertical: 5 }}
          />
        ))}
        <TextInput
          value={matchesPreset && !editingCustom ? "" : value}
          onChangeText={(text) => {
            setEditingCustom(true);
            onChange(text);
          }}
          onBlur={() => setEditingCustom(false)}
          placeholder={customPlaceholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel={`${accessibilityLabel} (${rangeHint})`}
          keyboardType="numeric"
          style={{
            ...form.compactInput,
            width: 70,
            paddingVertical: 4,
            paddingHorizontal: 8,
            textAlign: "center",
            borderWidth: 1,
            borderColor: invalid
              ? theme.colors.statusDanger
              : !matchesPreset && trimmed
                ? theme.colors.accent
                : theme.colors.border,
          }}
        />
        <Text style={{ color: statusColor, fontSize: 11 }}>{rangeHint}</Text>
      </View>
    </View>
  );
}

export function SettingsModal({
  open,
  onOpenChange,
  initialTab = "general",
  hostId,
  settings,
  channels,
  triggerConnections,
  daemonConnected,
  daemonError,
  theme,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: SettingsTab;
  hostId: string;
  settings: PluginSettings;
  channels: NotifierChannelInfo[];
  triggerConnections: TriggerConnection[];
  daemonConnected: boolean;
  daemonError: string | null;
  theme: PluginTheme;
  onSaved: () => void;
}) {
  const { t } = useAppTranslation();
  const toast = useToast();
  const updateSettings = useRpc(updateSettingsRpc);
  const testNotification = useRpc(testNotificationRpc);
  const { height: windowHeight } = useWindowDimensions();

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [values, setValues] = useState(() => buildSettingsForm(settings));
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [connectionEditing, setConnectionEditing] = useState(false);
  const initializedHostRef = useRef<string | null>(null);

  const updateForm = (patch: Partial<SettingsFormState>) => {
    setValues((prev) => ({ ...prev, ...patch }));
    setValidationError(null);
  };

  useEffect(() => {
    if (!open) {
      initializedHostRef.current = null;
      setConnectionEditing(false);
      return;
    }
    if (initializedHostRef.current === hostId) return;
    initializedHostRef.current = hostId;
    setActiveTab(initialTab);
    setValues(buildSettingsForm(settings));
    setValidationError(null);
    setConnectionEditing(false);
  }, [open, hostId, settings, initialTab]);

  const showError = (msg: string, targetTab?: SettingsTab) => {
    if (targetTab) setActiveTab(targetTab);
    setValidationError(msg);
    toast.error(msg);
  };

  const guardConnectionEditing = () => {
    if (!connectionEditing) return false;
    showError(t("settings.error.unsavedConnection"), "connections");
    return true;
  };

  const handleSave = async () => {
    if (saving || guardConnectionEditing()) return;
    const trimmedScriptsDir = values.scriptsDir.trim();
    if (!trimmedScriptsDir) return showError(t("settings.error.scriptsDirRequired"), "general");
    const trimmedTimeZone = values.defaultTimeZone.trim();
    if (!isValidTimeZone(trimmedTimeZone)) {
      return showError(
        t("settings.error.invalidTimeZone", { tz: trimmedTimeZone || t("settings.error.emptyValue") }),
        "general",
      );
    }
    const catchUpCheck = parseStrictInt(values.catchUpMinutes, t("settings.catchUpField"), CATCHUP_RANGE[0], CATCHUP_RANGE[1], t);
    if (!catchUpCheck.ok) return showError(catchUpCheck.error, "advanced");
    const maxRunsCheck = parseStrictInt(values.maxRunsPerJob, t("settings.maxRunsField"), MAX_RUNS_RANGE[0], MAX_RUNS_RANGE[1], t);
    if (!maxRunsCheck.ok) return showError(maxRunsCheck.error, "advanced");
    const retentionCheck = parseStrictInt(
      values.deletedJobRunRetentionDays,
      t("settings.deletedRetentionField"),
      RETENTION_RANGE[0],
      RETENTION_RANGE[1],
      t,
    );
    if (!retentionCheck.ok) return showError(retentionCheck.error, "advanced");

    setValidationError(null);
    setSaving(true);
    try {
      await updateSettings({
        settings: {
          ...settings,
          scriptsDir: trimmedScriptsDir,
          defaultTimeZone: trimmedTimeZone,
          defaultAgent: {
            provider: values.provider.trim(),
            model: values.model.trim() || undefined,
            thinking: values.thinking.trim() || undefined,
            modeId: values.modeId.trim() || undefined,
          },
          catchUpWindowMinutes: catchUpCheck.value,
          maxRunsPerJob: maxRunsCheck.value,
          deletedJobRunRetentionDays: retentionCheck.value,
          exposeToAgents: values.exposeToAgents,
          notifications: {
            ...settings.notifications,
            channels: {
              ...settings.notifications.channels,
              [PASEO_NOTIFIER_CHANNEL_ID]: {
                config: settings.notifications.channels[PASEO_NOTIFIER_CHANNEL_ID]?.config ?? {},
                enabled: values.paseoNotificationsEnabled,
              },
            },
          },
        },
      });
      toast.show(t("settings.savedToast"), { variant: "success" });
      onSaved();
      onOpenChange(false);
    } catch (error) {
      showError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleTestPush = async () => {
    if (testingPush) return;
    setTestingPush(true);
    try {
      const res = await testNotification({
        title: t("settings.channelPaseoTestTitle"),
        body: t("settings.channelPaseoTestBody"),
      });
      switch (res.status) {
        case "sent":
          toast.show(t("settings.channelPaseoTestSent"), { variant: "success" });
          break;
        case "suppressed":
          toast.show(t("settings.channelPaseoTestSuppressed"), { variant: "info" });
          break;
        case "deduplicated":
          toast.show(t("settings.channelPaseoTestDeduplicated"), { variant: "info" });
          break;
        case "rate_limited":
          toast.error(t("settings.channelPaseoTestRateLimited"));
          break;
        case "unavailable":
          toast.error(t("settings.channelPaseoTestUnavailable"));
          break;
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTestingPush(false);
    }
  };

  const form = createFormStyles(theme);
  const modalBodyHeight = Math.min(560, Math.max(240, windowHeight - 140), Math.max(420, Math.round(windowHeight * 0.62)));
  const showConnectionsDoneOnly = activeTab === "connections" && !isSettingsFormDirty(values, settings);

  const catchUpSummary = formatNumberSummary(values.catchUpMinutes, ...CATCHUP_RANGE, (v) =>
    v === 0
      ? t("settings.preset.off")
      : v % 60 === 0
        ? t("settings.unit.hours", { count: v / 60 })
        : t("settings.unit.minutes", { count: v }),
  );
  const maxRunsSummary = formatNumberSummary(values.maxRunsPerJob, ...MAX_RUNS_RANGE, (v) =>
    t("settings.unit.runs", { count: v }),
  );
  const retentionSummary = formatNumberSummary(values.deletedJobRunRetentionDays, ...RETENTION_RANGE, (v) =>
    t("settings.unit.days", { count: v }),
  );

  const tabs: Array<{ key: SettingsTab; label: string; count?: number }> = [
    { key: "general", label: t("settings.tab.general") },
    { key: "connections", label: t("settings.tab.connections"), count: triggerConnections.length },
    { key: "advanced", label: t("settings.tab.advanced") },
  ];

  const rowStyle = {
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 10,
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t("settings.title")}>
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0, height: modalBodyHeight }}>
        <OverlayHost>
        <View
          style={{
            flexDirection: "row",
            paddingHorizontal: 16,
            paddingTop: 4,
            gap: 4,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setActiveTab(tab.key)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 9,
                  borderBottomWidth: 2,
                  borderBottomColor: active ? theme.colors.accent : "transparent",
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 13,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {tab.label}
                </Text>
                {tab.count ? (
                  <View
                    style={{
                      minWidth: 18,
                      height: 18,
                      paddingHorizontal: 5,
                      borderRadius: 9,
                      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                        fontSize: 10,
                        fontWeight: "600",
                      }}
                    >
                      {tab.count}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: 16 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          <View style={{ display: activeTab === "general" ? "flex" : "none", gap: 14 }}>
            <View style={{ gap: 6 }}>
              <SectionHeading label={t("settings.aiSection")} theme={theme} />
              <View style={{ ...form.card, overflow: "hidden" }}>
                <View style={{ ...rowStyle, flexWrap: "nowrap", paddingVertical: 11 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500", flex: 1, minWidth: 0 }}>
                    {t("settings.exposeToAgentsLabel")}
                  </Text>
                  <ToggleSwitch
                    value={values.exposeToAgents}
                    onToggle={() => updateForm({ exposeToAgents: !values.exposeToAgents })}
                    theme={theme}
                    accessibilityLabel={t("settings.exposeToAgentsLabel")}
                  />
                </View>
                <View style={{ height: 1, backgroundColor: theme.colors.border }} />
                <DefaultSchedulerCard
                  hostId={hostId}
                  open={open}
                  exposeToAgents={values.exposeToAgents}
                  savedExposeToAgents={settings.exposeToAgents}
                  onEnsureExposeToAgents={async () => {
                    await updateSettings({ settings: { ...settings, exposeToAgents: true } });
                    onSaved();
                  }}
                  theme={theme}
                />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <SectionHeading label={t("settings.defaultAgentSection")} theme={theme} />
              <View style={{ ...form.card, padding: 12 }}>
                <AgentModelPicker
                  compact
                  scope="global"
                  hostId={hostId}
                  open={open && activeTab === "general"}
                  provider={values.provider}
                  model={values.model}
                  thinking={values.thinking}
                  modeId={values.modeId}
                  onChange={updateForm}
                  theme={theme}
                />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <SectionHeading label={t("settings.envSection")} theme={theme} />
              <View style={{ ...form.card, overflow: "hidden" }}>
                <View style={rowStyle}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
                    {t("settings.defaultTimeZoneLabel")}
                  </Text>
                  <TimeZoneSelect
                    value={values.defaultTimeZone}
                    onValueChange={(defaultTimeZone) => updateForm({ defaultTimeZone })}
                    active={open && activeTab === "general"}
                    invalid={!isValidTimeZone(values.defaultTimeZone)}
                    accessibilityLabel={t("settings.defaultTimeZoneLabel")}
                    theme={theme}
                    t={t}
                    style={{ flex: 1, minWidth: 150, maxWidth: 240 }}
                  />
                </View>
                <View style={{ height: 1, backgroundColor: theme.colors.border }} />
                <View style={rowStyle}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
                    {t("settings.scriptsDirLabel")}
                  </Text>
                  <CompactTextInput
                    code
                    value={values.scriptsDir}
                    onChangeText={(scriptsDir) => updateForm({ scriptsDir })}
                    placeholder="~/Automation/scripts"
                    accessibilityLabel={t("settings.scriptsDirLabel")}
                    theme={theme}
                    style={{ flex: 1, minWidth: 150, maxWidth: 240 }}
                  />
                </View>
              </View>
            </View>
          </View>

          <View style={{ display: activeTab === "connections" ? "flex" : "none", gap: 14 }}>
            <TriggerConnectionsCard
              open={open}
              hostId={hostId}
              connections={triggerConnections}
              theme={theme}
              onMutated={onSaved}
              onEditingChange={(next) => {
                setConnectionEditing(next);
                if (!next) {
                  setValidationError((prev) => (prev === t("settings.error.unsavedConnection") ? null : prev));
                }
              }}
            />
          </View>

          <View style={{ display: activeTab === "advanced" ? "flex" : "none", gap: 14 }}>
            <View style={{ gap: 6 }}>
              <SectionHeading label={t("settings.retentionSection")} theme={theme} />
              <View style={{ ...form.card, overflow: "hidden" }}>
                <PresetNumberRow
                  label={t("settings.catchUpLabel")}
                  summary={catchUpSummary.text}
                  invalid={catchUpSummary.invalid}
                  rangeHint={`${CATCHUP_RANGE[0]}–${CATCHUP_RANGE[1]}`}
                  value={values.catchUpMinutes}
                  presets={CATCHUP_PRESETS.map((v) => ({
                    value: v,
                    label: v === 0 ? t("settings.preset.off") : t("settings.unit.hours", { count: v / 60 }),
                  }))}
                  customPlaceholder={t("settings.preset.minutesPlaceholder")}
                  accessibilityLabel={t("settings.catchUpField")}
                  onChange={(catchUpMinutes) => updateForm({ catchUpMinutes })}
                  theme={theme}
                />
                <PresetNumberRow
                  topBorder
                  label={t("settings.maxRunsLabel")}
                  summary={maxRunsSummary.text}
                  invalid={maxRunsSummary.invalid}
                  rangeHint={`${MAX_RUNS_RANGE[0]}–${MAX_RUNS_RANGE[1]}`}
                  value={values.maxRunsPerJob}
                  presets={MAX_RUNS_PRESETS.map((v) => ({ value: v, label: t("settings.unit.runs", { count: v }) }))}
                  customPlaceholder={t("settings.preset.customPlaceholder")}
                  accessibilityLabel={t("settings.maxRunsField")}
                  onChange={(maxRunsPerJob) => updateForm({ maxRunsPerJob })}
                  theme={theme}
                />
                <PresetNumberRow
                  topBorder
                  label={t("settings.deletedRetentionLabel")}
                  summary={retentionSummary.text}
                  invalid={retentionSummary.invalid}
                  rangeHint={`${RETENTION_RANGE[0]}–${RETENTION_RANGE[1]}`}
                  value={values.deletedJobRunRetentionDays}
                  presets={RETENTION_PRESETS.map((v) => ({ value: v, label: t("settings.unit.days", { count: v }) }))}
                  customPlaceholder={t("settings.preset.daysPlaceholder")}
                  accessibilityLabel={t("settings.deletedRetentionField")}
                  onChange={(deletedJobRunRetentionDays) => updateForm({ deletedJobRunRetentionDays })}
                  theme={theme}
                />
              </View>
            </View>

            {channels.length > 0 ? (
              <View style={{ gap: 6 }}>
                <SectionHeading label={t("settings.channelsSection")} theme={theme} />
                <View style={{ ...form.card, overflow: "hidden" }}>
                  {channels.map((ch, idx) => {
                    const paseoAvailable = ch.available ?? true;
                    return (
                    <View
                      key={ch.id}
                      style={{
                        ...rowStyle,
                        paddingVertical: 11,
                        gap: 8,
                        borderTopWidth: idx > 0 ? 1 : 0,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      {ch.id === PASEO_NOTIFIER_CHANNEL_ID ? (
                        <>
                          <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
                              {t("settings.channelPaseoLabel")}
                            </Text>
                            <Text
                              style={{
                                color: paseoAvailable ? theme.colors.foregroundMuted : theme.colors.statusWarning,
                                fontSize: 11,
                                lineHeight: 16,
                              }}
                            >
                              {paseoAvailable
                                ? t("settings.channelPaseoDesc")
                                : t("settings.channelPaseoUnavailableHint")}
                            </Text>
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                            <ActionButton
                              label={testingPush ? t("settings.channelPaseoTesting") : t("settings.channelPaseoTest")}
                              icon="Bell"
                              disabled={!paseoAvailable || testingPush || !values.paseoNotificationsEnabled}
                              onPress={() => void handleTestPush()}
                              theme={theme}
                            />
                            <ToggleSwitch
                              value={paseoAvailable ? values.paseoNotificationsEnabled : false}
                              disabled={!paseoAvailable}
                              onToggle={() =>
                                updateForm({ paseoNotificationsEnabled: !values.paseoNotificationsEnabled })
                              }
                              theme={theme}
                              accessibilityLabel={t("settings.channelPaseoLabel")}
                            />
                          </View>
                        </>
                      ) : (
                        <>
                          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500", flexShrink: 1 }}>
                            {ch.id === HISTORY_NOTIFIER_CHANNEL_ID ? t("settings.channelHistoryLabel") : ch.label}
                          </Text>
                          <Text
                            style={{
                              color: ch.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                              fontSize: 12,
                              flexShrink: 1,
                            }}
                          >
                            {ch.enabled ? t("settings.channelEnabled") : t("settings.channelDisabled")}
                          </Text>
                        </>
                      )}
                    </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <SectionHeading label={t("settings.statusSection")} theme={theme} />
              <View style={{ ...form.card, overflow: "hidden" }}>
                <View style={{ ...rowStyle, paddingVertical: 11, gap: 8 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
                    {t("settings.daemonLabel")}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                    <Icon
                      name={daemonConnected ? "CheckCircle2" : "AlertCircle"}
                      size={13}
                      color={daemonConnected ? theme.colors.statusSuccess : theme.colors.statusWarning}
                    />
                    <Text
                      style={{
                        color: daemonConnected ? theme.colors.statusSuccess : theme.colors.statusWarning,
                        fontSize: 12,
                        flexShrink: 1,
                      }}
                    >
                      {daemonConnected
                        ? t("settings.daemonConnected")
                        : daemonError
                          ? t("settings.daemonWaitingWithError", { error: daemonError })
                          : t("settings.daemonWaiting")}
                    </Text>
                  </View>
                </View>
              </View>
            </View>
          </View>
        </ScrollView>

        {validationError ? (
          <View
            style={{
              paddingHorizontal: 18,
              paddingVertical: 8,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{validationError}</Text>
          </View>
        ) : null}

        <ModalFooterActions
          cancelLabel={showConnectionsDoneOnly ? t("common.done") : t("common.cancel")}
          submitLabel={showConnectionsDoneOnly ? undefined : saving ? t("common.saving") : t("common.save")}
          saving={saving}
          onCancel={
            showConnectionsDoneOnly
              ? () => {
                  if (!guardConnectionEditing()) onOpenChange(false);
                }
              : () => onOpenChange(false)
          }
          onSubmit={showConnectionsDoneOnly ? undefined : handleSave}
          theme={theme}
          style={{
            paddingHorizontal: 18,
            paddingVertical: 12,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
          leading={
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <Icon
                name={daemonConnected ? "CheckCircle2" : "AlertCircle"}
                size={13}
                color={daemonConnected ? theme.colors.statusSuccess : theme.colors.statusWarning}
              />
              <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}>
                {daemonConnected ? t("settings.daemonConnected") : t("settings.daemonWaiting")}
              </Text>
            </View>
          }
        />
        </OverlayHost>
      </Modal.Content>
    </Modal>
  );
}
