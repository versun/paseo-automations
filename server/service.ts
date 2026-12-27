import { formatErrorMessage } from "../shared/error-kind";
import { normalizeAgentModelFields } from "../shared/provider-models";
import { getNextRunAt, isValidTimeZone, validateCronExpression, validateOnceTimestamp } from "../shared/schedule-time";
import {
  AgentExecutionSchema,
  AutomationJobDraftSchema,
  DEFAULT_TRIGGER_FILTERS,
  MAX_EXECUTION_TIMEOUT_MS,
  MAX_EXECUTION_TIMEOUT_SEC,
  MIN_AGENT_TIMEOUT_MS,
  MIN_AGENT_TIMEOUT_SEC,
  MIN_PRE_RUN_TIMEOUT_MS,
  MIN_PRE_RUN_TIMEOUT_SEC,
  MIN_SCRIPT_TIMEOUT_MS,
  MIN_SCRIPT_TIMEOUT_SEC,
  ScriptExecutionSchema,
  TriggerFiltersSchema,
  isEventJob,
  isNotifyEnabled,
  matchesJobQuery,
  normalizeNotifyPolicy,
  resolveAgentSessionMode,
  resolveAgentWorkspaceIsolation,
  resolveEffectiveAllowSelfDelete,
  type AgentExecution,
  type AutomationJob,
  type AutomationJobDraft,
  type AutomationRun,
  type EventSchedule,
  type PluginSettings,
  type RunFilter,
  type ScheduleRule,
  type ScriptExecution,
  type StatusSummary,
  type TriggerProvider,
} from "../shared/schema";
import {
  getNextTriggerPollAt,
  normalizeRepositoryPath,
  normalizeStringList,
  normalizeTriggerBaseUrl,
  redactTriggerCredentials,
  TriggerConnectionDraftSchema,
  type TriggerConnection,
  type TriggerConnectionDraft,
} from "../shared/trigger";
import type {
  FlatCreateEventJobInput,
  FlatCreateJobInput,
  FlatUpdateEventJobInput,
  FlatUpdateJobInput,
} from "./agent-tools";
import type { DaemonConnectionManager } from "./connection";
import type { DefaultNotificationDispatcher, PaseoNotifierChannel, TestNotificationResult } from "./notifier";
import type { AutomationRunner } from "./runner";
import type { AutomationScheduler } from "./scheduler";
import { resolveWorkingDir, type AutomationStorage } from "./storage";
import type { PollTriggerResult, TriggerPoller } from "./trigger-poller";
import { getTriggerAdapter, type TriggerFetchFn } from "./triggers/index";

function validateExecutionSpec(mode: "script" | "agent", script?: ScriptExecution, agent?: AgentExecution): void {
  if (mode === "script") {
    if (!script?.command?.trim()) throw new Error("脚本模式必须填写执行命令或脚本路径。");
    return;
  }
  if (!agent?.prompt?.trim()) throw new Error("Agent 模式必须填写 Prompt 指令。");
  if (agent.preRun && !agent.preRun.command.trim()) throw new Error("前置门禁命令不能为空。");
  const sessionMode = resolveAgentSessionMode(agent);
  if (sessionMode === "existing_agent") {
    if (!agent.targetAgentId?.trim()) {
      throw new Error("指定已有会话模式（existing_agent）必须填写目标会话 ID（targetAgentId）。");
    }
    if (agent.silentWhenIdle) {
      throw new Error(
        "指定已有会话模式（existing_agent）不支持无结果静默（silentWhenIdle）；如需零 token 门禁请使用前置门禁脚本（preRun）。",
      );
    }
    if (agent.allowSelfDelete === true) {
      throw new Error("指定已有会话模式（existing_agent）不支持 allowSelfDelete；仅 fresh 与 reuse_own 会话可自行删除或暂停任务。");
    }
    if (agent.cleanLaunch === true) {
      throw new Error("指定已有会话模式（existing_agent）不支持 cleanLaunch；仅 fresh 与 reuse_own 会话支持干净启动。");
    }
  }
  if (sessionMode !== "fresh") {
    if (agent.archiveOnFinish === true) {
      throw new Error(`当前会话模式（${sessionMode}）不支持 archiveOnFinish；仅 fresh 会话支持完成后自动归档工作区。`);
    }
    if (agent.isolation === "worktree") {
      throw new Error(`当前会话模式（${sessionMode}）不支持 worktree 隔离（isolation: "worktree"）；仅 fresh 会话支持 worktree 隔离。`);
    }
    if (agent.baseBranch?.trim()) {
      throw new Error(`当前会话模式（${sessionMode}）不支持 baseBranch；仅 fresh 会话配合 isolation: "worktree" 时支持。`);
    }
  } else {
    const isolation = resolveAgentWorkspaceIsolation(agent);
    if (isolation === "worktree" && !agent.cwd?.trim()) {
      throw new Error('worktree 隔离模式（isolation: "worktree"）必须填写工作目录（cwd，指向目标 Git 仓库）。');
    }
    if (agent.baseBranch?.trim() && isolation !== "worktree") {
      throw new Error('仅当 isolation 为 "worktree" 时才能设置 baseBranch。');
    }
  }
}

export function validateJobDraft(
  draft: AutomationJobDraft,
  options?: { existing?: Pick<AutomationJob, "enabled" | "schedule"> | null },
): void {
  if (!draft.name.trim()) throw new Error("任务名称不能为空。");
  if (draft.schedule.kind === "cron") {
    const cronCheck = validateCronExpression(draft.schedule.expression);
    if (!cronCheck.ok) throw new Error(`无效的 Cron 表达式：${cronCheck.error}`);
    if (!isValidTimeZone(draft.schedule.timeZone)) throw new Error(`无效的时区：${draft.schedule.timeZone}`);
  } else if (draft.schedule.kind === "once") {
    const existing = options?.existing;
    const allowPast =
      draft.enabled === false &&
      (!existing || (existing.enabled === false && existing.schedule.kind === "once"));
    const onceCheck = validateOnceTimestamp(draft.schedule.at, { allowPast });
    if (!onceCheck.ok) throw new Error(onceCheck.error);
  } else if (draft.schedule.kind === "event") {
    if (!draft.schedule.connectionId.trim()) throw new Error("请选择一个平台连接。");
    const repoCheck = normalizeRepositoryPath(draft.schedule.provider, draft.schedule.repository);
    if (!repoCheck.ok) throw new Error(repoCheck.error);
    if (!draft.schedule.resources?.length) {
      throw new Error("请至少选择一种监测资源（Issues、PR/MR、Actions 或 Releases）。");
    }
    if (
      !Number.isInteger(draft.schedule.pollIntervalMinutes) ||
      draft.schedule.pollIntervalMinutes < 1 ||
      draft.schedule.pollIntervalMinutes > 1440
    ) {
      throw new Error("轮询间隔必须是 1–1440 分钟之间的整数。");
    }
  }
  validateExecutionSpec(draft.mode, draft.script, draft.agent);
}

export interface ListJobsFilter {
  enabled?: boolean;
  mode?: "script" | "agent";
  group?: string;
  scheduleKind?: ScheduleRule["kind"];
  provider?: TriggerProvider;
  query?: string;
}
export interface ListEventJobsFilter { enabled?: boolean; provider?: TriggerProvider; query?: string }
export interface TestTriggerConnectionInput { connectionId?: string; provider?: TriggerProvider; baseUrl?: string; credential?: string }
export interface AutomationStatusOverview {
  schedulerRunning: boolean;
  daemonConnected: boolean;
  daemonError: string | null;
  totalJobs: number;
  enabledJobs: number;
  totalTriggers: number;
  enabledTriggers: number;
  runningCount: number;
  unreadFailureCount: number;
  settings: PluginSettings;
  statusSummary: StatusSummary;
  now: string;
}

const cleanOpt = (value?: string) => value?.trim() || undefined;
const patchOpt = (patchVal: string | undefined, existingVal: string | undefined) =>
  patchVal === undefined ? existingVal : cleanOpt(patchVal);
const computeNextRunIso = (job: AutomationJob, now: Date) => {
  if (!job.enabled) return null;
  if (job.schedule.kind === "event") {
    return getNextTriggerPollAt(job, now)?.toISOString() ?? null;
  }
  return getNextRunAt(job.schedule, now, job.lastScheduledAt, job.createdAt)?.toISOString() ?? null;
};

function normalizeExecutionSpec(
  mode: "script" | "agent",
  rawScript?: ScriptExecution,
  rawAgent?: AgentExecution,
  notifyEnabled = true,
) {
  const script =
    mode === "script" && rawScript
      ? {
          ...rawScript,
          command: rawScript.command.trim(),
          args: rawScript.args?.length ? rawScript.args : undefined,
          cwd: cleanOpt(rawScript.cwd),
          skipOnEmptyOutput: notifyEnabled ? rawScript.skipOnEmptyOutput : false,
        }
      : undefined;
  let agent: AgentExecution | undefined;
  if (mode === "agent" && rawAgent) {
    const normalizedModel = normalizeAgentModelFields(rawAgent.provider, rawAgent.model);
    const sessionMode = resolveAgentSessionMode(rawAgent);
    const isFresh = sessionMode === "fresh";
    const isExisting = sessionMode === "existing_agent";
    agent = {
      ...rawAgent,
      provider: normalizedModel.provider,
      model: normalizedModel.model,
      thinking: cleanOpt(rawAgent.thinking),
      modeId: cleanOpt(rawAgent.modeId),
      cwd: cleanOpt(rawAgent.cwd),
      prompt: rawAgent.prompt.trim(),
      silentWhenIdle: notifyEnabled ? rawAgent.silentWhenIdle : false,
      targetAgentId: isExisting ? cleanOpt(rawAgent.targetAgentId) : undefined,
      // Self-finish is always enabled for fresh/reuse_own; preserve invalid explicit true on existing_agent for validation.
      allowSelfDelete: isExisting ? (rawAgent.allowSelfDelete === true ? true : undefined) : true,
      // Preserve explicit false on fresh/reuse_own (effective default true); strip non-conflicting values on existing_agent.
      cleanLaunch: !isExisting ? rawAgent.cleanLaunch : rawAgent.cleanLaunch === true ? true : undefined,
      // Strip non-conflicting fresh-only defaults on non-fresh modes while preserving invalid explicit values for validation.
      archiveOnFinish: isFresh ? rawAgent.archiveOnFinish : rawAgent.archiveOnFinish === true ? true : undefined,
      isolation: isFresh ? rawAgent.isolation : rawAgent.isolation === "worktree" ? "worktree" : undefined,
      baseBranch: cleanOpt(rawAgent.baseBranch),
      preRun: rawAgent.preRun
        ? { ...rawAgent.preRun, command: rawAgent.preRun.command.trim(), cwd: cleanOpt(rawAgent.preRun.cwd) }
        : undefined,
    };
  }
  return { script, agent };
}

function normalizeEventSchedule(schedule: EventSchedule): EventSchedule {
  const repoCheck = normalizeRepositoryPath(schedule.provider, schedule.repository);
  const rawFilters = schedule.filters ?? DEFAULT_TRIGGER_FILTERS;
  return {
    kind: "event",
    provider: schedule.provider,
    connectionId: schedule.connectionId.trim(),
    repository: repoCheck.ok ? repoCheck.repository : schedule.repository.trim(),
    resources: [...new Set(schedule.resources)],
    pollIntervalMinutes: schedule.pollIntervalMinutes,
    filters: TriggerFiltersSchema.parse({
      states: rawFilters.states?.length ? [...new Set(rawFilters.states)] : undefined,
      labels: normalizeStringList(rawFilters.labels),
      branches: normalizeStringList(rawFilters.branches),
      actionConclusions: rawFilters.actionConclusions?.length ? [...new Set(rawFilters.actionConclusions)] : undefined,
      ignoreBots: rawFilters.ignoreBots ?? true,
      ignoreDrafts: rawFilters.ignoreDrafts ?? false,
      includeComments: rawFilters.includeComments ?? false,
    }),
  };
}

function normalizeJobDraft(draft: AutomationJobDraft): AutomationJobDraft {
  const schedule: ScheduleRule =
    draft.schedule.kind === "cron"
      ? { kind: "cron", expression: draft.schedule.expression.trim(), timeZone: draft.schedule.timeZone.trim() }
      : draft.schedule.kind === "once"
        ? { kind: "once", at: draft.schedule.at.trim() }
        : draft.schedule.kind === "event"
          ? normalizeEventSchedule(draft.schedule)
          : draft.schedule;
  const notifyPolicy = normalizeNotifyPolicy(draft.notifyPolicy);
  return {
    ...draft,
    name: draft.name.trim(),
    notes: cleanOpt(draft.notes),
    group: cleanOpt(draft.group),
    schedule,
    notifyPolicy,
    ...normalizeExecutionSpec(draft.mode, draft.script, draft.agent, isNotifyEnabled(notifyPolicy)),
  };
}

function assertScheduleFieldsMatch(
  targetKind: ScheduleRule["kind"],
  input: { cron?: string; timeZone?: string; intervalMinutes?: number; runAt?: string },
  isUpdate: boolean,
): void {
  const hint = (kind: string) => (isUpdate ? `；如需切换调度类型，请同时传入 scheduleKind: "${kind}"。` : "。");
  if (targetKind !== "cron" && (input.cron !== undefined || input.timeZone !== undefined)) {
    throw new Error(`当前调度类型为 ${targetKind}，不能直接设置 cron/timeZone${hint("cron")}`);
  }
  if (targetKind !== "interval" && input.intervalMinutes !== undefined) {
    throw new Error(`当前调度类型为 ${targetKind}，不能直接设置 intervalMinutes${hint("interval")}`);
  }
  if (targetKind !== "once" && input.runAt !== undefined) {
    throw new Error(`当前调度类型为 ${targetKind}，不能直接设置 runAt${hint("once")}`);
  }
}

function buildScheduleFromFlat(
  input: { scheduleKind: "cron" | "interval" | "once"; cron?: string; timeZone?: string; intervalMinutes?: number; runAt?: string },
  defaultTimeZone: string,
): ScheduleRule {
  if (input.scheduleKind === "cron") {
    const expression = input.cron?.trim();
    if (!expression) throw new Error('cron 调度必须提供 `cron`（5 段表达式，如 "0 9 * * 1-5"）。');
    return { kind: "cron", expression, timeZone: input.timeZone?.trim() || defaultTimeZone };
  }
  if (input.scheduleKind === "interval") {
    if (input.intervalMinutes === undefined) throw new Error("interval 调度必须提供 `intervalMinutes`（1–43200）。");
    return { kind: "interval", minutes: input.intervalMinutes };
  }
  const at = input.runAt?.trim();
  if (!at) throw new Error("once 调度必须提供 `runAt`（ISO-8601 时间戳）。");
  return { kind: "once", at };
}

function resolveSchedulePatch(existing: ScheduleRule, patch: FlatUpdateJobInput, defaultTimeZone: string): ScheduleRule {
  if (
    patch.scheduleKind === undefined &&
    patch.cron === undefined &&
    patch.timeZone === undefined &&
    patch.intervalMinutes === undefined &&
    patch.runAt === undefined
  ) {
    return existing;
  }
  const targetKind = patch.scheduleKind ?? existing.kind;
  assertScheduleFieldsMatch(targetKind, patch, true);
  if (targetKind === "event") return existing;
  if (targetKind === "cron") {
    return buildScheduleFromFlat(
      {
        scheduleKind: "cron",
        cron: patch.cron?.trim() ?? (existing.kind === "cron" ? existing.expression : undefined),
        timeZone: patch.timeZone?.trim() ?? (existing.kind === "cron" ? existing.timeZone : defaultTimeZone),
      },
      defaultTimeZone,
    );
  }
  if (targetKind === "interval") {
    return buildScheduleFromFlat(
      { scheduleKind: "interval", intervalMinutes: patch.intervalMinutes ?? (existing.kind === "interval" ? existing.minutes : undefined) },
      defaultTimeZone,
    );
  }
  return buildScheduleFromFlat(
    { scheduleKind: "once", runAt: patch.runAt?.trim() ?? (existing.kind === "once" ? existing.at : undefined) },
    defaultTimeZone,
  );
}

const SCRIPT_ONLY_FIELDS = ["command", "args", "skipExitCodes", "skipOnEmptyOutput"] as const;
const AGENT_ONLY_FIELDS = [
  "prompt", "provider", "model", "thinking", "modeId", "silentWhenIdle", "sessionMode", "targetAgentId",
  "cleanLaunch", "archiveOnFinish", "isolation", "baseBranch", "resetSession",
  "preRunCommand", "preRunCwd", "preRunTimeoutMs", "preRunSkipExitCodes", "preRunInjectOutput",
] as const;

type FlatExecPatch = FlatCreateJobInput | FlatUpdateJobInput | FlatCreateEventJobInput | FlatUpdateEventJobInput;

function assertModeFieldsMatch(targetMode: "script" | "agent", input: FlatExecPatch, isUpdate: boolean): void {
  const rec = input as Record<string, unknown>;
  if (targetMode === "script") {
    const bad = AGENT_ONLY_FIELDS.filter((k) => rec[k] !== undefined);
    if (bad.length > 0) {
      throw new Error(
        isUpdate
          ? `当前任务模式为 script，不能设置 Agent 专属字段（${bad.join(", ")}）；如需切换模式，请同时传入 mode: "agent"。`
          : `脚本模式（mode: "script"）不支持 Agent 专属字段（${bad.join(", ")}）。`,
      );
    }
    if (
      input.timeoutMs !== undefined &&
      (!Number.isInteger(input.timeoutMs) || input.timeoutMs < MIN_SCRIPT_TIMEOUT_MS || input.timeoutMs > MAX_EXECUTION_TIMEOUT_MS)
    ) {
      throw new Error(
        `脚本模式超时时间 timeoutMs 必须在 ${MIN_SCRIPT_TIMEOUT_MS}–${MAX_EXECUTION_TIMEOUT_MS} 毫秒（${MIN_SCRIPT_TIMEOUT_SEC}–${MAX_EXECUTION_TIMEOUT_SEC} 秒）之间。`,
      );
    }
    return;
  }
  const bad = SCRIPT_ONLY_FIELDS.filter((k) => rec[k] !== undefined);
  if (bad.length > 0) {
    throw new Error(
      isUpdate
        ? `当前任务模式为 agent，不能设置脚本专属字段（${bad.join(", ")}）；如需切换模式，请同时传入 mode: "script"。`
        : `Agent 模式（mode: "agent"）不支持脚本专属字段（${bad.join(", ")}）。`,
    );
  }
  if (
    input.timeoutMs !== undefined &&
    (!Number.isInteger(input.timeoutMs) || input.timeoutMs < MIN_AGENT_TIMEOUT_MS || input.timeoutMs > MAX_EXECUTION_TIMEOUT_MS)
  ) {
    throw new Error(
      `Agent 模式超时时间 timeoutMs 必须在 ${MIN_AGENT_TIMEOUT_MS}–${MAX_EXECUTION_TIMEOUT_MS} 毫秒（${MIN_AGENT_TIMEOUT_SEC}–${MAX_EXECUTION_TIMEOUT_SEC} 秒）之间。`,
    );
  }
  if (
    input.preRunTimeoutMs !== undefined &&
    (!Number.isInteger(input.preRunTimeoutMs) ||
      input.preRunTimeoutMs < MIN_PRE_RUN_TIMEOUT_MS ||
      input.preRunTimeoutMs > MAX_EXECUTION_TIMEOUT_MS)
  ) {
    throw new Error(
      `前置门禁超时时间 preRunTimeoutMs 必须在 ${MIN_PRE_RUN_TIMEOUT_MS}–${MAX_EXECUTION_TIMEOUT_MS} 毫秒（${MIN_PRE_RUN_TIMEOUT_SEC}–${MAX_EXECUTION_TIMEOUT_SEC} 秒）之间。`,
    );
  }
}

function buildFlatExecution(
  mode: "script" | "agent",
  patch: FlatExecPatch,
  existing?: { script?: ScriptExecution; agent?: AgentExecution },
  fallbackCwd?: string,
  resetLabel?: string,
  notifyState: { wasEnabled?: boolean; nextEnabled: boolean } = { nextEnabled: true },
): { script?: ScriptExecution; agent?: AgentExecution; cwd: string | undefined } {
  const { wasEnabled, nextEnabled } = notifyState;
  const reenabledNotify = Boolean(existing && wasEnabled === false && nextEnabled);
  if (mode === "script") {
    const command = (patch.command ?? existing?.script?.command ?? "").trim();
    if (!command) throw new Error("脚本模式必须提供 `command`（命令或脚本路径）。");
    if (!nextEnabled && patch.skipOnEmptyOutput === true) {
      throw new Error(
        existing && patch.notifyPolicy === undefined
          ? '当前任务已关闭通知（notifyPolicy: "history_only"），不能开启空输出静默（skipOnEmptyOutput）；如需启用请同时传入 notifyPolicy: "on_result"。'
          : '关闭通知（notifyPolicy: "history_only"）时不支持空输出静默（skipOnEmptyOutput: true）；如需启用请设置 notifyPolicy: "on_result"。',
      );
    }
    const cwd = patchOpt(patch.cwd, existing?.script?.cwd);
    const skipOnEmptyOutput = !nextEnabled
      ? false
      : patch.skipOnEmptyOutput !== undefined
        ? patch.skipOnEmptyOutput
        : reenabledNotify
          ? true
          : existing?.script?.skipOnEmptyOutput;
    return {
      script: ScriptExecutionSchema.parse({
        command,
        args: patch.args ?? existing?.script?.args,
        cwd,
        timeoutMs: patch.timeoutMs ?? existing?.script?.timeoutMs,
        skipExitCodes: patch.skipExitCodes ?? existing?.script?.skipExitCodes,
        skipOnEmptyOutput,
      }),
      cwd,
    };
  }

  const prev = existing?.agent;
  const prompt = (patch.prompt ?? prev?.prompt ?? "").trim();
  if (!prompt) throw new Error("Agent 模式必须提供 `prompt` 指令。");
  const cwd = prev ? patchOpt(patch.cwd, prev.cwd) : cleanOpt(patch.cwd) ?? cleanOpt(fallbackCwd);

  let nextProvider = prev?.provider;
  let providerChanged = false;
  let embeddedModel: string | undefined;
  if (patch.provider !== undefined) {
    const split = normalizeAgentModelFields(patch.provider, undefined);
    nextProvider = split.provider;
    embeddedModel = split.model;
    providerChanged = (nextProvider ?? "") !== (prev?.provider ?? "");
  }
  const nextModel =
    patch.model !== undefined
      ? normalizeAgentModelFields(nextProvider, patch.model).model
      : providerChanged
        ? embeddedModel
        : embeddedModel ?? normalizeAgentModelFields(nextProvider, prev?.model).model;
  const nextThinking = patch.thinking !== undefined ? cleanOpt(patch.thinking) : providerChanged ? undefined : prev?.thinking;
  const nextModeId = patch.modeId !== undefined ? cleanOpt(patch.modeId) : providerChanged ? undefined : prev?.modeId;

  const basePreRun = prev?.preRun;
  const preRunCommand = patchOpt(patch.preRunCommand, basePreRun?.command);
  const hasOrphanPreRun =
    patch.preRunCwd !== undefined ||
    patch.preRunTimeoutMs !== undefined ||
    patch.preRunSkipExitCodes !== undefined ||
    patch.preRunInjectOutput !== undefined;
  if (!preRunCommand && hasOrphanPreRun && (!prev || patch.preRunCommand === undefined)) {
    throw new Error("设置前置门禁参数（preRun*）时必须提供 `preRunCommand`。");
  }

  const nextSessionMode = patch.sessionMode ?? prev?.sessionMode;
  const effMode = nextSessionMode ?? "fresh";
  let nextTargetAgentId: string | undefined;
  if (effMode !== "existing_agent") {
    if (patch.targetAgentId !== undefined && patch.targetAgentId.trim() !== "") {
      throw new Error(
        `当前会话模式为 ${effMode}，不能设置 targetAgentId；如需指定已有会话，请同时传入 sessionMode: "existing_agent"。`,
      );
    }
  } else {
    nextTargetAgentId = patchOpt(patch.targetAgentId, prev?.targetAgentId);
    if (!nextTargetAgentId) throw new Error("会话模式为 existing_agent 时必须提供 `targetAgentId`。");
  }

  if (patch.cleanLaunch === true && effMode === "existing_agent") {
    throw new Error("指定已有会话模式（existing_agent）不支持 cleanLaunch；仅 fresh 与 reuse_own 会话支持干净启动。");
  }
  if (effMode !== "fresh") {
    if (patch.archiveOnFinish === true) {
      throw new Error(`当前会话模式为 ${effMode}，不支持 archiveOnFinish；仅 fresh 会话支持完成后自动归档工作区。`);
    }
    if (patch.isolation === "worktree") {
      throw new Error(`当前会话模式为 ${effMode}，不支持 worktree 隔离（isolation: "worktree"）；仅 fresh 会话支持 worktree 隔离。`);
    }
    if (patch.baseBranch !== undefined && patch.baseBranch.trim() !== "") {
      throw new Error(`当前会话模式为 ${effMode}，不支持 baseBranch；仅 fresh 会话配合 isolation: "worktree" 时支持。`);
    }
  }
  const nextArchiveOnFinish = effMode === "fresh" ? (patch.archiveOnFinish ?? prev?.archiveOnFinish) : undefined;
  const nextIsolation = effMode === "fresh" ? (patch.isolation ?? prev?.isolation) : undefined;
  const effIsolation = nextIsolation ?? "local";
  if (effMode === "fresh" && effIsolation === "worktree" && !cwd) {
    throw new Error('worktree 隔离模式（isolation: "worktree"）必须填写工作目录（cwd，指向目标 Git 仓库）。');
  }
  if (effMode === "fresh" && effIsolation !== "worktree" && patch.baseBranch !== undefined && patch.baseBranch.trim() !== "") {
    throw new Error('仅当 isolation 为 "worktree" 时才能设置 baseBranch。');
  }
  const nextBaseBranch =
    effMode === "fresh" && effIsolation === "worktree" ? patchOpt(patch.baseBranch, prev?.baseBranch) : undefined;

  if (patch.silentWhenIdle === true) {
    if (effMode === "existing_agent") {
      throw new Error(
        "指定已有会话模式（existing_agent）不支持无结果静默（silentWhenIdle）；如需零 token 门禁请使用前置门禁脚本（preRun）。",
      );
    }
    if (!nextEnabled) {
      throw new Error(
        existing && patch.notifyPolicy === undefined
          ? '当前任务已关闭通知（notifyPolicy: "history_only"），不能开启无结果静默（silentWhenIdle）；如需启用请同时传入 notifyPolicy: "on_result"。'
          : '关闭通知（notifyPolicy: "history_only"）时不支持无结果静默（silentWhenIdle: true）；如需启用请设置 notifyPolicy: "on_result"。',
      );
    }
  }

  const agent = AgentExecutionSchema.parse({
    provider: nextProvider,
    model: nextModel,
    thinking: nextThinking,
    modeId: nextModeId,
    cwd,
    prompt,
    preRun: preRunCommand
      ? {
          command: preRunCommand,
          cwd: patchOpt(patch.preRunCwd, basePreRun?.cwd),
          timeoutMs: patch.preRunTimeoutMs ?? basePreRun?.timeoutMs,
          skipExitCodes: patch.preRunSkipExitCodes ?? basePreRun?.skipExitCodes,
          injectOutput: patch.preRunInjectOutput ?? basePreRun?.injectOutput,
        }
      : undefined,
    silentWhenIdle: !nextEnabled
      ? false
      : patch.silentWhenIdle !== undefined
        ? patch.silentWhenIdle
        : effMode === "existing_agent"
          ? false
          : reenabledNotify
            ? true
            : prev?.silentWhenIdle ?? true,
    timeoutMs: patch.timeoutMs ?? prev?.timeoutMs,
    sessionMode: nextSessionMode,
    targetAgentId: nextTargetAgentId,
    allowSelfDelete: effMode === "existing_agent" ? undefined : true,
    cleanLaunch: effMode === "existing_agent" ? undefined : patch.cleanLaunch ?? prev?.cleanLaunch,
    archiveOnFinish: nextArchiveOnFinish,
    isolation: nextIsolation,
    baseBranch: nextBaseBranch,
  });
  if ((patch as { resetSession?: boolean }).resetSession && resolveAgentSessionMode(agent) !== "reuse_own") {
    throw new Error(`仅持久会话模式（reuse_own）的 Agent ${resetLabel ?? "任务"}支持 resetSession。`);
  }
  return { agent, cwd };
}

export class AutomationService {
  private readonly storage: AutomationStorage;
  private readonly runner: AutomationRunner;
  private readonly scheduler: AutomationScheduler;
  private readonly connection: DaemonConnectionManager;
  private readonly notifier: DefaultNotificationDispatcher;
  private readonly paseoNotifier?: PaseoNotifierChannel;
  private readonly notifySubscribers: (reason: string) => void;
  private readonly triggerPoller?: TriggerPoller;
  private readonly triggerFetch?: TriggerFetchFn;

  constructor(deps: {
    storage: AutomationStorage;
    runner: AutomationRunner;
    scheduler: AutomationScheduler;
    connection: DaemonConnectionManager;
    notifier: DefaultNotificationDispatcher;
    paseoNotifier?: PaseoNotifierChannel;
    notifySubscribers: (reason: string) => void;
    triggerPoller?: TriggerPoller;
    triggerFetch?: TriggerFetchFn;
  }) {
    this.storage = deps.storage;
    this.runner = deps.runner;
    this.scheduler = deps.scheduler;
    this.connection = deps.connection;
    this.notifier = deps.notifier;
    this.paseoNotifier = deps.paseoNotifier;
    this.notifySubscribers = deps.notifySubscribers;
    this.triggerPoller = deps.triggerPoller;
    this.triggerFetch = deps.triggerFetch;
  }

  async getSettings(): Promise<PluginSettings> {
    return this.storage.getSettings();
  }

  private runtimeStatus() {
    return {
      schedulerRunning: this.scheduler.isRunning,
      daemonConnected: this.connection.connected,
      daemonError: this.connection.bootstrapError,
    };
  }

  async getSnapshot() {
    const data = await this.storage.getSnapshotData();
    return { ...data, ...this.runtimeStatus(), channels: this.notifier.listChannels(data.settings), now: new Date().toISOString() };
  }

  async listJobs(filter: ListJobsFilter = {}) {
    const snapshot = await this.storage.getSnapshotData();
    const now = new Date();
    const q = filter.query?.trim() ?? "";
    const groupFilter = filter.group?.trim().toLowerCase();
    const connById = new Map(snapshot.triggerConnections.map((c) => [c.id, c]));
    return snapshot.jobs
      .filter(
        (job) =>
          (filter.enabled === undefined || job.enabled === filter.enabled) &&
          (filter.mode === undefined || job.mode === filter.mode) &&
          (filter.scheduleKind === undefined || job.schedule.kind === filter.scheduleKind) &&
          (filter.provider === undefined || (job.schedule.kind === "event" && job.schedule.provider === filter.provider)) &&
          (!groupFilter || (job.group?.trim().toLowerCase() ?? "") === groupFilter) &&
          matchesJobQuery(job, q),
      )
      .map((job) => ({
        job,
        nextRunAt: computeNextRunIso(job, now),
        lastRun: snapshot.recentRunsByJob[job.id]?.[0] ?? null,
        ...(job.schedule.kind === "event"
          ? { connectionName: connById.get(job.schedule.connectionId)?.name ?? null }
          : {}),
      }));
  }

  async listEventJobsWithConnections(filter: ListEventJobsFilter = {}) {
    const snapshot = await this.storage.getSnapshotData();
    const now = new Date();
    const connById = new Map(snapshot.triggerConnections.map((c) => [c.id, c]));
    const q = filter.query?.trim() ?? "";
    const jobs = snapshot.jobs
      .filter(isEventJob)
      .filter(
        (job) =>
          (filter.enabled === undefined || job.enabled === filter.enabled) &&
          (filter.provider === undefined || job.schedule.provider === filter.provider) &&
          matchesJobQuery(job, q),
      )
      .map((job) => ({
        job,
        connectionName: connById.get(job.schedule.connectionId)?.name ?? null,
        nextRunAt: computeNextRunIso(job, now),
        lastRun: snapshot.recentRunsByJob[job.id]?.[0] ?? null,
      }));
    return { jobs, connections: snapshot.triggerConnections };
  }

  async getJobDetail(jobId: string, recentLimit = 5) {
    const job = await this.storage.getJob(jobId);
    if (!job) return null;
    const recentRuns =
      recentLimit > 0 ? (await this.storage.queryRuns({ jobId, filter: "all", limit: recentLimit })).runs : [];
    return { job, nextRunAt: computeNextRunIso(job, new Date()), recentRuns };
  }

  async saveJob(draft: AutomationJobDraft): Promise<AutomationJob> {
    const normalized = normalizeJobDraft(AutomationJobDraftSchema.parse(draft));
    let job: AutomationJob | null;
    if (normalized.id) {
      job = await this.storage.updateJob(normalized.id, (existing) => {
        validateJobDraft(normalized, { existing });
        return normalized;
      });
    } else {
      validateJobDraft(normalized);
      job = await this.storage.saveJob(normalized);
    }
    if (!job) throw new Error(`任务不存在：${normalized.id}`);
    this.notifySubscribers("job_saved");
    return job;
  }

  async createJobFromFlat(input: FlatCreateJobInput, options?: { callerCwd?: string }) {
    assertModeFieldsMatch(input.mode, input, false);
    assertScheduleFieldsMatch(input.scheduleKind, input, false);
    const settings = await this.storage.getSettings();
    const schedule = buildScheduleFromFlat(input, settings.defaultTimeZone);
    const nextNotifyPolicy = normalizeNotifyPolicy(input.notifyPolicy ?? "on_result");
    const { script, agent, cwd } = buildFlatExecution(input.mode, input, undefined, options?.callerCwd, "任务", {
      nextEnabled: isNotifyEnabled(nextNotifyPolicy),
    });
    const job = await this.saveJob({
      name: input.name,
      notes: input.notes,
      group: input.group,
      enabled: input.enabled ?? true,
      mode: input.mode,
      schedule,
      script,
      agent,
      notifyPolicy: nextNotifyPolicy,
    });
    return { job, effectiveCwd: resolveWorkingDir(cwd, settings.scriptsDir) };
  }

  async updateJobFromFlat(jobId: string, patch: FlatUpdateJobInput) {
    let effectiveCwd = "";
    const job = await this.storage.updateJob(
      jobId,
      (existing, settings) => {
        const nextMode = patch.mode ?? existing.mode;
        assertModeFieldsMatch(nextMode, patch, true);
        const schedule = resolveSchedulePatch(existing.schedule, patch, settings.defaultTimeZone);
        const nextNotifyPolicy = normalizeNotifyPolicy(patch.notifyPolicy ?? existing.notifyPolicy);
        const { script, agent, cwd } = buildFlatExecution(nextMode, patch, existing, undefined, "任务", {
          wasEnabled: isNotifyEnabled(existing.notifyPolicy),
          nextEnabled: isNotifyEnabled(nextNotifyPolicy),
        });
        effectiveCwd = resolveWorkingDir(cwd, settings.scriptsDir);
        const draft = normalizeJobDraft({
          id: existing.id,
          name: patch.name ?? existing.name,
          notes: patchOpt(patch.notes, existing.notes),
          group: patchOpt(patch.group, existing.group),
          enabled: patch.enabled ?? existing.enabled,
          mode: nextMode,
          schedule,
          script,
          agent,
          notifyPolicy: nextNotifyPolicy,
          notifyChannels: existing.notifyChannels,
        });
        validateJobDraft(draft, { existing });
        return draft;
      },
      { resetPersistentAgent: patch.resetSession === true },
    );
    if (!job) throw new Error(`任务不存在：${jobId}`);
    this.notifySubscribers("job_saved");
    return { job, effectiveCwd };
  }

  async resetJobSession(jobId: string) {
    let previousAgentId: string | null = null;
    let unchanged: AutomationJob | null = null;
    const updated = await this.storage.updateJobFields(jobId, (current) => {
      if (current.mode !== "agent" || resolveAgentSessionMode(current.agent) !== "reuse_own") {
        throw new Error("仅持久会话模式（reuse_own）的 Agent 任务支持重置会话。");
      }
      previousAgentId = current.persistentAgentId ?? null;
      if (!previousAgentId) {
        unchanged = current;
        return null;
      }
      return { ...current, persistentAgentId: null };
    });
    if (unchanged) return { job: unchanged, previousAgentId: null };
    if (!updated) throw new Error(`任务不存在：${jobId}`);
    this.notifySubscribers("job_session_reset");
    return { job: updated, previousAgentId };
  }

  /** Applies a run's own `automation_finish_self` request; permission is re-checked inside the storage transaction. */
  async finishOwnJob(jobId: string, action: "delete" | "pause"): Promise<void> {
    const guard = (job: AutomationJob) => {
      if (!resolveEffectiveAllowSelfDelete(job)) throw new Error("该任务不支持自行删除或暂停。");
    };
    if (action === "pause") {
      await this.toggleJob(jobId, false, guard);
    } else if (!(await this.deleteJob(jobId, guard))) {
      throw new Error(`任务不存在：${jobId}`);
    }
  }

  async deleteJob(jobId: string, guard?: (job: AutomationJob) => void): Promise<boolean> {
    const ok = await this.storage.deleteJob(jobId, guard);
    if (ok) this.notifySubscribers("job_deleted");
    return ok;
  }

  async toggleJob(jobId: string, enabled: boolean, guard?: (job: AutomationJob) => void): Promise<AutomationJob> {
    let unchanged: AutomationJob | null = null;
    const job = await this.storage.updateJobFields(jobId, (current) => {
      guard?.(current);
      if (current.enabled === enabled) {
        unchanged = current;
        return null;
      }
      if (enabled && current.schedule.kind === "once") {
        const onceCheck = validateOnceTimestamp(current.schedule.at, { allowPast: false });
        if (!onceCheck.ok) throw new Error(onceCheck.error);
      }
      if (current.schedule.kind === "event") {
        return {
          ...current,
          enabled,
          lastScheduledAt: null,
          ...(current.eventState
            ? {
                eventState: {
                  ...current.eventState,
                  lastPollError: enabled ? null : current.eventState.lastPollError,
                },
              }
            : {}),
        };
      }
      return {
        ...current,
        enabled,
        lastScheduledAt: enabled ? (current.schedule.kind === "once" ? null : new Date().toISOString()) : current.lastScheduledAt,
      };
    });
    if (unchanged) return unchanged;
    if (!job) throw new Error(`任务不存在：${jobId}`);
    this.notifySubscribers("job_toggled");
    return job;
  }

  async runJobNow(jobId: string): Promise<AutomationRun> {
    const job = await this.storage.getJob(jobId);
    if (!job) throw new Error(`任务不存在：${jobId}`);
    const triggerContext =
      job.schedule.kind === "event"
        ? {
            logHeaderLines: [
              `Provider: ${job.schedule.provider}`,
              `Repository: ${job.schedule.repository}`,
              "ManualTriggerTest: true",
            ],
          }
        : undefined;
    return this.scheduler.runJobNow(job, triggerContext);
  }

  async pollJobNow(jobId: string): Promise<PollTriggerResult> {
    if (!this.triggerPoller) throw new Error("触发器轮询服务未初始化。");
    return this.triggerPoller.pollJobNow(jobId);
  }

  async cancelRun(jobId: string, runId: string): Promise<AutomationRun> {
    return this.runner.cancelRun(jobId, runId);
  }

  async listRuns(input: { jobId?: string; filter: RunFilter; limit: number }) {
    return this.storage.queryRuns(input);
  }
  async getRunLog(runId: string) {
    return { runId, ...(await this.storage.readRunLog(runId)) };
  }

  async markRunsRead(input: { runId?: string; jobId?: string }) {
    const result = await this.storage.markFailedRunsRead(input);
    if (result.markedCount > 0) this.notifySubscribers("runs_read");
    return result;
  }

  async updateSettings(settings: PluginSettings): Promise<PluginSettings> {
    if (!settings.scriptsDir.trim()) throw new Error("默认脚本目录不能为空。");
    if (!isValidTimeZone(settings.defaultTimeZone)) throw new Error(`无效的默认时区：${settings.defaultTimeZone}`);
    const normalizedDefault = normalizeAgentModelFields(settings.defaultAgent.provider, settings.defaultAgent.model);
    const saved = await this.storage.saveSettings({
      ...settings,
      scriptsDir: settings.scriptsDir.trim(),
      defaultTimeZone: settings.defaultTimeZone.trim(),
      defaultAgent: {
        provider: normalizedDefault.provider ?? "",
        model: normalizedDefault.model,
        thinking: cleanOpt(settings.defaultAgent.thinking),
        modeId: cleanOpt(settings.defaultAgent.modeId),
      },
    });
    this.notifySubscribers("settings_updated");
    return saved;
  }

  async testNotification(input?: { title?: string; body?: string }): Promise<TestNotificationResult> {
    if (!this.paseoNotifier) return { status: "unavailable" };
    return this.paseoNotifier.sendTest(input);
  }

  async getStatus(): Promise<AutomationStatusOverview> {
    const [jobs, settings, counts, statusSummary] = await Promise.all([
      this.storage.listJobs(),
      this.storage.getSettings(),
      this.storage.getUnreadFailureAndRunningCounts(),
      this.storage.getStatusSummary(),
    ]);
    const eventJobs = jobs.filter(isEventJob);
    return {
      ...this.runtimeStatus(),
      totalJobs: jobs.length,
      enabledJobs: jobs.filter((j) => j.enabled).length,
      totalTriggers: eventJobs.length,
      enabledTriggers: eventJobs.filter((j) => j.enabled).length,
      ...counts,
      settings,
      statusSummary,
      now: new Date().toISOString(),
    };
  }

  async listTriggerConnections(): Promise<TriggerConnection[]> {
    return this.storage.listTriggerConnections();
  }

  async saveTriggerConnection(draft: TriggerConnectionDraft): Promise<TriggerConnection> {
    const parsed = TriggerConnectionDraftSchema.parse(draft);
    if (!parsed.name.trim()) throw new Error("连接名称不能为空。");
    const baseCheck = normalizeTriggerBaseUrl(parsed.provider, parsed.baseUrl);
    if (!baseCheck.ok) throw new Error(baseCheck.error);
    if (!parsed.id && !parsed.credential?.trim()) throw new Error("请填写平台访问令牌（Token）。");
    const saved = await this.storage.saveTriggerConnection({
      ...parsed,
      name: parsed.name.trim(),
      baseUrl: baseCheck.baseUrl,
      credential: cleanOpt(parsed.credential),
    });
    this.notifySubscribers("trigger_connection_saved");
    return saved;
  }

  async deleteTriggerConnection(connectionId: string): Promise<boolean> {
    const ok = await this.storage.deleteTriggerConnection(connectionId);
    if (ok) this.notifySubscribers("trigger_connection_deleted");
    return ok;
  }

  async testTriggerConnection(input: TestTriggerConnectionInput) {
    let existing: TriggerConnection | null = null;
    let provider: TriggerProvider;
    let rawBaseUrl: string;
    let credential: string | null = null;

    if (input.connectionId) {
      existing = await this.storage.getTriggerConnection(input.connectionId);
      if (!existing) throw new Error(`平台连接不存在：${input.connectionId}`);
      provider = input.provider ?? existing.provider;
      rawBaseUrl = input.baseUrl?.trim() ? input.baseUrl : existing.baseUrl;
      credential = input.credential?.trim() || (await this.storage.getTriggerCredential(existing.id));
    } else {
      if (!input.provider) throw new Error("测试未保存连接时必须指定平台类型。");
      provider = input.provider;
      rawBaseUrl = input.baseUrl ?? "";
      credential = input.credential?.trim() || null;
    }

    const baseCheck = normalizeTriggerBaseUrl(provider, rawBaseUrl);
    if (!baseCheck.ok) throw new Error(baseCheck.error);
    if (!credential) throw new Error("请填写平台访问令牌（Token）后再测试连接。");

    const nowIso = new Date().toISOString();
    const shouldPersist =
      existing !== null && existing.provider === provider && existing.baseUrl === baseCheck.baseUrl && !input.credential?.trim();
    const persistOutcome = async (patch: (cur: TriggerConnection) => TriggerConnection) => {
      if (!shouldPersist || !existing) return existing;
      const updated = await this.storage.updateTriggerConnectionFields(existing.id, patch);
      this.notifySubscribers("trigger_connection_tested");
      return updated;
    };

    try {
      const outcome = await getTriggerAdapter(provider).testConnection({
        baseUrl: baseCheck.baseUrl,
        credential,
        fetchImpl: this.triggerFetch,
      });
      const connection = await persistOutcome((cur) => ({
        ...cur,
        accountLogin: outcome.accountLogin ?? cur.accountLogin ?? null,
        lastTestedAt: nowIso,
        lastTestOk: outcome.ok,
        lastTestError: null,
      }));
      return { ok: outcome.ok, accountLogin: outcome.accountLogin, message: outcome.message, connection };
    } catch (error) {
      const safeMessage = redactTriggerCredentials(formatErrorMessage(error), [credential]);
      const connection = await persistOutcome((cur) => ({
        ...cur,
        lastTestedAt: nowIso,
        lastTestOk: false,
        lastTestError: safeMessage,
      }));
      return { ok: false, accountLogin: null, message: safeMessage, connection };
    }
  }

  async createEventJobFromFlat(input: FlatCreateEventJobInput, options?: { callerCwd?: string }) {
    assertModeFieldsMatch(input.mode, input, false);
    const settings = await this.storage.getSettings();
    const conn = await this.storage.getTriggerConnection(input.connectionId);
    if (!conn) throw new Error(`关联的平台连接不存在：${input.connectionId}`);
    const nextNotifyPolicy = normalizeNotifyPolicy(input.notifyPolicy ?? "on_result");
    const { script, agent, cwd } = buildFlatExecution(input.mode, input, undefined, options?.callerCwd, "任务", {
      nextEnabled: isNotifyEnabled(nextNotifyPolicy),
    });
    const job = await this.saveJob({
      name: input.name,
      notes: input.notes,
      group: input.group,
      enabled: input.enabled ?? true,
      mode: input.mode,
      schedule: {
        kind: "event",
        provider: conn.provider,
        connectionId: conn.id,
        repository: input.repository,
        resources: input.resources,
        pollIntervalMinutes: input.pollIntervalMinutes ?? 5,
        filters: TriggerFiltersSchema.parse({
          states: input.states,
          labels: input.labels,
          branches: input.branches,
          actionConclusions: input.actionConclusions,
          ignoreBots: input.ignoreBots ?? true,
          ignoreDrafts: input.ignoreDrafts ?? false,
          includeComments: input.includeComments ?? false,
        }),
      },
      script,
      agent,
      notifyPolicy: nextNotifyPolicy,
    });
    return { job, effectiveCwd: resolveWorkingDir(cwd, settings.scriptsDir) };
  }

  async updateEventJobFromFlat(jobId: string, patch: FlatUpdateEventJobInput) {
    let effectiveCwd = "";
    const job = await this.storage.updateJob(
      jobId,
      (existing, settings, triggerConnections) => {
        const nextMode = patch.mode ?? existing.mode;
        assertModeFieldsMatch(nextMode, patch, true);
        const prevEvent = existing.schedule.kind === "event" ? existing.schedule : null;
        const nextConnectionId = patch.connectionId ?? prevEvent?.connectionId;
        if (!nextConnectionId) {
          throw new Error("将该任务切换为事件触发调度时，必须提供 `connectionId`、`repository` 和 `resources`。");
        }
        const conn = triggerConnections.find((c) => c.id === nextConnectionId);
        if (!conn) throw new Error(`关联的平台连接不存在：${nextConnectionId}`);
        const nextRepository = patch.repository ?? prevEvent?.repository;
        if (!nextRepository) {
          throw new Error("将该任务切换为事件触发调度时，必须提供 `repository`。");
        }
        const nextResources = patch.resources ?? prevEvent?.resources;
        if (!nextResources?.length) {
          throw new Error("将该任务切换为事件触发调度时，必须提供 `resources`。");
        }
        const baseFilters = prevEvent?.filters ?? DEFAULT_TRIGGER_FILTERS;
        const nextNotifyPolicy = normalizeNotifyPolicy(patch.notifyPolicy ?? existing.notifyPolicy);
        const { script, agent, cwd } = buildFlatExecution(nextMode, patch, existing, undefined, "任务", {
          wasEnabled: isNotifyEnabled(existing.notifyPolicy),
          nextEnabled: isNotifyEnabled(nextNotifyPolicy),
        });
        effectiveCwd = resolveWorkingDir(cwd, settings.scriptsDir);
        const draft = normalizeJobDraft({
          id: existing.id,
          name: patch.name ?? existing.name,
          notes: patchOpt(patch.notes, existing.notes),
          group: patchOpt(patch.group, existing.group),
          enabled: patch.enabled ?? existing.enabled,
          mode: nextMode,
          schedule: {
            kind: "event",
            provider: conn.provider,
            connectionId: conn.id,
            repository: nextRepository,
            resources: nextResources,
            pollIntervalMinutes: patch.pollIntervalMinutes ?? prevEvent?.pollIntervalMinutes ?? 5,
            filters: TriggerFiltersSchema.parse({
              states: patch.states !== undefined ? patch.states : baseFilters.states,
              labels: patch.labels !== undefined ? patch.labels : baseFilters.labels,
              branches: patch.branches !== undefined ? patch.branches : baseFilters.branches,
              actionConclusions:
                patch.actionConclusions !== undefined ? patch.actionConclusions : baseFilters.actionConclusions,
              ignoreBots: patch.ignoreBots ?? baseFilters.ignoreBots,
              ignoreDrafts: patch.ignoreDrafts ?? baseFilters.ignoreDrafts,
              includeComments: patch.includeComments ?? baseFilters.includeComments,
            }),
          },
          script,
          agent,
          notifyPolicy: nextNotifyPolicy,
          notifyChannels: existing.notifyChannels,
        });
        validateJobDraft(draft, { existing });
        return draft;
      },
      { resetPersistentAgent: patch.resetSession === true },
    );
    if (!job) throw new Error(`任务不存在：${jobId}`);
    this.notifySubscribers("job_saved");
    return { job, effectiveCwd };
  }
}
