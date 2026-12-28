import { resolveCleanLaunchProfile } from "../../shared/clean-launch";
import { normalizeAgentModelFields } from "../../shared/provider-models";
import {
  formatDurationMs,
  formatIsoInTimeZone,
  isValidTimeZone,
  validateCronExpression,
  validateOnceTimestamp,
} from "../../shared/schedule-time";
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_PRE_RUN_TIMEOUT_MS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  MAX_EXECUTION_TIMEOUT_SEC,
  MIN_AGENT_TIMEOUT_SEC,
  MIN_PRE_RUN_TIMEOUT_SEC,
  MIN_SCRIPT_TIMEOUT_SEC,
  isEventJob,
  isNotifyEnabled,
  normalizeNotifyPolicy,
  resolveAgentSessionMode,
  resolveAgentWorkspaceIsolation,
  type AgentSessionMode,
  type AgentWorkspaceIsolation,
  type AutomationJob,
  type AutomationJobDraft,
  type CanonicalNotifyPolicy,
  type NotifyPolicy,
  type ScheduleRule,
} from "../../shared/schema";
import {
  normalizeRepositoryPath,
  type TriggerActionConclusion,
  type TriggerConnection,
  type TriggerItemState,
  type TriggerResource,
} from "../../shared/trigger";
import type { AppTranslate } from "../messages";

export type SchedulePreset = "daily" | "weekly" | "interval" | "once" | "cron" | "trigger";

export interface TriggerScheduleDraftFields {
  triggerConnectionId: string;
  triggerRepository: string;
  triggerResources: TriggerResource[];
  triggerPollMinutes: string;
  triggerStates: TriggerItemState[];
  triggerActionConclusions: TriggerActionConclusion[];
  triggerLabelsText: string;
  triggerBranchesText: string;
  triggerIgnoreBots: boolean;
  triggerIgnoreDrafts: boolean;
  triggerIncludeComments: boolean;
}

export interface EditorFormState extends TriggerScheduleDraftFields {
  name: string;
  notes: string;
  mode: "script" | "agent";
  preset: SchedulePreset;
  hour: string;
  minute: string;
  weekday: number;
  intervalMinutes: string;
  onceText: string;
  cronExpr: string;
  timeZone: string;
  scriptCommand: string;
  scriptArgsText: string;
  scriptCwd: string;
  scriptTimeoutSec: string;
  skipExitCodesText: string;
  skipOnEmptyOutput: boolean;
  agentPrompt: string;
  agentSessionMode: AgentSessionMode;
  agentTargetAgentId: string;
  agentProvider: string;
  agentModel: string;
  agentThinking: string;
  agentModeId: string;
  agentCwd: string;
  agentIsolation: AgentWorkspaceIsolation;
  agentBaseBranch: string;
  agentArchiveOnFinish: boolean;
  preRunCommand: string;
  preRunTimeoutSec: string;
  preRunInjectOutput: boolean;
  silentWhenIdle: boolean;
  agentCleanLaunch: boolean;
  agentTimeoutSec: string;
  notifyPolicy: CanonicalNotifyPolicy;
}

export type TextFieldKey = {
  [K in keyof EditorFormState]: string extends EditorFormState[K] ? K : never;
}[keyof EditorFormState];

export type ScheduleFormFields = Pick<
  EditorFormState,
  "preset" | "hour" | "minute" | "weekday" | "intervalMinutes" | "onceText" | "cronExpr" | "timeZone"
>;

export { isNotifyEnabled };

export function toggleNotifyPolicy(current: NotifyPolicy): CanonicalNotifyPolicy {
  return isNotifyEnabled(current) ? "history_only" : "on_result";
}

export function getTriggerResourceFlags(resources: readonly TriggerResource[]) {
  const hasIssueOrPr = resources.includes("issues") || resources.includes("pull_requests");
  const hasActions = resources.includes("actions");
  return { hasIssueOrPr, hasActions, hasBranchResource: resources.includes("pull_requests") || hasActions };
}

export function parseStrictInt(
  raw: string,
  label: string,
  min: number,
  max: number,
  t: AppTranslate,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: t("common.validationInt", { label, min, max }) };
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, error: t("common.validationRange", { label, min, max }) };
  }
  return { ok: true, value };
}

export function formatTimeoutSecHint(raw: string, minSec: number, maxSec: number): string | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < minSec || value > maxSec || value < 60) return null;
  return formatDurationMs(value * 1000);
}

export const parseCommaList = (text: string): string[] =>
  text
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const MASKED_TRIGGER_FIELDS: TriggerScheduleDraftFields = {
  triggerConnectionId: "",
  triggerRepository: "",
  triggerResources: [],
  triggerPollMinutes: "",
  triggerStates: [],
  triggerActionConclusions: [],
  triggerLabelsText: "",
  triggerBranchesText: "",
  triggerIgnoreBots: false,
  triggerIgnoreDrafts: false,
  triggerIncludeComments: false,
};

const MASKED_TIME_FIELDS: Omit<ScheduleFormFields, "preset"> = {
  hour: "",
  minute: "",
  weekday: 0,
  intervalMinutes: "",
  onceText: "",
  cronExpr: "",
  timeZone: "",
};

export const snapshotDraft = (v: EditorFormState): string => {
  const maskedSchedule =
    v.preset === "trigger"
      ? { ...v, ...MASKED_TIME_FIELDS }
      : { ...v, ...MASKED_TRIGGER_FIELDS };
  const maskedNotify = isNotifyEnabled(v.notifyPolicy)
    ? maskedSchedule
    : { ...maskedSchedule, skipOnEmptyOutput: false, silentWhenIdle: false };
  const maskedSession =
    v.mode !== "agent" || v.agentSessionMode === "existing_agent"
      ? { ...maskedNotify, agentCleanLaunch: true, agentModeId: "" }
      : maskedNotify;
  const maskedFresh =
    v.mode !== "agent" || v.agentSessionMode !== "fresh"
      ? { ...maskedSession, agentArchiveOnFinish: true, agentIsolation: "local" as const, agentBaseBranch: "" }
      : v.agentIsolation !== "worktree"
        ? { ...maskedSession, agentBaseBranch: "" }
        : maskedSession;
  return JSON.stringify(maskedFresh);
};

export const canAllowPastOnce = (job: AutomationJob | null): boolean =>
  Boolean(job && job.enabled === false && job.schedule.kind === "once");

const defaultOnceIso = (timeZone: string) =>
  formatIsoInTimeZone(new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 24 * 3_600_000), timeZone);
const msToSecText = (ms: number) => String(Math.round(ms / 1000));
const secToMs = (sec: number, origMs?: number) =>
  origMs !== undefined && msToSecText(origMs) === String(sec) ? origMs : sec * 1000;
const parseLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

function detectSchedulePreset(rule: ScheduleRule | undefined, defaultTimeZone: string): ScheduleFormFields {
  const base: ScheduleFormFields = {
    preset: "daily",
    hour: "09",
    minute: "00",
    weekday: 1,
    intervalMinutes: "30",
    onceText: defaultOnceIso(defaultTimeZone),
    cronExpr: "0 9 * * *",
    timeZone: defaultTimeZone,
  };
  if (!rule) return base;
  if (rule.kind === "event") return { ...base, preset: "trigger" };
  if (rule.kind === "interval") return { ...base, preset: "interval", intervalMinutes: String(rule.minutes) };
  if (rule.kind === "once") return { ...base, preset: "once", onceText: rule.at };
  const cronBase = { ...base, cronExpr: rule.expression, timeZone: rule.timeZone || defaultTimeZone };
  const parts = rule.expression.trim().split(/\s+/);
  if (parts.length === 5) {
    const [m, h, dom, mon, dow] = parts as [string, string, string, string, string];
    if (/^\d+$/.test(m) && /^\d+$/.test(h) && Number(h) <= 23 && Number(m) <= 59 && dom === "*" && mon === "*") {
      const time = { hour: String(Number(h)).padStart(2, "0"), minute: String(Number(m)).padStart(2, "0") };
      if (dow === "*") return { ...cronBase, ...time, preset: "daily" };
      if (/^[0-7]$/.test(dow)) return { ...cronBase, ...time, preset: "weekly", weekday: Number(dow) % 7 };
    }
  }
  return { ...cronBase, preset: "cron" };
}

export function buildFormState(
  job: AutomationJob | null,
  defaultTimeZone: string,
  connections: TriggerConnection[],
  initialPreset?: SchedulePreset,
): EditorFormState {
  const eventSchedule = job && isEventJob(job) ? job.schedule : null;
  const script = job?.script;
  const agent = job?.agent;
  const scheduleFields = detectSchedulePreset(job?.schedule, defaultTimeZone);
  const preset: SchedulePreset = !job && initialPreset ? initialPreset : scheduleFields.preset;
  const notifyPolicy = job ? normalizeNotifyPolicy(job.notifyPolicy) : "on_result";
  const notifyEnabled = isNotifyEnabled(notifyPolicy);
  return {
    name: job?.name ?? "",
    notes: job?.notes ?? "",
    mode: job?.mode ?? (preset === "trigger" ? "agent" : "script"),
    ...scheduleFields,
    preset,
    triggerConnectionId: eventSchedule?.connectionId ?? (preset === "trigger" ? connections[0]?.id ?? "" : ""),
    triggerRepository: eventSchedule?.repository ?? "",
    triggerResources: eventSchedule?.resources?.length ? [...eventSchedule.resources] : ["issues", "pull_requests"],
    triggerPollMinutes: String(eventSchedule?.pollIntervalMinutes ?? 5),
    triggerStates: [...(eventSchedule?.filters.states ?? [])],
    triggerActionConclusions: [...(eventSchedule?.filters.actionConclusions ?? [])],
    triggerLabelsText: (eventSchedule?.filters.labels ?? []).join(", "),
    triggerBranchesText: (eventSchedule?.filters.branches ?? []).join(", "),
    triggerIgnoreBots: eventSchedule?.filters.ignoreBots ?? true,
    triggerIgnoreDrafts: eventSchedule?.filters.ignoreDrafts ?? false,
    triggerIncludeComments: eventSchedule?.filters.includeComments ?? false,
    scriptCommand: script?.command ?? "",
    scriptArgsText: (script?.args ?? []).join("\n"),
    scriptCwd: script?.cwd ?? "",
    scriptTimeoutSec: msToSecText(script?.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS),
    skipExitCodesText: (script?.skipExitCodes ?? [2]).join(", "),
    skipOnEmptyOutput: notifyEnabled ? (script?.skipOnEmptyOutput ?? true) : true,
    agentPrompt: agent?.prompt ?? "",
    agentSessionMode: resolveAgentSessionMode(agent),
    agentTargetAgentId: agent?.targetAgentId ?? "",
    agentProvider: agent?.provider ?? "",
    agentModel: agent?.model ?? "",
    agentThinking: agent?.thinking ?? "",
    agentModeId: agent?.modeId ?? "",
    agentCwd: agent?.cwd ?? "",
    agentIsolation: resolveAgentWorkspaceIsolation(agent),
    agentBaseBranch: agent?.baseBranch ?? "",
    agentArchiveOnFinish: agent?.archiveOnFinish ?? true,
    preRunCommand: agent?.preRun?.command ?? "",
    preRunTimeoutSec: msToSecText(agent?.preRun?.timeoutMs ?? DEFAULT_PRE_RUN_TIMEOUT_MS),
    preRunInjectOutput: agent?.preRun?.injectOutput ?? true,
    silentWhenIdle: notifyEnabled ? (agent?.silentWhenIdle ?? true) : true,
    agentCleanLaunch: agent?.cleanLaunch ?? true,
    agentTimeoutSec: msToSecText(agent?.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS),
    notifyPolicy,
  };
}

export function resolveScheduleRule(
  values: ScheduleFormFields,
  effectiveTimeZone: string,
  timeZoneInvalid: boolean,
  allowPastOnce: boolean,
  t: AppTranslate,
  locale: string,
): { ok: true; rule: ScheduleRule | null } | { ok: false; error: string } {
  if (values.preset === "trigger") return { ok: true, rule: null };
  if (values.preset === "interval") {
    const check = parseStrictInt(values.intervalMinutes, t("editor.field.intervalMinutes"), 1, 43200, t);
    return check.ok ? { ok: true, rule: { kind: "interval", minutes: check.value } } : check;
  }
  if (values.preset === "once") {
    const at = values.onceText.trim();
    const check = validateOnceTimestamp(at, { allowPast: allowPastOnce, locale });
    return check.ok ? { ok: true, rule: { kind: "once", at } } : { ok: false, error: check.error };
  }
  let expression: string;
  if (values.preset === "daily" || values.preset === "weekly") {
    const h = parseStrictInt(values.hour, t("editor.field.hour"), 0, 23, t);
    if (!h.ok) return h;
    const m = parseStrictInt(values.minute, t("editor.field.minute"), 0, 59, t);
    if (!m.ok) return m;
    expression = `${m.value} ${h.value} * * ${values.preset === "daily" ? "*" : values.weekday}`;
  } else {
    expression = values.cronExpr.trim();
    const check = validateCronExpression(expression, locale);
    if (!check.ok) return { ok: false, error: check.error };
  }
  if (timeZoneInvalid) return { ok: false, error: t("editor.error.invalidTimeZone", { tz: effectiveTimeZone }) };
  return { ok: true, rule: { kind: "cron", expression, timeZone: effectiveTimeZone } };
}

export function resolveDisplayPollMinutes(rawPollMinutes: string, fallbackMinutes: number): number {
  const trimmed = rawPollMinutes.trim();
  if (!/^\d+$/.test(trimmed)) return fallbackMinutes;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1440 ? parsed : fallbackMinutes;
}

export function validateTriggerConfig(
  values: TriggerScheduleDraftFields,
  connections: TriggerConnection[],
  t: AppTranslate,
  locale: string,
):
  | { ok: true; connection: TriggerConnection; repository: string; pollIntervalMinutes: number }
  | { ok: false; error: string } {
  const selectedConnection = connections.find((c) => c.id === values.triggerConnectionId) ?? null;
  if (!selectedConnection) return { ok: false, error: t("triggers.editor.errorConnectionRequired") };
  if (!values.triggerRepository.trim()) return { ok: false, error: t("triggers.editor.errorRepoRequired") };
  const repoCheck = normalizeRepositoryPath(selectedConnection.provider, values.triggerRepository, locale);
  if (!repoCheck.ok) return { ok: false, error: repoCheck.error };
  if (values.triggerResources.length === 0) return { ok: false, error: t("triggers.editor.errorResourcesRequired") };
  const pollCheck = parseStrictInt(values.triggerPollMinutes, t("triggers.editor.pollMinutesField"), 1, 1440, t);
  if (!pollCheck.ok) return { ok: false, error: pollCheck.error };
  return {
    ok: true,
    connection: selectedConnection,
    repository: repoCheck.repository,
    pollIntervalMinutes: pollCheck.value,
  };
}

function buildExecutionFields(
  values: EditorFormState,
  editingJob: Pick<AutomationJob, "script" | "agent"> | null,
  t: AppTranslate,
): { ok: true; fields: Pick<AutomationJobDraft, "script" | "agent"> } | { ok: false; error: string } {
  const notifyEnabled = isNotifyEnabled(values.notifyPolicy);
  if (values.mode === "script") {
    if (!values.scriptCommand.trim()) return { ok: false, error: t("editor.error.scriptRequired") };
    const timeout = parseStrictInt(
      values.scriptTimeoutSec,
      t("editor.field.scriptTimeout"),
      MIN_SCRIPT_TIMEOUT_SEC,
      MAX_EXECUTION_TIMEOUT_SEC,
      t,
    );
    if (!timeout.ok) return timeout;
    const skipCodes: number[] = [];
    for (const token of values.skipExitCodesText.split(/[,，\s]+/).filter(Boolean)) {
      const parsed = /^-?\d+$/.test(token) ? Number.parseInt(token, 10) : Number.NaN;
      if (!Number.isSafeInteger(parsed)) return { ok: false, error: t("editor.error.invalidSkipCode", { token }) };
      skipCodes.push(parsed);
    }
    const args = parseLines(values.scriptArgsText);
    return {
      ok: true,
      fields: {
        script: {
          command: values.scriptCommand.trim(),
          args: args.length > 0 ? args : undefined,
          cwd: values.scriptCwd.trim() || undefined,
          timeoutMs: secToMs(timeout.value, editingJob?.script?.timeoutMs),
          skipExitCodes: skipCodes,
          skipOnEmptyOutput: notifyEnabled ? values.skipOnEmptyOutput : false,
        },
      },
    };
  }

  if (!values.agentPrompt.trim()) return { ok: false, error: t("editor.error.promptRequired") };
  const isExisting = values.agentSessionMode === "existing_agent";
  const isFresh = values.agentSessionMode === "fresh";
  const isWorktree = isFresh && values.agentIsolation === "worktree";
  if (isExisting && !values.agentTargetAgentId.trim()) return { ok: false, error: t("editor.error.targetAgentIdRequired") };
  if (isWorktree && !values.agentCwd.trim()) return { ok: false, error: t("editor.error.worktreeCwdRequired") };
  const agentTimeout = parseStrictInt(
    values.agentTimeoutSec,
    t("editor.field.agentTimeout"),
    MIN_AGENT_TIMEOUT_SEC,
    MAX_EXECUTION_TIMEOUT_SEC,
    t,
  );
  if (!agentTimeout.ok) return agentTimeout;

  let preRun: NonNullable<AutomationJobDraft["agent"]>["preRun"];
  if (values.preRunCommand.trim()) {
    const preTimeout = parseStrictInt(
      values.preRunTimeoutSec,
      t("editor.field.preRunTimeout"),
      MIN_PRE_RUN_TIMEOUT_SEC,
      MAX_EXECUTION_TIMEOUT_SEC,
      t,
    );
    if (!preTimeout.ok) return preTimeout;
    preRun = {
      command: values.preRunCommand.trim(),
      cwd: editingJob?.agent?.preRun?.cwd,
      timeoutMs: secToMs(preTimeout.value, editingJob?.agent?.preRun?.timeoutMs),
      skipExitCodes: editingJob?.agent?.preRun?.skipExitCodes ?? [2],
      injectOutput: values.preRunInjectOutput,
    };
  }
  return {
    ok: true,
    fields: {
      agent: {
        provider: values.agentProvider.trim() || undefined,
        model: values.agentModel.trim() || undefined,
        thinking: values.agentThinking.trim() || undefined,
        modeId: !isExisting ? values.agentModeId.trim() || undefined : undefined,
        cwd: values.agentCwd.trim() || undefined,
        prompt: values.agentPrompt.trim(),
        preRun,
        silentWhenIdle: notifyEnabled && !isExisting ? values.silentWhenIdle : false,
        timeoutMs: secToMs(agentTimeout.value, editingJob?.agent?.timeoutMs),
        sessionMode: values.agentSessionMode,
        targetAgentId: isExisting ? values.agentTargetAgentId.trim() : undefined,
        allowSelfDelete: !isExisting ? true : undefined,
        cleanLaunch: !isExisting ? values.agentCleanLaunch : undefined,
        archiveOnFinish: isFresh ? values.agentArchiveOnFinish : undefined,
        isolation: isFresh ? values.agentIsolation : undefined,
        baseBranch: isWorktree ? values.agentBaseBranch.trim() || undefined : undefined,
      },
    },
  };
}

export type ComposedDraft =
  | { ok: true; draft: AutomationJobDraft }
  | { ok: false; error: string };

/** Pure validation + draft composition shared by explicit save and auto-save-on-switch. */
export function composeValidatedDraft(
  values: EditorFormState,
  editingJob: AutomationJob | null,
  opts: {
    connections: TriggerConnection[];
    defaultTimeZone: string;
    t: AppTranslate;
    locale: string;
  },
): ComposedDraft {
  const { t, locale, connections } = opts;
  const isTriggerMode = values.preset === "trigger";
  if (!values.name.trim()) {
    return { ok: false, error: isTriggerMode ? t("triggers.editor.errorNameRequired") : t("editor.error.nameRequired") };
  }

  let schedule: ScheduleRule;
  if (isTriggerMode) {
    const triggerCheck = validateTriggerConfig(values, connections, t, locale);
    if (!triggerCheck.ok) return triggerCheck;

    const { hasIssueOrPr, hasActions, hasBranchResource } = getTriggerResourceFlags(values.triggerResources);
    const labels = hasIssueOrPr ? parseCommaList(values.triggerLabelsText) : [];
    const branches = hasBranchResource ? parseCommaList(values.triggerBranchesText) : [];
    schedule = {
      kind: "event",
      provider: triggerCheck.connection.provider,
      connectionId: triggerCheck.connection.id,
      repository: triggerCheck.repository,
      resources: values.triggerResources,
      pollIntervalMinutes: triggerCheck.pollIntervalMinutes,
      filters: {
        states: hasIssueOrPr && values.triggerStates.length > 0 ? values.triggerStates : undefined,
        labels: labels.length > 0 ? labels : undefined,
        branches: branches.length > 0 ? branches : undefined,
        actionConclusions:
          hasActions && values.triggerActionConclusions.length > 0 ? values.triggerActionConclusions : undefined,
        ignoreBots: values.triggerIgnoreBots,
        ignoreDrafts: values.triggerIgnoreDrafts,
        includeComments: hasIssueOrPr ? values.triggerIncludeComments : false,
      },
    };
  } else {
    const effectiveTimeZone = values.timeZone.trim() || opts.defaultTimeZone;
    const timeZoneInvalid = !isValidTimeZone(effectiveTimeZone);
    const scheduleResult = resolveScheduleRule(
      values,
      effectiveTimeZone,
      timeZoneInvalid,
      canAllowPastOnce(editingJob),
      t,
      locale,
    );
    if (!scheduleResult.ok) return { ok: false, error: scheduleResult.error };
    if (!scheduleResult.rule) {
      return { ok: false, error: t("triggers.editor.errorConnectionRequired") };
    }
    schedule = scheduleResult.rule;
  }

  const execResult = buildExecutionFields(values, editingJob, t);
  if (!execResult.ok) return execResult;

  const jobDraft: AutomationJobDraft = {
    id: editingJob?.id,
    name: values.name.trim(),
    notes: values.notes.trim() || undefined,
    group: editingJob?.group,
    enabled: editingJob?.enabled ?? true,
    mode: values.mode,
    schedule,
    notifyPolicy: normalizeNotifyPolicy(values.notifyPolicy),
    notifyChannels: editingJob?.notifyChannels,
    ...execResult.fields,
  };
  return { ok: true, draft: jobDraft };
}

export function resolveCleanLaunchHint(
  options: {
    mode: EditorFormState["mode"];
    sessionMode: AgentSessionMode;
    cleanLaunch: boolean;
    jobProvider: string;
    defaultProvider: string;
    primaryProvider?: string | null;
  },
  t: AppTranslate,
): string | null {
  if (options.mode !== "agent" || options.sessionMode === "existing_agent" || !options.cleanLaunch) {
    return null;
  }
  const effectiveProvider =
    normalizeAgentModelFields(options.jobProvider).provider ??
    normalizeAgentModelFields(options.defaultProvider).provider ??
    normalizeAgentModelFields(options.primaryProvider ?? undefined).provider ??
    "";
  const profile = resolveCleanLaunchProfile(effectiveProvider);
  if (profile?.level === "full") return null;
  if (profile?.level === "partial") {
    return t("editor.cleanLaunchHintPartial", { flags: profile.flagsSummary });
  }
  return effectiveProvider ? t("editor.cleanLaunchHintGeneric") : t("editor.cleanLaunchHintAuto");
}

export const didPersistentSessionReset = (
  prev: Pick<AutomationJob, "persistentAgentId"> | null,
  saved: Pick<AutomationJob, "persistentAgentId" | "mode" | "agent">,
) =>
  Boolean(
    prev?.persistentAgentId &&
      !saved.persistentAgentId &&
      saved.mode === "agent" &&
      resolveAgentSessionMode(saved.agent) === "reuse_own",
  );

export interface DraftFlushContext<T> {
  isSuppressed?: () => boolean;
  getValues: () => T;
  getBaseline: () => string;
  snapshotOf: (values: T) => string;
  getInFlightSave: () => Promise<boolean> | null;
  getSubmittedSnapshot: () => string | null;
  validate: () => { ok: boolean };
  saveSilent: () => Promise<boolean>;
  onAbandoned?: (values: T, opts: { invalid: boolean }) => void;
}

/**
 * Pure async flush state machine shared by useJobDraftForm and unit tests.
 * Waits out any in-flight save, saves continued edits silently, and hands
 * unsavable or failed drafts to onAbandoned so nothing is silently dropped.
 */
export async function runDraftFlush<T>(ctx: DraftFlushContext<T>): Promise<void> {
  if (ctx.isSuppressed?.()) return;
  if (ctx.snapshotOf(ctx.getValues()) === ctx.getBaseline()) return;
  const inFlight = ctx.getInFlightSave();
  if (inFlight) {
    const prevOk = await inFlight;
    if (ctx.isSuppressed?.()) return;
    const afterWaitValues = ctx.getValues();
    const afterWaitSnap = ctx.snapshotOf(afterWaitValues);
    if (afterWaitSnap === ctx.getBaseline()) return;
    if (afterWaitSnap === ctx.getSubmittedSnapshot()) {
      if (!prevOk) ctx.onAbandoned?.(afterWaitValues, { invalid: false });
      return;
    }
  }
  if (ctx.isSuppressed?.()) return;
  const currentValues = ctx.getValues();
  const result = ctx.validate();
  if (!result.ok) {
    ctx.onAbandoned?.(currentValues, { invalid: true });
    return;
  }
  const ok = await ctx.saveSilent();
  if (!ok && !ctx.isSuppressed?.()) {
    ctx.onAbandoned?.(ctx.getValues(), { invalid: false });
  }
}
