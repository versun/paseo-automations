import { z } from "zod";

export const PLUGIN_ID = "paseo-automations";
export const HISTORY_NOTIFIER_CHANNEL_ID = "history";
export const PASEO_NOTIFIER_CHANNEL_ID = "paseo";
export const AUTOMATION_JOB_LABEL = "paseo-automations.jobId";
export const AUTOMATION_RUN_LABEL = "paseo-automations.runId";
export const AUTOMATION_SESSION_MODE_LABEL = "paseo-automations.sessionMode";
export const MIN_SCRIPT_TIMEOUT_SEC = 1;
export const MIN_PRE_RUN_TIMEOUT_SEC = 1;
export const MIN_AGENT_TIMEOUT_SEC = 5;
export const MAX_EXECUTION_TIMEOUT_SEC = 86_400; // 24 hours
export const MIN_SCRIPT_TIMEOUT_MS = MIN_SCRIPT_TIMEOUT_SEC * 1000;
export const MIN_PRE_RUN_TIMEOUT_MS = MIN_PRE_RUN_TIMEOUT_SEC * 1000;
export const MIN_AGENT_TIMEOUT_MS = MIN_AGENT_TIMEOUT_SEC * 1000;
export const MAX_EXECUTION_TIMEOUT_MS = MAX_EXECUTION_TIMEOUT_SEC * 1000;
export const DEFAULT_SCRIPT_TIMEOUT_MS = 300_000;
export const DEFAULT_PRE_RUN_TIMEOUT_MS = 120_000;
export const DEFAULT_AGENT_TIMEOUT_MS = 600_000;

export const NotifierChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const PluginSettingsSchema = z.object({
  scriptsDir: z.string().min(1).default("~/Automation/scripts"),
  defaultTimeZone: z.string().min(1).default("Asia/Shanghai"),
  defaultAgent: z
    .object({
      provider: z.string().default(""),
      model: z.string().optional(),
      thinking: z.string().optional(),
      modeId: z.string().optional(),
    })
    .default({ provider: "" }),
  catchUpWindowMinutes: z.number().int().min(0).max(10080).default(720),
  maxRunsPerJob: z.number().int().min(10).max(2000).default(200),
  deletedJobRunRetentionDays: z.number().int().min(1).max(3650).default(30),
  exposeToAgents: z.boolean().default(true),
  notifications: z
    .object({
      channels: z.record(z.string(), NotifierChannelConfigSchema).default({}),
    })
    .default({ channels: {} }),
});

export type PluginSettings = z.infer<typeof PluginSettingsSchema>;

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = PluginSettingsSchema.parse({});

export function isPaseoNotificationsEnabled(
  settings: Pick<PluginSettings, "notifications">,
): boolean {
  return settings.notifications.channels[PASEO_NOTIFIER_CHANNEL_ID]?.enabled ?? true;
}

export const TriggerProviderSchema = z.enum(["github", "gitea", "gitlab"]);
export type TriggerProvider = z.infer<typeof TriggerProviderSchema>;

export const TriggerResourceSchema = z.enum([
  "issues",
  "pull_requests",
  "actions",
  "releases",
]);
export type TriggerResource = z.infer<typeof TriggerResourceSchema>;

export const TriggerItemStateSchema = z.enum(["open", "closed", "merged"]);
export type TriggerItemState = z.infer<typeof TriggerItemStateSchema>;

export const TriggerActionConclusionSchema = z.enum([
  "failure",
  "success",
  "cancelled",
  "running",
]);
export type TriggerActionConclusion = z.infer<typeof TriggerActionConclusionSchema>;

export const TriggerFiltersSchema = z.object({
  states: z.array(TriggerItemStateSchema).optional(),
  labels: z.array(z.string().min(1)).optional(),
  branches: z.array(z.string().min(1)).optional(),
  actionConclusions: z.array(TriggerActionConclusionSchema).optional(),
  ignoreBots: z.boolean().default(true),
  ignoreDrafts: z.boolean().default(false),
  includeComments: z.boolean().default(false),
});
export type TriggerFilters = z.infer<typeof TriggerFiltersSchema>;
export const DEFAULT_TRIGGER_FILTERS: TriggerFilters = TriggerFiltersSchema.parse({});

export const CronScheduleSchema = z.object({
  kind: z.literal("cron"),
  expression: z.string().min(1),
  timeZone: z.string().min(1).default("Asia/Shanghai"),
});

export const IntervalScheduleSchema = z.object({
  kind: z.literal("interval"),
  minutes: z.number().int().min(1).max(43200),
});

export const OnceScheduleSchema = z.object({
  kind: z.literal("once"),
  at: z.string().min(1),
});

export const EventScheduleSchema = z.object({
  kind: z.literal("event"),
  provider: TriggerProviderSchema,
  connectionId: z.string().min(1),
  repository: z.string().min(1),
  resources: z.array(TriggerResourceSchema).min(1),
  pollIntervalMinutes: z.number().int().min(1).max(1440).default(5),
  filters: TriggerFiltersSchema.default(DEFAULT_TRIGGER_FILTERS),
});
export type EventSchedule = z.infer<typeof EventScheduleSchema>;

export const ScheduleRuleSchema = z.discriminatedUnion("kind", [
  CronScheduleSchema,
  IntervalScheduleSchema,
  OnceScheduleSchema,
  EventScheduleSchema,
]);

export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>;

export const EventTriggerStateSchema = z.object({
  initializedAt: z.string().nullable().optional(),
  lastPolledAt: z.string().nullable().optional(),
  lastEventAt: z.string().nullable().optional(),
  lastPollError: z.string().nullable().optional(),
});
export type EventTriggerState = z.infer<typeof EventTriggerStateSchema>;

const scriptTimeoutMsSchema = (label: string, minMs: number, defaultMs: number) =>
  z
    .number()
    .int(`${label} must be an integer between ${minMs} and ${MAX_EXECUTION_TIMEOUT_MS} ms.`)
    .min(minMs, `${label} must be between ${minMs} and ${MAX_EXECUTION_TIMEOUT_MS} ms.`)
    .max(MAX_EXECUTION_TIMEOUT_MS, `${label} must be between ${minMs} and ${MAX_EXECUTION_TIMEOUT_MS} ms.`)
    .default(defaultMs);

export const ScriptExecutionSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  timeoutMs: scriptTimeoutMsSchema("Script timeoutMs", MIN_SCRIPT_TIMEOUT_MS, DEFAULT_SCRIPT_TIMEOUT_MS),
  skipExitCodes: z.array(z.number().int()).default([2]),
  skipOnEmptyOutput: z.boolean().default(true),
});

export type ScriptExecution = z.infer<typeof ScriptExecutionSchema>;

export const PreRunGateSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().optional(),
  timeoutMs: scriptTimeoutMsSchema("Pre-run timeoutMs", MIN_PRE_RUN_TIMEOUT_MS, DEFAULT_PRE_RUN_TIMEOUT_MS),
  skipExitCodes: z.array(z.number().int()).default([2]),
  injectOutput: z.boolean().default(true),
});

export const AgentSessionModeSchema = z.enum([
  "fresh",
  "reuse_own",
  "existing_agent",
]);

export type AgentSessionMode = z.infer<typeof AgentSessionModeSchema>;

export const AgentWorkspaceIsolationSchema = z.enum(["local", "worktree"]);

export type AgentWorkspaceIsolation = z.infer<typeof AgentWorkspaceIsolationSchema>;

export const RunArchiveStatusSchema = z.enum(["archived", "blocked", "failed", "kept"]);

export type RunArchiveStatus = z.infer<typeof RunArchiveStatusSchema>;

export const AgentExecutionSchema = z.object({
  provider: z.string().min(1).optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  modeId: z.string().optional(),
  cwd: z.string().optional(),
  prompt: z.string().min(1),
  preRun: PreRunGateSchema.optional(),
  silentWhenIdle: z.boolean().default(false),
  timeoutMs: scriptTimeoutMsSchema("Agent timeoutMs", MIN_AGENT_TIMEOUT_MS, DEFAULT_AGENT_TIMEOUT_MS),
  sessionMode: AgentSessionModeSchema.optional(),
  targetAgentId: z.string().min(1).optional(),
  /** Opt-in: lets this job's own `fresh`/`reuse_own` runs delete or pause this job (never other jobs). */
  allowSelfDelete: z.boolean().optional(),
  /** Opt-in: launches the provider CLI via Paseo `launchWrap` with provider-specific clean flags (skip CLI extensions/plugins/hooks where supported; `fresh`/`reuse_own` only). */
  cleanLaunch: z.boolean().optional(),
  /** Whether `fresh` runs archive their background workspace when finished (effective default true). */
  archiveOnFinish: z.boolean().optional(),
  /** Workspace isolation for `fresh` runs (`"local"` default, or `"worktree"`). */
  isolation: AgentWorkspaceIsolationSchema.optional(),
  /** Optional base git ref when `isolation` is `"worktree"` (e.g. `origin/main` or `refs/heads/main`). */
  baseBranch: z.string().optional(),
});

export type AgentExecution = z.infer<typeof AgentExecutionSchema>;

export function resolveAgentSessionMode(
  agent: Pick<AgentExecution, "sessionMode"> | null | undefined,
): AgentSessionMode {
  return agent?.sessionMode ?? "fresh";
}

export function resolveAgentWorkspaceIsolation(
  agent: Pick<AgentExecution, "isolation"> | null | undefined,
): AgentWorkspaceIsolation {
  return agent?.isolation ?? "local";
}

export function resolveEffectiveArchiveOnFinish(
  job: Pick<AutomationJob, "mode" | "agent">,
): boolean {
  return (
    job.mode === "agent" &&
    resolveAgentSessionMode(job.agent) === "fresh" &&
    job.agent?.archiveOnFinish !== false
  );
}

/**
 * Returns true when an agent configuration change invalidates a bound `reuse_own`
 * persistent session (working directory, provider/model/thinking/mode, silent-when-idle
 * system prompt state, self-delete tool availability, or clean-launch wrapper state changed).
 */
export function hasPersistentSessionConfigChanged(
  prev: Pick<AgentExecution, "cwd" | "provider" | "model" | "thinking" | "modeId" | "silentWhenIdle" | "allowSelfDelete" | "cleanLaunch"> | null | undefined,
  next: Pick<AgentExecution, "cwd" | "provider" | "model" | "thinking" | "modeId" | "silentWhenIdle" | "allowSelfDelete" | "cleanLaunch"> | null | undefined,
): boolean {
  return (
    (prev?.cwd?.trim() ?? "") !== (next?.cwd?.trim() ?? "") ||
    (prev?.provider?.trim() ?? "") !== (next?.provider?.trim() ?? "") ||
    (prev?.model?.trim() ?? "") !== (next?.model?.trim() ?? "") ||
    (prev?.thinking?.trim() ?? "") !== (next?.thinking?.trim() ?? "") ||
    (prev?.modeId?.trim() ?? "") !== (next?.modeId?.trim() ?? "") ||
    Boolean(prev?.silentWhenIdle) !== Boolean(next?.silentWhenIdle) ||
    Boolean(prev?.allowSelfDelete) !== Boolean(next?.allowSelfDelete) ||
    Boolean(prev?.cleanLaunch) !== Boolean(next?.cleanLaunch)
  );
}

export const CanonicalNotifyPolicySchema = z.enum([
  "history_only",
  "on_result",
]);

export type CanonicalNotifyPolicy = z.infer<typeof CanonicalNotifyPolicySchema>;

export const NotifyPolicySchema = z.enum([
  "history_only",
  "on_error",
  "on_result",
  "explicit_only",
]);

export type NotifyPolicy = z.infer<typeof NotifyPolicySchema>;

export function normalizeNotifyPolicy(
  policy?: NotifyPolicy | null,
): CanonicalNotifyPolicy {
  return policy === "history_only" || !policy ? "history_only" : "on_result";
}

export function isNotifyEnabled(policy?: NotifyPolicy | null): boolean {
  return normalizeNotifyPolicy(policy) === "on_result";
}

export function resolveEffectiveSilentWhenIdle(
  job: Pick<AutomationJob, "notifyPolicy" | "agent">,
): boolean {
  return (
    isNotifyEnabled(job.notifyPolicy) &&
    resolveAgentSessionMode(job.agent) !== "existing_agent" &&
    Boolean(job.agent?.silentWhenIdle)
  );
}

export function resolveEffectiveAllowSelfDelete(job: Pick<AutomationJob, "mode" | "agent">): boolean {
  return (
    job.mode === "agent" &&
    resolveAgentSessionMode(job.agent) !== "existing_agent" &&
    job.agent?.allowSelfDelete === true
  );
}

export function resolveEffectiveCleanLaunch(job: Pick<AutomationJob, "mode" | "agent">): boolean {
  return (
    job.mode === "agent" &&
    resolveAgentSessionMode(job.agent) !== "existing_agent" &&
    job.agent?.cleanLaunch === true
  );
}

export function resolveEffectiveSkipOnEmptyOutput(
  job: Pick<AutomationJob, "notifyPolicy" | "script">,
): boolean {
  return isNotifyEnabled(job.notifyPolicy) && Boolean(job.script?.skipOnEmptyOutput);
}

const JobCoreShape = {
  name: z.string().min(1),
  notes: z.string().optional(),
  group: z.string().optional(),
  enabled: z.boolean().default(true),
  mode: z.enum(["script", "agent"]),
  schedule: ScheduleRuleSchema,
  script: ScriptExecutionSchema.optional(),
  agent: AgentExecutionSchema.optional(),
  notifyPolicy: NotifyPolicySchema.default("history_only"),
  notifyChannels: z.array(z.string()).optional(),
};

export const AutomationJobDraftSchema = z.object({
  id: z.string().min(1).optional(),
  ...JobCoreShape,
});

export type AutomationJobDraft = z.infer<typeof AutomationJobDraftSchema>;

export const AutomationJobSchema = z.object({
  id: z.string().min(1),
  ...JobCoreShape,
  persistentAgentId: z.string().nullable().optional(),
  lastScheduledAt: z.string().nullable().optional(),
  eventState: EventTriggerStateSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type AutomationJob = z.infer<typeof AutomationJobSchema>;
export type EventAutomationJob = AutomationJob & { schedule: EventSchedule };

export function isEventJob<T extends Pick<AutomationJob, "schedule">>(
  job: T,
): job is T & { schedule: EventSchedule } {
  return job.schedule.kind === "event";
}

export const RunStatusSchema = z.enum([
  "running",
  "success",
  "skipped",
  "failed",
  "cancelled",
]);

export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunFilterSchema = z.enum(["all", "success", "failed"]);
export type RunFilter = z.infer<typeof RunFilterSchema>;

export const RunTriggerSchema = z.enum(["schedule", "manual", "catch_up", "trigger"]);
export type RunTrigger = z.infer<typeof RunTriggerSchema>;

export const TriggerEventSummarySchema = z.object({
  provider: TriggerProviderSchema,
  repository: z.string().min(1),
  resource: TriggerResourceSchema,
  eventType: z.string().min(1),
  title: z.string(),
  url: z.string().optional(),
  author: z.string().optional(),
  number: z.number().int().optional(),
  status: z.string().optional(),
  ref: z.string().optional(),
  eventCount: z.number().int().min(1).default(1),
});
export type TriggerEventSummary = z.infer<typeof TriggerEventSummarySchema>;

export const RunErrorKindSchema = z.enum([
  "timeout",
  "rate_limit",
  "auth_error",
  "context_overflow",
  "permission_blocked",
  "script_error",
  "pre_run_error",
  "spawn_error",
  "daemon_unavailable",
  "target_unavailable",
  "provider_error",
  "unknown",
]);

export type RunErrorKind = z.infer<typeof RunErrorKindSchema>;

export type SkipReason =
  | "busy"
  | "expired"
  | "empty_output"
  | "agent_busy"
  | "silent_idle"
  | `exit_code_${number}`
  | `pre_run_exit_${number}`;

export const SKIP_REASON_PATTERN =
  /^(?:busy|expired|empty_output|agent_busy|silent_idle|exit_code_-?\d+|pre_run_exit_-?\d+)$/;

export const SkipReasonSchema = z
  .string()
  .regex(SKIP_REASON_PATTERN) as z.ZodType<SkipReason>;

export const AutomationRunSchema = z.object({
  id: z.string().min(1),
  jobId: z.string().min(1),
  jobName: z.string(),
  sourceKind: z.enum(["job", "trigger"]).optional(),
  triggerEvent: TriggerEventSummarySchema.optional(),
  mode: z.enum(["script", "agent"]),
  trigger: RunTriggerSchema,
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  status: RunStatusSchema,
  skipReason: SkipReasonSchema.optional(),
  exitCode: z.number().int().nullable().optional(),
  agentId: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  archiveStatus: RunArchiveStatusSchema.nullable().optional(),
  archiveNote: z.string().nullable().optional(),
  summary: z.string(),
  resultText: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  errorKind: RunErrorKindSchema.nullable().optional(),
  notified: z.boolean().default(false),
  readAt: z.string().nullable().default(null),
});

export type AutomationRun = z.infer<typeof AutomationRunSchema>;

export const StatusSummarySchema = z.object({
  updatedAt: z.string(),
  pausedJobs: z.array(z.string()),
  failuresLast24h: z.array(
    z.object({
      jobId: z.string(),
      jobName: z.string(),
      startedAt: z.string(),
      error: z.string(),
      errorKind: RunErrorKindSchema.optional(),
    }),
  ),
});

export type StatusSummary = z.infer<typeof StatusSummarySchema>;

export const NotifierChannelInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  available: z.boolean().default(true),
});

export type NotifierChannelInfo = z.infer<typeof NotifierChannelInfoSchema>;

export const AutomationWatchEventSchema = z.object({
  type: z.literal("updated"),
  reason: z.string(),
  unreadFailureCount: z.number().int().min(0),
  runningCount: z.number().int().min(0),
  timestamp: z.string(),
});

export type AutomationWatchEvent = z.infer<typeof AutomationWatchEventSchema>;

export function matchesJobQuery(job: AutomationJob, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  return [
    job.name,
    job.notes,
    job.group,
    ...(job.schedule.kind === "event"
      ? [job.schedule.provider, job.schedule.repository, ...job.schedule.resources]
      : []),
    job.script?.command,
    ...(job.script?.args ?? []),
    job.agent?.prompt,
    job.agent?.preRun?.command,
    job.agent?.targetAgentId,
    job.persistentAgentId ?? undefined,
  ].some((field) => field?.toLowerCase().includes(q));
}
