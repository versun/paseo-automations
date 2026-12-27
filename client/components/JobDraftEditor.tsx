import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import { resolveCleanLaunchProfile } from "../../shared/clean-launch";
import { saveJobRpc } from "../../shared/rpc";
import { formatScheduleHuman, isValidTimeZone } from "../../shared/schedule-time";
import {
  MAX_EXECUTION_TIMEOUT_SEC,
  MIN_AGENT_TIMEOUT_SEC,
  MIN_PRE_RUN_TIMEOUT_SEC,
  MIN_SCRIPT_TIMEOUT_SEC,
  hasPersistentSessionConfigChanged,
  isEventJob,
  resolveEffectiveSilentWhenIdle,
  type AutomationJob,
  type NotifyPolicy,
  type PluginSettings,
} from "../../shared/schema";
import type { TriggerConnection } from "../../shared/trigger";
import { useAppTranslation } from "../messages";
import { AgentModelPicker } from "./AgentModelPicker";
import {
  buildFormState,
  canAllowPastOnce,
  composeValidatedDraft,
  didPersistentSessionReset,
  formatTimeoutSecHint,
  isNotifyEnabled,
  parseCommaList,
  parseStrictInt,
  resolveDisplayPollMinutes,
  resolveScheduleRule,
  runDraftFlush,
  snapshotDraft,
  toggleNotifyPolicy,
  validateTriggerConfig,
  type ComposedDraft,
  type EditorFormState,
  type SchedulePreset,
  type TextFieldKey,
} from "./draft-helpers";
import {
  ChipButton,
  CompactTextInput,
  createFormStyles,
  errorMessage,
  formatMinutePreset,
  TimeZoneSelect,
  ToggleSwitch,
} from "./primitives";
import { TriggerFilterFields, TriggerScheduleFields } from "./TriggerScheduleFields";

export {
  parseCommaList,
  resolveDisplayPollMinutes,
  validateTriggerConfig,
  type EditorFormState,
  type SchedulePreset,
};

export type PaseoPushState = "enabled" | "disabled" | "unavailable";

const WEEKDAYS = [
  { labelKey: "editor.weekday.d1", value: 1 },
  { labelKey: "editor.weekday.d2", value: 2 },
  { labelKey: "editor.weekday.d3", value: 3 },
  { labelKey: "editor.weekday.d4", value: 4 },
  { labelKey: "editor.weekday.d5", value: 5 },
  { labelKey: "editor.weekday.d6", value: 6 },
  { labelKey: "editor.weekday.d0", value: 0 },
] as const;

const INTERVAL_PRESETS = [15, 30, 60, 120] as const;
const ALL_PRESETS = [
  ["daily", "editor.preset.daily"],
  ["weekly", "editor.preset.weekly"],
  ["interval", "editor.preset.interval"],
  ["once", "editor.preset.once"],
  ["cron", "editor.preset.cron"],
  ["trigger", "editor.preset.trigger"],
] as const;
const EXECUTION_MODES = [
  ["script", "Terminal", "editor.modeScript"],
  ["agent", "Sparkles", "editor.modeAgent"],
] as const;
const SESSION_MODES = [
  ["fresh", "editor.sessionShort.fresh"],
  ["reuse_own", "editor.sessionShort.reuse_own"],
  ["existing_agent", "editor.sessionShort.existing_agent"],
] as const;
const ISOLATION_MODES = [
  ["local", "editor.isolation.local"],
  ["worktree", "editor.isolation.worktree"],
] as const;

export interface JobDraftForm {
  values: EditorFormState;
  valuesRef: React.MutableRefObject<EditorFormState>;
  entity: AutomationJob | null;
  entityRef: React.MutableRefObject<AutomationJob | null>;
  isTriggerMode: boolean;
  dirty: boolean;
  dirtyRef: React.MutableRefObject<boolean>;
  saving: boolean;
  patchValues: (patch: Partial<EditorFormState>) => void;
  setField: <K extends keyof EditorFormState>(key: K, value: EditorFormState[K]) => void;
  bindText: (key: TextFieldKey) => (text: string) => void;
  handleSelectPreset: (nextPreset: SchedulePreset) => void;
  validate: () => ComposedDraft;
  save: (opts?: { silent?: boolean }) => Promise<boolean>;
  flush: () => void;
  discard: () => void;
  scheduleResult: ReturnType<typeof resolveScheduleRule>;
  effectiveTimeZone: string;
  timeZoneInvalid: boolean;
  selectedConnection: TriggerConnection | null;
  activeTriggerProvider: TriggerConnection["provider"];
  willResetPersistentSession: boolean;
}

function TimeoutSecondsInput({
  value,
  onChangeText,
  minSec,
  maxSec,
  accessibilityLabel,
  theme,
}: {
  value: string;
  onChangeText: (text: string) => void;
  minSec: number;
  maxSec: number;
  accessibilityLabel: string;
  theme: PluginTheme;
}) {
  const hint = formatTimeoutSecHint(value, minSec, maxSec);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <CompactTextInput
        numeric
        value={value}
        onChangeText={onChangeText}
        accessibilityLabel={accessibilityLabel}
        theme={theme}
        style={{ width: 82 }}
      />
      {hint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

/**
 * Modeless draft state for one entity (or a new creation when entity is null).
 * Re-init is guarded per entity key so background snapshot refreshes never
 * clobber in-progress edits; dirty tracking is exact snapshot comparison.
 */
export function useJobDraftForm({
  entity,
  initialPreset,
  connections,
  defaultTimeZone,
  creation,
  restoredDraft,
  isFlushSuppressed,
  onSaved,
  onAbandoned,
}: {
  entity: AutomationJob | null;
  initialPreset?: SchedulePreset;
  connections: TriggerConnection[];
  defaultTimeZone: string;
  creation?: boolean;
  /** A draft parked by a previous flush whose save failed or was invalid; restored once at init. */
  restoredDraft?: EditorFormState | null;
  /** Optional predicate checked before/during flush so deleted entities are never resurrected or parked. */
  isFlushSuppressed?: () => boolean;
  onSaved?: (job: AutomationJob) => void;
  /** Flush could not save this draft (invalid input or RPC failure) — the pane is about to die, so the parent parks it for restore. */
  onAbandoned?: (values: EditorFormState, opts: { invalid: boolean }) => void;
}): JobDraftForm {
  const { t, locale } = useAppTranslation();
  const toast = useToast();
  const saveJobRpc_ = useRpc(saveJobRpc);

  const initKey = creation
    ? `__new__:${initialPreset ?? "daily"}`
    : entity
      ? `job:${entity.id}`
      : "__none__";

  const deriveFromEntity = (ent: AutomationJob | null) =>
    buildFormState(ent, defaultTimeZone, connections, initialPreset);

  const [initialState] = useState(() => {
    const derived = deriveFromEntity(entity);
    return {
      values: restoredDraft ?? derived,
      baseline: snapshotDraft(derived),
    };
  });
  const [values, setValues] = useState<EditorFormState>(initialState.values);
  const [baseline, setBaseline] = useState<string>(initialState.baseline);
  const [saving, setSaving] = useState(false);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const entityRef = useRef(entity);
  entityRef.current = entity;
  const baselineRef = useRef<string>(initialState.baseline);
  const setBaselineSnapshot = (snap: string) => {
    baselineRef.current = snap;
    setBaseline(snap);
  };
  const initializedKeyRef = useRef<string>(initKey);
  const savingRef = useRef(false);
  const isFlushSuppressedRef = useRef(isFlushSuppressed);
  isFlushSuppressedRef.current = isFlushSuppressed;
  const onAbandonedRef = useRef(onAbandoned);
  onAbandonedRef.current = onAbandoned;
  // Promise + exact snapshot of the in-flight save, so flush can wait for it
  // and tell whether input continued after it was submitted.
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const saveSubmittedSnapshotRef = useRef<string | null>(null);

  useEffect(() => {
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    const entityDerived = deriveFromEntity(entity);
    const next = restoredDraft ?? entityDerived;
    setBaselineSnapshot(snapshotDraft(entityDerived));
    valuesRef.current = next;
    setValues(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initKey, defaultTimeZone, connections]);

  // When the live entity object is replaced (external edit, or the flush save
  // landing after a fast switch back) and the user has no local edits,
  // re-derive so the form never edits a stale snapshot.
  const entityRefPrevRef = useRef(entity);
  useEffect(() => {
    if (entityRefPrevRef.current === entity) return;
    entityRefPrevRef.current = entity;
    if (snapshotDraft(valuesRef.current) !== baselineRef.current) return;
    const next = deriveFromEntity(entity);
    const nextSnap = snapshotDraft(next);
    if (nextSnap === snapshotDraft(valuesRef.current)) {
      if (nextSnap !== baselineRef.current) setBaselineSnapshot(nextSnap);
      return;
    }
    setBaselineSnapshot(nextSnap);
    valuesRef.current = next;
    setValues(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entity, defaultTimeZone, connections]);

  // Connections can load after the form initializes; backfill the default once for triggers.
  useEffect(() => {
    if (values.preset !== "trigger" || values.triggerConnectionId || connections.length === 0) return;
    const wasClean = snapshotDraft(valuesRef.current) === baselineRef.current;
    const next = { ...valuesRef.current, triggerConnectionId: connections[0]!.id };
    if (wasClean) setBaselineSnapshot(snapshotDraft(next));
    valuesRef.current = next;
    setValues(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.preset, values.triggerConnectionId, connections]);

  const patchValues = (patch: Partial<EditorFormState>) => setValues((prev) => ({ ...prev, ...patch }));
  const setField = <K extends keyof EditorFormState>(key: K, value: EditorFormState[K]) => patchValues({ [key]: value } as Partial<EditorFormState>);
  const bindText = (key: TextFieldKey) => (text: string) => patchValues({ [key]: text } as Partial<EditorFormState>);

  const dirty = useMemo(() => snapshotDraft(values) !== baseline, [values, baseline]);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const isTriggerMode = values.preset === "trigger";
  const effectiveTimeZone = values.timeZone.trim() || defaultTimeZone;
  const timeZoneInvalid = !isValidTimeZone(effectiveTimeZone);
  const selectedConnection = connections.find((c) => c.id === values.triggerConnectionId) ?? null;
  const activeTriggerProvider =
    selectedConnection?.provider ?? (entity && isEventJob(entity) ? entity.schedule.provider : "github");

  const scheduleResult = useMemo(
    () =>
      resolveScheduleRule(
        values,
        effectiveTimeZone,
        timeZoneInvalid,
        canAllowPastOnce(entity),
        t,
        locale,
      ),
    [values, effectiveTimeZone, timeZoneInvalid, entity, t, locale],
  );

  const validate = (): ComposedDraft =>
    composeValidatedDraft(valuesRef.current, entityRef.current, {
      connections,
      defaultTimeZone,
      t,
      locale,
    });

  const discard = () => {
    const next = deriveFromEntity(entityRef.current);
    setBaselineSnapshot(snapshotDraft(next));
    valuesRef.current = next;
    setValues(next);
  };

  const save = (opts?: { silent?: boolean }): Promise<boolean> => {
    if (savePromiseRef.current) return savePromiseRef.current;
    const result = validate();
    if (!result.ok) {
      if (!opts?.silent) toast.error(result.error);
      return Promise.resolve(false);
    }
    const editingSource = entityRef.current;
    // Snapshot at submit time — input typed while the RPC is in flight must
    // stay dirty so a later flush saves it again.
    const submittedSnapshot = snapshotDraft(valuesRef.current);
    saveSubmittedSnapshotRef.current = submittedSnapshot;
    savingRef.current = true;
    setSaving(true);
    const promise = (async (): Promise<boolean> => {
      try {
        const { job } = await saveJobRpc_({ draft: result.draft });
        toast.show(
          didPersistentSessionReset(editingSource, job)
            ? t("editor.updatedSessionResetToast")
            : editingSource
              ? t("editor.updatedToast")
              : t("editor.createdToast"),
          { variant: "success" },
        );
        setBaselineSnapshot(submittedSnapshot);
        onSaved?.(job);
        return true;
      } catch (error) {
        if (!opts?.silent) toast.error(errorMessage(error));
        return false;
      } finally {
        savingRef.current = false;
        savePromiseRef.current = null;
        setSaving(false);
      }
    })();
    savePromiseRef.current = promise;
    return promise;
  };

  /**
   * Flush before the pane dies (entity switch, close, host switch, unmount):
   * silently save a valid dirty draft; wait out an in-flight save and save
   * again if input continued after it. Anything that cannot be saved is handed
   * to onAbandoned so the parent can park it for restore — nothing is ever
   * silently lost.
   */
  const flushingRef = useRef(false);
  const flush = (): void => {
    if (flushingRef.current || isFlushSuppressedRef.current?.()) return;
    if (snapshotDraft(valuesRef.current) === baselineRef.current) return;
    flushingRef.current = true;
    void runDraftFlush({
      isSuppressed: () => Boolean(isFlushSuppressedRef.current?.()),
      getValues: () => valuesRef.current,
      getBaseline: () => baselineRef.current,
      snapshotOf: snapshotDraft,
      getInFlightSave: () => savePromiseRef.current,
      getSubmittedSnapshot: () => saveSubmittedSnapshotRef.current,
      validate,
      saveSilent: () => save({ silent: true }),
      onAbandoned: (abandonedValues, opts) => onAbandonedRef.current?.(abandonedValues, opts),
    }).finally(() => {
      flushingRef.current = false;
    });
  };

  const handleSelectPreset = (nextPreset: SchedulePreset) => {
    setValues((prev) => {
      let cronExprNext = prev.cronExpr;
      if (nextPreset === "cron" && (prev.preset === "daily" || prev.preset === "weekly")) {
        const h = parseStrictInt(prev.hour, "", 0, 23, t);
        const m = parseStrictInt(prev.minute, "", 0, 59, t);
        if (h.ok && m.ok) cronExprNext = `${m.value} ${h.value} * * ${prev.preset === "weekly" ? prev.weekday : "*"}`;
      }
      const nextMode =
        nextPreset === "trigger" && prev.preset !== "trigger" && !entityRef.current && !prev.scriptCommand.trim()
          ? "agent"
          : prev.mode;
      const nextConnectionId =
        nextPreset === "trigger" && !prev.triggerConnectionId
          ? connections[0]?.id ?? ""
          : prev.triggerConnectionId;
      return {
        ...prev,
        preset: nextPreset,
        cronExpr: cronExprNext,
        mode: nextMode,
        triggerConnectionId: nextConnectionId,
      };
    });
  };

  const effectiveSilentWhenIdle =
    isNotifyEnabled(values.notifyPolicy) && values.agentSessionMode !== "existing_agent"
      ? values.silentWhenIdle
      : false;
  const willResetPersistentSession = Boolean(
    entityRef.current?.persistentAgentId &&
      values.mode === "agent" &&
      values.agentSessionMode === "reuse_own" &&
      hasPersistentSessionConfigChanged(
        entityRef.current.agent
          ? { ...entityRef.current.agent, silentWhenIdle: resolveEffectiveSilentWhenIdle(entityRef.current) }
          : entityRef.current.agent,
        {
          cwd: values.agentCwd,
          provider: values.agentProvider,
          model: values.agentModel,
          thinking: values.agentThinking,
          modeId: values.agentModeId,
          silentWhenIdle: effectiveSilentWhenIdle,
          allowSelfDelete: values.agentAllowSelfDelete,
          cleanLaunch: values.agentCleanLaunch,
        },
      ),
  );

  return {
    values,
    valuesRef,
    entity,
    entityRef,
    isTriggerMode,
    dirty,
    dirtyRef,
    saving,
    patchValues,
    setField,
    bindText,
    handleSelectPreset,
    validate,
    save,
    flush,
    discard,
    scheduleResult,
    effectiveTimeZone,
    timeZoneInvalid,
    selectedConnection,
    activeTriggerProvider,
    willResetPersistentSession,
  };
}

// ---------------------------------------------------------------------------
// Presentational pieces shared by the detail pane and the creation pane
// ---------------------------------------------------------------------------

function FieldRow({
  label,
  theme,
  wrap,
  dimmed,
  gap = 10,
  style,
  children,
}: {
  label: string;
  theme: PluginTheme;
  wrap?: boolean;
  dimmed?: boolean;
  gap?: number;
  style?: ViewStyle;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap },
        wrap ? { flexWrap: "wrap" } : undefined,
        style,
      ]}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1, opacity: dimmed ? 0.45 : 1 }}>
        {label}
      </Text>
      {children}
    </View>
  );
}

export function DraftModeSeg({
  form,
  theme,
  disabled = false,
}: {
  form: JobDraftForm;
  theme: PluginTheme;
  disabled?: boolean;
}) {
  const { t } = useAppTranslation();
  return (
    <View style={{ flexDirection: "row", backgroundColor: theme.colors.surface2, borderRadius: 8, padding: 3, gap: 2, flexShrink: 0 }}>
      {EXECUTION_MODES.map(([modeKey, iconName, labelKey]) => {
        const active = form.values.mode === modeKey;
        const fg = active ? theme.colors.foreground : theme.colors.foregroundMuted;
        return (
          <Pressable
            key={modeKey}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            disabled={disabled}
            onPress={() => form.setField("mode", modeKey)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: active ? theme.colors.surface0 : "transparent",
              borderWidth: active ? 1 : 0,
              borderColor: theme.colors.border,
              opacity: disabled ? 0.5 : 1,
            }}
          >
            <Icon name={iconName} size={12} color={fg} />
            <Text style={{ fontSize: 11, fontWeight: active ? "600" : "500", color: fg }}>{t(labelKey)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function DraftTitleInput({
  form,
  theme,
  style,
}: {
  form: JobDraftForm;
  theme: PluginTheme;
  style?: TextStyle;
}) {
  const { t } = useAppTranslation();
  return (
    <TextInput
      value={form.values.name}
      onChangeText={form.bindText("name")}
      placeholder={form.isTriggerMode ? t("triggers.editor.namePlaceholder") : t("editor.namePlaceholder")}
      placeholderTextColor={theme.colors.foregroundMuted}
      accessibilityLabel={form.isTriggerMode ? t("triggers.editor.namePlaceholder") : t("editor.namePlaceholder")}
      style={[
        {
          flex: 1,
          minWidth: 0,
          color: theme.colors.foreground,
          fontSize: 17,
          fontWeight: "600",
          paddingVertical: 2,
          paddingHorizontal: 0,
        },
        style,
      ]}
    />
  );
}

export function DraftNotesInput({ form, theme }: { form: JobDraftForm; theme: PluginTheme }) {
  const { t } = useAppTranslation();
  // The input stays while focused even when empty (mid-edit); once blurred and
  // empty it collapses back to the "+ notes" affordance, so discarding edits
  // restores the original read-only shape.
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  if (open || focused || form.values.notes.trim().length > 0) {
    return (
      <TextInput
        value={form.values.notes}
        onChangeText={form.bindText("notes")}
        placeholder={t("editor.notesPlaceholder")}
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel={t("editor.notesPlaceholder")}
        autoFocus={open}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setOpen(false);
        }}
        style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 1, paddingHorizontal: 0 }}
      />
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("editor.addNotes")}
      onPress={() => setOpen(true)}
      style={{ alignSelf: "flex-start", paddingVertical: 1 }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("editor.addNotes")}</Text>
    </Pressable>
  );
}

export function DraftScheduleEditor({
  form,
  theme,
  connections,
  onOpenSettings,
  trailing,
}: {
  form: JobDraftForm;
  theme: PluginTheme;
  connections: TriggerConnection[];
  onOpenSettings: () => void;
  trailing?: ReactNode;
}) {
  const { t, locale } = useAppTranslation();
  const formStyle = createFormStyles(theme);
  const values = form.values;
  const showTzControl = values.preset === "daily" || values.preset === "weekly" || values.preset === "cron";
  const scheduleError = form.scheduleResult.ok ? null : form.scheduleResult.error;
  const timePartStyle = {
    width: 34,
    paddingHorizontal: 0,
    paddingVertical: 5,
    textAlign: "center" as const,
    color: theme.colors.foreground,
    fontSize: 13,
    fontWeight: "600" as const,
  };

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
          {ALL_PRESETS.map(([key, labelKey]) => (
            <ChipButton
              key={key}
              label={t(labelKey)}
              active={values.preset === key}
              onPress={() => form.handleSelectPreset(key)}
              theme={theme}
            />
          ))}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {showTzControl ? <DraftTimeZoneSelect form={form} theme={theme} /> : null}
          {trailing}
        </View>
      </View>

      {values.preset === "daily" || values.preset === "weekly" ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {values.preset === "weekly" ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
              {WEEKDAYS.map((d) => (
                <ChipButton
                  key={d.value}
                  label={t(d.labelKey)}
                  active={values.weekday === d.value}
                  onPress={() => form.setField("weekday", d.value)}
                  theme={theme}
                  style={{ minWidth: 30, paddingHorizontal: 0, alignItems: "center" }}
                />
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: theme.colors.surface2, borderRadius: 8, paddingHorizontal: 4 }}>
            <TextInput
              value={values.hour}
              onChangeText={form.bindText("hour")}
              keyboardType="numeric"
              maxLength={2}
              placeholder="09"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel={t("editor.field.hour")}
              style={timePartStyle}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" }}>:</Text>
            <TextInput
              value={values.minute}
              onChangeText={form.bindText("minute")}
              keyboardType="numeric"
              maxLength={2}
              placeholder="00"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel={t("editor.field.minute")}
              style={timePartStyle}
            />
          </View>
        </View>
      ) : null}

      {values.preset === "interval" ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={formStyle.inlineLabel}>{t("editor.intervalPrefix")}</Text>
            <CompactTextInput numeric value={values.intervalMinutes} onChangeText={form.bindText("intervalMinutes")} placeholder="30" theme={theme} style={{ width: 64 }} />
            <Text style={formStyle.inlineLabel}>{t("editor.intervalSuffix")}</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
            {INTERVAL_PRESETS.map((min) => (
              <ChipButton
                key={min}
                size="sm"
                label={formatMinutePreset(min)}
                active={values.intervalMinutes.trim() === String(min)}
                onPress={() => form.setField("intervalMinutes", String(min))}
                theme={theme}
                style={{ paddingHorizontal: 7 }}
              />
            ))}
          </View>
        </View>
      ) : null}

      {values.preset === "once" ? (
        <CompactTextInput value={values.onceText} onChangeText={form.bindText("onceText")} placeholder="2026-12-15T09:00:00+08:00" theme={theme} />
      ) : null}
      {values.preset === "cron" ? (
        <CompactTextInput code value={values.cronExpr} onChangeText={form.bindText("cronExpr")} placeholder="0 9 * * *" theme={theme} />
      ) : null}

      {form.isTriggerMode ? (
        <TriggerScheduleFields
          values={values}
          connections={connections}
          activeProvider={form.activeTriggerProvider}
          theme={theme}
          onChange={form.patchValues}
          onOpenSettings={onOpenSettings}
        />
      ) : scheduleError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{scheduleError}</Text>
      ) : values.preset === "cron" && form.scheduleResult.ok && form.scheduleResult.rule ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {formatScheduleHuman(form.scheduleResult.rule, form.effectiveTimeZone, locale)}
        </Text>
      ) : null}
    </View>
  );
}

function DraftTimeZoneSelect({ form, theme }: { form: JobDraftForm; theme: PluginTheme }) {
  const { t } = useAppTranslation();
  return (
    <TimeZoneSelect
      compact
      value={form.effectiveTimeZone}
      onValueChange={(timeZone) => form.setField("timeZone", timeZone)}
      active
      invalid={form.timeZoneInvalid}
      accessibilityLabel={t("settings.defaultTimeZoneLabel")}
      theme={theme}
      t={t}
      style={{ maxWidth: 180 }}
    />
  );
}

export function DraftExecutionInput({
  form,
  theme,
  minHeight,
}: {
  form: JobDraftForm;
  theme: PluginTheme;
  minHeight?: number;
}) {
  const { t } = useAppTranslation();
  const isScript = form.values.mode === "script";
  return (
    <TextInput
      key={form.values.mode}
      value={isScript ? form.values.scriptCommand : form.values.agentPrompt}
      onChangeText={form.bindText(isScript ? "scriptCommand" : "agentPrompt")}
      placeholder={isScript ? t("editor.scriptCommandPlaceholder") : t("editor.agentPromptPlaceholder")}
      placeholderTextColor={theme.colors.foregroundMuted}
      multiline
      autoCapitalize={isScript ? "none" : "sentences"}
      autoCorrect={!isScript}
      accessibilityLabel={isScript ? t("editor.scriptCommandPlaceholder") : t("editor.agentPromptPlaceholder")}
      style={{
        ...createFormStyles(theme).input,
        minHeight: minHeight ?? (isScript ? 92 : 110),
        paddingVertical: 9,
        textAlignVertical: "top",
        fontFamily: isScript ? "monospace" : undefined,
        fontSize: 12,
        lineHeight: 18,
      }}
    />
  );
}

export function DraftAdvancedPanel({
  form,
  theme,
  hostId,
  defaultAgent,
  scriptsDir,
  paseoPushState,
}: {
  form: JobDraftForm;
  theme: PluginTheme;
  hostId: string;
  defaultAgent: PluginSettings["defaultAgent"];
  scriptsDir: string;
  paseoPushState: PaseoPushState;
}) {
  const { t } = useAppTranslation();
  const formStyle = createFormStyles(theme);
  const values = form.values;
  const isExistingSession = values.agentSessionMode === "existing_agent";
  const isFreshSession = values.agentSessionMode === "fresh";
  const isWorktree = isFreshSession && values.agentIsolation === "worktree";
  const effectiveCleanProvider = values.agentProvider.trim() || defaultAgent.provider.trim();
  const cleanLaunchProfile = resolveCleanLaunchProfile(effectiveCleanProvider);
  const cleanLaunchHint =
    values.mode !== "agent" || isExistingSession || !values.agentCleanLaunch
      ? null
      : cleanLaunchProfile?.level === "full"
        ? t("editor.cleanLaunchHintFull", { flags: cleanLaunchProfile.flagsSummary })
        : cleanLaunchProfile
          ? t("editor.cleanLaunchHintPartial", { flags: cleanLaunchProfile.flagsSummary })
          : effectiveCleanProvider
            ? t("editor.cleanLaunchHintGeneric")
            : t("editor.cleanLaunchHintAuto");
  const notifyEnabled = isNotifyEnabled(values.notifyPolicy);
  const notifyWarning = !notifyEnabled
    ? null
    : paseoPushState === "unavailable"
      ? t("editor.notifyHostUnavailableWarning")
      : paseoPushState === "disabled"
        ? t("editor.notifyGlobalDisabledWarning")
        : null;

  return (
    <View style={{ gap: 10 }}>
      {form.isTriggerMode ? (
        <>
          <TriggerFilterFields values={values} theme={theme} onChange={form.patchValues} />
          <View style={{ height: 1, backgroundColor: theme.colors.border }} />
        </>
      ) : null}

      {values.mode === "script" ? (
        <>
          <FieldRow label={t("editor.scriptCwdLabel")} theme={theme}>
            <CompactTextInput
              code
              value={values.scriptCwd}
              onChangeText={form.bindText("scriptCwd")}
              placeholder={scriptsDir}
              theme={theme}
              style={{ flex: 1, maxWidth: "68%" }}
            />
          </FieldRow>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            <FieldRow label={t("editor.timeoutSecLabel")} theme={theme} gap={8} style={{ flex: 1, minWidth: 180 }}>
              <TimeoutSecondsInput
                value={values.scriptTimeoutSec}
                onChangeText={form.bindText("scriptTimeoutSec")}
                minSec={MIN_SCRIPT_TIMEOUT_SEC}
                maxSec={MAX_EXECUTION_TIMEOUT_SEC}
                accessibilityLabel={t("editor.field.scriptTimeout")}
                theme={theme}
              />
            </FieldRow>
            <FieldRow label={t("editor.skipExitCodesLabel")} theme={theme} gap={8} style={{ flex: 1, minWidth: 140 }}>
              <CompactTextInput
                value={values.skipExitCodesText}
                onChangeText={form.bindText("skipExitCodesText")}
                placeholder="2"
                accessibilityLabel={t("editor.skipExitCodesLabel")}
                theme={theme}
                style={{ width: 68, textAlign: "center" }}
              />
            </FieldRow>
          </View>
          <CompactTextInput
            code
            multiline
            value={values.scriptArgsText}
            onChangeText={form.bindText("scriptArgsText")}
            placeholder={t("editor.scriptArgsPlaceholder")}
            theme={theme}
            style={{ minHeight: 50 }}
          />
        </>
      ) : (
        <>
          <FieldRow label={t("editor.sessionModeLabel")} theme={theme} wrap gap={8}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
              {SESSION_MODES.map(([modeKey, labelKey]) => (
                <ChipButton
                  key={modeKey}
                  label={t(labelKey)}
                  active={values.agentSessionMode === modeKey}
                  onPress={() => form.setField("agentSessionMode", modeKey)}
                  theme={theme}
                />
              ))}
            </View>
          </FieldRow>

          {isExistingSession ? (
            <>
              <CompactTextInput
                code
                value={values.agentTargetAgentId}
                onChangeText={form.bindText("agentTargetAgentId")}
                placeholder={t("editor.targetAgentIdPlaceholder")}
                theme={theme}
              />
              <FieldRow label={t("editor.timeoutSecLabel")} theme={theme}>
                <TimeoutSecondsInput
                  value={values.agentTimeoutSec}
                  onChangeText={form.bindText("agentTimeoutSec")}
                  minSec={MIN_AGENT_TIMEOUT_SEC}
                  maxSec={MAX_EXECUTION_TIMEOUT_SEC}
                  accessibilityLabel={t("editor.field.agentTimeout")}
                  theme={theme}
                />
              </FieldRow>
            </>
          ) : (
            <>
              <AgentModelPicker
                compact
                scope="job"
                hostId={hostId}
                open
                provider={values.agentProvider}
                model={values.agentModel}
                thinking={values.agentThinking}
                modeId={values.agentModeId}
                defaultAgent={defaultAgent}
                onChange={(next) =>
                  form.patchValues({
                    agentProvider: next.provider,
                    agentModel: next.model,
                    agentThinking: next.thinking,
                    agentModeId: next.modeId ?? "",
                  })
                }
                theme={theme}
              />
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <CompactTextInput
                  code
                  value={values.agentCwd}
                  onChangeText={form.bindText("agentCwd")}
                  placeholder={isWorktree ? t("editor.agentWorktreeCwdPlaceholder") : t("editor.agentCwdPlaceholder")}
                  theme={theme}
                  style={{ flex: 1, minWidth: 140 }}
                />
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={formStyle.inlineLabel}>{t("editor.timeoutSecLabel")}</Text>
                  <TimeoutSecondsInput
                    value={values.agentTimeoutSec}
                    onChangeText={form.bindText("agentTimeoutSec")}
                    minSec={MIN_AGENT_TIMEOUT_SEC}
                    maxSec={MAX_EXECUTION_TIMEOUT_SEC}
                    accessibilityLabel={t("editor.field.agentTimeout")}
                    theme={theme}
                  />
                </View>
              </View>
              <FieldRow label={t("editor.isolationLabel")} theme={theme} wrap gap={8} dimmed={!isFreshSession}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                  {ISOLATION_MODES.map(([isoKey, labelKey]) => (
                    <ChipButton
                      key={isoKey}
                      label={t(labelKey)}
                      active={isFreshSession ? values.agentIsolation === isoKey : isoKey === "local"}
                      disabled={!isFreshSession}
                      onPress={() => form.setField("agentIsolation", isoKey)}
                      theme={theme}
                    />
                  ))}
                </View>
              </FieldRow>
              {isWorktree ? (
                <FieldRow label={t("editor.baseBranchLabel")} theme={theme}>
                  <CompactTextInput
                    code
                    value={values.agentBaseBranch}
                    onChangeText={form.bindText("agentBaseBranch")}
                    placeholder={t("editor.baseBranchPlaceholder")}
                    accessibilityLabel={t("editor.baseBranchLabel")}
                    theme={theme}
                    style={{ flex: 1, maxWidth: "68%" }}
                  />
                </FieldRow>
              ) : null}
            </>
          )}

          <View style={{ gap: 8 }}>
            <CompactTextInput
              code
              value={values.preRunCommand}
              onChangeText={form.bindText("preRunCommand")}
              placeholder={t("editor.preRunCommandPlaceholder")}
              theme={theme}
            />
            {values.preRunCommand.trim() ? (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={formStyle.inlineLabel}>{t("editor.timeoutSecLabel")}</Text>
                  <TimeoutSecondsInput
                    value={values.preRunTimeoutSec}
                    onChangeText={form.bindText("preRunTimeoutSec")}
                    minSec={MIN_PRE_RUN_TIMEOUT_SEC}
                    maxSec={MAX_EXECUTION_TIMEOUT_SEC}
                    accessibilityLabel={t("editor.field.preRunTimeout")}
                    theme={theme}
                  />
                </View>
                <ChipButton
                  role="checkbox"
                  size="sm"
                  label={t("editor.preRunInjectOutput")}
                  active={values.preRunInjectOutput}
                  onPress={() => form.setField("preRunInjectOutput", !values.preRunInjectOutput)}
                  theme={theme}
                  style={{ paddingVertical: 6 }}
                />
              </View>
            ) : null}
          </View>
        </>
      )}

      <View style={{ height: 1, backgroundColor: theme.colors.border }} />

      <View style={{ gap: 8 }}>
        <FieldRow label={t("editor.notifyPolicyLabel")} theme={theme}>
          <ToggleSwitch
            value={notifyEnabled}
            onToggle={() => form.setField("notifyPolicy", toggleNotifyPolicy(values.notifyPolicy))}
            theme={theme}
            accessibilityLabel={t("editor.notifyPolicyLabel")}
          />
        </FieldRow>
        {notifyEnabled ? (
          <View
            style={{
              paddingLeft: 12,
              borderLeftWidth: 2,
              borderLeftColor: theme.colors.border,
            }}
          >
            {values.mode === "script" ? (
              <FieldRow label={t("editor.silentWhenIdle")} theme={theme}>
                <ToggleSwitch
                  value={values.skipOnEmptyOutput}
                  onToggle={() => form.setField("skipOnEmptyOutput", !values.skipOnEmptyOutput)}
                  theme={theme}
                  accessibilityLabel={t("editor.silentWhenIdle")}
                />
              </FieldRow>
            ) : (
              <FieldRow label={t("editor.silentWhenIdle")} theme={theme} dimmed={isExistingSession}>
                <ToggleSwitch
                  value={isExistingSession ? false : values.silentWhenIdle}
                  disabled={isExistingSession}
                  onToggle={() => form.setField("silentWhenIdle", !values.silentWhenIdle)}
                  theme={theme}
                  accessibilityLabel={t("editor.silentWhenIdle")}
                />
              </FieldRow>
            )}
          </View>
        ) : null}
        {notifyWarning ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
            {notifyWarning}
          </Text>
        ) : null}
        {values.mode === "agent" ? (
          <>
            <FieldRow label={t("editor.archiveOnFinish")} theme={theme} dimmed={!isFreshSession}>
              <ToggleSwitch
                value={isFreshSession ? values.agentArchiveOnFinish : false}
                disabled={!isFreshSession}
                onToggle={() => form.setField("agentArchiveOnFinish", !values.agentArchiveOnFinish)}
                theme={theme}
                accessibilityLabel={t("editor.archiveOnFinish")}
              />
            </FieldRow>
            <FieldRow label={t("editor.allowSelfDelete")} theme={theme} dimmed={isExistingSession}>
              <ToggleSwitch
                value={isExistingSession ? false : values.agentAllowSelfDelete}
                disabled={isExistingSession}
                onToggle={() => form.setField("agentAllowSelfDelete", !values.agentAllowSelfDelete)}
                theme={theme}
                accessibilityLabel={t("editor.allowSelfDelete")}
              />
            </FieldRow>
            <FieldRow label={t("editor.cleanLaunch")} theme={theme} dimmed={isExistingSession}>
              <ToggleSwitch
                value={isExistingSession ? false : values.agentCleanLaunch}
                disabled={isExistingSession}
                onToggle={() => form.setField("agentCleanLaunch", !values.agentCleanLaunch)}
                theme={theme}
                accessibilityLabel={t("editor.cleanLaunch")}
              />
            </FieldRow>
            {cleanLaunchHint ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
                {cleanLaunchHint}
              </Text>
            ) : null}
          </>
        ) : null}
        {form.willResetPersistentSession ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
            {t("editor.sessionResetOnSaveWarning")}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function AdvancedToggleRow({
  open,
  onToggle,
  notifyPolicy,
  paseoPushState = "enabled",
  theme,
}: {
  open: boolean;
  onToggle: () => void;
  notifyPolicy?: NotifyPolicy;
  paseoPushState?: PaseoPushState;
  theme: PluginTheme;
}) {
  const { t } = useAppTranslation();
  const pushActive = Boolean(notifyPolicy && isNotifyEnabled(notifyPolicy));
  const pushWarn = pushActive && paseoPushState !== "enabled";
  const pillColor = pushActive
    ? pushWarn
      ? theme.colors.statusWarning
      : theme.colors.accent
    : theme.colors.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={t("editor.advancedToggle")}
        onPress={onToggle}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 7,
          backgroundColor: open ? theme.colors.surface2 : "transparent",
        }}
      >
        <Icon name="SlidersHorizontal" size={13} color={open ? theme.colors.foreground : theme.colors.foregroundMuted} />
        <Text style={{ fontSize: 12, fontWeight: "500", color: open ? theme.colors.foreground : theme.colors.foregroundMuted }}>
          {t("editor.advancedToggle")}
        </Text>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={theme.colors.foregroundMuted} />
      </Pressable>
      {notifyPolicy ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("editor.notifyPolicyLabel")}
          onPress={onToggle}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 7,
            backgroundColor: pushActive ? theme.colors.surface2 : "transparent",
          }}
        >
          <Icon name={pushActive ? "Bell" : "BellOff"} size={12} color={pillColor} />
          <Text style={{ fontSize: 11, fontWeight: pushActive ? "500" : "400", color: pillColor }}>
            {pushActive ? t("detail.notifyOn") : t("detail.notifyOff")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
