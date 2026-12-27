import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z, type ZodType } from "zod";
import { areStringArraysEqual, areTriggerFiltersEqual, isSameScheduleRule } from "../shared/schedule-time";
import {
  AgentExecutionSchema,
  AutomationJobDraftSchema,
  AutomationJobSchema,
  AutomationRunSchema,
  DEFAULT_PLUGIN_SETTINGS,
  DEFAULT_TRIGGER_FILTERS,
  NotifyPolicySchema,
  PLUGIN_ID,
  PluginSettingsSchema,
  ScriptExecutionSchema,
  TriggerFiltersSchema,
  TriggerProviderSchema,
  TriggerResourceSchema,
  hasPersistentSessionConfigChanged,
  isNotifyEnabled,
  normalizeNotifyPolicy,
  resolveAgentSessionMode,
  resolveEffectiveSilentWhenIdle,
  type AgentExecution,
  type AutomationJob,
  type AutomationJobDraft,
  type AutomationRun,
  type EventAutomationJob,
  type NotifyPolicy,
  type PluginSettings,
  type RunFilter,
  type StatusSummary,
  type TriggerFilters,
  type TriggerProvider,
  type TriggerResource,
} from "../shared/schema";
import {
  TriggerConnectionDraftSchema,
  TriggerConnectionSchema,
  maskCredentialPreview,
  type TriggerConnection,
  type TriggerConnectionDraft,
} from "../shared/trigger";

/** Private schema used ONLY for one-way load-time migration of legacy `triggers.json`. */
const LegacyAutomationTriggerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  notes: z.string().optional(),
  enabled: z.boolean().default(true),
  provider: TriggerProviderSchema,
  connectionId: z.string().min(1),
  repository: z.string().min(1),
  resources: z.array(TriggerResourceSchema).min(1),
  pollIntervalMinutes: z.number().int().min(1).max(1440).default(5),
  filters: TriggerFiltersSchema.default(DEFAULT_TRIGGER_FILTERS),
  mode: z.enum(["script", "agent"]),
  script: ScriptExecutionSchema.optional(),
  agent: AgentExecutionSchema.optional(),
  notifyPolicy: NotifyPolicySchema.default("history_only"),
  notifyChannels: z.array(z.string()).optional(),
  persistentAgentId: z.string().nullable().optional(),
  initializedAt: z.string().nullable().optional(),
  lastPolledAt: z.string().nullable().optional(),
  lastEventAt: z.string().nullable().optional(),
  lastPollError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface TriggerPollState {
  seededResources: TriggerResource[];
  seenFingerprints: Record<string, string>;
  etags: Record<string, string>;
  rateLimitResetAt: string | null;
}

export const createEmptyTriggerPollState = (): TriggerPollState => ({
  seededResources: [],
  seenFingerprints: {},
  etags: {},
  rateLimitResetAt: null,
});

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_LOG_FILES = 500;
const LOG_TRUNCATED_SUFFIX = "\n\n[log truncated at 1 MiB]";
const STANDARD_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

export function withStandardPath(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pathParts = (extraEnv?.PATH ?? process.env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of STANDARD_BIN_DIRS) {
    if (!pathParts.includes(dir)) pathParts.push(dir);
  }
  return { ...process.env, HOME: process.env.HOME || homedir(), ...extraEnv, PATH: pathParts.join(":") };
}

export function expandHomePath(inputPath: string): string {
  if (!inputPath || inputPath === "~") return homedir();
  return inputPath.startsWith("~/") ? join(homedir(), inputPath.slice(2)) : inputPath;
}

export function resolveScriptsDir(scriptsDir: string): string {
  const trimmed = scriptsDir.trim();
  if (!trimmed) return join(homedir(), "Automation", "scripts");
  const expanded = expandHomePath(trimmed);
  return isAbsolute(expanded) ? expanded : resolve(homedir(), expanded);
}

export function resolveWorkingDir(rawCwd: string | undefined, scriptsDir: string): string {
  const baseDir = resolveScriptsDir(scriptsDir);
  if (!rawCwd?.trim()) return baseDir;
  const expanded = expandHomePath(rawCwd.trim());
  return isAbsolute(expanded) ? expanded : join(baseDir, expanded);
}

export const getPaseoHome = () => process.env.PASEO_HOME || join(homedir(), ".paseo");
export const getPluginDataDir = () => join(getPaseoHome(), "plugin-data", PLUGIN_ID);

export function truncateUtf8(input: string, maxBytes: number, suffix = ""): string {
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8") + suffix;
}

const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;
export const createRunId = () => newId("run");
const sanitizeFileId = (id: string) => id.replace(/[^a-zA-Z0-9._-]/g, "_");

async function atomicWriteText(filePath: string, text: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    await writeFile(tmpPath, text, { encoding: "utf8", mode, flag: "wx" });
    await rename(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parseJsonlRuns(raw: string): AutomationRun[] {
  const runs: AutomationRun[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const res = AutomationRunSchema.safeParse(JSON.parse(trimmed));
      if (res.success) runs.push(res.data);
    } catch {}
  }
  return runs;
}

async function backupFile(filePath: string, suffix: string, mode: "rename" | "copy"): Promise<string | null> {
  const backupPath = `${filePath}.${suffix}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    if (mode === "rename") await rename(filePath, backupPath);
    else await copyFile(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

async function loadJsonWithCorruptBackup<T>(
  filePath: string,
  label: string,
  parse: (parsed: unknown) => T | Promise<T>,
  fallback: () => T,
): Promise<T> {
  const raw = await readTextIfExists(filePath);
  if (!raw) return fallback();
  try {
    return await parse(JSON.parse(raw));
  } catch (error) {
    const backupPath = await backupFile(filePath, "corrupt", "rename");
    console.error(`[paseo-automations] ${label}${backupPath ? ` (backed up to ${backupPath})` : ""}:`, error);
    return fallback();
  }
}

async function loadValidatedListFile<T>(opts: {
  filePath: string;
  fileName: string;
  wrapKey: string;
  itemLabel: string;
  schema: ZodType<T>;
  preserveInvalid?: boolean;
  transform?: (item: T) => T;
}): Promise<{ valid: T[]; invalid: unknown[] }> {
  return loadJsonWithCorruptBackup(
    opts.filePath,
    `Failed to parse ${opts.fileName}`,
    async (parsed) => {
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)[opts.wrapKey])
          ? ((parsed as Record<string, unknown>)[opts.wrapKey] as unknown[])
          : null;
      if (list === null) throw new Error(`Unexpected ${opts.fileName} root shape (expected array or { ${opts.wrapKey}: [] }).`);
      const valid: T[] = [];
      const invalid: unknown[] = [];
      for (const item of list) {
        const res = opts.schema.safeParse(item);
        if (res.success) valid.push(opts.transform ? opts.transform(res.data) : res.data);
        else if (opts.preserveInvalid) invalid.push(item);
      }
      if (invalid.length > 0) {
        const backupPath = await backupFile(opts.filePath, "invalid", "copy");
        console.error(
          `[paseo-automations] Preserving ${invalid.length} invalid ${opts.itemLabel} entr${invalid.length === 1 ? "y" : "ies"} in ${opts.fileName}${backupPath ? ` (backup: ${backupPath})` : ""}.`,
        );
      }
      return { valid, invalid };
    },
    () => ({ valid: [], invalid: [] }),
  );
}

function selectRecentRunsForSnapshot(oldestFirstRuns: readonly AutomationRun[], maxRecent: number): AutomationRun[] {
  const recent = oldestFirstRuns.slice(-maxRecent).reverse();
  let meaningfulCount = recent.filter((r) => r.status !== "skipped").length;
  if (meaningfulCount >= 5 || oldestFirstRuns.length <= maxRecent) return structuredClone(recent);
  const extra: AutomationRun[] = [];
  for (let i = oldestFirstRuns.length - maxRecent - 1; i >= 0 && extra.length < 8; i -= 1) {
    const candidate = oldestFirstRuns[i]!;
    if (candidate.status === "skipped") continue;
    const isUnreadFailure = candidate.status === "failed" && candidate.readAt === null;
    if (meaningfulCount >= 5 && !isUnreadFailure) continue;
    extra.push(candidate);
    meaningfulCount += 1;
  }
  return structuredClone([...recent, ...extra]);
}

function resolveNextPersistentAgentId(
  existing: { persistentAgentId?: string | null; notifyPolicy?: NotifyPolicy; agent?: AgentExecution } | null,
  draft: { mode: "script" | "agent"; notifyPolicy?: NotifyPolicy; agent?: AgentExecution },
  resetPersistentAgent = false,
): string | null {
  if (resetPersistentAgent || !existing?.persistentAgentId) return null;
  if (draft.mode !== "agent" || resolveAgentSessionMode(draft.agent) !== "reuse_own") return null;
  const prevAgent = existing.agent
    ? {
        ...existing.agent,
        silentWhenIdle: resolveEffectiveSilentWhenIdle({
          notifyPolicy: existing.notifyPolicy ?? "history_only",
          agent: existing.agent,
        }),
      }
    : existing.agent;
  const nextAgent = draft.agent
    ? {
        ...draft.agent,
        silentWhenIdle: resolveEffectiveSilentWhenIdle({
          notifyPolicy: draft.notifyPolicy ?? "history_only",
          agent: draft.agent,
        }),
      }
    : draft.agent;
  return hasPersistentSessionConfigChanged(prevAgent, nextAgent) ? null : existing.persistentAgentId;
}

const invalidEntryKey = (entry: unknown): string => {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return `id:${id}`;
  }
  return `raw:${JSON.stringify(entry)}`;
};

const filterStringMap = (obj: unknown): Record<string, string> =>
  obj && typeof obj === "object"
    ? Object.fromEntries(Object.entries(obj).filter((p): p is [string, string] => typeof p[1] === "string"))
    : {};

export class AutomationStorage {
  private readonly baseDir: string;
  private readonly settingsPath: string;
  private readonly jobsPath: string;
  private readonly triggersPath: string;
  private readonly triggerConnectionsPath: string;
  private readonly triggerCredentialsPath: string;
  private readonly triggerStatePath: string;
  private readonly runsDir: string;
  private readonly logsDir: string;
  private readonly statusSummaryPath: string;

  private queue: Promise<unknown> = Promise.resolve();
  private settingsCache: PluginSettings | null = null;
  private jobsCache: AutomationJob[] | null = null;
  private invalidJobEntries: unknown[] = [];
  private triggerConnectionsCache: TriggerConnection[] | null = null;
  private triggerCredentialsCache: Record<string, string> | null = null;
  private triggerStateCache: Record<string, TriggerPollState> | null = null;
  private runsByJobCache: Map<string, AutomationRun[]> | null = null;
  private lastStatusSummaryAtMs = 0;
  private lastDeletedJobRunPruneAtMs = 0;

  constructor(baseDir = getPluginDataDir()) {
    this.baseDir = baseDir;
    this.settingsPath = join(baseDir, "settings.json");
    this.jobsPath = join(baseDir, "jobs.json");
    this.triggersPath = join(baseDir, "triggers.json");
    this.triggerConnectionsPath = join(baseDir, "trigger-connections.json");
    this.triggerCredentialsPath = join(baseDir, "trigger-credentials.json");
    this.triggerStatePath = join(baseDir, "trigger-state.json");
    this.runsDir = join(baseDir, "runs");
    this.logsDir = join(baseDir, "logs");
    this.statusSummaryPath = join(baseDir, "status-summary.json");
  }

  getDataDir(): string {
    return this.baseDir;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }

  private runFilePath = (jobId: string) => join(this.runsDir, `${sanitizeFileId(jobId)}.jsonl`);
  private logFilePath = (runId: string) => join(this.logsDir, `${sanitizeFileId(runId)}.log`);

  private async ensureLoadedUnlocked() {
    if (!this.settingsCache) {
      this.settingsCache = await loadJsonWithCorruptBackup(
        this.settingsPath,
        "Invalid settings.json, using defaults",
        (p) => PluginSettingsSchema.parse(p),
        () => structuredClone(DEFAULT_PLUGIN_SETTINGS),
      );
    }

    if (!this.jobsCache) {
      const { valid, invalid } = await loadValidatedListFile({
        filePath: this.jobsPath,
        fileName: "jobs.json",
        wrapKey: "jobs",
        itemLabel: "job",
        schema: AutomationJobSchema,
        preserveInvalid: true,
      });
      let needsJobsWrite = false;
      let loadedJobs = valid.map((job) => {
        const normalizedPolicy = normalizeNotifyPolicy(job.notifyPolicy);
        const notifyOn = isNotifyEnabled(normalizedPolicy);
        const nextScript =
          job.mode === "script" && job.script && !notifyOn && job.script.skipOnEmptyOutput
            ? { ...job.script, skipOnEmptyOutput: false }
            : job.script;
        const nextAgent =
          job.mode === "agent" && job.agent && !notifyOn && job.agent.silentWhenIdle
            ? { ...job.agent, silentWhenIdle: false }
            : job.agent;
        const resetPersistent =
          nextAgent !== job.agent &&
          resolveAgentSessionMode(job.agent) === "reuse_own" &&
          Boolean(job.persistentAgentId);
        if (normalizedPolicy === job.notifyPolicy && nextScript === job.script && nextAgent === job.agent) {
          return job;
        }
        needsJobsWrite = true;
        return {
          ...job,
          notifyPolicy: normalizedPolicy,
          script: nextScript,
          agent: nextAgent,
          ...(resetPersistent ? { persistentAgentId: null } : {}),
        };
      });
      let loadedInvalid = invalid;

      const hasLegacyTriggers = await stat(this.triggersPath).then(
        () => true,
        () => false,
      );
      if (hasLegacyTriggers) {
        const legacy = await loadValidatedListFile({
          filePath: this.triggersPath,
          fileName: "triggers.json",
          wrapKey: "triggers",
          itemLabel: "trigger",
          schema: LegacyAutomationTriggerSchema,
          preserveInvalid: true,
        });
        const existingIds = new Set(loadedJobs.map((j) => j.id));
        const migratedJobs: AutomationJob[] = [];
        for (const item of legacy.valid) {
          if (existingIds.has(item.id)) continue;
          existingIds.add(item.id);
          const hasEventState = Boolean(
            item.initializedAt || item.lastPolledAt || item.lastEventAt || item.lastPollError,
          );
          const normalizedPolicy = normalizeNotifyPolicy(item.notifyPolicy);
          const notifyOn = isNotifyEnabled(normalizedPolicy);
          const migratedScript =
            item.mode === "script" && item.script && !notifyOn && item.script.skipOnEmptyOutput
              ? { ...item.script, skipOnEmptyOutput: false }
              : item.script;
          const migratedAgent =
            item.mode === "agent" && item.agent && !notifyOn && item.agent.silentWhenIdle
              ? { ...item.agent, silentWhenIdle: false }
              : item.agent;
          migratedJobs.push(
            AutomationJobSchema.parse({
              id: item.id,
              name: item.name,
              notes: item.notes,
              enabled: item.enabled,
              mode: item.mode,
              schedule: {
                kind: "event",
                provider: item.provider,
                connectionId: item.connectionId,
                repository: item.repository,
                resources: item.resources,
                pollIntervalMinutes: item.pollIntervalMinutes,
                filters: item.filters,
              },
              script: migratedScript,
              agent: migratedAgent,
              notifyPolicy: normalizedPolicy,
              notifyChannels: item.notifyChannels,
              persistentAgentId:
                migratedAgent !== item.agent && resolveAgentSessionMode(item.agent) === "reuse_own"
                  ? null
                  : item.persistentAgentId,
              lastScheduledAt: null,
              ...(hasEventState
                ? {
                    eventState: {
                      initializedAt: item.initializedAt ?? null,
                      lastPolledAt: item.lastPolledAt ?? null,
                      lastEventAt: item.lastEventAt ?? null,
                      lastPollError: item.lastPollError ?? null,
                    },
                  }
                : {}),
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
            }),
          );
        }
        const existingInvalidKeys = new Set(loadedInvalid.map(invalidEntryKey));
        const newLegacyInvalid: unknown[] = [];
        for (const entry of legacy.invalid) {
          const key = invalidEntryKey(entry);
          if (existingInvalidKeys.has(key)) continue;
          existingInvalidKeys.add(key);
          newLegacyInvalid.push(entry);
        }
        if (migratedJobs.length > 0 || newLegacyInvalid.length > 0) {
          loadedJobs = [...loadedJobs, ...migratedJobs];
          loadedInvalid = [...loadedInvalid, ...newLegacyInvalid];
          needsJobsWrite = true;
        }
        if (needsJobsWrite) {
          await this.writeVersionedJson(
            this.jobsPath,
            "jobs",
            loadedInvalid.length > 0 ? [...loadedJobs, ...loadedInvalid] : loadedJobs,
          );
          needsJobsWrite = false;
        }
        const stillExists = await stat(this.triggersPath).then(
          () => true,
          () => false,
        );
        if (stillExists) {
          const migratedBase = `${this.triggersPath}.migrated`;
          const migratedTarget = (await stat(migratedBase).then(
            () => true,
            () => false,
          ))
            ? `${migratedBase}-${new Date().toISOString().replace(/[:.]/g, "-")}`
            : migratedBase;
          await rename(this.triggersPath, migratedTarget);
        }
      }

      if (needsJobsWrite) {
        await this.writeVersionedJson(
          this.jobsPath,
          "jobs",
          loadedInvalid.length > 0 ? [...loadedJobs, ...loadedInvalid] : loadedJobs,
        );
      }

      this.jobsCache = loadedJobs;
      this.invalidJobEntries = loadedInvalid;
    }

    if (!this.triggerCredentialsCache) {
      this.triggerCredentialsCache = await loadJsonWithCorruptBackup(
        this.triggerCredentialsPath,
        "Failed to parse trigger-credentials.json",
        (parsed) => {
          const rec = (parsed as { credentials?: unknown } | null)?.credentials;
          const clean: Record<string, string> = {};
          if (rec && typeof rec === "object") {
            for (const [k, v] of Object.entries(rec)) {
              if (typeof v === "string" && v.trim()) clean[k] = v;
            }
          }
          return clean;
        },
        () => ({}),
      );
    }

    if (!this.triggerConnectionsCache) {
      const creds = this.triggerCredentialsCache;
      const { valid } = await loadValidatedListFile({
        filePath: this.triggerConnectionsPath,
        fileName: "trigger-connections.json",
        wrapKey: "connections",
        itemLabel: "connection",
        schema: TriggerConnectionSchema,
        transform: (conn) => {
          const hasCred = Boolean(creds[conn.id]);
          return { ...conn, hasCredential: hasCred, credentialPreview: hasCred ? conn.credentialPreview : undefined };
        },
      });
      this.triggerConnectionsCache = valid;
    }

    if (!this.triggerStateCache) {
      this.triggerStateCache = await loadJsonWithCorruptBackup(
        this.triggerStatePath,
        "Failed to parse trigger-state.json",
        (parsed) => {
          const rec = (parsed as { states?: unknown } | null)?.states;
          const clean: Record<string, TriggerPollState> = {};
          if (rec && typeof rec === "object") {
            for (const [id, entry] of Object.entries(rec)) {
              if (!entry || typeof entry !== "object") continue;
              const e = entry as Partial<TriggerPollState>;
              clean[id] = {
                seededResources: Array.isArray(e.seededResources)
                  ? e.seededResources.filter(
                      (r): r is TriggerResource =>
                        r === "issues" || r === "pull_requests" || r === "actions" || r === "releases",
                    )
                  : [],
                seenFingerprints: filterStringMap(e.seenFingerprints),
                etags: filterStringMap(e.etags),
                rateLimitResetAt: typeof e.rateLimitResetAt === "string" ? e.rateLimitResetAt : null,
              };
            }
          }
          return clean;
        },
        () => ({}),
      );
    }

    if (!this.runsByJobCache) {
      const map = new Map<string, AutomationRun[]>();
      for (const name of await readdir(this.runsDir).catch(() => [] as string[])) {
        if (!name.endsWith(".jsonl")) continue;
        const raw = await readTextIfExists(join(this.runsDir, name));
        if (!raw) continue;
        for (const run of parseJsonlRuns(raw)) {
          const list = map.get(run.jobId) ?? [];
          list.push(run);
          map.set(run.jobId, list);
        }
      }
      for (const list of map.values()) list.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      this.runsByJobCache = map;
    }

    return {
      settings: this.settingsCache,
      jobs: this.jobsCache,
      triggerConnections: this.triggerConnectionsCache,
      triggerCredentials: this.triggerCredentialsCache,
      triggerStates: this.triggerStateCache,
      runsByJob: this.runsByJobCache,
    };
  }

  async init(): Promise<void> {
    await this.enqueue(async () => {
      await Promise.all([
        mkdir(this.baseDir, { recursive: true }),
        mkdir(this.runsDir, { recursive: true }),
        mkdir(this.logsDir, { recursive: true }),
      ]);
      const { settings, jobs, runsByJob } = await this.ensureLoadedUnlocked();
      await mkdir(resolveScriptsDir(settings.scriptsDir), { recursive: true }).catch(() => {});

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      for (const [jobId, runs] of [...runsByJob.entries()]) {
        let changed = false;
        const nextRuns = runs.map((run) => {
          if (run.status !== "running") return run;
          changed = true;
          const startedMs = Date.parse(run.startedAt);
          return {
            ...run,
            status: "failed" as const,
            endedAt: now,
            durationMs: Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0,
            error: "Paseo daemon restarted before this run completed.",
            errorKind: "daemon_unavailable" as const,
            summary: "运行中断（daemon 重启）",
            readAt: null,
          };
        });
        if (changed) await this.persistJobRunsUnlocked(jobId, nextRuns, settings.maxRunsPerJob);
      }
      await this.writeStatusSummaryUnlocked(jobs, runsByJob);
    });
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  async getSettings(): Promise<PluginSettings> {
    return this.enqueue(async () => structuredClone((await this.ensureLoadedUnlocked()).settings));
  }

  async saveSettings(settings: PluginSettings): Promise<PluginSettings> {
    return this.enqueue(async () => {
      const { jobs, runsByJob } = await this.ensureLoadedUnlocked();
      const validated = PluginSettingsSchema.parse(settings);
      await atomicWriteText(this.settingsPath, JSON.stringify(validated, null, 2));
      this.settingsCache = validated;
      await mkdir(resolveScriptsDir(validated.scriptsDir), { recursive: true }).catch(() => {});

      let trimmed = false;
      for (const [jobId, runs] of [...runsByJob.entries()]) {
        if (runs.length > validated.maxRunsPerJob) {
          await this.persistJobRunsUnlocked(jobId, runs, validated.maxRunsPerJob);
          trimmed = true;
        }
      }
      if (trimmed) await this.writeStatusSummaryUnlocked(jobs, runsByJob);
      return structuredClone(validated);
    });
  }

  private async writeVersionedJson(path: string, key: string, value: unknown): Promise<void> {
    await atomicWriteText(path, JSON.stringify({ version: 1, [key]: value }, null, 2), 0o600);
  }

  private async writeJobsUnlocked(jobs: AutomationJob[]): Promise<void> {
    await this.writeVersionedJson(
      this.jobsPath,
      "jobs",
      this.invalidJobEntries.length > 0 ? [...jobs, ...this.invalidJobEntries] : jobs,
    );
    this.jobsCache = jobs;
  }

  private async writeTriggerConnectionsUnlocked(connections: TriggerConnection[]): Promise<void> {
    await this.writeVersionedJson(this.triggerConnectionsPath, "connections", connections);
    this.triggerConnectionsCache = connections;
  }

  private async writeTriggerCredentialsUnlocked(credentials: Record<string, string>): Promise<void> {
    await this.writeVersionedJson(this.triggerCredentialsPath, "credentials", credentials);
    this.triggerCredentialsCache = credentials;
  }

  private async writeTriggerStatesUnlocked(states: Record<string, TriggerPollState>): Promise<void> {
    await this.writeVersionedJson(this.triggerStatePath, "states", states);
    this.triggerStateCache = states;
  }

  private async persistJobDraftUnlocked(
    existing: AutomationJob | null,
    existingIndex: number,
    draft: AutomationJobDraft,
    jobs: AutomationJob[],
    triggerConnections: TriggerConnection[],
    triggerStates: Record<string, TriggerPollState>,
    runsByJob: Map<string, AutomationRun[]>,
    options?: { resetPersistentAgent?: boolean },
  ): Promise<AutomationJob> {
    if (draft.schedule.kind === "event") {
      const eventSchedule = draft.schedule;
      const conn = triggerConnections.find((c) => c.id === eventSchedule.connectionId);
      if (!conn) throw new Error(`关联的平台连接不存在：${eventSchedule.connectionId}`);
      if (conn.provider !== eventSchedule.provider) {
        throw new Error(`所选连接的平台（${conn.provider}）与事件任务平台（${eventSchedule.provider}）不一致。`);
      }
    }

    const now = new Date().toISOString();
    const jobId = existing?.id ?? draft.id ?? newId("job");
    const prevKind = existing?.schedule.kind;
    const nextKind = draft.schedule.kind;
    const kindChanged = existing !== null && prevKind !== nextKind;
    const scheduleChanged = existing !== null && !isSameScheduleRule(existing.schedule, draft.schedule);
    const reEnabled = existing !== null && !existing.enabled && (draft.enabled ?? true);
    const eventTargetChanged =
      existing !== null &&
      existing.schedule.kind === "event" &&
      draft.schedule.kind === "event" &&
      (existing.schedule.provider !== draft.schedule.provider ||
        existing.schedule.connectionId !== draft.schedule.connectionId ||
        existing.schedule.repository !== draft.schedule.repository);

    const lastScheduledAt =
      nextKind === "event"
        ? null
        : kindChanged || scheduleChanged || reEnabled
          ? nextKind === "once"
            ? null
            : now
          : (existing?.lastScheduledAt ?? null);

    const eventState =
      nextKind !== "event"
        ? undefined
        : kindChanged || eventTargetChanged
          ? undefined
          : reEnabled && existing?.eventState
            ? { ...existing.eventState, lastPollError: null }
            : existing?.eventState;

    const job = AutomationJobSchema.parse({
      ...draft,
      id: jobId,
      notifyPolicy: normalizeNotifyPolicy(draft.notifyPolicy),
      persistentAgentId: resolveNextPersistentAgentId(existing, draft, options?.resetPersistentAgent),
      lastScheduledAt,
      ...(eventState !== undefined ? { eventState } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    if ((kindChanged || eventTargetChanged) && triggerStates[jobId]) {
      const { [jobId]: _, ...nextStates } = triggerStates;
      await this.writeTriggerStatesUnlocked(nextStates);
    }

    const nextJobs = existingIndex >= 0 ? jobs.map((item, idx) => (idx === existingIndex ? job : item)) : [...jobs, job];
    await this.writeJobsUnlocked(nextJobs);
    await this.writeStatusSummaryUnlocked(nextJobs, runsByJob);
    return structuredClone(job);
  }

  async listJobs(): Promise<AutomationJob[]> {
    return this.enqueue(async () => structuredClone((await this.ensureLoadedUnlocked()).jobs));
  }

  async getJob(jobId: string): Promise<AutomationJob | null> {
    return this.enqueue(async () => {
      const found = (await this.ensureLoadedUnlocked()).jobs.find((j) => j.id === jobId);
      return found ? structuredClone(found) : null;
    });
  }

  async saveJob(draft: AutomationJobDraft): Promise<AutomationJob> {
    return this.enqueue(async () => {
      const { jobs, triggerConnections, triggerStates, runsByJob } = await this.ensureLoadedUnlocked();
      const idx = draft.id ? jobs.findIndex((j) => j.id === draft.id) : -1;
      return this.persistJobDraftUnlocked(
        idx >= 0 ? jobs[idx]! : null,
        idx,
        draft,
        jobs,
        triggerConnections,
        triggerStates,
        runsByJob,
      );
    });
  }

  async updateJob(
    jobId: string,
    buildDraft: (
      existing: AutomationJob,
      settings: PluginSettings,
      triggerConnections: TriggerConnection[],
    ) => AutomationJobDraft,
    options?: { resetPersistentAgent?: boolean },
  ): Promise<AutomationJob | null> {
    return this.enqueue(async () => {
      const { settings, jobs, triggerConnections, triggerStates, runsByJob } = await this.ensureLoadedUnlocked();
      const idx = jobs.findIndex((j) => j.id === jobId);
      if (idx < 0) return null;
      const existing = jobs[idx]!;
      const draft = AutomationJobDraftSchema.parse(
        buildDraft(structuredClone(existing), structuredClone(settings), structuredClone(triggerConnections)),
      );
      return this.persistJobDraftUnlocked(
        existing,
        idx,
        draft,
        jobs,
        triggerConnections,
        triggerStates,
        runsByJob,
        options,
      );
    });
  }

  async updateJobFields(jobId: string, updater: (job: AutomationJob) => AutomationJob | null): Promise<AutomationJob | null> {
    return this.enqueue(async () => {
      const { jobs, runsByJob } = await this.ensureLoadedUnlocked();
      const idx = jobs.findIndex((j) => j.id === jobId);
      if (idx < 0) return null;
      const prev = jobs[idx]!;
      const next = updater(structuredClone(prev));
      if (!next) return null;
      const updated = AutomationJobSchema.parse({ ...next, updatedAt: new Date().toISOString() });
      const nextJobs = jobs.map((item, i) => (i === idx ? updated : item));
      await this.writeJobsUnlocked(nextJobs);
      if (prev.enabled !== updated.enabled || prev.name !== updated.name) {
        await this.writeStatusSummaryUnlocked(nextJobs, runsByJob);
      }
      return structuredClone(updated);
    });
  }

  /** `guard` runs inside the storage transaction and may throw to reject the deletion. */
  async deleteJob(jobId: string, guard?: (job: AutomationJob) => void): Promise<boolean> {
    return this.enqueue(async () => {
      const { jobs, triggerStates, runsByJob } = await this.ensureLoadedUnlocked();
      const target = jobs.find((j) => j.id === jobId);
      if (!target) return false;
      guard?.(structuredClone(target));
      const filtered = jobs.filter((j) => j.id !== jobId);
      await this.writeJobsUnlocked(filtered);
      if (triggerStates[jobId]) {
        const { [jobId]: _, ...nextStates } = triggerStates;
        await this.writeTriggerStatesUnlocked(nextStates);
      }
      await this.writeStatusSummaryUnlocked(filtered, runsByJob);
      return true;
    });
  }

  async listTriggerConnections(): Promise<TriggerConnection[]> {
    return this.enqueue(async () => structuredClone((await this.ensureLoadedUnlocked()).triggerConnections));
  }

  async getTriggerConnection(connectionId: string): Promise<TriggerConnection | null> {
    return this.enqueue(async () => {
      const found = (await this.ensureLoadedUnlocked()).triggerConnections.find((c) => c.id === connectionId);
      return found ? structuredClone(found) : null;
    });
  }

  async getTriggerCredential(connectionId: string): Promise<string | null> {
    return this.enqueue(async () => (await this.ensureLoadedUnlocked()).triggerCredentials[connectionId] ?? null);
  }

  async listAllTriggerCredentials(): Promise<string[]> {
    return this.enqueue(async () => Object.values((await this.ensureLoadedUnlocked()).triggerCredentials));
  }

  async saveTriggerConnection(draft: TriggerConnectionDraft): Promise<TriggerConnection> {
    return this.enqueue(async () => {
      const { triggerConnections, triggerCredentials, jobs, triggerStates } = await this.ensureLoadedUnlocked();
      const parsed = TriggerConnectionDraftSchema.parse(draft);
      const idx = parsed.id ? triggerConnections.findIndex((c) => c.id === parsed.id) : -1;
      if (parsed.id && idx < 0) throw new Error(`平台连接不存在：${parsed.id}`);
      const existing = idx >= 0 ? triggerConnections[idx]! : null;
      const now = new Date().toISOString();
      const id = existing?.id ?? parsed.id ?? newId("conn");

      const linkedJobs = existing
        ? jobs.filter((j) => j.schedule.kind === "event" && j.schedule.connectionId === existing.id)
        : [];
      if (existing && existing.provider !== parsed.provider && linkedJobs.length > 0) {
        throw new Error("已有事件任务绑定此连接，不能更改平台类型。");
      }

      const suppliedCred = parsed.credential?.trim();
      const nextCredentials = { ...triggerCredentials, ...(suppliedCred ? { [id]: suppliedCred } : {}) };
      if (!nextCredentials[id]) throw new Error("请填写平台访问令牌（Token）。");

      const baseUrlChanged = existing !== null && existing.baseUrl !== parsed.baseUrl;
      const endpointChanged = existing !== null && (existing.provider !== parsed.provider || baseUrlChanged || Boolean(suppliedCred));
      const connection = TriggerConnectionSchema.parse({
        id,
        name: parsed.name.trim(),
        provider: parsed.provider,
        baseUrl: parsed.baseUrl,
        hasCredential: true,
        credentialPreview: suppliedCred
          ? maskCredentialPreview(suppliedCred)
          : existing?.credentialPreview ?? maskCredentialPreview(nextCredentials[id]!),
        accountLogin: endpointChanged ? null : (existing?.accountLogin ?? null),
        lastTestedAt: endpointChanged ? null : (existing?.lastTestedAt ?? null),
        lastTestOk: endpointChanged ? null : (existing?.lastTestOk ?? null),
        lastTestError: endpointChanged ? null : (existing?.lastTestError ?? null),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });

      const nextConnections =
        idx >= 0 ? triggerConnections.map((item, i) => (i === idx ? connection : item)) : [...triggerConnections, connection];
      if (suppliedCred) await this.writeTriggerCredentialsUnlocked(nextCredentials);
      await this.writeTriggerConnectionsUnlocked(nextConnections);

      if (baseUrlChanged && linkedJobs.length > 0) {
        const linkedIds = new Set(linkedJobs.map((j) => j.id));
        const nextStates = { ...triggerStates };
        let statesChanged = false;
        for (const jid of linkedIds) {
          if (nextStates[jid]) {
            delete nextStates[jid];
            statesChanged = true;
          }
        }
        if (statesChanged) await this.writeTriggerStatesUnlocked(nextStates);
        await this.writeJobsUnlocked(
          jobs.map((j) =>
            linkedIds.has(j.id)
              ? AutomationJobSchema.parse({
                  ...j,
                  eventState: undefined,
                  updatedAt: now,
                })
              : j,
          ),
        );
      }
      return structuredClone(connection);
    });
  }

  async updateTriggerConnectionFields(
    connectionId: string,
    updater: (connection: TriggerConnection) => TriggerConnection | null,
  ): Promise<TriggerConnection | null> {
    return this.enqueue(async () => {
      const { triggerConnections } = await this.ensureLoadedUnlocked();
      const idx = triggerConnections.findIndex((c) => c.id === connectionId);
      if (idx < 0) return null;
      const next = updater(structuredClone(triggerConnections[idx]!));
      if (!next) return null;
      const updated = TriggerConnectionSchema.parse({ ...next, updatedAt: new Date().toISOString() });
      await this.writeTriggerConnectionsUnlocked(triggerConnections.map((c, i) => (i === idx ? updated : c)));
      return structuredClone(updated);
    });
  }

  async deleteTriggerConnection(connectionId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const { triggerConnections, triggerCredentials, jobs } = await this.ensureLoadedUnlocked();
      const inUse = jobs.filter((j) => j.schedule.kind === "event" && j.schedule.connectionId === connectionId);
      if (inUse.length > 0) {
        throw new Error(
          `该平台连接正被 ${inUse.length} 个事件任务使用（${inUse.map((j) => j.name).slice(0, 3).join("、")}），请先删除或切换对应任务。`,
        );
      }
      const filtered = triggerConnections.filter((c) => c.id !== connectionId);
      if (filtered.length === triggerConnections.length) return false;
      const { [connectionId]: _, ...nextCredentials } = triggerCredentials;
      await this.writeTriggerCredentialsUnlocked(nextCredentials);
      await this.writeTriggerConnectionsUnlocked(filtered);
      return true;
    });
  }

  async getTriggerPollState(jobId: string): Promise<TriggerPollState> {
    return this.enqueue(async () => {
      const existing = (await this.ensureLoadedUnlocked()).triggerStates[jobId];
      return existing ? structuredClone(existing) : createEmptyTriggerPollState();
    });
  }

  async commitTriggerPollResult(params: {
    jobId: string;
    expectedTarget: {
      provider: TriggerProvider;
      connectionId: string;
      repository: string;
      baseUrl: string;
      resources: readonly TriggerResource[];
      filters: TriggerFilters;
    };
    nextState: TriggerPollState;
    nowIso: string;
    hasMatchedEvents: boolean;
    errorSummary: string | null;
    shouldAbort?: () => boolean;
  }): Promise<EventAutomationJob | null> {
    return this.enqueue(async () => {
      if (params.shouldAbort?.()) return null;
      const { jobs, triggerConnections, triggerStates } = await this.ensureLoadedUnlocked();
      if (params.shouldAbort?.()) return null;
      const idx = jobs.findIndex((j) => j.id === params.jobId);
      if (idx < 0) return null;

      const current = jobs[idx]!;
      if (current.schedule.kind !== "event") return null;
      const sched = current.schedule;
      const t = params.expectedTarget;
      const conn = triggerConnections.find((c) => c.id === sched.connectionId);
      if (
        sched.provider !== t.provider ||
        sched.connectionId !== t.connectionId ||
        sched.repository !== t.repository ||
        !areStringArraysEqual(sched.resources, t.resources) ||
        !areTriggerFiltersEqual(sched.filters, t.filters) ||
        !conn ||
        conn.provider !== t.provider ||
        conn.baseUrl !== t.baseUrl
      ) {
        return null;
      }

      await this.writeTriggerStatesUnlocked({ ...triggerStates, [params.jobId]: structuredClone(params.nextState) });
      const allSeeded = sched.resources.every((r) => params.nextState.seededResources.includes(r));
      const prevEventState = current.eventState;
      const updated = AutomationJobSchema.parse({
        ...current,
        eventState: {
          lastPolledAt: params.nowIso,
          initializedAt: prevEventState?.initializedAt ?? (allSeeded ? params.nowIso : null),
          lastEventAt: params.hasMatchedEvents ? params.nowIso : (prevEventState?.lastEventAt ?? null),
          lastPollError: params.errorSummary,
        },
        updatedAt: new Date().toISOString(),
      }) as EventAutomationJob;
      await this.writeJobsUnlocked(jobs.map((item, i) => (i === idx ? updated : item)));
      return structuredClone(updated);
    });
  }

  private async persistJobRunsUnlocked(jobId: string, runs: AutomationRun[], maxRuns: number): Promise<void> {
    const evicted = runs.length > maxRuns ? runs.slice(0, runs.length - maxRuns) : [];
    const kept = runs.length > maxRuns ? runs.slice(runs.length - maxRuns) : runs;
    if (kept.length === 0) {
      await rm(this.runFilePath(jobId), { force: true });
      this.runsByJobCache?.delete(jobId);
    } else {
      await atomicWriteText(this.runFilePath(jobId), kept.map((r) => JSON.stringify(r)).join("\n") + "\n");
      this.runsByJobCache?.set(jobId, kept);
    }
    if (evicted.length > 0) {
      await Promise.all(evicted.map((r) => rm(this.logFilePath(r.id), { force: true }).catch(() => {})));
    }
  }

  private collectRunsDesc(runsByJob: Map<string, AutomationRun[]>, predicate: (run: AutomationRun) => boolean): AutomationRun[] {
    const all: AutomationRun[] = [];
    for (const list of runsByJob.values()) {
      for (const run of list) if (predicate(run)) all.push(run);
    }
    return all.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  private computeCounts(runsByJob: Map<string, AutomationRun[]>) {
    let unreadFailureCount = 0;
    let runningCount = 0;
    for (const list of runsByJob.values()) {
      for (const run of list) {
        if (run.status === "failed" && run.readAt === null) unreadFailureCount += 1;
        if (run.status === "running") runningCount += 1;
      }
    }
    return { unreadFailureCount, runningCount };
  }

  async getSnapshotData(maxRecentPerJob = 12) {
    return this.enqueue(async () => {
      const { settings, jobs, triggerConnections, runsByJob } = await this.ensureLoadedUnlocked();
      const recentRunsByJob: Record<string, AutomationRun[]> = {};
      for (const job of jobs) {
        const list = runsByJob.get(job.id);
        if (list?.length) recentRunsByJob[job.id] = selectRecentRunsForSnapshot(list, maxRecentPerJob);
      }
      return {
        jobs: structuredClone(jobs),
        triggerConnections: structuredClone(triggerConnections),
        settings: structuredClone(settings),
        recentRunsByJob,
        ...this.computeCounts(runsByJob),
      };
    });
  }

  async queryRuns(options: { jobId?: string; filter: RunFilter; limit: number }) {
    return this.enqueue(async () => {
      const { runsByJob } = await this.ensureLoadedUnlocked();
      const matches = (r: AutomationRun) =>
        options.filter === "failed"
          ? r.status === "failed"
          : options.filter === "success"
            ? r.status === "success"
            : true;
      const filtered = options.jobId
        ? (runsByJob.get(options.jobId) ?? []).filter(matches).reverse()
        : this.collectRunsDesc(runsByJob, matches);
      return {
        runs: structuredClone(filtered.slice(0, options.limit)),
        unreadFailureCount: this.computeCounts(runsByJob).unreadFailureCount,
      };
    });
  }

  async upsertRun(run: AutomationRun): Promise<AutomationRun> {
    return this.enqueue(async () => {
      const { settings, jobs, runsByJob } = await this.ensureLoadedUnlocked();
      const validated = AutomationRunSchema.parse(run);
      const runs = [...(runsByJob.get(validated.jobId) ?? [])];
      const idx = runs.findIndex((r) => r.id === validated.id);
      if (idx >= 0) {
        runs[idx] = validated;
      } else {
        const last = runs[runs.length - 1];
        runs.push(validated);
        if (last && Date.parse(validated.startedAt) < Date.parse(last.startedAt)) {
          runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
        }
      }
      await this.persistJobRunsUnlocked(validated.jobId, runs, settings.maxRunsPerJob);
      if (validated.status !== "running") await this.writeStatusSummaryUnlocked(jobs, runsByJob);
      return structuredClone(validated);
    });
  }

  async getRun(jobId: string, runId: string): Promise<AutomationRun | null> {
    return this.enqueue(async () => {
      const found = (await this.ensureLoadedUnlocked()).runsByJob.get(jobId)?.find((r) => r.id === runId);
      return found ? structuredClone(found) : null;
    });
  }

  async markFailedRunsRead(filter: { runId?: string; jobId?: string }) {
    return this.enqueue(async () => {
      const { settings, runsByJob } = await this.ensureLoadedUnlocked();
      const now = new Date().toISOString();
      let markedCount = 0;
      for (const [jobId, runs] of runsByJob.entries()) {
        if (filter.jobId && jobId !== filter.jobId) continue;
        let jobMarked = 0;
        const nextRuns = runs.map((run) => {
          if (run.status === "failed" && run.readAt === null && (!filter.runId || run.id === filter.runId)) {
            jobMarked += 1;
            return { ...run, readAt: now };
          }
          return run;
        });
        if (jobMarked > 0) {
          await this.persistJobRunsUnlocked(jobId, nextRuns, settings.maxRunsPerJob);
          markedCount += jobMarked;
          if (filter.runId) break;
        }
      }
      return { markedCount, unreadFailureCount: this.computeCounts(runsByJob).unreadFailureCount };
    });
  }

  async getUnreadFailureAndRunningCounts() {
    return this.enqueue(async () => this.computeCounts((await this.ensureLoadedUnlocked()).runsByJob));
  }

  async writeRunLog(runId: string, content: string): Promise<void> {
    const payload = truncateUtf8(content, MAX_LOG_BYTES, LOG_TRUNCATED_SUFFIX);
    return this.enqueue(async () => {
      await atomicWriteText(this.logFilePath(runId), payload);
      await this.pruneLogs().catch(() => {});
    });
  }

  async pruneDeletedJobRuns(now = new Date(), minIntervalMs = 3_600_000): Promise<number> {
    return this.enqueue(async () => {
      const nowMs = now.getTime();
      if (this.lastDeletedJobRunPruneAtMs > 0 && nowMs - this.lastDeletedJobRunPruneAtMs < minIntervalMs) return 0;
      this.lastDeletedJobRunPruneAtMs = nowMs;
      const { settings, jobs, runsByJob } = await this.ensureLoadedUnlocked();
      const liveIds = new Set<string>(jobs.map((j) => j.id));
      for (const entry of this.invalidJobEntries) {
        const id = (entry as { id?: unknown } | null)?.id;
        if (typeof id === "string") liveIds.add(id);
      }
      const cutoffMs = nowMs - settings.deletedJobRunRetentionDays * 86_400_000;
      let pruned = 0;
      for (const [jobId, runs] of [...runsByJob.entries()]) {
        if (liveIds.has(jobId)) continue;
        const firstKept = runs.findIndex((r) => Date.parse(r.startedAt) >= cutoffMs);
        const expired = firstKept < 0 ? runs.length : firstKept;
        if (expired === 0) continue;
        await this.persistJobRunsUnlocked(jobId, runs, runs.length - expired);
        pruned += expired;
      }
      return pruned;
    });
  }

  async refreshStatusSummaryIfStale(maxAgeMs = 5 * 60_000, now = new Date()): Promise<boolean> {
    return this.enqueue(async () => {
      const nowMs = now.getTime();
      if (this.lastStatusSummaryAtMs > 0 && nowMs - this.lastStatusSummaryAtMs < maxAgeMs) return false;
      const { jobs, runsByJob } = await this.ensureLoadedUnlocked();
      await this.writeStatusSummaryUnlocked(jobs, runsByJob, nowMs);
      return true;
    });
  }

  async readRunLog(runId: string): Promise<{ content: string; truncated: boolean }> {
    return this.enqueue(async () => {
      const raw = await readTextIfExists(this.logFilePath(runId));
      return raw === null ? { content: "", truncated: false } : { content: raw, truncated: raw.endsWith(LOG_TRUNCATED_SUFFIX) };
    });
  }

  private async pruneLogs(): Promise<void> {
    const logFiles = (await readdir(this.logsDir).catch(() => [] as string[])).filter((n) => n.endsWith(".log"));
    if (logFiles.length <= MAX_LOG_FILES) return;
    const withMtime = await Promise.all(
      logFiles.map(async (name) => {
        const full = join(this.logsDir, name);
        return { full, mtimeMs: (await stat(full).catch(() => null))?.mtimeMs ?? 0 };
      }),
    );
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of withMtime.slice(MAX_LOG_FILES)) await rm(stale.full, { force: true }).catch(() => {});
  }

  async getStatusSummary(nowMs = Date.now()): Promise<StatusSummary> {
    return this.enqueue(async () => {
      const { jobs, runsByJob } = await this.ensureLoadedUnlocked();
      return this.buildStatusSummaryUnlocked(jobs, runsByJob, nowMs);
    });
  }

  private buildStatusSummaryUnlocked(jobs: AutomationJob[], runsByJob: Map<string, AutomationRun[]>, nowMs = Date.now()): StatusSummary {
    const cutoffMs = nowMs - 24 * 3600_000;
    const recentFailures = this.collectRunsDesc(runsByJob, (r) => r.status === "failed" && Date.parse(r.startedAt) >= cutoffMs);
    return {
      updatedAt: new Date(nowMs).toISOString(),
      pausedJobs: jobs.filter((j) => !j.enabled).map((j) => j.name),
      failuresLast24h: recentFailures.slice(0, 50).map((r) => ({
        jobId: r.jobId,
        jobName: r.jobName,
        startedAt: r.startedAt,
        error: r.error || r.summary || "Unknown failure",
        ...(r.errorKind ? { errorKind: r.errorKind } : {}),
      })),
    };
  }

  private async writeStatusSummaryUnlocked(jobs: AutomationJob[], runsByJob: Map<string, AutomationRun[]>, nowMs = Date.now()): Promise<void> {
    await atomicWriteText(this.statusSummaryPath, JSON.stringify(this.buildStatusSummaryUnlocked(jobs, runsByJob, nowMs), null, 2), 0o644);
    this.lastStatusSummaryAtMs = nowMs;
  }
}
