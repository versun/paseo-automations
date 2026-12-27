import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PaseoAgentHandle, PaseoAgentRunResult, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import { classifyRunError, formatErrorMessage } from "../shared/error-kind";
import {
  extractPreferredProviders,
  formatProviderSpec,
  normalizeAgentModelFields,
  resolveEffectiveAgentConfig,
  resolveEffectiveModeId,
  resolvePaseoPrimaryTarget,
  resolveProviderDefaultModel,
  supportsThinkingOption,
  type ProviderCatalogEntry,
  type ProviderModeOption,
  type ProviderModelOption,
} from "../shared/provider-models";
import { isSameScheduleRule } from "../shared/schedule-time";
import {
  AUTOMATION_JOB_LABEL,
  AUTOMATION_RUN_LABEL,
  AUTOMATION_SESSION_MODE_LABEL,
  hasPersistentSessionConfigChanged,
  resolveAgentSessionMode,
  resolveAgentWorkspaceIsolation,
  resolveEffectiveAllowSelfDelete,
  resolveEffectiveArchiveOnFinish,
  resolveEffectiveCleanLaunch,
  resolveEffectiveSilentWhenIdle,
  resolveEffectiveSkipOnEmptyOutput,
  type AgentExecution,
  type AgentSessionMode,
  type AutomationJob,
  type AutomationRun,
  type PluginSettings,
  type RunArchiveStatus,
  type RunErrorKind,
  type RunTrigger,
  type ScheduleRule,
  type SkipReason,
  type TriggerEventSummary,
} from "../shared/schema";
import type { AutomationAgentTools, ExplicitNotificationRecord } from "./agent-tools";
import type { DaemonConnectionManager, PaseoLease } from "./connection";
import type { NotificationDispatcher } from "./notifier";
import {
  createRunId,
  expandHomePath,
  resolveScriptsDir,
  resolveWorkingDir,
  truncateUtf8,
  withStandardPath,
  type AutomationStorage,
} from "./storage";

const MAX_RESULT_TEXT_BYTES = 32 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_PRE_RUN_PROMPT_BYTES = 16 * 1024;
const TRUNCATED_MARKER = "\n…[truncated]";
const PRE_RUN_TRUNCATED_MARKER = "\n…[pre-run output truncated at 16 KiB; see run log for full output]";
const TARGET_MISSING_RE =
  /(?:\b(?:agent|session)\b[^\n]*(?:not\s+found|does\s+not\s+exist|deleted|archived|unknown)|\bnot\s+found\b|\bunknown\s+agent\b)/i;

interface ExecCaptureResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  spawnError?: string;
}

interface ActiveExecution {
  jobId: string;
  cancelled: boolean;
  abort: (() => Promise<void> | void) | null;
  done?: Promise<void>;
}

export interface TriggerRunContext {
  triggerEvent?: TriggerEventSummary;
  promptPrefix?: string;
  extraEnv?: Record<string, string>;
  logHeaderLines?: string[];
  allowWhenDisabled?: boolean;
}

function slicePrefixSafe(input: string, maxUnits: number): string {
  if (input.length <= maxUnits) return input;
  let end = Math.max(0, maxUnits);
  if (end > 0 && input.charCodeAt(end - 1) >= 0xd800 && input.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return input.slice(0, end);
}

function sliceSuffixSafe(input: string, maxUnits: number): string {
  if (input.length <= maxUnits) return input;
  let start = Math.max(0, input.length - maxUnits);
  if (start < input.length && input.charCodeAt(start) >= 0xdc00 && input.charCodeAt(start) <= 0xdfff) start += 1;
  return input.slice(start);
}

function summarizeText(text: string, fallback: string): string {
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.replace(/^#+\s*/, "").trim();
    if (cleaned) return cleaned.length > 160 ? `${slicePrefixSafe(cleaned, 159)}…` : cleaned;
  }
  return fallback;
}

const elapsedMs = (startedAt: string, endedAt: string) => {
  const diff = Date.parse(endedAt) - Date.parse(startedAt);
  return Number.isFinite(diff) ? Math.max(0, Math.round(diff)) : 0;
};
const truncateResult = (text: string) => (text ? truncateUtf8(text, MAX_RESULT_TEXT_BYTES, TRUNCATED_MARKER) : null);
const describeExit = (c: ExecCaptureResult) => (c.exitCode !== null ? `exit ${c.exitCode}` : c.signal ? `signal ${c.signal}` : "unknown exit");
const abnormalExitTail = (c: ExecCaptureResult, label: string) =>
  sliceSuffixSafe(c.stderr.trim() || c.stdout.trim() || `${label} failed (${describeExit(c)})`, 4000);
const formatCaptureLog = (c: ExecCaptureResult) => `ExitCode: ${c.exitCode ?? "null"}${c.signal ? ` (signal ${c.signal})` : ""}`;
const formatExplicitNotifications = (records: ExplicitNotificationRecord[]) =>
  records.map((n) => (n.title ? `**${n.title}**\n${n.message}` : n.message)).join("\n\n");
const buildProcessEnv = (settings: PluginSettings, extraEnv?: Record<string, string>) =>
  withStandardPath({ PYTHONUTF8: "1", PASEO_AUTOMATIONS_SCRIPTS_DIR: resolveScriptsDir(settings.scriptsDir), ...extraEnv });
const isTargetMissingError = (error: unknown) => TARGET_MISSING_RE.test(formatErrorMessage(error));

interface ArchiveWarningLike {
  message: string;
  plugin?: { id?: string; name?: string };
}

interface ArchiveResultLike {
  archivedAt?: string | null;
  error?: string | null;
  canceled?: boolean;
  warnings?: ArchiveWarningLike[];
  directoryLeftBehind?: { path?: string; reason?: string };
}

async function archiveWorkspaceSafely(
  workspaceHandle: PaseoWorkspaceHandle,
): Promise<{ archiveStatus: RunArchiveStatus; archiveNote: string | null }> {
  if (typeof workspaceHandle.archive !== "function") {
    return { archiveStatus: "failed", archiveNote: "Workspace archive API is unavailable." };
  }
  try {
    // Intentionally never pass `{ force: true }` so Paseo's archive safeguards and plugin hooks stay in effect.
    const res = (await workspaceHandle.archive()) as ArchiveResultLike | null | undefined;
    const warnings = Array.isArray(res?.warnings)
      ? res.warnings.filter((w): w is ArchiveWarningLike => Boolean(w && typeof w.message === "string" && w.message.trim()))
      : [];
    const leftBehind = res?.directoryLeftBehind;
    if (res?.archivedAt != null) {
      const archiveNote = leftBehind?.path
        ? `Workspace archived, directory preserved (${leftBehind.path})${leftBehind.reason ? `: ${leftBehind.reason}` : ""}`
        : null;
      return { archiveStatus: "archived", archiveNote };
    }
    if (warnings.length > 0) {
      const archiveNote = warnings
        .map((w) => (w.plugin?.name ? `[${w.plugin.name}] ${w.message}` : w.message))
        .join("; ");
      return { archiveStatus: "blocked", archiveNote };
    }
    const archiveNote =
      res?.error?.trim() ||
      (res?.canceled ? "Workspace archive was cancelled." : "Workspace archive did not complete.");
    return { archiveStatus: "failed", archiveNote };
  } catch (error) {
    return {
      archiveStatus: "failed",
      archiveNote: formatErrorMessage(error) || "Workspace archive failed.",
    };
  }
}

function createBaseRun(
  id: string,
  job: AutomationJob,
  trigger: RunTrigger,
  scheduledFor: Date,
  startedAt: string,
  triggerEvent?: TriggerEventSummary,
): AutomationRun {
  return {
    id,
    jobId: job.id,
    jobName: job.name,
    ...(triggerEvent ? { triggerEvent } : {}),
    mode: job.mode,
    trigger,
    scheduledFor: scheduledFor.toISOString(),
    startedAt,
    endedAt: null,
    durationMs: null,
    status: "running",
    exitCode: null,
    agentId: null,
    summary: job.mode === "script" ? "正在运行脚本…" : "正在执行 Agent 任务…",
    resultText: null,
    error: null,
    notified: false,
    readAt: null,
  };
}

const finishRun = (
  run: AutomationRun,
  endedAt: string,
  outcome: Partial<AutomationRun> & Pick<AutomationRun, "status" | "summary">,
): AutomationRun => ({ ...run, endedAt, durationMs: elapsedMs(run.startedAt, endedAt), ...outcome });

const failedRun = (
  run: AutomationRun,
  endedAt: string,
  summary: string,
  error: string,
  errorKind: RunErrorKind,
  extra?: Partial<AutomationRun>,
): AutomationRun =>
  finishRun(run, endedAt, { status: "failed", summary, error, errorKind, notified: false, readAt: null, ...extra });

const skippedRun = (
  run: AutomationRun,
  endedAt: string,
  skipReason: SkipReason,
  summary: string,
  extra?: Partial<AutomationRun>,
): AutomationRun =>
  finishRun(run, endedAt, {
    status: "skipped",
    skipReason,
    summary,
    resultText: null,
    error: null,
    errorKind: null,
    notified: false,
    readAt: endedAt,
    ...extra,
  });

const buildCancelledRun = (base: AutomationRun, endedAt = new Date().toISOString()): AutomationRun =>
  finishRun(base, endedAt, {
    status: "cancelled",
    skipReason: undefined,
    summary: "已手动取消",
    error: "Cancelled by user.",
    errorKind: null,
    notified: false,
    readAt: endedAt,
  });

function createBoundedPipeCollector(maxBytes: number) {
  const decoder = new StringDecoder("utf8");
  let text = "";
  let bytes = 0;
  return {
    push(chunk: Buffer) {
      if (bytes >= maxBytes) return;
      const slice = bytes + chunk.length <= maxBytes ? chunk : chunk.subarray(0, maxBytes - bytes);
      bytes += slice.length;
      text += decoder.write(slice);
    },
    end: () => text + decoder.end(),
  };
}

const shellQuoteIfNeeded = (v: string) => (/[^a-zA-Z0-9._/@:+-]/.test(v) ? `'${v.replaceAll("'", "'\\''")}'` : v);

function resolveTokenPath(token: string, scriptsDir: string, cwd?: string): string {
  if (token.startsWith("~/")) return expandHomePath(token);
  if (!isAbsolute(token) && (token.includes("/") || /\.(mjs|cjs|js|mts|cts|ts|py|sh|bash|zsh)$/.test(token))) {
    const baseCwd = cwd?.trim();
    if (baseCwd && baseCwd !== scriptsDir) {
      const cwdCandidate = join(baseCwd, token);
      if (token.startsWith("./") || token.startsWith("../") || existsSync(cwdCandidate)) return cwdCandidate;
      const scriptsCandidate = join(scriptsDir, token);
      return existsSync(scriptsCandidate) ? scriptsCandidate : token.includes("/") ? cwdCandidate : scriptsCandidate;
    }
    return join(scriptsDir, token);
  }
  return token;
}

export function resolveScriptCommand(command: string, scriptsDir: string, shellMode = true, cwd?: string): string {
  const trimmed = command.trim();
  if (!trimmed) return trimmed;
  if (!shellMode) return resolveTokenPath(trimmed, scriptsDir, cwd);
  const match = trimmed.match(/^([^\s'"|&;<>()]+)([\s\S]*)$/);
  if (!match || match[1]!.includes("=")) return trimmed;
  const resolved = resolveTokenPath(match[1]!, scriptsDir, cwd);
  return resolved === match[1]! ? trimmed : `${shellQuoteIfNeeded(resolved)}${match[2] ?? ""}`;
}

async function refreshProviderEntries(
  paseo: PaseoApi,
  fallbackEntries: readonly ProviderCatalogEntry[],
): Promise<readonly ProviderCatalogEntry[]> {
  if (typeof paseo.providers?.waitForReady !== "function") return fallbackEntries;
  const ready = await paseo.providers.waitForReady({ timeoutMs: 15_000 }).catch(() => null);
  if (ready?.entries) return ready.entries as readonly ProviderCatalogEntry[];
  const refreshed = await paseo.providers.snapshot?.().catch(() => null);
  return (refreshed?.entries as readonly ProviderCatalogEntry[] | undefined) ?? fallbackEntries;
}

async function probePrimaryViaListModels(
  paseo: PaseoApi,
  entries: readonly ProviderCatalogEntry[],
  preferredProviders: readonly string[],
) {
  if (typeof paseo.providers?.listModels !== "function") return { primary: null, entries };
  const byProvider = new Map<string, ProviderCatalogEntry>(entries.map((e) => [e.provider, e]));
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed) || byProvider.get(trimmed)?.enabled === false) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  preferredProviders.forEach(push);
  entries.filter((e) => e.enabled !== false).forEach((e) => push(e.provider));

  for (const id of candidates) {
    const models = ((await paseo.providers.listModels(id).catch(() => null))?.models as readonly ProviderModelOption[] | undefined) ?? [];
    if (models.length === 0) continue;
    byProvider.set(id, { ...(byProvider.get(id) ?? { provider: id, enabled: true, status: "ready" }), models });
    const nextEntries = [...byProvider.values()];
    const primary = resolvePaseoPrimaryTarget(nextEntries, preferredProviders);
    if (primary) return { primary, entries: nextEntries };
  }
  return { primary: null, entries };
}

async function resolveAgentProviderSpec(
  paseo: PaseoApi,
  requestedProvider: string,
  requestedModel: string,
  hasThinking: boolean,
  resolvePrimaryProvider = false,
): Promise<{
  providerSpec: string;
  effectiveProvider: string;
  launchWrapSupported: boolean;
  primaryProvider: string | null;
  modelMeta: ProviderModelOption | null;
  modes: readonly ProviderModeOption[] | null;
}> {
  const normalized = normalizeAgentModelFields(requestedProvider, requestedModel);
  const trimmedProvider = normalized.provider ?? "";
  const trimmedModel = normalized.model ?? "";
  const needPrimary = !trimmedProvider || resolvePrimaryProvider;

  const [snapshot, daemonConfig] = await Promise.all([
    paseo.providers?.snapshot?.().catch(() => null) ?? Promise.resolve(null),
    needPrimary ? (paseo.config?.get?.().catch(() => null) ?? Promise.resolve(null)) : Promise.resolve(null),
  ]);
  let entries: readonly ProviderCatalogEntry[] = (snapshot?.entries as readonly ProviderCatalogEntry[] | undefined) ?? [];
  const preferredProviders = extractPreferredProviders(daemonConfig);

  if (
    (entries.length === 0 || entries.some((e) => e.status === "loading")) &&
    typeof paseo.providers?.waitForReady === "function"
  ) {
    const reqEntry = trimmedProvider ? entries.find((e) => e.provider === trimmedProvider) : undefined;
    const needsWait =
      Boolean(trimmedProvider && (!reqEntry || reqEntry.status === "loading")) ||
      preferredProviders.some((p) => entries.some((e) => e.provider === p && e.status === "loading")) ||
      (needPrimary && resolvePaseoPrimaryTarget(entries, preferredProviders) === null);
    if (needsWait) entries = await refreshProviderEntries(paseo, entries);
  }

  let primary: ReturnType<typeof resolvePaseoPrimaryTarget> = null;
  if (needPrimary) {
    primary = resolvePaseoPrimaryTarget(entries, preferredProviders);
    if (!primary) {
      const probed = await probePrimaryViaListModels(paseo, entries, preferredProviders);
      primary = probed.primary;
      entries = probed.entries;
    }
  }
  const primaryProvider = primary?.provider ?? null;

  let effectiveProvider = trimmedProvider;
  let resolvedModelId = trimmedModel;
  let modelMeta: ProviderModelOption | null = null;

  if (!effectiveProvider) {
    if (!primary) {
      throw new Error("未能从 Paseo 获取可用主模型，请检查 Paseo Provider 配置或在 Automations 设置中手动选择模型。");
    }
    effectiveProvider = primary.provider;
    if (!resolvedModelId) {
      resolvedModelId = primary.modelId;
      modelMeta = primary.model;
    }
  }

  const entry = entries.find((c) => c.provider === effectiveProvider);
  if (!resolvedModelId) {
    let defaultModel = resolveProviderDefaultModel(entry?.models);
    if (!defaultModel && paseo.providers?.listModels) {
      const listed = await paseo.providers.listModels(effectiveProvider).catch(() => null);
      defaultModel = resolveProviderDefaultModel(listed?.models as readonly ProviderModelOption[] | undefined);
    }
    if (!defaultModel) {
      throw new Error(`Provider "${effectiveProvider}" 当前没有可用模型，请在 Paseo 设置中配置模型或在任务中手动指定。`);
    }
    resolvedModelId = defaultModel.id;
    modelMeta = defaultModel;
  }

  if (!modelMeta) modelMeta = entry?.models?.find((m) => m.id === resolvedModelId) ?? null;
  if (!modelMeta && hasThinking && typeof paseo.providers?.listModels === "function") {
    const listed = await paseo.providers.listModels(effectiveProvider).catch(() => null);
    modelMeta = (listed?.models as readonly ProviderModelOption[] | undefined)?.find((m) => m.id === resolvedModelId) ?? null;
  }

  let modes: readonly ProviderModeOption[] | null = Array.isArray(entry?.modes) ? entry.modes : null;
  if ((!modes || modes.length === 0) && typeof paseo.providers?.listModes === "function") {
    const listedModes = await paseo.providers.listModes(effectiveProvider).catch(() => null);
    if (Array.isArray(listedModes?.modes)) {
      modes = listedModes.modes as readonly ProviderModeOption[];
    }
  }

  return {
    providerSpec: formatProviderSpec(effectiveProvider, resolvedModelId),
    effectiveProvider,
    launchWrapSupported: entry?.launchWrap === true,
    primaryProvider,
    modelMeta,
    modes,
  };
}

interface TimelineEntryLike { item?: unknown; turnId?: unknown; seq?: unknown; seqStart?: unknown; seqEnd?: unknown }
interface TimelineBaseline { known: boolean; maxSeq: number | null; lastTurnId: string | null }

function getEntrySeq(entry: TimelineEntryLike | undefined): number | null {
  if (!entry) return null;
  for (const c of [entry.seqEnd, entry.seqStart, entry.seq]) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  return null;
}

async function readTimelineBaseline(handle: PaseoAgentHandle): Promise<TimelineBaseline> {
  const page =
    typeof handle.timeline?.refetch === "function"
      ? await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 1 }).catch(() => null)
      : null;
  if (!page) return { known: false, maxSeq: null, lastTurnId: null };
  const entries = (page.entries ?? []) as TimelineEntryLike[];
  let maxSeq: number | null =
    typeof page.window?.maxSeq === "number" && Number.isFinite(page.window.maxSeq)
      ? page.window.maxSeq
      : typeof page.endCursor?.seq === "number" && Number.isFinite(page.endCursor.seq)
        ? page.endCursor.seq
        : null;
  if (maxSeq === null) {
    for (const entry of entries) {
      const seq = getEntrySeq(entry);
      if (seq !== null && (maxSeq === null || seq > maxSeq)) maxSeq = seq;
    }
  }
  const lastTurnId =
    typeof entries[entries.length - 1]?.turnId === "string" && (entries[entries.length - 1]!.turnId as string).length > 0
      ? (entries[entries.length - 1]!.turnId as string)
      : null;
  if (maxSeq === null && lastTurnId === null && entries.length === 0) return { known: true, maxSeq: 0, lastTurnId: null };
  return { known: maxSeq !== null || lastTurnId !== null, maxSeq, lastTurnId };
}

function filterEntriesAfterBaseline(entries: readonly TimelineEntryLike[], baseline: TimelineBaseline): TimelineEntryLike[] {
  if (!baseline.known) return [];
  return entries.filter((entry) => {
    const seq = getEntrySeq(entry);
    if (baseline.maxSeq !== null && seq !== null) return seq > baseline.maxSeq;
    if (baseline.lastTurnId !== null && typeof entry.turnId === "string" && entry.turnId.length > 0) {
      return entry.turnId !== baseline.lastTurnId;
    }
    return baseline.maxSeq === 0 && baseline.lastTurnId === null;
  });
}

function extractLatestAssistantMessage(entries: Array<{ item?: unknown }>): string {
  const chunks: string[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]?.item as { type?: string; text?: unknown } | undefined;
    if (item?.type === "assistant_message" && typeof item.text === "string") chunks.push(item.text);
    else if (chunks.length > 0) break;
  }
  return chunks.reverse().join("").trim();
}

function commitScheduledSlot(current: AutomationJob, expectedSchedule: ScheduleRule, scheduledFor: Date): AutomationJob | null {
  if (current.schedule.kind === "event") return null;
  if (!current.enabled || !isSameScheduleRule(current.schedule, expectedSchedule)) return null;
  const prevMs = current.lastScheduledAt ? Date.parse(current.lastScheduledAt) : Number.NaN;
  if (Number.isFinite(prevMs) && prevMs >= scheduledFor.getTime()) return null;
  return {
    ...current,
    lastScheduledAt: scheduledFor.toISOString(),
    enabled: current.schedule.kind === "once" ? false : current.enabled,
  };
}

export class AutomationRunner {
  private readonly activeByRun = new Map<string, ActiveExecution>();
  private readonly activeRunByJob = new Map<string, string>();
  private readonly inFlightExecutions = new Set<Promise<void>>();

  private readonly storage: AutomationStorage;
  private readonly connection: DaemonConnectionManager;
  private readonly agentTools: AutomationAgentTools;
  private readonly notifier: NotificationDispatcher;
  private readonly onChanged: (reason: string) => void;

  constructor(
    storage: AutomationStorage,
    connection: DaemonConnectionManager,
    agentTools: AutomationAgentTools,
    notifier: NotificationDispatcher,
    onChanged: (reason: string) => void,
  ) {
    this.storage = storage;
    this.connection = connection;
    this.agentTools = agentTools;
    this.notifier = notifier;
    this.onChanged = onChanged;
  }

  private releaseActiveSlot(jobId: string, runId: string): void {
    this.activeByRun.delete(runId);
    if (this.activeRunByJob.get(jobId) === runId) this.activeRunByJob.delete(jobId);
  }

  async cancelRun(jobId: string, runId: string): Promise<AutomationRun> {
    const active = this.activeByRun.get(runId);
    if (active && active.jobId === jobId) {
      active.cancelled = true;
      await Promise.resolve(active.abort?.()).catch(() => {});
      if (active.done) {
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          active.done,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, 1500);
            graceTimer.unref?.();
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
      }
    }
    const latest = await this.storage.getRun(jobId, runId);
    if (!latest) throw new Error(`运行记录不存在：${runId}`);
    if (latest.status === "running" && !this.activeByRun.has(runId)) {
      const saved = await this.storage.upsertRun(buildCancelledRun(latest));
      this.onChanged("run_cancelled");
      return saved;
    }
    return latest;
  }

  async cancelAll(): Promise<void> {
    await Promise.allSettled(
      [...this.activeByRun.values()].map((item) => {
        item.cancelled = true;
        return Promise.resolve(item.abort?.()).catch(() => {});
      }),
    );
    await Promise.allSettled([...this.inFlightExecutions]);
  }

  async recordSkippedRun(
    job: AutomationJob,
    trigger: RunTrigger,
    scheduledFor: Date,
    skipReason: SkipReason,
    summary: string,
    triggerEvent?: TriggerEventSummary,
  ): Promise<AutomationRun> {
    const now = new Date().toISOString();
    const saved = await this.storage.upsertRun(
      skippedRun(createBaseRun(createRunId(), job, trigger, scheduledFor, now, triggerEvent), now, skipReason, summary),
    );
    this.onChanged("run_skipped");
    return saved;
  }

  private async resolveTriggeredJob(
    job: AutomationJob,
    trigger: RunTrigger,
    scheduledFor: Date,
    disableOnceOnManual: boolean,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationJob | null> {
    if (trigger === "manual") {
      if (disableOnceOnManual) {
        let existing: AutomationJob | null = null;
        const updated = await this.storage.updateJobFields(job.id, (cur) => {
          existing = cur;
          return cur.enabled && cur.schedule.kind === "once" ? { ...cur, enabled: false } : null;
        });
        if (updated) return updated;
        if (!existing) throw new Error(`任务不存在或已被删除：${job.id}`);
        return existing;
      }
      const latest = await this.storage.getJob(job.id);
      if (!latest) throw new Error(`任务不存在或已被删除：${job.id}`);
      return latest;
    }

    if (trigger === "trigger") {
      if (job.schedule.kind !== "event") return null;
      const latest = await this.storage.getJob(job.id);
      if (!latest || latest.schedule.kind !== "event") return null;
      if (
        latest.schedule.provider !== job.schedule.provider ||
        latest.schedule.connectionId !== job.schedule.connectionId ||
        latest.schedule.repository !== job.schedule.repository
      ) {
        return null;
      }
      if (!triggerContext?.allowWhenDisabled && !latest.enabled) return null;
      return latest;
    }

    return this.storage.updateJobFields(job.id, (cur) => commitScheduledSlot(cur, job.schedule, scheduledFor));
  }

  async launchJob(
    job: AutomationJob,
    trigger: "manual",
    scheduledFor: Date,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationRun>;
  async launchJob(
    job: AutomationJob,
    trigger: RunTrigger,
    scheduledFor: Date,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationRun | null>;
  async launchJob(
    job: AutomationJob,
    trigger: RunTrigger,
    scheduledFor: Date,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationRun | null> {
    if (this.activeRunByJob.has(job.id)) {
      const latest = await this.resolveTriggeredJob(job, trigger, scheduledFor, false, triggerContext);
      if (!latest) return null;
      return this.recordSkippedRun(
        latest,
        trigger,
        scheduledFor,
        "busy",
        "上一次运行尚未结束，已跳过本次触发",
        triggerContext?.triggerEvent,
      );
    }

    const runId = createRunId();
    const startedAt = new Date().toISOString();
    const execState: ActiveExecution = { jobId: job.id, cancelled: false, abort: null };
    this.activeRunByJob.set(job.id, runId);
    this.activeByRun.set(runId, execState);

    let effectiveJob: AutomationJob;
    let initialRun: AutomationRun;
    try {
      const resolved = await this.resolveTriggeredJob(job, trigger, scheduledFor, true, triggerContext);
      if (!resolved) {
        this.releaseActiveSlot(job.id, runId);
        return null;
      }
      effectiveJob = resolved;
      initialRun = createBaseRun(runId, effectiveJob, trigger, scheduledFor, startedAt, triggerContext?.triggerEvent);

      const savedInitial = execState.cancelled ? null : await this.storage.upsertRun(initialRun);
      if (execState.cancelled) {
        this.releaseActiveSlot(job.id, runId);
        const cancelledRun = buildCancelledRun(savedInitial ?? initialRun);
        if (savedInitial) {
          const savedCancelled = await this.storage.upsertRun(cancelledRun).catch(() => null);
          if (savedCancelled) this.onChanged("run_cancelled");
          return trigger === "manual" ? savedCancelled ?? cancelledRun : null;
        }
        return trigger === "manual" ? cancelledRun : null;
      }
    } catch (error) {
      this.releaseActiveSlot(job.id, runId);
      throw error;
    }

    this.onChanged("run_started");
    const execution = this.executeRun(effectiveJob, initialRun, execState, triggerContext)
      .catch((error) => {
        console.error(`[paseo-automations] Unexpected execution error for ${effectiveJob.id}/${runId}:`, error);
      })
      .finally(() => {
        this.inFlightExecutions.delete(execution);
      });
    execState.done = execution;
    this.inFlightExecutions.add(execution);
    return initialRun;
  }

  private async writeRunLog(run: AutomationRun, content: string): Promise<void> {
    await this.storage.writeRunLog(run.id, content).catch((error) => {
      console.error(`[paseo-automations] Failed to write run log ${run.id}:`, error);
    });
  }

  private async getJobPersistentAgentId(job: AutomationJob): Promise<string | null> {
    return (await this.storage.getJob(job.id))?.persistentAgentId ?? null;
  }

  private async updateJobPersistentAgent(
    job: AutomationJob,
    updater: (cur: AutomationJob) => string | null | undefined,
  ): Promise<boolean> {
    return Boolean(
      await this.storage.updateJobFields(job.id, (cur) => {
        const next = updater(cur);
        return next === undefined ? null : { ...cur, persistentAgentId: next };
      }),
    );
  }

  private async unbindJobPersistentAgent(job: AutomationJob, expectedAgentId: string): Promise<boolean> {
    return this.updateJobPersistentAgent(job, (cur) => (cur.persistentAgentId === expectedAgentId ? null : undefined));
  }

  private async bindJobPersistentAgent(
    job: AutomationJob,
    spec: AgentExecution,
    agentId: string,
    isCancelled: () => boolean,
  ): Promise<boolean> {
    const runAgentSpec = {
      ...spec,
      silentWhenIdle: resolveEffectiveSilentWhenIdle({ notifyPolicy: job.notifyPolicy, agent: spec }),
    };
    return this.updateJobPersistentAgent(job, (cur) =>
      !isCancelled() &&
      cur.mode === "agent" &&
      resolveAgentSessionMode(cur.agent) === "reuse_own" &&
      !cur.persistentAgentId &&
      !hasPersistentSessionConfigChanged(
        cur.agent ? { ...cur.agent, silentWhenIdle: resolveEffectiveSilentWhenIdle(cur) } : cur.agent,
        runAgentSpec,
      )
        ? agentId
        : undefined,
    );
  }

  private async executeRun(
    job: AutomationJob,
    run: AutomationRun,
    execState: ActiveExecution,
    triggerContext?: TriggerRunContext,
  ): Promise<void> {
    let settings: PluginSettings | null = null;
    let finalRun: AutomationRun;
    let hasExplicitNotification = false;

    try {
      try {
        settings = await this.storage.getSettings();
        const scriptsDir = resolveScriptsDir(settings.scriptsDir);
        await mkdir(scriptsDir, { recursive: true }).catch(() => {});
        finalRun = execState.cancelled
          ? buildCancelledRun(run)
          : job.mode === "script"
            ? await this.executeScriptJob(job, run, settings, scriptsDir, execState, triggerContext)
            : await this.executeAgentJob(job, run, settings, scriptsDir, execState, triggerContext);
      } catch (error) {
        const message = formatErrorMessage(error);
        finalRun = execState.cancelled
          ? buildCancelledRun(run)
          : failedRun(run, new Date().toISOString(), summarizeText(message, "执行失败"), message, classifyRunError({ phase: "unknown", error }));
      }
      const notifications = this.agentTools.getNotifications(run.id);
      hasExplicitNotification = notifications.length > 0;
      if (execState.cancelled && finalRun.status !== "cancelled") finalRun = buildCancelledRun(finalRun);
      // Successful runs already carry these in resultText; keep the job's removal traceable on other outcomes too.
      const selfFinishText = formatExplicitNotifications(notifications.filter((n) => n.selfFinish));
      if (selfFinishText && finalRun.status === "failed") {
        finalRun = { ...finalRun, error: [selfFinishText, finalRun.error].filter(Boolean).join("\n\n") };
      } else if (selfFinishText && finalRun.status === "cancelled") {
        finalRun = { ...finalRun, resultText: selfFinishText };
      }
      await this.storage.upsertRun(finalRun);
    } finally {
      this.releaseActiveSlot(job.id, run.id);
      this.agentTools.clearRun(run.id);
    }

    this.onChanged(`run_${finalRun.status}`);
    const status = finalRun.status;
    if (!settings || status === "running" || status === "cancelled") return;
    await this.notifier.dispatch(
      {
        runId: finalRun.id,
        jobId: job.id,
        jobName: job.name,
        mode: job.mode,
        status,
        severity: status === "failed" ? "error" : status === "success" ? "success" : "info",
        title: status === "failed" ? `${job.name} 执行失败` : finalRun.summary || job.name,
        body: finalRun.error || finalRun.resultText || finalRun.summary,
        occurredAt: finalRun.endedAt ?? new Date().toISOString(),
        explicit: hasExplicitNotification && status === "success",
        meta: {
          trigger: finalRun.trigger,
          exitCode: finalRun.exitCode,
          agentId: finalRun.agentId,
          ...(finalRun.errorKind ? { errorKind: finalRun.errorKind } : {}),
        },
      },
      job,
      settings,
    );
  }

  private async executeScriptJob(
    job: AutomationJob,
    run: AutomationRun,
    settings: PluginSettings,
    scriptsDir: string,
    execState: ActiveExecution,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationRun> {
    const spec = job.script;
    if (!spec) throw new Error("Script job is missing script execution configuration.");
    const cwd = resolveWorkingDir(spec.cwd, scriptsDir);
    await mkdir(cwd, { recursive: true }).catch(() => {});
    const args = spec.args?.length ? spec.args : undefined;

    const capture = await this.spawnAndCapture({
      execState,
      command: resolveScriptCommand(spec.command, scriptsDir, !args, cwd),
      args,
      cwd,
      env: buildProcessEnv(settings, triggerContext?.extraEnv),
      timeoutMs: spec.timeoutMs,
    });

    const endedAt = new Date().toISOString();
    await this.writeRunLog(
      run,
      [
        "# Automation Script Run",
        `Job: ${job.name} (${job.id})`,
        `Run: ${run.id}`,
        `Trigger: ${run.trigger}`,
        ...(triggerContext?.logHeaderLines ?? []),
        `Command: ${spec.command}${args ? ` ${args.join(" ")}` : ""}`,
        `CWD: ${cwd}`,
        `Started: ${run.startedAt}`,
        `Ended: ${endedAt}`,
        formatCaptureLog(capture),
        "",
        "--- STDOUT ---",
        capture.stdout,
        "",
        "--- STDERR ---",
        capture.stderr,
      ].join("\n"),
    );

    const { exitCode } = capture;
    if (capture.cancelled || execState.cancelled) return { ...buildCancelledRun(run, endedAt), exitCode };
    if (capture.timedOut) {
      const timeoutError = `Timed out after ${spec.timeoutMs}ms.\n${sliceSuffixSafe(capture.stderr, 2000)}`.trim();
      return failedRun(
        run,
        endedAt,
        `脚本执行超时（>${Math.round(spec.timeoutMs / 1000)}s）`,
        timeoutError,
        classifyRunError({ phase: "script", timedOut: true, error: timeoutError }),
        { exitCode },
      );
    }
    if (capture.spawnError) {
      return failedRun(
        run,
        endedAt,
        summarizeText(`无法启动脚本：${capture.spawnError}`, "无法启动脚本"),
        capture.spawnError,
        classifyRunError({ phase: "script", spawnError: true, error: capture.spawnError }),
        { exitCode },
      );
    }
    if (exitCode !== null && spec.skipExitCodes.includes(exitCode)) {
      return skippedRun(run, endedAt, `exit_code_${exitCode}`, `无新内容（exit ${exitCode}）`, { exitCode });
    }

    const stdout = capture.stdout.trim();
    if (exitCode === 0) {
      if (!stdout && resolveEffectiveSkipOnEmptyOutput(job)) {
        return skippedRun(run, endedAt, "empty_output", "输出为空，已静默跳过", { exitCode });
      }
      const resultText = truncateResult(stdout);
      return finishRun(run, endedAt, {
        status: "success",
        exitCode,
        summary: summarizeText(resultText ?? "", "脚本执行成功"),
        resultText,
        error: null,
        errorKind: null,
        notified: Boolean(resultText),
        readAt: endedAt,
      });
    }

    const errTail = abnormalExitTail(capture, "Script");
    return failedRun(
      run,
      endedAt,
      summarizeText(errTail, `脚本失败（${describeExit(capture)}）`),
      errTail,
      classifyRunError({ phase: "script", error: errTail }),
      { exitCode, resultText: truncateResult(stdout) },
    );
  }

  private async runPreRunGate(params: {
    run: AutomationRun;
    spec: AgentExecution;
    settings: PluginSettings;
    scriptsDir: string;
    execState: ActiveExecution;
    basePrompt: string;
    extraEnv?: Record<string, string>;
    writeAgentSetupLog: (endedAt: string, finishStatus: string, extraHeaderLines?: string[]) => Promise<void>;
    cancel: (baseRun?: AutomationRun, endedAt?: string) => Promise<AutomationRun>;
    setPreRunLog: (log: string) => void;
  }): Promise<{ outcome: AutomationRun } | { outcome: null; finalPrompt: string }> {
    const { run, spec, settings, scriptsDir, execState, basePrompt, writeAgentSetupLog, cancel, setPreRunLog } = params;
    const preRun = spec.preRun?.command.trim() ? spec.preRun : undefined;
    if (!preRun) return { outcome: null, finalPrompt: basePrompt };

    const preCwd = resolveWorkingDir(preRun.cwd?.trim() ? preRun.cwd : spec.cwd, scriptsDir);
    await mkdir(preCwd, { recursive: true }).catch(() => {});
    const pre = await this.spawnAndCapture({
      execState,
      command: resolveScriptCommand(preRun.command, scriptsDir, true, preCwd),
      cwd: preCwd,
      env: buildProcessEnv(settings, params.extraEnv),
      timeoutMs: preRun.timeoutMs,
    });

    setPreRunLog(
      ["--- PRE-RUN GATE ---", `Command: ${preRun.command}`, `CWD: ${preCwd}`, formatCaptureLog(pre), "STDOUT:", pre.stdout, "STDERR:", pre.stderr, ""].join("\n"),
    );

    const endedAt = new Date().toISOString();
    const { exitCode } = pre;
    if (pre.cancelled || execState.cancelled) return { outcome: { ...(await cancel(run, endedAt)), exitCode } };
    if (pre.timedOut || pre.spawnError) {
      const msg = pre.timedOut ? `前置门禁超时（>${Math.round(preRun.timeoutMs / 1000)}s）` : `前置门禁启动失败：${pre.spawnError}`;
      const errText = `${msg}\n${sliceSuffixSafe(pre.stderr, 2000)}`.trim();
      const errorKind = classifyRunError({
        phase: "pre_run",
        timedOut: pre.timedOut,
        spawnError: Boolean(pre.spawnError),
        error: pre.spawnError ?? errText,
      });
      await writeAgentSetupLog(endedAt, "pre_run_failed", [`ErrorKind: ${errorKind}`, `Error: ${errText}`]);
      return { outcome: failedRun(run, endedAt, summarizeText(msg, "前置门禁失败"), errText, errorKind, { exitCode }) };
    }
    if (exitCode !== null && preRun.skipExitCodes.includes(exitCode)) {
      await writeAgentSetupLog(endedAt, "pre_run_skipped", [`ExitCode: ${exitCode}`]);
      return { outcome: skippedRun(run, endedAt, `pre_run_exit_${exitCode}`, `前置门禁跳过（exit ${exitCode}，零 token）`, { exitCode }) };
    }
    if (exitCode !== 0) {
      const errTail = abnormalExitTail(pre, "preRun");
      const errorKind = classifyRunError({ phase: "pre_run", error: errTail });
      await writeAgentSetupLog(endedAt, "pre_run_failed", [`ErrorKind: ${errorKind}`, `Error: ${errTail}`]);
      return { outcome: failedRun(run, endedAt, summarizeText(errTail, `前置门禁失败（${describeExit(pre)}）`), errTail, errorKind, { exitCode }) };
    }

    const preStdout = pre.stdout.trim();
    const finalPrompt =
      preRun.injectOutput && preStdout
        ? [
            basePrompt.trim(),
            "",
            "[PRE-RUN GATE OUTPUT]",
            truncateUtf8(preStdout, MAX_PRE_RUN_PROMPT_BYTES, PRE_RUN_TRUNCATED_MARKER),
            "[/PRE-RUN GATE OUTPUT]",
          ].join("\n")
        : basePrompt;
    return { outcome: null, finalPrompt };
  }

  private async acquireAgentSession(params: {
    job: AutomationJob;
    run: AutomationRun;
    spec: AgentExecution;
    settings: PluginSettings;
    sessionMode: AgentSessionMode;
    agentCwd: string;
    finalPrompt: string;
    lease: PaseoLease;
    execState: ActiveExecution;
    writeAgentSetupLog: (endedAt: string, finishStatus: string, extraHeaderLines?: string[]) => Promise<void>;
    cancel: (baseRun?: AutomationRun, endedAt?: string) => Promise<AutomationRun>;
    failSetup: (error: unknown, errorKind: RunErrorKind, extra?: Partial<AutomationRun>) => Promise<AutomationRun>;
  }): Promise<
    | { outcome: AutomationRun }
    | {
        outcome: null;
        handle: PaseoAgentHandle;
        workspaceHandle: PaseoWorkspaceHandle | null;
        reusedSession: boolean;
        sessionFallbackNote: string;
        providerLabel: string;
        effectiveModeId: string;
        effectiveCwdLog: string;
        timelineBaseline: TimelineBaseline | null;
      }
  > {
    const { job, run, spec, settings, sessionMode, agentCwd, finalPrompt, lease, execState, writeAgentSetupLog, cancel, failSetup } = params;

    const attachReused = async (
      existingHandle: PaseoAgentHandle,
      agentInfo: { status?: string; cwd?: string | null; provider: string; model?: string | null },
      agentId: string,
      busySummary: string,
      bindForTools: boolean,
    ) => {
      if (agentInfo.status === "running" || agentInfo.status === "initializing") {
        const endedAt = new Date().toISOString();
        await writeAgentSetupLog(endedAt, "skipped_agent_busy", [`AgentId: ${agentId}`, `AgentStatus: ${agentInfo.status}`]);
        return { outcome: skippedRun({ ...run, agentId }, endedAt, "agent_busy", busySummary) };
      }
      const baseline = await readTimelineBaseline(existingHandle);
      if (execState.cancelled) return { outcome: await cancel({ ...run, agentId }) };
      const effectiveSilentWhenIdle = resolveEffectiveSilentWhenIdle(job);
      if (bindForTools) {
        this.agentTools.registerRun(run.id, {
          jobId: job.id,
          agentId,
          silentWhenIdle: effectiveSilentWhenIdle,
          selfFinishJobId: resolveEffectiveAllowSelfDelete(job) ? job.id : undefined,
          cleanLaunch: resolveEffectiveCleanLaunch(job) ? { enabled: true } : undefined,
        });
      }
      return {
        outcome: null as null,
        handle: existingHandle,
        workspaceHandle: null,
        reusedSession: true,
        sessionFallbackNote: "",
        providerLabel: agentInfo.model ? `${agentInfo.provider}/${agentInfo.model}` : agentInfo.provider,
        effectiveModeId: "",
        effectiveCwdLog: agentInfo.cwd || agentCwd,
        timelineBaseline: baseline,
      };
    };

    if (sessionMode === "existing_agent") {
      const targetAgentId = spec.targetAgentId?.trim();
      if (!targetAgentId) return { outcome: await failSetup("指定已有会话模式缺少目标会话 ID（targetAgentId）。", "target_unavailable") };
      const existingHandle = lease.paseo.agents.ref(targetAgentId);
      let refreshed: Awaited<ReturnType<PaseoAgentHandle["refresh"]>>;
      try {
        refreshed = await existingHandle.refresh();
      } catch (error) {
        const classified = classifyRunError({ phase: "agent", error });
        return {
          outcome: await failSetup(error, classified === "daemon_unavailable" ? "daemon_unavailable" : "target_unavailable", {
            agentId: targetAgentId,
          }),
        };
      }
      if (execState.cancelled) return { outcome: await cancel({ ...run, agentId: targetAgentId }) };
      if (!refreshed?.agent) {
        return { outcome: await failSetup(`目标会话不存在：${targetAgentId}`, "target_unavailable", { agentId: targetAgentId }) };
      }
      if (refreshed.agent.archivedAt != null) {
        return {
          outcome: await failSetup(`目标会话已归档：${targetAgentId}（${refreshed.agent.archivedAt}）`, "target_unavailable", {
            agentId: targetAgentId,
          }),
        };
      }
      return attachReused(existingHandle, refreshed.agent, targetAgentId, "目标会话正忙，已跳过本次触发", false);
    }

    let sessionFallbackNote = "";
    if (sessionMode === "reuse_own") {
      const candidateAgentId = await this.getJobPersistentAgentId(job);
      if (candidateAgentId) {
        const existingHandle = lease.paseo.agents.ref(candidateAgentId);
        let refreshed: Awaited<ReturnType<PaseoAgentHandle["refresh"]>> | null = null;
        let missingReason: string | null = null;
        try {
          refreshed = await existingHandle.refresh();
        } catch (error) {
          if (isTargetMissingError(error)) missingReason = formatErrorMessage(error);
          else {
            return { outcome: await failSetup(error, classifyRunError({ phase: "agent", error }), { agentId: candidateAgentId }) };
          }
        }
        if (execState.cancelled) return { outcome: await cancel({ ...run, agentId: candidateAgentId }) };
        if (refreshed?.agent && refreshed.agent.archivedAt == null) {
          return attachReused(existingHandle, refreshed.agent, candidateAgentId, "持久会话正忙，已跳过本次触发", true);
        }
        await this.unbindJobPersistentAgent(job, candidateAgentId);
        sessionFallbackNote =
          refreshed?.agent?.archivedAt != null
            ? `Previous persistent session ${candidateAgentId} was archived (${refreshed.agent.archivedAt}); recreated a fresh persistent session.`
            : missingReason
              ? `Previous persistent session ${candidateAgentId} was unavailable (${missingReason}); recreated a fresh persistent session.`
              : `Previous persistent session ${candidateAgentId} was not found; recreated a fresh persistent session.`;
      }
    }

    // Create a fresh background workspace + non-background primary agent.
    const initialAgentConfig = resolveEffectiveAgentConfig(spec, settings.defaultAgent);
    const needPrimaryProvider =
      !initialAgentConfig.settingsProvider &&
      Boolean(initialAgentConfig.jobProvider) &&
      Boolean(
        (!spec.modeId?.trim() && settings.defaultAgent.modeId?.trim()) ||
          (!spec.thinking?.trim() && settings.defaultAgent.thinking?.trim()),
      );
    const mayUseThinking = Boolean(
      initialAgentConfig.effectiveThinking ||
        (!spec.thinking?.trim() && !initialAgentConfig.settingsProvider && settings.defaultAgent.thinking?.trim()),
    );
    const isolation = sessionMode === "fresh" ? resolveAgentWorkspaceIsolation(spec) : "local";
    const baseBranch = isolation === "worktree" ? spec.baseBranch?.trim() || undefined : undefined;
    let workspaceHandle: PaseoWorkspaceHandle | null = null;
    try {
      const resolved = await resolveAgentProviderSpec(
        lease.paseo,
        initialAgentConfig.effectiveProvider,
        initialAgentConfig.effectiveModel,
        mayUseThinking,
        needPrimaryProvider,
      );
      const agentConfig = resolved.primaryProvider
        ? resolveEffectiveAgentConfig(spec, settings.defaultAgent, resolved.primaryProvider)
        : initialAgentConfig;
      const thinking = agentConfig.effectiveThinking;
      const thinkingOptionId =
        thinking && (!resolved.modelMeta || supportsThinkingOption(resolved.modelMeta, thinking)) ? thinking : "";
      const modeId = resolveEffectiveModeId(agentConfig.effectiveModeId, resolved.modes);
      if (execState.cancelled) return { outcome: await cancel() };

      const sessionTitle = slicePrefixSafe(`[Automation] ${job.name}`, 200);
      const agentLabels: Record<string, string> =
        sessionMode === "reuse_own"
          ? { [AUTOMATION_JOB_LABEL]: job.id, [AUTOMATION_SESSION_MODE_LABEL]: "persistent" }
          : { [AUTOMATION_JOB_LABEL]: job.id, [AUTOMATION_RUN_LABEL]: run.id };

      let agentHandle: PaseoAgentHandle;
      try {
        workspaceHandle = await lease.paseo.workspaces.create({
          source:
            isolation === "worktree"
              ? {
                  kind: "worktree",
                  cwd: agentCwd,
                  action: "branch-off",
                  ...(baseBranch ? { refName: baseBranch, baseBranch } : {}),
                }
              : { kind: "directory", path: agentCwd },
          title: sessionTitle,
          background: true,
        });
        if (execState.cancelled) {
          await workspaceHandle.archive?.().catch(() => {});
          return { outcome: await cancel() };
        }
        this.agentTools.registerRun(run.id, {
          ...(sessionMode === "reuse_own" ? { jobId: job.id } : {}),
          silentWhenIdle: resolveEffectiveSilentWhenIdle(job),
          selfFinishJobId: resolveEffectiveAllowSelfDelete(job) ? job.id : undefined,
          cleanLaunch: resolveEffectiveCleanLaunch(job)
            ? { enabled: true, launchWrapSupported: resolved.launchWrapSupported }
            : undefined,
        });
        agentHandle = await workspaceHandle.agents.create({
          config: {
            provider: resolved.providerSpec,
            ...(modeId ? { modeId } : {}),
            ...(thinkingOptionId ? { thinkingOptionId } : {}),
          },
          title: sessionTitle,
          prompt: finalPrompt,
          labels: agentLabels,
        });
      } catch (createError) {
        await workspaceHandle?.archive?.().catch(() => {});
        throw createError;
      }

      if (sessionMode === "reuse_own") this.agentTools.bindRunAgent(run.id, agentHandle.id);
      return {
        outcome: null,
        handle: agentHandle,
        workspaceHandle,
        reusedSession: false,
        sessionFallbackNote,
        providerLabel: resolved.providerSpec,
        effectiveModeId: modeId,
        effectiveCwdLog: workspaceHandle.directory || agentCwd,
        timelineBaseline: null,
      };
    } catch (error) {
      return { outcome: await failSetup(error, classifyRunError({ phase: "provider", error })) };
    }
  }

  private async executeAgentJob(
    job: AutomationJob,
    run: AutomationRun,
    settings: PluginSettings,
    scriptsDir: string,
    execState: ActiveExecution,
    triggerContext?: TriggerRunContext,
  ): Promise<AutomationRun> {
    const spec = job.agent;
    if (!spec) throw new Error("Agent job is missing agent execution configuration.");

    const sessionMode = resolveAgentSessionMode(spec);
    const isolation = sessionMode === "fresh" ? resolveAgentWorkspaceIsolation(spec) : "local";
    const baseBranch = isolation === "worktree" ? spec.baseBranch?.trim() || undefined : undefined;
    const effectiveArchiveOnFinish = resolveEffectiveArchiveOnFinish(job);
    const agentCwd = resolveWorkingDir(spec.cwd, scriptsDir);
    if (sessionMode !== "existing_agent" && isolation !== "worktree") {
      await mkdir(agentCwd, { recursive: true }).catch(() => {});
    }

    const basePrompt = triggerContext?.promptPrefix ? `${triggerContext.promptPrefix}\n\n${spec.prompt}` : spec.prompt;
    let preRunLog = "";
    const writeAgentRunLog = async (options: {
      endedAt: string;
      finishStatus: string;
      sessionLines?: string[];
      extraHeaderLines?: string[];
      bodySections?: string[];
    }) => {
      const sessionLines = options.sessionLines ?? [];
      await this.writeRunLog(
        run,
        [
          "# Automation Agent Run",
          `Job: ${job.name} (${job.id})`,
          `Run: ${run.id}`,
          `Trigger: ${run.trigger}`,
          ...(triggerContext?.logHeaderLines ?? []),
          `SessionMode: ${sessionMode}`,
          ...sessionLines,
          ...(sessionLines.some((l) => l.startsWith("CWD:")) ? [] : [`CWD: ${agentCwd}`]),
          `Started: ${run.startedAt}`,
          `Ended: ${options.endedAt}`,
          `FinishStatus: ${options.finishStatus}`,
          ...(options.extraHeaderLines ?? []),
          "",
          ...(preRunLog ? [preRunLog] : []),
          ...(options.bodySections ?? []),
        ].join("\n"),
      );
    };
    const writeAgentSetupLog = (endedAt: string, finishStatus: string, extraHeaderLines: string[] = []) =>
      writeAgentRunLog({ endedAt, finishStatus, extraHeaderLines });
    const cancel = async (baseRun: AutomationRun = run, endedAt = new Date().toISOString()) => {
      await writeAgentSetupLog(endedAt, "cancelled", [
        ...(baseRun.agentId ? [`AgentId: ${baseRun.agentId}`] : []),
        ...(baseRun.workspaceId ? [`WorkspaceId: ${baseRun.workspaceId}`] : []),
        ...(baseRun.archiveStatus ? [`ArchiveStatus: ${baseRun.archiveStatus}`] : []),
        ...(baseRun.archiveNote ? [`ArchiveNote: ${baseRun.archiveNote}`] : []),
      ]);
      return buildCancelledRun(baseRun, endedAt);
    };
    const failSetup = async (error: unknown, errorKind: RunErrorKind, extra?: Partial<AutomationRun>) => {
      const endedAt = new Date().toISOString();
      if (execState.cancelled) return cancel(extra ? { ...run, ...extra } : run, endedAt);
      const message = formatErrorMessage(error);
      await writeAgentSetupLog(endedAt, "setup_failed", [
        ...(extra?.agentId ? [`AgentId: ${extra.agentId}`] : []),
        `ErrorKind: ${errorKind}`,
        `Error: ${message}`,
      ]);
      return failedRun(run, endedAt, summarizeText(message, "执行失败"), message, errorKind, extra);
    };

    const gate = await this.runPreRunGate({
      run,
      spec,
      settings,
      scriptsDir,
      execState,
      basePrompt,
      extraEnv: triggerContext?.extraEnv,
      writeAgentSetupLog,
      cancel,
      setPreRunLog: (log) => {
        preRunLog = log;
      },
    });
    if (gate.outcome) return gate.outcome;
    if (execState.cancelled) return cancel();

    let lease: PaseoLease;
    try {
      if (!this.connection.connected) await this.connection.connectNow();
      lease = this.connection.acquirePaseo();
    } catch (error) {
      return failSetup(error, classifyRunError({ phase: "daemon", error }));
    }

    const handleRef: { current: PaseoAgentHandle | null } = { current: null };
    const interruptAgent = async () => {
      if (sessionMode !== "existing_agent") this.agentTools.stopInjecting(run.id);
      await handleRef.current?.reload().catch(() => {});
    };
    execState.abort = interruptAgent;

    try {
      if (execState.cancelled) return await cancel();
      const session = await this.acquireAgentSession({
        job,
        run,
        spec,
        settings,
        sessionMode,
        agentCwd,
        finalPrompt: gate.finalPrompt,
        lease,
        execState,
        writeAgentSetupLog,
        cancel,
        failSetup,
      });
      if (session.outcome) return session.outcome;

      const {
        handle,
        workspaceHandle,
        reusedSession,
        sessionFallbackNote,
        providerLabel,
        effectiveModeId,
        effectiveCwdLog,
        timelineBaseline,
      } = session;
      if (!reusedSession) handleRef.current = handle;

      const workspaceId = workspaceHandle?.id ?? handle.workspaceId ?? null;
      const discardSession = async (cancelBase: AutomationRun, archiveWorkspace: boolean) => {
        await interruptAgent();
        let discardedArchiveStatus: RunArchiveStatus | null = null;
        let discardedArchiveNote: string | null = null;
        if (workspaceHandle && archiveWorkspace) {
          const archived = await archiveWorkspaceSafely(workspaceHandle);
          discardedArchiveStatus = archived.archiveStatus;
          discardedArchiveNote = archived.archiveNote;
        }
        return cancel({
          ...cancelBase,
          workspaceId,
          ...(discardedArchiveStatus ? { archiveStatus: discardedArchiveStatus, archiveNote: discardedArchiveNote } : {}),
        });
      };

      const runningWithAgent: AutomationRun = {
        ...run,
        agentId: handle.id,
        workspaceId,
        summary: reusedSession ? "Agent 续跑中…" : "Agent 执行中…",
      };
      let boundPersistent = false;
      try {
        if (!execState.cancelled) await this.storage.upsertRun(runningWithAgent);
        if (execState.cancelled) return await discardSession({ ...run, agentId: handle.id, workspaceId }, true);
        if (sessionMode === "reuse_own" && !reusedSession) {
          if (await this.bindJobPersistentAgent(job, spec, handle.id, () => execState.cancelled)) {
            boundPersistent = true;
            this.onChanged("job_session_bound");
          }
        }
        if (execState.cancelled) return await discardSession(runningWithAgent, !boundPersistent);
      } catch (error) {
        await interruptAgent();
        if (workspaceHandle && !boundPersistent) await workspaceHandle.archive?.().catch(() => {});
        return await failSetup(error, classifyRunError({ phase: "unknown", error }), { agentId: handle.id, workspaceId });
      }
      this.onChanged("run_agent_started");

      let finishError: string | null = null;
      let finishErrorKind: RunErrorKind | null = null;
      let waitResult: PaseoAgentRunResult | null = null;
      try {
        if (reusedSession) {
          handleRef.current = handle;
          waitResult = await handle.run(gate.finalPrompt, { timeoutMs: spec.timeoutMs });
        } else {
          waitResult = await handle.waitForFinish(spec.timeoutMs);
        }
        if (!execState.cancelled) {
          if (waitResult.status === "timeout" || waitResult.status === "permission") {
            await interruptAgent();
            finishError =
              waitResult.status === "timeout"
                ? `Agent 执行超时（>${Math.round(spec.timeoutMs / 1000)}s）`
                : "Agent 请求交互式权限审批，后台任务已中止。";
            finishErrorKind = classifyRunError({ phase: "agent", waitStatus: waitResult.status, error: finishError });
          } else if (waitResult.status === "error") {
            const fallbackLastError = typeof waitResult.final?.lastError === "string" ? waitResult.final.lastError : "";
            finishError = waitResult.error || fallbackLastError || "Agent reported an error.";
            finishErrorKind = classifyRunError({ phase: "agent", waitStatus: "error", error: finishError });
          }
        }
      } catch (error) {
        if (!execState.cancelled) {
          finishError = formatErrorMessage(error) || "Agent execution failed.";
          finishErrorKind =
            reusedSession && isTargetMissingError(error) ? "target_unavailable" : classifyRunError({ phase: "agent", error });
          if (sessionMode === "reuse_own" && reusedSession && finishErrorKind === "target_unavailable") {
            if (await this.unbindJobPersistentAgent(job, handle.id)) this.onChanged("job_session_reset");
          }
        }
      }

      const finishStatus = execState.cancelled ? "cancelled" : finishError ? "failed" : "completed";
      if (sessionMode !== "existing_agent") this.agentTools.stopInjecting(run.id);

      const endedAt = new Date().toISOString();
      let assistantReply = waitResult?.lastMessage?.trim() ?? "";
      if (!assistantReply && finishStatus !== "cancelled" && (!reusedSession || timelineBaseline?.known)) {
        const timelinePage = await handle.timeline
          .refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true })
          .catch(() => null);
        const entries = (timelinePage?.entries ?? []) as TimelineEntryLike[];
        assistantReply = extractLatestAssistantMessage(
          reusedSession && timelineBaseline ? filterEntriesAfterBaseline(entries, timelineBaseline) : entries,
        );
      }
      const notifications = sessionMode === "existing_agent" ? [] : this.agentTools.getNotifications(run.id);

      let archiveStatus: RunArchiveStatus | null = null;
      let archiveNote: string | null = null;
      if (sessionMode === "fresh" && workspaceHandle) {
        if (effectiveArchiveOnFinish) {
          const archived = await archiveWorkspaceSafely(workspaceHandle);
          archiveStatus = archived.archiveStatus;
          archiveNote = archived.archiveNote;
        } else {
          archiveStatus = "kept";
          archiveNote = null;
        }
      }

      const effectiveSilentWhenIdle = resolveEffectiveSilentWhenIdle(job);
      const effectiveCleanLaunch = resolveEffectiveCleanLaunch(job);
      const cleanLaunchNote = effectiveCleanLaunch ? this.agentTools.getCleanLaunchNote(run.id) : null;
      await writeAgentRunLog({
        endedAt,
        finishStatus,
        sessionLines: [
          `SessionReused: ${reusedSession}`,
          ...(sessionFallbackNote ? [`SessionNote: ${sessionFallbackNote}`] : []),
          `AgentId: ${handle.id}`,
          ...(workspaceId ? [`WorkspaceId: ${workspaceId}`] : []),
          ...(sessionMode === "fresh" ? [`Isolation: ${isolation}`] : []),
          ...(baseBranch ? [`BaseBranch: ${baseBranch}`] : []),
          `Provider: ${providerLabel}`,
          ...(effectiveModeId ? [`Mode: ${effectiveModeId}`] : []),
          ...(effectiveCleanLaunch
            ? [`CleanLaunch: ${cleanLaunchNote ?? (reusedSession ? "enabled (reused existing session)" : "enabled")}`]
            : []),
          `CWD: ${effectiveCwdLog}`,
          `SilentWhenIdle: ${effectiveSilentWhenIdle}`,
          ...(sessionMode === "fresh" ? [`ArchiveOnFinish: ${effectiveArchiveOnFinish}`] : []),
          ...(archiveStatus ? [`ArchiveStatus: ${archiveStatus}`] : []),
          ...(archiveNote ? [`ArchiveNote: ${archiveNote}`] : []),
        ],
        extraHeaderLines: [
          ...(finishErrorKind ? [`ErrorKind: ${finishErrorKind}`] : []),
          ...(finishError ? [`Error: ${finishError}`] : []),
        ],
        bodySections: [
          "--- EXPLICIT NOTIFICATIONS ---",
          notifications.length ? notifications.map((n) => `${n.title ? `[${n.title}] ` : ""}${n.message}`).join("\n\n---\n\n") : "(none)",
          "",
          "--- ASSISTANT REPLY ---",
          assistantReply || "(empty)",
        ],
      });

      const runWithArchive: AutomationRun = archiveStatus
        ? { ...runningWithAgent, archiveStatus, archiveNote }
        : runningWithAgent;

      if (execState.cancelled) return buildCancelledRun(runWithArchive, endedAt);
      if (finishError) {
        return failedRun(runWithArchive, endedAt, summarizeText(finishError, "Agent 执行失败"), finishError, finishErrorKind ?? "unknown", {
          resultText: truncateResult(assistantReply),
        });
      }
      if (effectiveSilentWhenIdle && notifications.length === 0) {
        return skippedRun(runWithArchive, endedAt, "silent_idle", "静默模式无新通知（未调用 automation_notify）", {
          resultText: truncateResult(assistantReply),
        });
      }

      const hasOnlySelfFinish = notifications.length > 0 && notifications.every((n) => Boolean(n.selfFinish));
      const effectiveText =
        !effectiveSilentWhenIdle && hasOnlySelfFinish
          ? [formatExplicitNotifications(notifications), assistantReply].filter(Boolean).join("\n\n")
          : formatExplicitNotifications(notifications) || assistantReply;
      const resultText = truncateResult(effectiveText);
      return finishRun(runWithArchive, endedAt, {
        status: "success",
        summary: notifications[0]?.title || summarizeText(effectiveText, notifications.length > 0 ? "Agent 已发出通知" : "Agent 执行完成"),
        resultText,
        error: null,
        errorKind: null,
        notified: Boolean(resultText),
        readAt: endedAt,
      });
    } finally {
      if (sessionMode !== "existing_agent") this.agentTools.stopInjecting(run.id);
      execState.abort = null;
      lease.release();
    }
  }

  private spawnAndCapture(options: {
    execState: ActiveExecution;
    command: string;
    args?: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  }): Promise<ExecCaptureResult> {
    if (options.execState.cancelled) {
      return Promise.resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, cancelled: true });
    }
    return new Promise((resolve) => {
      const stdoutCollector = createBoundedPipeCollector(MAX_CAPTURE_BYTES);
      const stderrCollector = createBoundedPipeCollector(MAX_CAPTURE_BYTES);
      let timedOut = false;
      let settled = false;
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      const useProcessGroup = process.platform !== "win32";
      const [file, argv] = options.args?.length ? [options.command, options.args] : [process.env.SHELL || "/bin/zsh", ["-lc", options.command]];

      let child: ChildProcess;
      try {
        child = spawn(file, argv, { cwd: options.cwd, env: options.env, detached: useProcessGroup, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, cancelled: false, spawnError: formatErrorMessage(error) });
        return;
      }

      const sendSignal = (sig: NodeJS.Signals) => {
        if (useProcessGroup && child.pid) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {}
        }
        try {
          child.kill(sig);
        } catch {}
      };

      const killChild = () => {
        sendSignal("SIGTERM");
        if (!forceTimer) {
          forceTimer = setTimeout(() => {
            if (settled) {
              if (useProcessGroup && child.pid) {
                try {
                  process.kill(-child.pid, "SIGKILL");
                } catch {}
              }
              return;
            }
            sendSignal("SIGKILL");
          }, 5000);
          forceTimer.unref?.();
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, options.timeoutMs);
      timer.unref?.();

      const finish = (result: ExecCaptureResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) {
          let groupAlive = false;
          if (useProcessGroup && child.pid) {
            try {
              process.kill(-child.pid, 0);
              groupAlive = true;
            } catch {}
          }
          if (!groupAlive) {
            clearTimeout(forceTimer);
            forceTimer = null;
          }
        }
        options.execState.abort = null;
        resolve(result);
      };

      options.execState.abort = killChild;
      child.stdout?.on("data", (chunk: Buffer) => stdoutCollector.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrCollector.push(chunk));
      child.on("error", (error) =>
        finish({
          exitCode: null,
          signal: null,
          stdout: stdoutCollector.end(),
          stderr: stderrCollector.end(),
          timedOut,
          cancelled: options.execState.cancelled,
          spawnError: error.message,
        }),
      );
      child.on("close", (exitCode, signal) =>
        finish({
          exitCode,
          signal,
          stdout: stdoutCollector.end(),
          stderr: stderrCollector.end(),
          timedOut,
          cancelled: options.execState.cancelled,
        }),
      );
    });
  }
}
