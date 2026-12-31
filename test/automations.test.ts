import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import type {
  PluginHandlerContext,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { AUTOMATIONS_SYSTEM_PROMPT, AutomationAgentTools } from "../server/agent-tools";
import { DaemonConnectionManager } from "../server/connection";
import {
  DefaultNotificationDispatcher,
  PaseoNotifierChannel,
  buildPaseoNotificationPayload,
  type AutomationNotificationEvent,
  type AutomationNotifierChannel,
} from "../server/notifier";
import { AutomationRunner, resolveScriptCommand } from "../server/runner";
import { AutomationScheduler } from "../server/scheduler";
import { AutomationService, validateJobDraft } from "../server/service";
import {
  AutomationStorage,
  resolveScriptsDir,
  withStandardPath,
} from "../server/storage";
import {
  NATIVE_HEARTBEAT_TOOLS,
  NATIVE_SCHEDULE_TOOLS,
  buildEnableDefaultSchedulerPatch,
  buildRestoreNativeSchedulesPatch,
  inspectDefaultSchedulerStatus,
} from "../shared/default-scheduler";
import { classifyRunError, formatErrorMessage } from "../shared/error-kind";
import {
  describeEffectiveAgentModel,
  formatProviderSpec,
  normalizeAgentModelFields,
  resolveEffectiveAgentConfig,
  resolveEffectiveModeId,
  resolvePaseoPrimaryTarget,
  resolvePreferredUnattendedMode,
} from "../shared/provider-models";
import {
  automationsWatchSub,
  cancelRunRpc,
  deleteJobRpc,
  getRunLogRpc,
  getSnapshotRpc,
  listRunsRpc,
  markRunsReadRpc,
  resetJobSessionRpc,
  runJobNowRpc,
  saveJobRpc,
  toggleJobRpc,
  updateSettingsRpc,
} from "../shared/rpc";
import {
  filterTimeZoneMeta,
  formatCompactUtcOffset,
  formatDurationMs,
  formatIsoInTimeZone,
  formatRelativeTime,
  formatScheduleHuman,
  getCommonTimeZones,
  getMostRecentDueAt,
  getNextRunAt,
  getTimeZoneOffsetLabel,
  getZonedParts,
  isSameScheduleRule,
  isValidTimeZone,
  matchesCronAt,
  parseCronExpression,
  resolveTimeZoneMeta,
  resolveTimeZoneOptions,
  shiftDateKey,
  validateCronExpression,
  validateOnceTimestamp,
} from "../shared/schedule-time";
import {
  AUTOMATION_JOB_LABEL,
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_PLUGIN_SETTINGS,
  DEFAULT_PRE_RUN_TIMEOUT_MS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  AUTOMATION_RUN_LABEL,
  AUTOMATION_SESSION_MODE_LABEL,
  AgentExecutionSchema,
  AutomationJobDraftSchema,
  MAX_EXECUTION_TIMEOUT_MS,
  PreRunGateSchema,
  RunErrorKindSchema,
  ScriptExecutionSchema,
  StatusSummarySchema,
  hasPersistentSessionConfigChanged,
  matchesJobQuery,
  resolveAgentWorkspaceIsolation,
  resolveEffectiveArchiveOnFinish,
} from "../shared/schema";

async function waitForRunCompletion(
  storage: AutomationStorage,
  jobId: string,
  runId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await storage.getRun(jobId, runId);
    if (run && run.status !== "running") return run;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

function makeMockWorkspaces<TAgentCreate extends (...args: never[]) => unknown>(
  createAgent: TAgentCreate,
  hooks?: {
    onCreateWorkspace?: (opts: Record<string, unknown>) => void | Promise<void>;
    onArchiveWorkspace?: () => void | Promise<void>;
  },
) {
  return {
    create: async (opts: Record<string, unknown>) => {
      await hooks?.onCreateWorkspace?.(opts);
      return {
        id: "wks_mock",
        agents: { create: createAgent },
        archive: async () => {
          await hooks?.onArchiveWorkspace?.();
          return {
            requestId: "r",
            workspaceId: "wks_mock",
            archivedAt: new Date().toISOString(),
            error: null,
          };
        },
      };
    },
  };
}

test("cron parser, timezone matching, next run, catch-up window, and human formatting", () => {
  assert.equal(validateCronExpression("0 7 * * *").ok, true);
  assert.equal(validateCronExpression("25,55 * * * *").ok, true);
  assert.equal(validateCronExpression("0 6-20 * * *").ok, true);
  assert.equal(validateCronExpression("0 9 * * 5-7").ok, true);
  assert.equal(validateCronExpression("0 9 * * fri-sun").ok, true);
  assert.equal(validateCronExpression("0 9 * * mon-sun").ok, true);
  assert.equal(validateCronExpression("0 9 * * 5-2").ok, false);
  assert.equal(validateCronExpression("bad cron").ok, false);
  assert.equal(validateCronExpression("0 0 1 constructor *").ok, false);
  assert.equal(validateCronExpression("0 0 * * __proto__").ok, false);

  assert.deepEqual([...parseCronExpression("0 9 * * 5-7").daysOfWeek].sort(), [0, 5, 6]);
  assert.deepEqual([...parseCronExpression("0 9 * * fri-sun").daysOfWeek].sort(), [0, 5, 6]);
  assert.deepEqual([...parseCronExpression("0 9 * * 0-7").daysOfWeek].sort(), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...parseCronExpression("0 9 * * 0-7/2").daysOfWeek].sort(), [0, 2, 4, 6]);
  assert.deepEqual([...parseCronExpression("0 9 * * 7-7").daysOfWeek].sort(), [0]);
  assert.deepEqual([...parseCronExpression("0 9 * * sun-sun").daysOfWeek].sort(), [0]);
  assert.deepEqual([...parseCronExpression("0 9 * * sun-tue").daysOfWeek].sort(), [0, 1, 2]);

  // 2026-11-25 07:00 Asia/Shanghai == 2026-11-24T23:00:00.000Z
  const shanghai7am = new Date("2026-11-24T23:00:00.000Z");
  assert.equal(matchesCronAt("0 7 * * *", "Asia/Shanghai", shanghai7am), true);
  assert.equal(matchesCronAt("0 8 * * *", "Asia/Shanghai", shanghai7am), false);

  const next = getNextRunAt(
    { kind: "cron", expression: "0 7 * * *", timeZone: "Asia/Shanghai" },
    new Date("2026-11-24T22:55:00.000Z"),
  );
  assert.equal(next?.toISOString(), "2026-11-24T23:00:00.000Z");

  // Catch-up: 2 hours late within 12h window folds to latest due slot
  const due = getMostRecentDueAt(
    { kind: "cron", expression: "0 7 * * *", timeZone: "Asia/Shanghai" },
    new Date("2026-11-25T01:00:00.000Z"), // 09:00 Asia/Shanghai
    new Date("2026-11-24T20:00:00.000Z"), // 04:00 Asia/Shanghai
    720,
  );
  assert.equal(due?.toISOString(), "2026-11-24T23:00:00.000Z");

  // Outside catch-up window (30 min window when 2h late) -> null
  const expiredDue = getMostRecentDueAt(
    { kind: "cron", expression: "0 7 * * *", timeZone: "Asia/Shanghai" },
    new Date("2026-11-25T01:00:00.000Z"),
    new Date("2026-11-24T20:00:00.000Z"),
    30,
  );
  assert.equal(expiredDue, null);

  // Leap day & impossible calendar date resolution in getNextRunAt
  const leapNext = getNextRunAt(
    { kind: "cron", expression: "0 9 29 2 *", timeZone: "Asia/Shanghai" },
    new Date("2026-11-25T00:00:00.000Z"),
  );
  assert.equal(leapNext?.toISOString(), "2028-02-29T01:00:00.000Z");

  assert.equal(
    getNextRunAt(
      { kind: "cron", expression: "0 9 31 2 *", timeZone: "Asia/Shanghai" },
      new Date("2026-11-25T00:00:00.000Z"),
    ),
    null,
  );

  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 7 * * *", timeZone: "Asia/Shanghai" }),
    "每天 07:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 14 * * 6", timeZone: "Asia/Shanghai" }),
    "每周六 14:00 · Asia/Shanghai",
  );
  assert.equal(formatScheduleHuman({ kind: "interval", minutes: 30 }), "每 30 分钟");

  // Interval next-run anchors on createdAt before first execution
  const nextInterval = getNextRunAt(
    { kind: "interval", minutes: 60 },
    new Date("2026-11-25T10:20:00.000Z"),
    null,
    "2026-11-25T10:05:23.500Z",
  );
  assert.equal(nextInterval?.toISOString(), "2026-11-25T11:05:00.000Z");

  assert.equal(shiftDateKey("2026-11-30", 1), "2026-12-01");
  assert.equal(shiftDateKey("2026-12-01", -1), "2026-11-30");
});

test("script runner covers exit 0 (success), exit 2 (skip), empty output (skip), exit 1 (failed + unread badge + status-summary)", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const events: string[] = [];
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, (r) =>
      events.push(r),
    );
    const scheduler = new AutomationScheduler(storage, runner);

    // 1. exit 0 with payload
    const okJob = await storage.saveJob({
      name: "Script OK",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `printf "Hello Automations\\nLine 2\\n"`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const okLaunch = await scheduler.runJobNow(okJob);
    const okFinal = await waitForRunCompletion(storage, okJob.id, okLaunch.id);
    assert.equal(okFinal.status, "success");
    assert.equal(okFinal.exitCode, 0);
    assert.equal(okFinal.resultText, "Hello Automations\nLine 2");
    assert.equal(okFinal.summary, "Hello Automations");
    const okLog = await storage.readRunLog(okFinal.id);
    assert.match(okLog.content, /Hello Automations/);

    // 2. exit 2 -> silent skip
    const skipJob = await storage.saveJob({
      name: "Script Skip 2",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `exit 2`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const skipLaunch = await scheduler.runJobNow(skipJob);
    const skipFinal = await waitForRunCompletion(storage, skipJob.id, skipLaunch.id);
    assert.equal(skipFinal.status, "skipped");
    assert.equal(skipFinal.skipReason, "exit_code_2");
    assert.equal(skipFinal.exitCode, 2);

    // 3. exit 0 with whitespace-only output -> silent skip (when notifications are enabled)
    const emptyJob = await storage.saveJob({
      name: "Script Empty",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `printf "   \\n"`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "on_result",
    });
    const emptyLaunch = await scheduler.runJobNow(emptyJob);
    const emptyFinal = await waitForRunCompletion(storage, emptyJob.id, emptyLaunch.id);
    assert.equal(emptyFinal.status, "skipped");
    assert.equal(emptyFinal.skipReason, "empty_output");

    // 4. exit 1 -> failed, unread failure count = 1, status-summary.json updated
    const failJob = await storage.saveJob({
      name: "Script Fail",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `echo "boom error details" >&2; exit 1`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const failLaunch = await scheduler.runJobNow(failJob);
    const failFinal = await waitForRunCompletion(storage, failJob.id, failLaunch.id);
    assert.equal(failFinal.status, "failed");
    assert.equal(failFinal.exitCode, 1);
    assert.equal(failFinal.readAt, null);
    assert.match(failFinal.error ?? "", /boom error details/);

    const countsBefore = await storage.getUnreadFailureAndRunningCounts();
    assert.equal(countsBefore.unreadFailureCount, 1);

    const summaryJson = JSON.parse(
      await readFile(join(tempDir, "status-summary.json"), "utf8"),
    ) as { pausedJobs: string[]; failuresLast24h: Array<{ jobName: string }> };
    assert.equal(summaryJson.failuresLast24h.length, 1);
    assert.equal(summaryJson.failuresLast24h[0]?.jobName, "Script Fail");

    const markRes = await storage.markFailedRunsRead({ runId: failFinal.id });
    assert.equal(markRes.markedCount, 1);
    assert.equal(markRes.unreadFailureCount, 0);

    assert.ok(events.includes("run_success"));
    assert.ok(events.includes("run_skipped"));
    assert.ok(events.includes("run_failed"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("agent preRun exit 2 skips with zero tokens and once job auto-disables after trigger", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-agent-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager(); // intentionally unconnected: must NOT be touched when preRun skips!
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    const gatedOnceJob = await storage.saveJob({
      name: "Gated Once Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "once", at: new Date(Date.now() + 60_000).toISOString() },
      agent: {
        provider: "pi",
        prompt: "Do something if preRun passed",
        preRun: {
          command: `exit 2`,
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: true,
        timeoutMs: 60_000,
      },
      notifyPolicy: "history_only",
    });

    const launch = await scheduler.runJobNow(gatedOnceJob);
    const final = await waitForRunCompletion(storage, gatedOnceJob.id, launch.id);
    assert.equal(final.status, "skipped");
    assert.equal(final.skipReason, "pre_run_exit_2");

    // Once job must now be auto-disabled
    const updatedJob = await storage.getJob(gatedOnceJob.id);
    assert.equal(updatedJob?.enabled, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler tick deduplicates due slots, classifies catch_up, and runner cancels active process", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-sched-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    const job = await storage.saveJob({
      name: "Scheduled Echo",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 8 * * *", timeZone: "Asia/Shanghai" },
      script: {
        command: `echo "scheduled payload"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    // Simulate job created earlier at 2026-11-24T23:00:00Z (07:00 CST)
    await storage.updateJobFields(job.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-24T23:00:00.000Z",
      lastScheduledAt: null,
    }));

    // Tick at 08:15 CST (15m late -> catch_up)
    await scheduler.tick(new Date("2026-11-25T00:15:10.000Z"));
    const firstRuns = await storage.queryRuns({ jobId: job.id, filter: "all", limit: 10 });
    assert.equal(firstRuns.runs.length, 1);
    assert.equal(firstRuns.runs[0]?.trigger, "catch_up");
    await waitForRunCompletion(storage, job.id, firstRuns.runs[0]!.id);

    // Second tick in the same window must NOT re-trigger the 08:00 slot
    await scheduler.tick(new Date("2026-11-25T00:16:10.000Z"));
    const afterSecondTick = await storage.queryRuns({ jobId: job.id, filter: "all", limit: 10 });
    assert.equal(afterSecondTick.runs.length, 1);

    // Test cancelling a long-running script
    const slowJob = await storage.saveJob({
      name: "Slow Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `sleep 30`,
        timeoutMs: 60_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const slowRun = await scheduler.runJobNow(slowJob);
    assert.equal(slowRun.status, "running");
    const cancelled = await runner.cancelRun(slowJob.id, slowRun.id);
    assert.equal(cancelled.status, "cancelled");
    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fallback connection lease survives mid-run pluginApi attach, inherits default agent, and caps preRun prompt injection", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-lease-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    await storage.saveSettings({
      ...(await storage.getSettings()),
      defaultAgent: {
        provider: "claude",
        model: "claude-sonnet-4-5",
        thinking: "high",
      },
    });

    // Verify schema no longer hardcodes provider: "pi"
    const parsedMinimal = AgentExecutionSchema.parse({ prompt: "hello" });
    assert.equal(parsedMinimal.provider, undefined);

    let fallbackClosed = false;
    const createCalls: Array<{
      client: "fallback" | "plugin";
      provider: string;
      thinkingOptionId?: string;
      prompt: string;
    }> = [];

    const makeMockApi = (
      tag: "fallback" | "plugin",
      onCreate?: () => void,
    ): PaseoApi =>
      ({
        config: {
          get: async () => ({
            requestId: "req_cfg",
            config: {
              metadataGeneration: { providers: [{ provider: "pi" }] },
            },
          }),
        },
        providers: {
          snapshot: async () => ({
            entries: [
              {
                provider: "pi",
                label: "Pi",
                status: "ready",
                enabled: true,
                models: [
                  { id: "magpie/group/chat", label: "chat" },
                  {
                    id: "magpie/group/code",
                    label: "code",
                    isDefault: true,
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
              {
                provider: "claude",
                label: "Claude",
                status: "ready",
                enabled: true,
                models: [
                  {
                    id: "claude-sonnet-4-5",
                    label: "Claude Sonnet 4.5",
                    isDefault: true,
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            ],
          }),
          listModels: async () => ({ models: [] }),
        },
        workspaces: makeMockWorkspaces(
          async (opts: {
            config: { provider: string; thinkingOptionId?: string };
            prompt: string;
          }) => {
            if (tag === "fallback" && fallbackClosed) {
              throw new Error("Daemon client closed");
            }
            // Enforce @getpaseo/client's real parseProviderModel("provider/model") invariant
            const sep = opts.config.provider.indexOf("/");
            if (sep <= 0 || sep === opts.config.provider.length - 1) {
              throw new Error('Expected config.provider in "provider/model" format');
            }
            createCalls.push({
              client: tag,
              provider: opts.config.provider,
              thinkingOptionId: opts.config.thinkingOptionId,
              prompt: opts.prompt,
            });
            // Simulate agent.open.before hook attaching pluginApi during create!
            onCreate?.();
            return {
              id: `agent_${tag}_${createCalls.length}`,
              reload: async () => null,
              waitForFinish: async () => {
                await new Promise((r) => setTimeout(r, 40));
                if (tag === "fallback" && fallbackClosed) {
                  throw new Error("Transport not connected (status: disposed)");
                }
                return {
                  status: "idle",
                  final: null,
                  error: null,
                  lastMessage: `Done via ${tag}`,
                };
              },
              timeline: {
                refetch: async () => ({ entries: [] }),
              },
            };
          },
          {
            onCreateWorkspace: () => {
              if (tag === "fallback" && fallbackClosed) {
                throw new Error("Daemon client closed");
              }
            },
          },
        ),
      }) as unknown as PaseoApi;

    const pluginApi = makeMockApi("plugin");
    const connection = new DaemonConnectionManager({
      fallbackConnector: async () => ({
        api: makeMockApi("fallback", () => {
          // Attaching pluginApi mid-create must NOT close fallback while lease is held
          connection.attach(pluginApi);
          assert.equal(fallbackClosed, false, "Fallback client must stay open while run lease is active");
        }),
        close: async () => {
          fallbackClosed = true;
        },
      }),
    });
    await connection.connectNow();

    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    // 1. Job without provider/model/thinking inherits global defaultAgent & caps huge preRun stdout in prompt
    const inheritedJob = await storage.saveJob({
      name: "Inherited Agent With Large PreRun",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Summarize output",
        preRun: {
          command: `node -e 'process.stdout.write("A".repeat(40000))'`,
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: false,
        timeoutMs: 30_000,
      },
      notifyPolicy: "history_only",
    });

    const firstRun = await scheduler.runJobNow(inheritedJob);
    const firstFinal = await waitForRunCompletion(storage, inheritedJob.id, firstRun.id);
    assert.equal(firstFinal.status, "success");
    assert.equal(firstFinal.resultText, "Done via fallback");
    assert.equal(fallbackClosed, true, "Fallback client should close once in-flight lease is released");
    assert.equal(createCalls[0]?.client, "fallback");
    assert.equal(createCalls[0]?.provider, "claude/claude-sonnet-4-5");
    assert.equal(createCalls[0]?.thinkingOptionId, "high");
    assert.ok(
      (createCalls[0]?.prompt.length ?? 0) < 20_000,
      "preRun stdout injected into prompt must be capped around 16 KiB",
    );
    assert.match(createCalls[0]?.prompt ?? "", /pre-run output truncated at 16 KiB/);

    // Full preRun stdout must still be preserved in the run log
    const runLog = await storage.readRunLog(firstRun.id);
    assert.ok(runLog.content.includes("A".repeat(40000)));

    // 2. Second job overrides provider to "pi" without model: uses attached pluginApi,
    // does NOT inherit claude's model or thinking, and resolves Pi's Paseo default model ("pi/magpie/group/code")
    const overrideJob = await storage.saveJob({
      name: "Provider Override Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        prompt: "Hello pi",
        silentWhenIdle: false,
        timeoutMs: 30_000,
      },
      notifyPolicy: "history_only",
    });
    const secondRun = await scheduler.runJobNow(overrideJob);
    const secondFinal = await waitForRunCompletion(storage, overrideJob.id, secondRun.id);
    assert.equal(secondFinal.status, "success");
    assert.equal(secondFinal.resultText, "Done via plugin");
    assert.equal(createCalls[1]?.client, "plugin");
    assert.equal(createCalls[1]?.provider, "pi/magpie/group/code");
    assert.equal(createCalls[1]?.thinkingOptionId, undefined);

    // 3. Default settings (provider: "", model: undefined) automatically resolve Paseo primary model
    await storage.saveSettings({
      ...(await storage.getSettings()),
      defaultAgent: { provider: "" },
    });
    const autoPrimaryJob = await storage.saveJob({
      name: "Paseo Primary Model Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Use Paseo primary model",
        silentWhenIdle: false,
        timeoutMs: 30_000,
      },
      notifyPolicy: "history_only",
    });
    const thirdRun = await scheduler.runJobNow(autoPrimaryJob);
    const thirdFinal = await waitForRunCompletion(storage, autoPrimaryJob.id, thirdRun.id);
    assert.equal(thirdFinal.status, "success");
    assert.equal(createCalls[2]?.provider, "pi/magpie/group/code");
    assert.equal(createCalls[2]?.thinkingOptionId, undefined);

    await connection.stop();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("busy job advances lastScheduledAt once, deleted job's runs survive then expire by age, and status-summary slides 24h window", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-reliability-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const dispatchedEvents: AutomationNotificationEvent[] = [];
    const notifier = new DefaultNotificationDispatcher();
    const probeChannel: AutomationNotifierChannel = {
      id: "probe",
      label: "Probe",
      description: "Test probe",
      isEnabled: () => true,
      shouldSend: () => true,
      send: async (event) => {
        dispatchedEvents.push(event);
      },
    };
    notifier.register(probeChannel);

    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    // 1. Busy job: duplicate ticks during active run produce only 1 skipped/busy and do NOT catch_up after finish
    const busyJob = await storage.saveJob({
      name: "Busy Idempotent Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 8 * * *", timeZone: "Asia/Shanghai" },
      script: {
        command: `sleep 2; echo done`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(busyJob.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-24T23:00:00.000Z",
      lastScheduledAt: null,
    }));

    const manualRun = await scheduler.runJobNow(busyJob);
    await scheduler.tick(new Date("2026-11-25T00:00:10.000Z"));
    await scheduler.tick(new Date("2026-11-25T00:01:10.000Z"));

    const duringBusy = await storage.queryRuns({ jobId: busyJob.id, filter: "all", limit: 20 });
    const busySkips = duringBusy.runs.filter((r) => r.skipReason === "busy");
    assert.equal(busySkips.length, 1, "Must record at most one skipped/busy per scheduled slot");

    const updatedBusyJob = await storage.getJob(busyJob.id);
    assert.equal(updatedBusyJob?.lastScheduledAt, "2026-11-25T00:00:00.000Z");

    await runner.cancelRun(busyJob.id, manualRun.id);
    await waitForRunCompletion(storage, busyJob.id, manualRun.id);

    // Next tick after active run ends must NOT retroactively execute the skipped 08:00 slot
    await scheduler.tick(new Date("2026-11-25T00:02:10.000Z"));
    const afterFree = await storage.queryRuns({ jobId: busyJob.id, filter: "all", limit: 20 });
    assert.equal(afterFree.runs.length, 2, "Only manual run + 1 busy skip should exist");

    // 2. Deleting an active job does NOT abort the in-flight run: it finishes naturally,
    //    and its final record, log file, unread failure state and notification all land in
    //    the audit history, which survives the deletion itself.
    dispatchedEvents.length = 0;
    const activeJob = await storage.saveJob({
      name: "Active Delete Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `sleep 0.4; echo orphan >&2; exit 1`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "on_error",
    });
    const activeRun = await scheduler.runJobNow(activeJob);
    assert.equal(await storage.deleteJob(activeJob.id), true);
    await waitForRunCompletion(storage, activeJob.id, activeRun.id);
    await runner.cancelAll();

    const runsAfterDelete = await storage.queryRuns({ filter: "all", limit: 50 });
    const survivingRuns = runsAfterDelete.runs.filter((r) => r.jobId === activeJob.id);
    assert.equal(survivingRuns.length, 1, "Deleted job's run must survive in history");
    assert.equal(
      survivingRuns[0]?.status,
      "failed",
      "In-flight run must finish naturally with its true outcome, not 'cancelled'",
    );
    assert.equal(runsAfterDelete.unreadFailureCount, 1);
    const logFiles = await readdir(join(tempDir, "logs"));
    assert.equal(
      logFiles.includes(`${activeRun.id}.log`),
      true,
      "Deleted job's run log must be preserved for audit",
    );
    const logContent = await storage.readRunLog(activeRun.id);
    assert.match(logContent.content, /orphan/);
    assert.equal(
      dispatchedEvents.filter((e) => e.jobId === activeJob.id).length,
      1,
      "A run finishing after its job's deletion still dispatches its notification",
    );
    // The deleted job itself is gone, but re-querying its runs by jobId still works.
    assert.equal(await storage.getJob(activeJob.id), null);
    const perJobQuery = await storage.queryRuns({ jobId: activeJob.id, filter: "all", limit: 10 });
    assert.equal(perJobQuery.runs.length, 1);
    // A deleted job can no longer be launched: the gate is at launch, not in storage.
    await assert.rejects(() => scheduler.runJobNow(activeJob), /任务不存在或已被删除/);

    // Deleted jobs' runs expire by age (default 30 days) together with their logs;
    // live jobs' runs are never touched by this rule.
    const day = 86_400_000;
    const runsFileOf = (jobId: string) => join(tempDir, "runs", `${jobId}.jsonl`);
    assert.equal(await storage.pruneDeletedJobRuns(new Date(Date.now() + 29 * day), 0), 0);
    assert.equal((await readdir(join(tempDir, "runs"))).includes(`${activeJob.id}.jsonl`), true);
    assert.equal(await storage.pruneDeletedJobRuns(new Date(Date.now() + 31 * day), 0), 1);
    const afterPrune = await storage.queryRuns({ filter: "all", limit: 50 });
    assert.equal(afterPrune.runs.filter((r) => r.jobId === activeJob.id).length, 0);
    assert.equal(afterPrune.unreadFailureCount, 0);
    assert.equal(afterPrune.runs.filter((r) => r.jobId === busyJob.id).length, 2);
    await assert.rejects(() => stat(runsFileOf(activeJob.id)), /ENOENT/);
    assert.equal(
      (await readdir(join(tempDir, "logs"))).includes(`${activeRun.id}.log`),
      false,
      "Expired runs take their log files with them",
    );

    // 3. status-summary.json drops failures older than 24h on subsequent scheduler ticks
    const failJob = await storage.saveJob({
      name: "Sliding Failure Window Job",
      enabled: false,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `echo fail >&2; exit 1`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const failRun = await scheduler.runJobNow(failJob);
    await waitForRunCompletion(storage, failJob.id, failRun.id);

    const summaryNow = JSON.parse(
      await readFile(join(tempDir, "status-summary.json"), "utf8"),
    ) as { failuresLast24h: Array<{ jobId: string }> };
    assert.equal(summaryNow.failuresLast24h.filter((f) => f.jobId === failJob.id).length, 1);

    // Advance scheduler clock by 25 hours -> stale summary refreshes and drops expired failure
    const futureNow = new Date(Date.now() + 25 * 3600_000);
    await scheduler.tick(futureNow);
    const summaryLater = JSON.parse(
      await readFile(join(tempDir, "status-summary.json"), "utf8"),
    ) as { updatedAt: string; failuresLast24h: Array<{ jobId: string }> };
    assert.equal(summaryLater.updatedAt, futureNow.toISOString());
    assert.equal(summaryLater.failuresLast24h.filter((f) => f.jobId === failJob.id).length, 0);
    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("deleted-job history retention counts from run start, spares invalid job entries, and tick notifies on prune", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-retention-test-"));
  try {
    const day = 86_400_000;
    const saveScriptJob = (target: AutomationStorage, name: string) =>
      target.saveJob({
        name,
        enabled: false,
        mode: "script",
        schedule: { kind: "interval", minutes: 60 },
        script: {
          command: "echo ok",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          skipOnEmptyOutput: true,
        },
        notifyPolicy: "history_only",
      });
    const runStartedDaysAgo = (id: string, job: { id: string; name: string }, days: number) => {
      const ts = new Date(Date.now() - days * day).toISOString();
      return {
        id,
        jobId: job.id,
        jobName: job.name,
        mode: "script" as const,
        trigger: "manual" as const,
        scheduledFor: ts,
        startedAt: ts,
        endedAt: ts,
        durationMs: 5,
        status: "success" as const,
        exitCode: 0,
        agentId: null,
        summary: "ok",
        resultText: null,
        error: null,
        notified: true,
        readAt: ts,
      };
    };
    const runIdsOf = async (target: AutomationStorage, jobId: string) =>
      (await target.queryRuns({ jobId, filter: "all", limit: 50 })).runs.map((r) => r.id);

    const seed = new AutomationStorage(tempDir);
    await seed.init();
    const goneJob = await saveScriptJob(seed, "Deleted Later");
    const brokenJob = await saveScriptJob(seed, "Fails Validation");
    await seed.upsertRun(runStartedDaysAgo("run_gone_old", goneJob, 40));
    await seed.upsertRun(runStartedDaysAgo("run_gone_recent", goneJob, 10));
    await seed.upsertRun(runStartedDaysAgo("run_broken_old", brokenJob, 40));
    await seed.writeRunLog("run_gone_old", "old log");
    await seed.flush();

    // An entry that no longer validates is preserved in jobs.json, so it is not a deleted job.
    const jobsPath = join(tempDir, "jobs.json");
    const jobsFile = JSON.parse(await readFile(jobsPath, "utf8")) as {
      jobs: Array<{ id: string; mode: string }>;
    };
    jobsFile.jobs.find((j) => j.id === brokenJob.id)!.mode = "mode_from_a_newer_version";
    await writeFile(jobsPath, JSON.stringify(jobsFile));

    const storage = new AutomationStorage(tempDir);
    await storage.init();
    assert.equal(await storage.getJob(brokenJob.id), null);
    assert.equal(await storage.deleteJob(goneJob.id), true);

    // Retention counts from each run's start, so an old run goes right after deletion.
    assert.equal(await storage.pruneDeletedJobRuns(new Date(), 0), 1);
    assert.deepEqual(await runIdsOf(storage, goneJob.id), ["run_gone_recent"]);
    assert.equal((await readdir(join(tempDir, "logs"))).includes("run_gone_old.log"), false);
    assert.deepEqual(await runIdsOf(storage, brokenJob.id), ["run_broken_old"]);

    const reasons: string[] = [];
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner, (reason) => reasons.push(reason));
    const later = Date.now() + 25 * day;
    await scheduler.tick(new Date(later));
    assert.deepEqual(reasons, ["runs_pruned"]);
    assert.deepEqual(await runIdsOf(storage, goneJob.id), []);
    assert.deepEqual(await runIdsOf(storage, brokenJob.id), ["run_broken_old"]);
    await scheduler.tick(new Date(later + 2 * 3_600_000));
    assert.deepEqual(reasons, ["runs_pruned"], "A tick that prunes nothing must not notify");

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Paseo model formatting, primary resolution, listModels fallback, and missing-model failure", async () => {
  assert.equal(formatProviderSpec("pi", "magpie/group/code"), "pi/magpie/group/code");
  assert.equal(formatProviderSpec("pi", "pi/magpie/group/code"), "pi/magpie/group/code");
  assert.equal(formatProviderSpec("antigravity", "gemini-4-neon"), "antigravity/gemini-4-neon");

  const primary = resolvePaseoPrimaryTarget(
    [
      {
        provider: "antigravity",
        label: "Antigravity",
        status: "ready",
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
      },
      {
        provider: "pi",
        label: "Pi",
        status: "ready",
        enabled: true,
        models: [
          { id: "magpie/group/chat", label: "chat" },
          { id: "magpie/group/code", label: "code", isDefault: true },
        ],
      },
    ],
    ["pi"],
  );
  assert.equal(primary?.provider, "pi");
  assert.equal(primary?.modelId, "magpie/group/code");

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-model-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const calls: string[] = [];
    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "antigravity", status: "ready", enabled: true, models: [] }],
        }),
        listModels: async (provider: string) =>
          provider === "antigravity"
            ? { models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }] }
            : { models: [] },
      },
      workspaces: makeMockWorkspaces(async (opts: { config: { provider: string } }) => {
        calls.push(opts.config.provider);
        return {
          id: "agent_fallback_list",
          reload: async () => null,
          waitForFinish: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "ok",
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);

    // Falls back to providers.listModels when snapshot entry has empty models
    const job1 = await storage.saveJob({
      name: "ListModels Fallback",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { provider: "antigravity", prompt: "hi", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run1 = await scheduler.runJobNow(job1);
    const final1 = await waitForRunCompletion(storage, job1.id, run1.id);
    assert.equal(final1.status, "success");
    assert.deepEqual(calls, ["antigravity/gemini-4-neon"]);

    // Fails clearly when provider has no models at all
    const job2 = await storage.saveJob({
      name: "No Models Provider",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { provider: "empty_provider", prompt: "hi", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run2 = await scheduler.runJobNow(job2);
    const final2 = await waitForRunCompletion(storage, job2.id, run2.id);
    assert.equal(final2.status, "failed");
    assert.match(final2.error ?? "", /当前没有可用模型/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("storage protects corrupt jobs.json/settings.json and preserves schema-invalid job entries", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-corrupt-test-"));
  try {
    // 1. Corrupt JSON in jobs.json & settings.json gets backed up before next save
    await writeFile(join(tempDir, "jobs.json"), "{ invalid json", "utf8");
    await writeFile(join(tempDir, "settings.json"), "{ broken", "utf8");
    const storage1 = new AutomationStorage(tempDir);
    await storage1.init();
    assert.deepEqual(await storage1.listJobs(), []);
    const files1 = await readdir(tempDir);
    assert.ok(files1.some((f) => f.startsWith("jobs.json.corrupt-")));
    assert.ok(files1.some((f) => f.startsWith("settings.json.corrupt-")));

    // Saving a new job must not delete the corrupt backup
    await storage1.saveJob({
      name: "Fresh Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 30 },
      script: {
        command: "echo ok",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const filesAfterSave = await readdir(tempDir);
    assert.ok(filesAfterSave.some((f) => f.startsWith("jobs.json.corrupt-")));

    // 2. Partially invalid jobs.json preserves invalid entries across subsequent saves
    const partialDir = await mkdtemp(join(tmpdir(), "paseo-auto-partial-test-"));
    try {
      const validJob = {
        id: "job_valid_1",
        name: "Valid Job",
        enabled: true,
        mode: "script",
        schedule: { kind: "interval", minutes: 60 },
        script: {
          command: "echo ok",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          skipOnEmptyOutput: true,
        },
        notifyPolicy: "history_only",
        createdAt: "2026-11-25T00:00:00.000Z",
        updatedAt: "2026-11-25T00:00:00.000Z",
      };
      const futureSchemaEntry = {
        id: "job_future_v2",
        name: "Future Schema Job",
        mode: "future_v2",
        customField: 42,
      };
      await writeFile(
        join(partialDir, "jobs.json"),
        JSON.stringify({ version: 1, jobs: [validJob, futureSchemaEntry] }, null, 2),
        "utf8",
      );

      const storage2 = new AutomationStorage(partialDir);
      await storage2.init();
      const loaded = await storage2.listJobs();
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.id, "job_valid_1");

      await storage2.saveJob({
        name: "Another Valid Job",
        enabled: true,
        mode: "script",
        schedule: { kind: "interval", minutes: 15 },
        script: {
          command: "echo ok2",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          skipOnEmptyOutput: true,
        },
        notifyPolicy: "history_only",
      });

      const persistedRaw = JSON.parse(
        await readFile(join(partialDir, "jobs.json"), "utf8"),
      ) as { jobs: Array<{ id?: string; customField?: number }> };
      assert.equal(persistedRaw.jobs.length, 3);
      assert.ok(
        persistedRaw.jobs.some((j) => j.id === "job_future_v2" && j.customField === 42),
        "Invalid/unknown job entry must be preserved on disk instead of dropped",
      );
      const partialFiles = await readdir(partialDir);
      assert.ok(partialFiles.some((f) => f.startsWith("jobs.json.invalid-")));

      // 3. Stranded `running` runs from a prior daemon exit are marked failed on init
      await mkdir(join(partialDir, "runs"), { recursive: true });
      await writeFile(
        join(partialDir, "runs", "job_valid_1.jsonl"),
        JSON.stringify({
          id: "run_stranded_1",
          jobId: "job_valid_1",
          jobName: "Valid Job",
          mode: "script",
          trigger: "schedule",
          scheduledFor: "2026-11-25T00:00:00.000Z",
          status: "running",
          startedAt: "2026-11-25T00:00:00.000Z",
          endedAt: null,
          durationMs: null,
          summary: "运行中…",
          notified: false,
          readAt: null,
        }) + "\n",
        "utf8",
      );
      const storage3 = new AutomationStorage(partialDir);
      await storage3.init();
      const recovered = await storage3.getRun("job_valid_1", "run_stranded_1");
      assert.equal(recovered?.status, "failed");
      assert.equal(recovered?.summary, "运行中断（daemon 重启）");
      assert.equal(recovered?.readAt, null);
      assert.ok(recovered?.endedAt);
    } finally {
      await rm(partialDir, { recursive: true, force: true });
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("isValidTimeZone caches timezone checks and validateOnceTimestamp enforces strict ISO + future rule", () => {
  const OrigDTF = Intl.DateTimeFormat;
  let constructions = 0;
  // Use a unique timezone alias not yet in cache to measure exact constructions
  const tz = "Asia/Tokyo";
  assert.equal(isValidTimeZone("Not/A_Zone"), false);
  (Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat =
    function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      constructions += 1;
      return new OrigDTF(...args);
    } as unknown as typeof Intl.DateTimeFormat;

  try {
    getMostRecentDueAt(
      { kind: "cron", expression: "0 7 * * *", timeZone: tz },
      new Date("2026-11-25T10:00:30Z"),
      new Date("2026-11-24T23:00:00Z"),
      720,
    );
  } finally {
    (Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = OrigDTF;
  }
  assert.ok(
    constructions <= 2,
    `Expected <= 2 Intl.DateTimeFormat constructions with caching, got ${constructions}`,
  );

  const nowMs = Date.parse("2026-11-26T00:00:00Z");
  assert.equal(validateOnceTimestamp("2026-12-15T09:00:00+08:00", { nowMs }).ok, true);
  assert.equal(validateOnceTimestamp("2026-12-15T01:00:00Z", { nowMs }).ok, true);
  assert.equal(validateOnceTimestamp("2026-12-15", { nowMs }).ok, false);
  assert.equal(validateOnceTimestamp("Dec 15, 2026", { nowMs }).ok, false);
  assert.equal(validateOnceTimestamp("2026-02-30T09:00:00+08:00", { nowMs }).ok, false);
  assert.equal(validateOnceTimestamp("2026-11-25T09:00:00+08:00", { nowMs }).ok, false);
  assert.equal(
    validateOnceTimestamp("2026-11-25T09:00:00+08:00", { nowMs, allowPast: true }).ok,
    true,
  );
});

test("resolveScriptCommand resolves relative paths with arguments and executes scripts in scriptsDir", async () => {
  assert.equal(
    resolveScriptCommand("foo.sh --flag 'a b'", "/tmp/my scripts"),
    "'/tmp/my scripts/foo.sh' --flag 'a b'",
  );
  assert.equal(
    resolveScriptCommand("run.sh --ok", "/tmp/scripts(v2)"),
    "'/tmp/scripts(v2)/run.sh' --ok",
  );
  assert.equal(
    resolveScriptCommand("run.sh", "/tmp/a&b;c"),
    "'/tmp/a&b;c/run.sh'",
  );
  assert.equal(
    resolveScriptCommand("./sub/run.py --dry-run", "/tmp/scripts"),
    "/tmp/scripts/sub/run.py --dry-run",
  );
  assert.equal(
    resolveScriptCommand("foo.sh", "/tmp/my scripts", false),
    "/tmp/my scripts/foo.sh",
  );
  assert.equal(resolveScriptCommand("node backup.mjs --fast", "/tmp/scripts"), "node backup.mjs --fast");
  assert.equal(resolveScriptCommand("FOO=1 ./bar.sh", "/tmp/scripts"), "FOO=1 ./bar.sh");

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-script-args-"));
  try {
    const scriptsDir = join(tempDir, "my scripts");
    await mkdir(scriptsDir, { recursive: true });
    const scriptPath = join(scriptsDir, "greet.sh");
    await writeFile(scriptPath, "#!/bin/sh\necho \"args:$*\"\n", { mode: 0o755 });

    const storage = new AutomationStorage(tempDir);
    await storage.init();
    await storage.saveSettings({
      ...(await storage.getSettings()),
      scriptsDir,
    });
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const job = await storage.saveJob({
      name: "Relative Script With Args",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "greet.sh --hello world",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const run = await scheduler.runJobNow(job);
    const final = await waitForRunCompletion(storage, job.id, run.id);
    assert.equal(final.status, "success");
    assert.equal(final.resultText, "args:--hello world");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("describeEffectiveAgentModel handles primary fallback isolation, cross-provider thinking, and unsupported thinking", () => {
  const entries = [
    {
      provider: "pi",
      label: "Pi",
      status: "ready",
      enabled: true,
      models: [
        {
          id: "magpie/group/code",
          label: "Code",
          isDefault: true,
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "magpie/group/fast",
          label: "Fast",
          thinkingOptions: [],
        },
      ],
    },
    {
      provider: "claude",
      label: "Claude",
      status: "ready",
      enabled: true,
      models: [
        {
          id: "claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
    },
    {
      provider: "codex",
      label: "Codex",
      status: "ready",
      enabled: true,
      models: [],
    },
  ];

  // 1. Auto-following Paseo primary with supported inherited thinking
  assert.equal(
    describeEffectiveAgentModel(undefined, { provider: "", thinking: "medium" }, entries, ["pi"]),
    "Pi / Code（Paseo 主模型） · medium（默认）",
  );

  // 2. Unsupported inherited thinking is omitted when model metadata is known
  assert.equal(
    describeEffectiveAgentModel(undefined, { provider: "", thinking: "xhigh" }, entries, ["pi"]),
    "Pi / Code（Paseo 主模型）",
  );

  // 3. Explicit overridden provider with empty models must NOT leak primary model label ("Code")
  assert.equal(
    describeEffectiveAgentModel(
      { provider: "codex" },
      { provider: "", thinking: "medium" },
      entries,
      ["pi"],
    ),
    "Codex（默认）",
  );

  // 4. Cross-provider thinking is NOT inherited
  assert.equal(
    describeEffectiveAgentModel(
      { provider: "pi" },
      { provider: "claude", model: "claude-sonnet-4-5", thinking: "high" },
      entries,
      ["pi"],
    ),
    "Pi / Code（默认）",
  );

  // 5. Same-provider global default inherits model & supported thinking
  assert.equal(
    describeEffectiveAgentModel(
      undefined,
      { provider: "claude", model: "claude-sonnet-4-5", thinking: "high" },
      entries,
      ["pi"],
    ),
    "Claude / Claude Sonnet 4.5（全局默认） · high（默认）",
  );

  // 6. Inherited thinking omitted on model with empty thinkingOptions
  assert.equal(
    describeEffectiveAgentModel(
      { model: "magpie/group/fast" },
      { provider: "pi", thinking: "low" },
      entries,
      ["pi"],
    ),
    "Pi / Fast",
  );

  // 7. Explicitly saved unsupported thinking is also omitted when model metadata is known
  assert.equal(
    describeEffectiveAgentModel(
      { provider: "pi", model: "magpie/group/code", thinking: "xhigh" },
      { provider: "" },
      entries,
      ["pi"],
    ),
    "Pi / Code",
  );
  assert.equal(
    describeEffectiveAgentModel(
      { provider: "pi", model: "magpie/group/fast", thinking: "high" },
      { provider: "" },
      entries,
      ["pi"],
    ),
    "Pi / Fast",
  );
});

test("getMostRecentDueAt fires non-zero-second once jobs when catchUpWindowMinutes === 0", () => {
  const rule = { kind: "once" as const, at: "2026-11-26T09:05:30.000Z" };
  const since = new Date("2026-11-26T09:00:00.000Z");

  // Tick at 09:05:00.350Z: not yet due
  assert.equal(
    getMostRecentDueAt(rule, new Date("2026-11-26T09:05:00.350Z"), since, 0),
    null,
  );
  // Tick at 09:06:00.350Z: within 1-minute tick-granularity floor even when catchUpWindowMinutes === 0
  const due = getMostRecentDueAt(rule, new Date("2026-11-26T09:06:00.350Z"), since, 0);
  assert.equal(due?.toISOString(), "2026-11-26T09:05:30.000Z");
  // Tick at 09:07:00.350Z: past the 1-minute floor when catchUpWindowMinutes === 0
  assert.equal(
    getMostRecentDueAt(rule, new Date("2026-11-26T09:07:00.350Z"), since, 0),
    null,
  );
});

test("AutomationAgentTools.install guards history/inactive runs and drives both silentWhenIdle runner branches", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-tools-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const agentTools = new AutomationAgentTools();
    let capturedHook:
      | ((
          payload: {
            request: {
              purpose?: string;
              labels?: Record<string, string>;
              tools: Array<{ name: string; execute: (input: { title?: string; message: string }) => unknown }>;
              appendSystemPrompt?: string[];
            };
          },
          context: { paseo: PaseoApi },
        ) => Promise<
          | {
              tools: Array<{ name: string; execute: (input: { title?: string; message: string }) => unknown }>;
              appendSystemPrompt?: string[];
            }
          | undefined
        >)
      | null = null;
    let attachedApi: PaseoApi | null = null;

    const fakeServer = {
      addHook: (name: string, fn: typeof capturedHook) => {
        if (name === "agent.open.before") {
          capturedHook = fn;
        }
        return () => {
          capturedHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const removeHook = agentTools.install(fakeServer, {
      onAttachPaseo: (api) => {
        attachedApi = api;
      },
    });
    assert.ok(capturedHook, "agent.open.before hook should be registered");

    let shouldInvokeNotify = false;
    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: makeMockWorkspaces(async (opts: { labels?: Record<string, string> }) => {
        const runId = opts.labels?.[AUTOMATION_RUN_LABEL];
        // History purpose must NOT inject tool
        const historyRes = await capturedHook!(
          { request: { purpose: "history", labels: opts.labels, tools: [] } },
          { paseo: mockApi },
        );
        assert.equal(historyRes, undefined);

        // Inactive/unknown runId must NOT inject tool
        const unknownRes = await capturedHook!(
          {
            request: {
              purpose: "turn",
              labels: { [AUTOMATION_RUN_LABEL]: "run_inactive" },
              tools: [],
            },
          },
          { paseo: mockApi },
        );
        assert.equal(unknownRes, undefined);

        // Active run injects automation_notify + silent-when-idle system prompt
        const openRes = await capturedHook!(
          { request: { purpose: "turn", labels: opts.labels, tools: [] } },
          { paseo: mockApi },
        );
        assert.ok(openRes, "Active automation run must receive injected tool");
        const notifyTool = openRes.tools.find((tool) => tool.name === "automation_notify");
        assert.ok(notifyTool, "automation_notify tool should be injected");
        assert.ok(
          openRes.appendSystemPrompt?.some((line) => line.includes("automation_notify")),
          "silentWhenIdle run should append silent system prompt",
        );
        if (shouldInvokeNotify && runId) {
          notifyTool.execute({ title: "Alert", message: "Found 2 new items" });
        }
        return {
          id: `agent_silent_${shouldInvokeNotify ? "notify" : "idle"}`,
          reload: async () => null,
          waitForFinish: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "Background assistant reply",
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      agentTools,
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);

    const silentJob = await storage.saveJob({
      name: "Silent Gate Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Check for updates",
        silentWhenIdle: true,
        timeoutMs: 10_000,
      },
      notifyPolicy: "on_result",
    });

    // Branch 1: silentWhenIdle without automation_notify -> skipped (silent_idle)
    shouldInvokeNotify = false;
    const idleRun = await scheduler.runJobNow(silentJob);
    const idleFinal = await waitForRunCompletion(storage, silentJob.id, idleRun.id);
    assert.equal(attachedApi, mockApi);
    assert.equal(idleFinal.status, "skipped");
    assert.equal(idleFinal.skipReason, "silent_idle");
    assert.equal(idleFinal.notified, false);

    // Branch 2: silentWhenIdle WITH automation_notify -> success + notified
    shouldInvokeNotify = true;
    const notifyRun = await scheduler.runJobNow(silentJob);
    const notifyFinal = await waitForRunCompletion(storage, silentJob.id, notifyRun.id);
    assert.equal(notifyFinal.status, "success");
    assert.equal(notifyFinal.notified, true);
    assert.equal(notifyFinal.summary, "Alert");
    assert.match(notifyFinal.resultText ?? "", /Found 2 new items/);

    removeHook();
    assert.equal(capturedHook, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runner awaits waitForReady, probes listModels for empty primary snapshot, filters unsupported thinking, and calls connectNow on boot", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-runner-res-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    // 1. Boot catch-up awaits connection.connectNow() + waitForReady when provider is "loading"
    let connectNowCalls = 0;
    let waitForReadyCalls = 0;
    const createdConfigs: Array<{ provider: string; thinkingOptionId?: string }> = [];

    const loadingApi = {
      config: {
        get: async () => ({
          requestId: "r1",
          config: { metadataGeneration: { providers: [{ provider: "pi" }] } },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "pi", status: "loading", enabled: true, models: [] }],
        }),
        waitForReady: async () => {
          waitForReadyCalls += 1;
          return {
            entries: [
              {
                provider: "pi",
                status: "ready",
                enabled: true,
                models: [
                  {
                    id: "magpie/group/code",
                    label: "Code",
                    isDefault: true,
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                    ],
                  },
                ],
              },
            ],
          };
        },
        listModels: async () => ({ models: [] }),
      },
      workspaces: makeMockWorkspaces(
        async (opts: { config: { provider: string; thinkingOptionId?: string } }) => {
          createdConfigs.push(opts.config);
          return {
            id: `agent_${createdConfigs.length}`,
            reload: async () => null,
            waitForFinish: async () => ({
              status: "idle",
              final: null,
              error: null,
              lastMessage: "ok",
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
      ),
    } as unknown as PaseoApi;

    const bootConnection = new DaemonConnectionManager({
      fallbackConnector: async () => {
        connectNowCalls += 1;
        return { api: loadingApi, close: async () => {} };
      },
    });
    // Deliberately NOT connected yet before launching agent job!
    assert.equal(bootConnection.connected, false);

    // Global default thinking "xhigh" is unsupported by Code (which only has low/medium)
    await storage.saveSettings({
      ...(await storage.getSettings()),
      defaultAgent: { provider: "", thinking: "xhigh" },
    });

    const runner1 = new AutomationRunner(
      storage,
      bootConnection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler1 = new AutomationScheduler(storage, runner1);

    const job1 = await storage.saveJob({
      name: "Boot WaitForReady Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { prompt: "boot", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run1 = await scheduler1.runJobNow(job1);
    const final1 = await waitForRunCompletion(storage, job1.id, run1.id);
    assert.equal(final1.status, "success");
    assert.equal(connectNowCalls, 1, "executeAgentJob should await connection.connectNow()");
    assert.equal(waitForReadyCalls, 1, "loading provider snapshot should await waitForReady");
    assert.deepEqual(createdConfigs[0], { provider: "pi/magpie/group/code" });

    // Explicit provider + explicit model + unsupported thinking while snapshot is still loading:
    // fast-path awaits waitForReady to resolve modelMeta and omits unsupported thinkingOptionId.
    const job2 = await storage.saveJob({
      name: "Explicit Model Unsupported Thinking",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "magpie/group/code",
        thinking: "max",
        prompt: "explicit",
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const run2 = await scheduler1.runJobNow(job2);
    const final2 = await waitForRunCompletion(storage, job2.id, run2.id);
    assert.equal(final2.status, "success");
    assert.equal(
      waitForReadyCalls,
      2,
      "explicit provider+model fast-path should await waitForReady while provider is loading",
    );
    assert.deepEqual(createdConfigs[1], { provider: "pi/magpie/group/code" });

    await bootConnection.stop();

    // 2. Empty-snapshot primary fallback probes listModels
    const emptySnapshotApi = {
      config: {
        get: async () => ({
          requestId: "r2",
          config: { metadataGeneration: { providers: [{ provider: "antigravity" }] } },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "antigravity", status: "ready", enabled: true, models: [] }],
        }),
        listModels: async (provider: string) =>
          provider === "antigravity"
            ? {
                models: [
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    isDefault: true,
                    thinkingOptions: [{ id: "high", label: "High" }],
                  },
                ],
              }
            : { models: [] },
      },
      workspaces: makeMockWorkspaces(
        async (opts: { config: { provider: string; thinkingOptionId?: string } }) => {
          createdConfigs.push(opts.config);
          return {
            id: "agent_probed",
            reload: async () => null,
            waitForFinish: async () => ({
              status: "idle",
              final: null,
              error: null,
              lastMessage: "probed ok",
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
      ),
    } as unknown as PaseoApi;

    await storage.saveSettings({
      ...(await storage.getSettings()),
      defaultAgent: { provider: "", thinking: "high" },
    });
    const conn2 = new DaemonConnectionManager();
    conn2.attach(emptySnapshotApi);
    const runner2 = new AutomationRunner(
      storage,
      conn2,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler2 = new AutomationScheduler(storage, runner2);
    const job3 = await storage.saveJob({
      name: "Empty Snapshot Primary Probe",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { prompt: "probe", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run3 = await scheduler2.runJobNow(job3);
    const final3 = await waitForRunCompletion(storage, job3.id, run3.id);
    assert.equal(final3.status, "success");
    assert.deepEqual(createdConfigs[2], {
      provider: "antigravity/gemini-4-neon",
      thinkingOptionId: "high",
    });

    // Empty snapshot + primary listModels probe + explicit model + unsupported thinking:
    // entries must reflect probed models so modelMeta is found and unsupported thinking is omitted.
    const job4 = await storage.saveJob({
      name: "Empty Snapshot Primary Probe Explicit Model",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        model: "gemini-4-neon",
        thinking: "xhigh",
        prompt: "probe explicit model",
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const run4 = await scheduler2.runJobNow(job4);
    const final4 = await waitForRunCompletion(storage, job4.id, run4.id);
    assert.equal(final4.status, "success");
    assert.deepEqual(createdConfigs[3], {
      provider: "antigravity/gemini-4-neon",
    });

    // Empty snapshot + explicit provider & model + unsupported thinking:
    // fast-path falls back to listModels(trimmedProvider) and omits unsupported thinking.
    const job5 = await storage.saveJob({
      name: "Empty Snapshot Explicit Fast Path",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        thinking: "xhigh",
        prompt: "fast path listModels",
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const run5 = await scheduler2.runJobNow(job5);
    const final5 = await waitForRunCompletion(storage, job5.id, run5.id);
    assert.equal(final5.status, "success");
    assert.deepEqual(createdConfigs[4], {
      provider: "antigravity/gemini-4-neon",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler.runTick isolates per-job launch errors and still runs subsequent jobs & status summary", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-sched-iso-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const jobA = await storage.saveJob({
      name: "Failing Launch Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
      script: {
        command: "echo A",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const jobB = await storage.saveJob({
      name: "Healthy Subsequent Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
      script: {
        command: "echo B",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const launched: string[] = [];
    const fakeRunner = {
      launchJob: async (job: { id: string }) => {
        if (job.id === jobA.id) {
          throw new Error("Simulated concurrent job deletion");
        }
        launched.push(job.id);
        return {} as never;
      },
    } as unknown as AutomationRunner;

    const scheduler = new AutomationScheduler(storage, fakeRunner);
    const tickNow = new Date("2030-01-01T01:00:00.000Z"); // 09:00 Asia/Shanghai
    await scheduler.tick(tickNow);

    assert.deepEqual(launched, [jobB.id], "Second due job must still run after first throws");
    const summary = JSON.parse(
      await readFile(join(tempDir, "status-summary.json"), "utf8"),
    ) as { updatedAt: string };
    assert.equal(
      summary.updatedAt,
      tickNow.toISOString(),
      "refreshStatusSummaryIfStale must still run after per-job launch failure",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("index.server.ts contribute + validateJobDraft + RPC Zod contracts", async () => {
  // 1. Direct validateJobDraft checks
  assert.throws(
    () =>
      validateJobDraft(
        AutomationJobDraftSchema.parse({
          name: "Bad Cron",
          enabled: true,
          mode: "script",
          schedule: { kind: "cron", expression: "bad cron", timeZone: "Asia/Shanghai" },
          script: { command: "echo hi" },
          notifyPolicy: "history_only",
        }),
      ),
    /无效的 Cron 表达式/,
  );
  assert.throws(
    () =>
      validateJobDraft(
        AutomationJobDraftSchema.parse({
          name: "Bad TZ",
          enabled: true,
          mode: "script",
          schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Mars/Olympus" },
          script: { command: "echo hi" },
          notifyPolicy: "history_only",
        }),
      ),
    /无效的时区/,
  );
  assert.throws(
    () =>
      validateJobDraft(
        AutomationJobDraftSchema.parse({
          name: "Past Enabled Once",
          enabled: true,
          mode: "script",
          schedule: { kind: "once", at: "2020-01-01T00:00:00Z" },
          script: { command: "echo hi" },
          notifyPolicy: "history_only",
        }),
      ),
    /未来/,
  );
  assert.doesNotThrow(() =>
    validateJobDraft(
      AutomationJobDraftSchema.parse({
        name: "Past Paused Once",
        enabled: false,
        mode: "script",
        schedule: { kind: "once", at: "2020-01-01T00:00:00Z" },
        script: { command: "echo hi" },
        notifyPolicy: "history_only",
      }),
    ),
  );

  // 2. End-to-end contribute(mockServer) RPC contract tests in isolated PASEO_HOME
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-auto-server-rpc-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tempHome;

  const handlers = new Map<
    string,
    (input: unknown, ctx: PluginHandlerContext) => Promise<unknown>
  >();
  const mockServer = {
    handle: (
      def: { name: string },
      handler: (input: unknown, ctx: PluginHandlerContext) => Promise<unknown>,
    ) => {
      handlers.set(def.name, handler);
    },
    addHook: () => () => {},
  } as unknown as PluginServerContext;

  const mockContext = {
    paseo: {
      providers: { snapshot: async () => ({ entries: [] }) },
      config: { get: async () => ({ requestId: "r", config: {} }) },
    },
  } as unknown as PluginHandlerContext;

  const callRpc = async <TInput, TOutput>(
    rpcDef: {
      name: string;
      input: { parse: (v: unknown) => TInput };
      output: { parse: (v: unknown) => TOutput };
    },
    rawInput: unknown,
  ): Promise<TOutput> => {
    const handler = handlers.get(rpcDef.name);
    assert.ok(handler, `RPC handler ${rpcDef.name} should be registered`);
    const parsedInput = rpcDef.input.parse(rawInput);
    const result = await handler(parsedInput, mockContext);
    return rpcDef.output.parse(result);
  };

  const cleanup = contribute(mockServer);
  const watchController = new AbortController();
  const watchEvents: Array<{ reason: string; unreadFailureCount: number; runningCount: number }> = [];
  try {
    // Subscribe via automationsWatchSub and validate pushed events with Zod
    const watchHandler = handlers.get(automationsWatchSub.name) as
      | ((
          input: unknown,
          ctx: {
            paseo: PluginHandlerContext["paseo"];
            push: (event: unknown) => Promise<void>;
            signal: AbortSignal;
          },
        ) => void)
      | undefined;
    assert.ok(watchHandler, "automationsWatchSub handler should be registered");
    watchHandler(automationsWatchSub.input.parse({}), {
      paseo: mockContext.paseo,
      push: async (rawEvent) => {
        const parsed = automationsWatchSub.event.parse(rawEvent);
        watchEvents.push({
          reason: parsed.reason,
          unreadFailureCount: parsed.unreadFailureCount,
          runningCount: parsed.runningCount,
        });
      },
      signal: watchController.signal,
    });

    const snap0 = await callRpc(getSnapshotRpc, {});
    assert.deepEqual(snap0.jobs, []);
    assert.equal(snap0.daemonConnected, true);

    // Wait briefly for initial watch event pushed after ready resolves
    const watchDeadline = Date.now() + 2000;
    while (watchEvents.length === 0 && Date.now() < watchDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      watchEvents.some((ev) => ev.reason === "initial"),
      "automationsWatchSub should push an initial event",
    );

    // Save a paused cron job, then toggle it ON -> advances lastScheduledAt
    const savedCron = await callRpc(saveJobRpc, {
      draft: {
        name: "Paused Cron",
        enabled: false,
        mode: "script",
        schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
        script: { command: "echo ok" },
        notifyPolicy: "history_only",
      },
    });
    assert.equal(savedCron.job.enabled, false);
    assert.equal(savedCron.job.lastScheduledAt, null);

    const enabledCron = await callRpc(toggleJobRpc, {
      jobId: savedCron.job.id,
      enabled: true,
    });
    assert.equal(enabledCron.job.enabled, true);
    assert.ok(
      enabledCron.job.lastScheduledAt,
      "Re-enabling a paused recurring job should advance lastScheduledAt",
    );

    // Save a paused past once job -> re-enabling via toggleJobRpc must be rejected
    const savedExpiredOnce = await callRpc(saveJobRpc, {
      draft: {
        name: "Expired Once",
        enabled: false,
        mode: "script",
        schedule: { kind: "once", at: "2020-01-01T00:00:00Z" },
        script: { command: "echo expired" },
        notifyPolicy: "history_only",
      },
    });
    await assert.rejects(
      () => callRpc(toggleJobRpc, { jobId: savedExpiredOnce.job.id, enabled: true }),
      /未来/,
    );

    // updateSettingsRpc rejects invalid timezone and accepts valid timezone
    await assert.rejects(
      () =>
        callRpc(updateSettingsRpc, {
          settings: { ...snap0.settings, defaultTimeZone: "Invalid/Zone" },
        }),
      /无效的默认时区/,
    );
    const updatedSettings = await callRpc(updateSettingsRpc, {
      settings: { ...snap0.settings, defaultTimeZone: "UTC" },
    });
    assert.equal(updatedSettings.settings.defaultTimeZone, "UTC");

    // runJobNowRpc + listRunsRpc + getRunLogRpc + markRunsReadRpc through Zod contracts
    const failingJob = await callRpc(saveJobRpc, {
      draft: {
        name: "RPC Failing Script",
        enabled: true,
        mode: "script",
        schedule: { kind: "interval", minutes: 60 },
        script: {
          command: `node -e 'console.error("rpc-fail-boom"); process.exit(1)'`,
        },
        notifyPolicy: "history_only",
      },
    });
    const triggered = await callRpc(runJobNowRpc, { jobId: failingJob.job.id });
    assert.equal(triggered.run.jobId, failingJob.job.id);

    let failedRuns = await callRpc(listRunsRpc, {
      jobId: failingJob.job.id,
      filter: "failed",
      limit: 10,
    });
    const failDeadline = Date.now() + 5000;
    while (failedRuns.runs.length === 0 && Date.now() < failDeadline) {
      await new Promise((r) => setTimeout(r, 25));
      failedRuns = await callRpc(listRunsRpc, {
        jobId: failingJob.job.id,
        filter: "failed",
        limit: 10,
      });
    }
    assert.equal(failedRuns.runs.length, 1);
    assert.equal(failedRuns.runs[0]?.id, triggered.run.id);
    assert.equal(failedRuns.unreadFailureCount, 1);

    const runLog = await callRpc(getRunLogRpc, { runId: triggered.run.id });
    assert.equal(runLog.runId, triggered.run.id);
    assert.ok(runLog.content.includes("rpc-fail-boom"));

    const marked = await callRpc(markRunsReadRpc, { runId: triggered.run.id });
    assert.equal(marked.markedCount, 1);
    assert.equal(marked.unreadFailureCount, 0);

    // cancelRunRpc through Zod contract
    const slowJob = await callRpc(saveJobRpc, {
      draft: {
        name: "RPC Slow Script",
        enabled: true,
        mode: "script",
        schedule: { kind: "interval", minutes: 60 },
        script: {
          command: `node -e 'setTimeout(() => {}, 10000)'`,
        },
        notifyPolicy: "history_only",
      },
    });
    const slowRun = await callRpc(runJobNowRpc, { jobId: slowJob.job.id });
    const cancelled = await callRpc(cancelRunRpc, {
      jobId: slowJob.job.id,
      runId: slowRun.run.id,
    });
    assert.equal(cancelled.run.status, "cancelled");

    assert.ok(
      watchEvents.some((ev) => ev.reason === "runs_read"),
      "automationsWatchSub should emit runs_read after markRunsReadRpc",
    );

    // deleteJobRpc removes job cleanly
    const deleted = await callRpc(deleteJobRpc, { jobId: savedCron.job.id });
    assert.equal(deleted.ok, true);
    const snap1 = await callRpc(getSnapshotRpc, {});
    assert.ok(!snap1.jobs.some((j) => j.id === savedCron.job.id));
  } finally {
    watchController.abort();
    await cleanup();
    if (prevPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = prevPaseoHome;
    }
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("i18n translation resources validate, stay complete across en/zh-CN, and switch dynamically with Paseo locale", async () => {
  const en = JSON.parse(
    await readFile(join(process.cwd(), "client", "locales", "en.json"), "utf8"),
  ) as Record<string, unknown>;
  const zhCN = JSON.parse(
    await readFile(join(process.cwd(), "client", "locales", "zh-CN.json"), "utf8"),
  ) as Record<string, unknown>;

  const flattenKeys = (obj: Record<string, unknown>, prefix = ""): Set<string> => {
    const keys = new Set<string>();
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        keys.add(path);
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const nested of flattenKeys(v as Record<string, unknown>, path)) {
          keys.add(nested);
        }
      }
    }
    return keys;
  };

  const enKeys = flattenKeys(en);
  const zhKeys = flattenKeys(zhCN);
  for (const key of enKeys) {
    const pluralBase = key.replace(/_(zero|one|two|few|many|other)$/, "");
    const hasMatch = zhKeys.has(key) || (pluralBase !== key && zhKeys.has(`${pluralBase}_other`));
    assert.ok(hasMatch, `Missing zh-CN translation for key: ${key}`);
  }
  for (const key of zhKeys) {
    const pluralBase = key.replace(/_(zero|one|two|few|many|other)$/, "");
    const hasMatch = enKeys.has(key) || (pluralBase !== key && enKeys.has(`${pluralBase}_other`));
    assert.ok(hasMatch, `Extra zh-CN translation key missing from en: ${key}`);
  }

  const messages = defineTranslations({
    resources: {
      en: en as { readonly [key: string]: string },
      "zh-CN": zhCN as { readonly [key: string]: string },
    },
  });

  let currentLocale = "en";
  const listeners = new Set<() => void>();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => currentLocale,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  try {
    const titleMsg = messages.message("nav.automations");
    assert.equal(runtime.resolve(titleMsg), "Automations");
    assert.equal(runtime.t(messages, "today.summaryNormal", { pending: 3 }), "Today · 3 due · All clear");
    assert.equal(
      runtime.t(messages, "upcoming.subtitle", { count: 1 }),
      "Next run for 1 active automation",
    );
    assert.equal(
      runtime.t(messages, "upcoming.subtitle", { count: 2 }),
      "Next runs for 2 active automations",
    );
    assert.equal(runtime.t(messages, "settings.timeZoneCount", { count: 1 }), "1 zone");
    assert.equal(runtime.t(messages, "settings.timeZoneCount", { count: 7 }), "7 zones");
    assert.equal(runtime.t(messages, "settings.timeZoneClearFilter"), "Clear search");
    for (const kind of RunErrorKindSchema.options) {
      const label = runtime.t(messages, `errorKind.${kind}`);
      assert.ok(label && !label.startsWith("errorKind."), `Missing en label for errorKind.${kind}`);
    }

    currentLocale = "zh-CN";
    for (const listener of listeners) listener();

    assert.equal(runtime.resolve(titleMsg), "自动化任务");
    assert.equal(runtime.t(messages, "today.summaryNormal", { pending: 3 }), "今日 · 3 项待执行 · 一切正常");
    assert.equal(
      runtime.t(messages, "upcoming.subtitle", { count: 2 }),
      "2 项活跃任务的下一次触发时间轴",
    );
    assert.equal(runtime.t(messages, "settings.timeZoneCount", { count: 1 }), "1 个时区");
    assert.equal(runtime.t(messages, "settings.timeZoneCount", { count: 7 }), "7 个时区");
    assert.equal(runtime.t(messages, "settings.timeZoneClearFilter"), "清空搜索");
    for (const kind of RunErrorKindSchema.options) {
      const label = runtime.t(messages, `errorKind.${kind}`);
      assert.ok(label && !label.startsWith("errorKind."), `Missing zh-CN label for errorKind.${kind}`);
    }
  } finally {
    runtime.dispose();
  }
});

test("shared formatters and validators respect locale parameter for en and zh-CN", () => {
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 7 * * *", timeZone: "Asia/Shanghai" }, "Asia/Shanghai", "en"),
    "Daily 07:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 14 * * 6", timeZone: "Asia/Shanghai" }, "Asia/Shanghai", "en"),
    "Every Sat 14:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "interval", minutes: 120 }, "Asia/Shanghai", "en"),
    "Every 2 hours",
  );
  assert.equal(
    formatScheduleHuman({ kind: "once", at: "2026-12-15T09:00:00+08:00" }, "Asia/Shanghai", "en"),
    "2026-12-15 09:00 · Once",
  );

  const baseNow = new Date("2026-11-26T04:00:00.000Z"); // 12:00 Asia/Shanghai
  assert.equal(
    formatRelativeTime("2026-11-26T04:05:00.000Z", baseNow, "Asia/Shanghai", "en"),
    "in 5 min",
  );
  assert.equal(
    formatRelativeTime("2026-11-27T10:00:00.000Z", baseNow, "Asia/Shanghai", "en"),
    "Tomorrow 18:00",
  );

  const cronErr = validateCronExpression("bad", "en");
  assert.equal(cronErr.ok, false);
  if (!cronErr.ok) {
    assert.match(cronErr.error, /5 fields/);
  }

  const onceErr = validateOnceTimestamp("2020-01-01T00:00:00Z", { locale: "en" });
  assert.equal(onceErr.ok, false);
  if (!onceErr.ok) {
    assert.match(onceErr.error, /future/);
  }

  const entries = [
    {
      provider: "pi",
      label: "Pi",
      status: "ready",
      enabled: true,
      models: [
        {
          id: "magpie/group/code",
          label: "Code",
          isDefault: true,
          thinkingOptions: [{ id: "medium", label: "Medium" }],
        },
      ],
    },
  ];
  assert.equal(
    describeEffectiveAgentModel(undefined, { provider: "", thinking: "medium" }, entries, ["pi"], "en"),
    "Pi / Code (Paseo Primary) · medium (default)",
  );
});

test("default-scheduler inspects status, builds non-destructive takeover/restore patches, and preserves heartbeats", () => {
  const providerEntries = [
    { provider: "pi", label: "Pi", enabled: true, status: "ready" },
    { provider: "antigravity", label: "Antigravity", enabled: true, status: "ready" },
    { provider: "devin", label: "Devin CLI", enabled: true, status: "ready" },
    { provider: "claude", label: "Claude", enabled: false, status: "unavailable" },
  ];

  // Note: `pi` is enabled in snapshot but absent from daemonConfig.providers (real built-in default behavior).
  const initialConfig = {
    mcp: { enabled: true, injectIntoAgents: false },
    providers: {
      claude: { enabled: false },
      antigravity: {
        enabled: true,
        paseoTools: { disabledTools: ["create_terminal"] },
      },
      devin: { enabled: true },
    },
  };

  const mcpOff = inspectDefaultSchedulerStatus(initialConfig, providerEntries);
  assert.equal(mcpOff.state, "mcp_disabled");
  assert.equal(mcpOff.activeProvidersCount, 3);
  assert.equal(mcpOff.takenOverActiveProvidersCount, 0);
  assert.deepEqual(
    mcpOff.providers.map((p) => p.providerId),
    ["pi", "antigravity", "devin"],
  );

  // Verify config snippet is valid JSON targeting `~/.paseo/config.json` paths and excludes heartbeats
  const snippetObj = JSON.parse(mcpOff.configSnippet) as {
    daemon: { mcp: { injectIntoAgents: boolean } };
    agents: { providers: Record<string, { paseoTools: { disabledTools: string[] } }> };
  };
  assert.equal(snippetObj.daemon.mcp.injectIntoAgents, true);
  assert.deepEqual(Object.keys(snippetObj.agents.providers), ["pi", "antigravity", "devin"]);
  for (const id of ["pi", "antigravity", "devin"]) {
    const disabled = snippetObj.agents.providers[id]!.paseoTools.disabledTools;
    assert.deepEqual(disabled, [...NATIVE_SCHEDULE_TOOLS]);
    const disabledSet = new Set<string>(disabled);
    for (const hb of NATIVE_HEARTBEAT_TOOLS) {
      assert.equal(disabledSet.has(hb), false);
    }
  }

  // Apply takeover patch
  const enablePatch = buildEnableDefaultSchedulerPatch(initialConfig, providerEntries);
  assert.deepEqual(enablePatch.mcp, { injectIntoAgents: true });
  assert.equal(enablePatch.providers?.claude, undefined);
  // Preserves unrelated `create_terminal` on antigravity
  assert.equal(
    enablePatch.providers?.antigravity?.paseoTools.disabledTools[0],
    "create_terminal",
  );
  assert.equal(
    enablePatch.providers?.antigravity?.paseoTools.disabledTools.length,
    1 + NATIVE_SCHEDULE_TOOLS.length,
  );
  // Covers `pi` even though it wasn't originally in config.providers
  const piDisabled = enablePatch.providers?.pi?.paseoTools.disabledTools ?? [];
  assert.deepEqual(piDisabled, [...NATIVE_SCHEDULE_TOOLS]);
  const piDisabledSet = new Set<string>(piDisabled);
  for (const hb of NATIVE_HEARTBEAT_TOOLS) {
    assert.equal(piDisabledSet.has(hb), false);
  }

  const afterTakeoverConfig = {
    mcp: { enabled: true, injectIntoAgents: true },
    providers: {
      ...initialConfig.providers,
      pi: enablePatch.providers!.pi,
      antigravity: {
        ...initialConfig.providers.antigravity,
        paseoTools: enablePatch.providers!.antigravity!.paseoTools,
      },
      devin: {
        ...initialConfig.providers.devin,
        paseoTools: enablePatch.providers!.devin!.paseoTools,
      },
    },
  };

  const activeStatus = inspectDefaultSchedulerStatus(afterTakeoverConfig, providerEntries);
  assert.equal(activeStatus.state, "active");
  assert.equal(activeStatus.takenOverActiveProvidersCount, 3);
  assert.equal(activeStatus.hasAnyDisabledNativeTools, true);

  // Partial state when a newly enabled provider is added later
  const withNewProvider = [
    ...providerEntries,
    { provider: "codex", label: "Codex", enabled: true, status: "ready" },
  ];
  const partialStatus = inspectDefaultSchedulerStatus(afterTakeoverConfig, withNewProvider);
  assert.equal(partialStatus.state, "partial");
  assert.equal(partialStatus.takenOverActiveProvidersCount, 3);
  assert.equal(partialStatus.activeProvidersCount, 4);

  // Restore removes ONLY native schedule tools and keeps unrelated `create_terminal` and `mcp.injectIntoAgents`
  const restorePatch = buildRestoreNativeSchedulesPatch(afterTakeoverConfig, providerEntries);
  assert.equal(restorePatch.mcp, undefined);
  assert.deepEqual(restorePatch.providers?.antigravity?.paseoTools.disabledTools, [
    "create_terminal",
  ]);
  assert.deepEqual(restorePatch.providers?.pi?.paseoTools.disabledTools, []);
  assert.deepEqual(restorePatch.providers?.devin?.paseoTools.disabledTools, []);

  const afterRestoreConfig = {
    mcp: afterTakeoverConfig.mcp,
    providers: {
      ...afterTakeoverConfig.providers,
      pi: restorePatch.providers!.pi,
      antigravity: {
        ...afterTakeoverConfig.providers.antigravity,
        paseoTools: restorePatch.providers!.antigravity!.paseoTools,
      },
      devin: {
        ...afterTakeoverConfig.providers.devin,
        paseoTools: restorePatch.providers!.devin!.paseoTools,
      },
    },
  };
  const inactiveStatus = inspectDefaultSchedulerStatus(afterRestoreConfig, providerEntries);
  assert.equal(inactiveStatus.state, "inactive");
  assert.equal(inactiveStatus.hasAnyDisabledNativeTools, false);
});

test("AutomationAgentTools gates interactive management tools, handles cold start, and executes full CRUD/run/log/cancel lifecycle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-ai-tools-"));
  const scriptsDir = join(dir, "scripts");
  await mkdir(scriptsDir, { recursive: true });
  const storage = new AutomationStorage(dir);
  const connection = new DaemonConnectionManager();
  const notifier = new DefaultNotificationDispatcher();
  const agentTools = new AutomationAgentTools();
  const events: string[] = [];
  const runner = new AutomationRunner(storage, connection, agentTools, notifier, (reason) =>
    events.push(reason),
  );
  const scheduler = new AutomationScheduler(storage, runner);
  const service = new AutomationService({
    storage,
    runner,
    scheduler,
    connection,
    notifier,
    notifySubscribers: (reason) => events.push(reason),
  });

  // Simulate delayed cold-start `ready` promise
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  type HookHandler = (
    payload: {
      request: {
        agentId: string;
        workspaceId: string | null;
        provider: string;
        cwd: string;
        reason: "create" | "resume" | "refresh" | "import";
        purpose: "interactive" | "history";
        title: string | null;
        background: boolean;
        labels: Record<string, string>;
        metadata: Record<string, unknown>;
        appendSystemPrompt?: string[];
        tools: Array<{
          name: string;
          input: { parse: (v: unknown) => unknown };
          execute: (input: unknown, ctx: unknown) => Promise<unknown> | unknown;
        }>;
        env: Record<string, string>;
        mcpServers: Record<string, unknown>;
      };
    },
    ctx: { paseo: PaseoApi },
  ) => Promise<unknown>;

  let hookHandler: HookHandler | null = null;
  const fakeServer = {
    addHook(name: string, fn: HookHandler) {
      if (name === "agent.open.before") hookHandler = fn;
      return () => {
        hookHandler = null;
      };
    },
  } as unknown as PluginServerContext;

  const fakePaseo = {} as PaseoApi;
  const removeHook = agentTools.install(fakeServer, {
    onAttachPaseo: (paseo) => connection.attach(paseo),
    service,
    ready,
  });

  const makeRequest = (overrides: Record<string, unknown> = {}) => ({
    agentId: "agent_interactive_1",
    workspaceId: null,
    provider: "pi",
    cwd: dir,
    reason: "create" as const,
    purpose: "interactive" as const,
    title: "Chat",
    background: false,
    labels: {} as Record<string, string>,
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  });

  try {
    assert.ok(hookHandler);
    const invokeHook = hookHandler as HookHandler;

    // Cold start: invoke hook before `ready` settles; it must await `ready` before reading settings
    let settledEarly = false;
    const coldStartPromise = invokeHook(
      { request: makeRequest() },
      { paseo: fakePaseo },
    ).then((res) => {
      settledEarly = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(settledEarly, false);

    await storage.init();
    await storage.saveSettings({
      ...(await storage.getSettings()),
      scriptsDir,
      defaultTimeZone: "Asia/Shanghai",
      exposeToAgents: true,
    });
    resolveReady();

    const opened = (await coldStartPromise) as {
      tools: Array<{
        name: string;
        input: { parse: (v: unknown) => unknown };
        execute: (
          input: unknown,
          ctx: { agent: { cwd: string }; paseo: PaseoApi; signal: AbortSignal },
        ) => Promise<{
          text?: string;
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        }>;
      }>;
      appendSystemPrompt?: string[];
    };
    assert.ok(opened);
    assert.equal(opened.tools.length, 15);
    assert.ok(opened.appendSystemPrompt?.includes(AUTOMATIONS_SYSTEM_PROMPT));

    // Guard checks: history, background, automation job label, automation run label
    assert.equal(
      await invokeHook(
        { request: makeRequest({ purpose: "history" }) },
        { paseo: fakePaseo },
      ),
      undefined,
    );
    assert.equal(
      await invokeHook(
        { request: makeRequest({ background: true }) },
        { paseo: fakePaseo },
      ),
      undefined,
    );
    assert.equal(
      await invokeHook(
        { request: makeRequest({ labels: { [AUTOMATION_JOB_LABEL]: "job_x" } }) },
        { paseo: fakePaseo },
      ),
      undefined,
    );
    assert.equal(
      await invokeHook(
        { request: makeRequest({ labels: { [AUTOMATION_RUN_LABEL]: "run_inactive" } }) },
        { paseo: fakePaseo },
      ),
      undefined,
    );

    // Active automation run receives ONLY `automation_notify`, never management tools
    agentTools.registerRun("run_active_1", {
      silentWhenIdle: true,
    });
    const activeRunOpened = (await invokeHook(
      {
        request: makeRequest({
          labels: { [AUTOMATION_JOB_LABEL]: "job_x", [AUTOMATION_RUN_LABEL]: "run_active_1" },
        }),
      },
      { paseo: fakePaseo },
    )) as { tools: Array<{ name: string }> };
    assert.deepEqual(
      activeRunOpened.tools.map((t) => t.name),
      ["automation_notify"],
    );
    agentTools.clearRun("run_active_1");

    // Disabled exposeToAgents suppresses injection
    await service.updateSettings({
      ...(await service.getSettings()),
      exposeToAgents: false,
    });
    assert.equal(
      await invokeHook({ request: makeRequest() }, { paseo: fakePaseo }),
      undefined,
    );
    await service.updateSettings({
      ...(await service.getSettings()),
      exposeToAgents: true,
    });

    // Helper to invoke a tool through its real Zod input schema
    const toolMap = new Map(opened.tools.map((tool) => [tool.name, tool]));
    const callTool = async (name: string, rawInput: Record<string, unknown>) => {
      const tool = toolMap.get(name);
      assert.ok(tool, `Missing tool ${name}`);
      const parsed = tool.input.parse(rawInput);
      return tool.execute(parsed, {
        agent: { cwd: dir },
        paseo: fakePaseo,
        signal: new AbortController().signal,
      });
    };

    // 1. Create script job via tool & check effectiveCwd echo
    const createScript = await callTool("automations_create", {
      name: "Echo Health",
      mode: "script",
      scheduleKind: "cron",
      cron: "0 9 * * *",
      command: "printf 'hello from ai tool\\n'",
      notes: "keep me",
      group: "ops",
    });
    assert.equal(createScript.isError, undefined);
    const createdScriptJob = createScript.structuredContent?.job as { id: string; name: string };
    assert.ok(createdScriptJob?.id);
    assert.equal(createScript.structuredContent?.effectiveCwd, scriptsDir);

    // Invalid cron returns structured error instead of throwing
    const badCreate = await callTool("automations_create", {
      name: "Bad Cron",
      mode: "script",
      scheduleKind: "cron",
      cron: "not a cron",
      command: "echo hi",
    });
    assert.equal(badCreate.isError, true);

    // 2. Create agent job with preRun + extra fields via storage, then patch via `automations_update`
    const seededAgent = await storage.saveJob({
      name: "PR Triage",
      notes: "Original note",
      group: "dev",
      enabled: true,
      mode: "agent",
      schedule: { kind: "cron", expression: "0 10 * * 1-5", timeZone: "Asia/Shanghai" },
      agent: {
        prompt: "Triage new PRs",
        cwd: dir,
        silentWhenIdle: true,
        timeoutMs: 600_000,
        preRun: {
          command: "check-prs.sh",
          timeoutMs: 120_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
      },
      notifyPolicy: "explicit_only",
      notifyChannels: ["history"],
    });

    // Patch ONLY cron expression — must preserve notes, group, preRun, and notifyChannels!
    const patched = await callTool("automations_update", {
      jobId: seededAgent.id,
      cron: "30 10 * * 1-5",
    });
    assert.equal(patched.isError, undefined);
    const updatedAgent = patched.structuredContent?.job as typeof seededAgent;
    assert.equal(
      updatedAgent.schedule.kind === "cron" ? updatedAgent.schedule.expression : "",
      "30 10 * * 1-5",
    );
    assert.equal(updatedAgent.notes, "Original note");
    assert.equal(updatedAgent.group, "dev");
    assert.equal(updatedAgent.agent?.preRun?.command, "check-prs.sh");
    assert.deepEqual(updatedAgent.notifyChannels, ["history"]);

    // Clearing optional fields with empty string works cleanly
    const cleared = await callTool("automations_update", {
      jobId: seededAgent.id,
      notes: "",
      preRunCommand: "",
    });
    assert.equal(cleared.isError, undefined);
    const clearedJob = cleared.structuredContent?.job as typeof seededAgent;
    assert.equal(clearedJob.notes, undefined);
    assert.equal(clearedJob.agent?.preRun, undefined);

    // 3. List & Get
    const listed = await callTool("automations_list", { group: "ops" });
    assert.equal(listed.structuredContent?.count, 1);

    const fetched = await callTool("automations_get", { jobId: createdScriptJob.id });
    assert.equal((fetched.structuredContent?.job as { id: string }).id, createdScriptJob.id);

    // 4. Toggle pause -> resume
    const paused = await callTool("automations_toggle", {
      jobId: createdScriptJob.id,
      enabled: false,
    });
    assert.equal((paused.structuredContent?.job as { enabled: boolean }).enabled, false);
    const resumed = await callTool("automations_toggle", {
      jobId: createdScriptJob.id,
      enabled: true,
    });
    assert.equal((resumed.structuredContent?.job as { enabled: boolean }).enabled, true);
    assert.ok((resumed.structuredContent?.job as { lastScheduledAt?: string }).lastScheduledAt);

    // 5. Run Now (async) -> wait -> Runs + Run Log + Status
    const triggered = await callTool("automations_run_now", { jobId: createdScriptJob.id });
    assert.equal(triggered.isError, undefined);
    assert.equal(triggered.structuredContent?.async, true);
    const startedRun = triggered.structuredContent?.run as { id: string; status: string };
    assert.equal(startedRun.status, "running");

    const finished = await waitForRunCompletion(storage, createdScriptJob.id, startedRun.id);
    assert.equal(finished.status, "success");

    const runsRes = await callTool("automations_runs", { jobId: createdScriptJob.id });
    assert.equal((runsRes.structuredContent?.runs as unknown[]).length, 1);

    const logRes = await callTool("automations_run_log", { runId: startedRun.id });
    assert.match(logRes.text ?? "", /hello from ai tool/);

    const statusRes = await callTool("automations_status", {});
    assert.equal(statusRes.structuredContent?.totalJobs, 2);
    assert.equal(statusRes.structuredContent?.daemonConnected, true);

    // 6. Cancel a running job via `automations_cancel`
    const sleeperRes = await callTool("automations_create", {
      name: "Sleeper",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "sleep 15",
    });
    const sleeperId = (sleeperRes.structuredContent?.job as { id: string }).id;
    const sleepRunRes = await callTool("automations_run_now", { jobId: sleeperId });
    const sleepRunId = (sleepRunRes.structuredContent?.run as { id: string }).id;
    const cancelRes = await callTool("automations_cancel", {
      jobId: sleeperId,
      runId: sleepRunId,
    });
    assert.equal(cancelRes.isError, undefined);
    assert.equal((cancelRes.structuredContent?.run as { status: string }).status, "cancelled");

    // 7. Delete job
    const deleted = await callTool("automations_delete", { jobId: sleeperId });
    assert.equal(deleted.isError, undefined);
    assert.equal(deleted.structuredContent?.ok, true);
    assert.equal(await storage.getJob(sleeperId), null);

    // Cold-start failure in `ready` must NOT reject `agent.open.before`
    const failingAgentTools = new AutomationAgentTools();
    let failingHook: HookHandler | null = null;
    const failingServer = {
      addHook(name: string, fn: HookHandler) {
        if (name === "agent.open.before") failingHook = fn;
        return () => {};
      },
    } as unknown as PluginServerContext;
    const rejectedReady = Promise.reject(new Error("simulated init failure"));
    rejectedReady.catch(() => {});
    failingAgentTools.install(failingServer, {
      service,
      ready: rejectedReady,
    });
    assert.ok(failingHook);
    const failOpenResult = await (failingHook as HookHandler)(
      { request: makeRequest() },
      { paseo: fakePaseo },
    );
    assert.equal(failOpenResult, undefined);
  } finally {
    removeHook();
    await scheduler.stop();
    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("storage loads legacy jobs.json entries with removed source and stripMarkers fields without creating invalid backups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-legacy-"));
  const scriptsDir = join(dir, "scripts");
  await mkdir(scriptsDir, { recursive: true });
  const nowIso = new Date().toISOString();

  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify(
      {
        version: 1,
        jobs: [
          {
            id: "job_legacy_1",
            name: "Legacy Script Job",
            enabled: true,
            mode: "script",
            source: "cindy",
            schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
            script: {
              command: "echo legacy",
              stripMarkers: true,
              timeoutMs: 300_000,
              skipExitCodes: [2],
              skipOnEmptyOutput: true,
            },
            notifyPolicy: "history_only",
            lastScheduledAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const storage = new AutomationStorage(dir);
  try {
    await storage.init();
    const jobs = await storage.listJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.id, "job_legacy_1");
    assert.equal(jobs[0]?.script?.command, "echo legacy");
    assert.equal("source" in (jobs[0] as Record<string, unknown>), false);
    assert.equal(
      "stripMarkers" in ((jobs[0]?.script ?? {}) as Record<string, unknown>),
      false,
    );

    const files = await readdir(dir);
    assert.equal(
      files.some((f) => f.includes(".invalid-")),
      false,
      `Unexpected invalid backup files: ${files.join(", ")}`,
    );
  } finally {
    await storage.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AutomationService and automations_* handle anchored interval nextRunAt, atomic updates, schedule/cwd/preRun edge cases, filters, and busy run_now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-service-edge-"));
  const scriptsDir = join(dir, "scripts");
  const callerCwd = join(dir, "workspace");
  await mkdir(scriptsDir, { recursive: true });
  await mkdir(callerCwd, { recursive: true });

  const storage = new AutomationStorage(dir);
  const connection = new DaemonConnectionManager();
  const notifier = new DefaultNotificationDispatcher();
  const agentTools = new AutomationAgentTools();
  const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
  const scheduler = new AutomationScheduler(storage, runner);
  const service = new AutomationService({
    storage,
    runner,
    scheduler,
    connection,
    notifier,
    notifySubscribers: () => {},
  });

  type ToolDef = {
    name: string;
    input: { parse: (v: unknown) => unknown };
    execute: (
      input: unknown,
      ctx: { agent: { cwd: string }; paseo: PaseoApi; signal: AbortSignal },
    ) => Promise<{
      text?: string;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    }>;
  };
  let hookHandler:
    | ((payload: { request: Record<string, unknown> }, ctx: { paseo: PaseoApi }) => Promise<unknown>)
    | null = null;
  const fakeServer = {
    addHook(
      name: string,
      fn: (payload: { request: Record<string, unknown> }, ctx: { paseo: PaseoApi }) => Promise<unknown>,
    ) {
      if (name === "agent.open.before") hookHandler = fn;
      return () => {
        hookHandler = null;
      };
    },
  } as unknown as PluginServerContext;

  await storage.init();
  await storage.saveSettings({
    ...(await storage.getSettings()),
    scriptsDir,
    defaultTimeZone: "Asia/Shanghai",
    exposeToAgents: true,
  });

  const removeHook = agentTools.install(fakeServer, {
    service,
    ready: Promise.resolve(),
  });
  const fakePaseo = {} as PaseoApi;

  try {
    const opened = (await hookHandler!(
      {
        request: {
          agentId: "agent_edge_1",
          workspaceId: null,
          provider: "pi",
          cwd: callerCwd,
          reason: "create",
          purpose: "interactive",
          title: "Chat",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: fakePaseo },
    )) as { tools: ToolDef[] };
    const toolMap = new Map(opened.tools.map((tool) => [tool.name, tool]));
    const callTool = async (name: string, rawInput: Record<string, unknown>) => {
      const tool = toolMap.get(name);
      assert.ok(tool, `Missing tool ${name}`);
      const parsed = tool.input.parse(rawInput);
      return tool.execute(parsed, {
        agent: { cwd: callerCwd },
        paseo: fakePaseo,
        signal: new AbortController().signal,
      });
    };

    // 1. Anchored interval nextRunAt in automations_list & automations_get
    const anchorMs = Date.now() - 25 * 60_000;
    const anchorIso = new Date(anchorMs).toISOString();
    const intervalJob = await storage.saveJob({
      name: "Anchored Interval",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo ok",
        timeoutMs: 300_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const anchored = await storage.updateJobFields(intervalJob.id, (j) => ({
      ...j,
      lastScheduledAt: anchorIso,
    }));
    assert.ok(anchored);

    const expectedNext = getNextRunAt(
      anchored.schedule,
      new Date(),
      anchored.lastScheduledAt,
      anchored.createdAt,
    );
    assert.ok(expectedNext);
    const listRes = await callTool("automations_list", { query: "Anchored Interval" });
    const listItem = (
      listRes.structuredContent?.jobs as Array<{
        id: string;
        nextRunAt: string | null;
      }>
    )[0];
    assert.equal(listItem?.id, intervalJob.id);
    assert.equal(listItem?.nextRunAt, expectedNext.toISOString());

    const getRes = await callTool("automations_get", { jobId: intervalJob.id });
    assert.equal(getRes.structuredContent?.nextRunAt, expectedNext.toISOString());

    // 2. Atomic concurrent updates preserve both fields; updating deleted job throws instead of resurrecting
    await Promise.all([
      service.updateJobFromFlat(intervalJob.id, { notes: "Concurrent note" }),
      service.updateJobFromFlat(intervalJob.id, { group: "concurrent-group" }),
    ]);
    const afterConcurrent = await storage.getJob(intervalJob.id);
    assert.equal(afterConcurrent?.notes, "Concurrent note");
    assert.equal(afterConcurrent?.group, "concurrent-group");

    const tempJob = await service.createJobFromFlat({
      name: "Delete Race Target",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 30,
      command: "echo bye",
    });
    const [deleteOk, updateResult] = await Promise.allSettled([
      storage.deleteJob(tempJob.job.id),
      service.updateJobFromFlat(tempJob.job.id, { notes: "Should not resurrect" }),
    ]);
    assert.equal(deleteOk.status, "fulfilled");
    assert.equal(deleteOk.value, true);
    assert.equal(updateResult.status, "rejected");
    assert.match(String(updateResult.reason), /任务不存在/);
    assert.equal(await storage.getJob(tempJob.job.id), null);

    // 3. resolveSchedulePatch rejects mismatched fields without scheduleKind, and supports cron <-> interval <-> once switches
    await assert.rejects(
      () => service.updateJobFromFlat(intervalJob.id, { cron: "0 9 * * *" }),
      /scheduleKind/,
    );
    await assert.rejects(
      () => service.updateJobFromFlat(intervalJob.id, { timeZone: "UTC" }),
      /scheduleKind/,
    );
    await assert.rejects(
      () =>
        service.updateJobFromFlat(intervalJob.id, {
          runAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      /scheduleKind/,
    );

    const switchedCron = await service.updateJobFromFlat(intervalJob.id, {
      scheduleKind: "cron",
      cron: "15 8 * * *",
      timeZone: "UTC",
    });
    assert.deepEqual(switchedCron.job.schedule, {
      kind: "cron",
      expression: "15 8 * * *",
      timeZone: "UTC",
    });

    await assert.rejects(
      () => service.updateJobFromFlat(intervalJob.id, { intervalMinutes: 15 }),
      /scheduleKind/,
    );

    const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();
    const switchedOnce = await service.updateJobFromFlat(intervalJob.id, {
      scheduleKind: "once",
      runAt: futureIso,
    });
    assert.deepEqual(switchedOnce.job.schedule, { kind: "once", at: futureIso });

    const switchedBackInterval = await service.updateJobFromFlat(intervalJob.id, {
      scheduleKind: "interval",
      intervalMinutes: 45,
    });
    assert.deepEqual(switchedBackInterval.job.schedule, { kind: "interval", minutes: 45 });

    // 4. Relative cwd resolves against scriptsDir in createJobFromFlat and updateJobFromFlat
    const relScript = await service.createJobFromFlat({
      name: "Relative Cwd Script",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 15,
      command: "echo rel",
      cwd: "nested/subdir",
    });
    assert.equal(relScript.effectiveCwd, join(scriptsDir, "nested/subdir"));
    const relScriptUpdated = await service.updateJobFromFlat(relScript.job.id, {
      cwd: "other/dir",
    });
    assert.equal(relScriptUpdated.effectiveCwd, join(scriptsDir, "other/dir"));

    // 5. Agent callerCwd fallback vs explicit cwd, preRun sub-field preservation, whitespace-only clear, and mode switch
    const agentFromCaller = await callTool("automations_create", {
      name: "Agent Caller Cwd",
      mode: "agent",
      scheduleKind: "cron",
      cron: "0 10 * * *",
      prompt: "Check repo status",
      preRunCommand: "git status -s",
      preRunTimeoutMs: 30_000,
    });
    assert.equal(agentFromCaller.isError, undefined);
    const agentJob = agentFromCaller.structuredContent?.job as {
      id: string;
      agent?: { cwd?: string; preRun?: { command: string; timeoutMs: number; injectOutput: boolean } };
    };
    assert.equal(agentJob.agent?.cwd, callerCwd);
    assert.equal(agentFromCaller.structuredContent?.effectiveCwd, callerCwd);

    const agentExplicit = await callTool("automations_create", {
      name: "Agent Explicit Cwd",
      mode: "agent",
      scheduleKind: "cron",
      cron: "0 11 * * *",
      prompt: "Inspect custom dir",
      cwd: "sub-agent-dir",
      enabled: false,
    });
    assert.equal(agentExplicit.isError, undefined);
    assert.equal(
      agentExplicit.structuredContent?.effectiveCwd,
      join(scriptsDir, "sub-agent-dir"),
    );

    // Updating preRun sub-field preserves command
    const preRunSubUpdated = await service.updateJobFromFlat(agentJob.id, {
      preRunInjectOutput: false,
      preRunCwd: "gate-dir",
    });
    assert.equal(preRunSubUpdated.job.agent?.preRun?.command, "git status -s");
    assert.equal(preRunSubUpdated.job.agent?.preRun?.injectOutput, false);
    assert.equal(preRunSubUpdated.job.agent?.preRun?.cwd, "gate-dir");
    assert.equal(preRunSubUpdated.job.agent?.preRun?.timeoutMs, 30_000);

    // Whitespace-only preRunCommand clears preRun cleanly
    const preRunCleared = await service.updateJobFromFlat(agentJob.id, {
      preRunCommand: "   ",
    });
    assert.equal(preRunCleared.job.agent?.preRun, undefined);

    // Mode switch script <-> agent
    const toAgent = await service.updateJobFromFlat(relScript.job.id, {
      mode: "agent",
      prompt: "Now an agent job",
    });
    assert.equal(toAgent.job.mode, "agent");
    assert.equal(toAgent.job.script, undefined);
    assert.equal(toAgent.job.agent?.prompt, "Now an agent job");

    const backToScript = await service.updateJobFromFlat(relScript.job.id, {
      mode: "script",
      command: "echo back",
    });
    assert.equal(backToScript.job.mode, "script");
    assert.equal(backToScript.job.agent, undefined);
    assert.equal(backToScript.job.script?.command, "echo back");

    // 6. listJobs filters (enabled, mode, query) & unknown IDs on get/delete
    const pausedOnly = await service.listJobs({ enabled: false });
    assert.deepEqual(
      pausedOnly.map((item) => item.job.name),
      ["Agent Explicit Cwd"],
    );
    const agentModeOnly = await service.listJobs({ mode: "agent" });
    assert.equal(agentModeOnly.length, 2);
    const queried = await service.listJobs({ query: "Check repo status" });
    assert.deepEqual(
      queried.map((item) => item.job.id),
      [agentJob.id],
    );

    const unknownGet = await callTool("automations_get", { jobId: "job_missing_id" });
    assert.equal(unknownGet.isError, true);
    const unknownDelete = await callTool("automations_delete", { jobId: "job_missing_id" });
    assert.equal(unknownDelete.isError, true);

    // 7. automations_run_now on a busy job returns async: false without polling guidance
    const busyJob = await service.createJobFromFlat({
      name: "Busy Sleeper",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "sleep 15",
    });
    const firstTrigger = await callTool("automations_run_now", { jobId: busyJob.job.id });
    assert.equal(firstTrigger.structuredContent?.async, true);
    const firstRunId = (firstTrigger.structuredContent?.run as { id: string }).id;

    const secondTrigger = await callTool("automations_run_now", { jobId: busyJob.job.id });
    assert.equal(secondTrigger.isError, undefined);
    assert.equal(secondTrigger.structuredContent?.async, false);
    const secondRun = secondTrigger.structuredContent?.run as {
      status: string;
      skipReason?: string;
    };
    assert.equal(secondRun.status, "skipped");
    assert.equal(secondRun.skipReason, "busy");
    assert.doesNotMatch(secondTrigger.text ?? "", /automations_run_log/);

    await service.cancelRun(busyJob.job.id, firstRunId);
  } finally {
    removeHook();
    await scheduler.stop();
    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("default-scheduler edge cases: disabled provider, disabled paseoTools, mcp.enabled false, fallback snippet, custom config-only provider, empty restore", () => {
  // 1. Disabled provider with leftover disabled native tools stays inactive, allows restore & takeover
  const disabledProviderStatus = inspectDefaultSchedulerStatus(
    {
      mcp: { enabled: true, injectIntoAgents: true },
      providers: {
        claude: {
          enabled: false,
          paseoTools: { disabledTools: [...NATIVE_SCHEDULE_TOOLS] },
        },
        pi: { enabled: true },
      },
    },
    [
      { provider: "pi", label: "Pi", enabled: true, status: "ready" },
      { provider: "claude", label: "Claude", enabled: false, status: "unavailable" },
    ],
  );
  assert.equal(disabledProviderStatus.state, "inactive");
  assert.equal(disabledProviderStatus.hasAnyDisabledNativeTools, true);
  assert.equal(disabledProviderStatus.canApplyTakeover, true);

  // 2. Provider with paseoTools.enabled === false yields isTakenOver: false, hasDisabledPaseoToolsProvider: true,
  //    canApplyTakeover: false once enabled-paseoTools providers are covered, and patch preserves enabled: false
  const disabledToolsConfig = {
    mcp: { enabled: true, injectIntoAgents: true },
    providers: {
      pi: {
        enabled: true,
        paseoTools: { disabledTools: [...NATIVE_SCHEDULE_TOOLS] },
      },
      codex: {
        enabled: true,
        paseoTools: { enabled: false, disabledTools: ["create_terminal"] },
      },
    },
  };
  const disabledToolsEntries = [
    { provider: "pi", label: "Pi", enabled: true, status: "ready" },
    { provider: "codex", label: "Codex", enabled: true, status: "ready" },
  ];
  const disabledToolsStatus = inspectDefaultSchedulerStatus(
    disabledToolsConfig,
    disabledToolsEntries,
  );
  const codexStatus = disabledToolsStatus.providers.find((p) => p.providerId === "codex");
  assert.equal(codexStatus?.isTakenOver, false);
  assert.equal(codexStatus?.paseoToolsEnabled, false);
  assert.equal(disabledToolsStatus.hasDisabledPaseoToolsProvider, true);
  assert.equal(disabledToolsStatus.canApplyTakeover, false);

  const patchPreservingDisabled = buildEnableDefaultSchedulerPatch(
    disabledToolsConfig,
    disabledToolsEntries,
  );
  assert.equal(patchPreservingDisabled.providers?.codex?.paseoTools.enabled, false);
  assert.equal(
    patchPreservingDisabled.providers?.codex?.paseoTools.disabledTools.includes("create_terminal"),
    true,
  );

  // 3. mcp.enabled === false with injectIntoAgents: true -> mcp_disabled & canApplyTakeover: false
  const mcpServerOffStatus = inspectDefaultSchedulerStatus(
    {
      mcp: { enabled: false, injectIntoAgents: true },
      providers: { pi: { enabled: true } },
    },
    [{ provider: "pi", label: "Pi", enabled: true, status: "ready" }],
  );
  assert.equal(mcpServerOffStatus.mcpEnabled, false);
  assert.equal(mcpServerOffStatus.state, "mcp_disabled");
  assert.equal(mcpServerOffStatus.canApplyTakeover, false);

  // 4. Empty active providers uses ["pi", "claude", "codex"] fallback snippet
  const emptyActiveStatus = inspectDefaultSchedulerStatus(
    {
      mcp: { enabled: true, injectIntoAgents: true },
      providers: { claude: { enabled: false } },
    },
    [{ provider: "claude", label: "Claude", enabled: false, status: "unavailable" }],
  );
  const fallbackSnippet = JSON.parse(emptyActiveStatus.configSnippet) as {
    agents: { providers: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(fallbackSnippet.agents.providers), ["pi", "claude", "codex"]);

  // 5. Config-only custom provider is detected even when absent from snapshot
  const customOnlyStatus = inspectDefaultSchedulerStatus(
    {
      mcp: { enabled: true, injectIntoAgents: true },
      providers: {
        "my-custom-cli": { enabled: true },
      },
    },
    [],
  );
  assert.deepEqual(
    customOnlyStatus.providers.map((p) => p.providerId),
    ["my-custom-cli"],
  );
  assert.equal(customOnlyStatus.canApplyTakeover, true);

  // 6. buildRestoreNativeSchedulesPatch returns {} when no native tools are disabled
  const emptyRestore = buildRestoreNativeSchedulesPatch(
    {
      mcp: { enabled: true, injectIntoAgents: true },
      providers: {
        pi: { enabled: true, paseoTools: { disabledTools: ["create_terminal"] } },
      },
    },
    [{ provider: "pi", label: "Pi", enabled: true, status: "ready" }],
  );
  assert.deepEqual(emptyRestore, {});
});

test("invalid cron timeZone returns null/false, near-past once job fires, and expired once job auto-disables", async () => {
  // Invalid timeZone must not silently fall back to UTC
  assert.equal(
    matchesCronAt("0 7 * * *", "Invalid/TimeZone", new Date("2026-11-25T07:00:00.000Z")),
    false,
  );
  assert.equal(
    getNextRunAt(
      { kind: "cron", expression: "0 7 * * *", timeZone: "Invalid/TimeZone" },
      new Date("2026-11-25T06:55:00.000Z"),
    ),
    null,
  );
  assert.equal(
    getMostRecentDueAt(
      { kind: "cron", expression: "0 7 * * *", timeZone: "Invalid/TimeZone" },
      new Date("2026-11-25T07:05:00.000Z"),
      new Date("2026-11-25T06:00:00.000Z"),
      720,
    ),
    null,
  );

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-review-fixes-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    // Job 1: corrupted invalid timezone should not break subsequent jobs in tick
    const badTzJob = await storage.saveJob({
      name: "Bad TZ Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 7 * * *", timeZone: "Invalid/TimeZone" },
      script: {
        command: `echo "should not run"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(badTzJob.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-26T06:00:00.000Z",
      lastScheduledAt: null,
    }));

    // Job 2: near-past once job whose target time is 20s before createdAt (lastScheduledAt === null)
    const now = new Date("2026-11-26T09:00:30.000Z");
    const nearPastOnce = await storage.saveJob({
      name: "Near-Past Once",
      enabled: true,
      mode: "script",
      schedule: { kind: "once", at: "2026-11-26T09:00:00.000Z" },
      script: {
        command: `echo "once fired"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(nearPastOnce.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-26T09:00:20.000Z",
      lastScheduledAt: null,
    }));

    // Job 3: Expired once job past catchUpWindowMinutes (default 720m = 12h)
    const expiredOnce = await storage.saveJob({
      name: "Expired Once",
      enabled: true,
      mode: "script",
      schedule: { kind: "once", at: "2026-11-25T08:00:00.000Z" },
      script: {
        command: `echo "should expire"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    await scheduler.tick(now);

    const badTzRuns = await storage.queryRuns({ jobId: badTzJob.id, filter: "all", limit: 10 });
    assert.equal(badTzRuns.runs.length, 0);

    const nearPastRuns = await storage.queryRuns({
      jobId: nearPastOnce.id,
      filter: "all",
      limit: 10,
    });
    assert.equal(nearPastRuns.runs.length, 1);
    const finishedNearPast = await waitForRunCompletion(
      storage,
      nearPastOnce.id,
      nearPastRuns.runs[0]!.id,
    );
    assert.equal(finishedNearPast.status, "success");
    assert.equal((await storage.getJob(nearPastOnce.id))?.enabled, false);

    const expiredJobAfter = await storage.getJob(expiredOnce.id);
    assert.equal(expiredJobAfter?.enabled, false);
    const expiredRuns = await storage.queryRuns({
      jobId: expiredOnce.id,
      filter: "all",
      limit: 10,
    });
    assert.equal(expiredRuns.runs.length, 1);
    assert.equal(expiredRuns.runs[0]?.status, "skipped");
    assert.equal(expiredRuns.runs[0]?.skipReason, "expired");

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("cancelRun waits for normal script exit before releasing slot and keeps running status while SIGTERM-trapping process exits", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-cancel-race-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    // 1. Normal script: cancelRun waits for exit so immediate re-run launches cleanly (not busy)
    const normalJob = await storage.saveJob({
      name: "Cancelable Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `sleep 30`,
        timeoutMs: 60_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const firstRun = await scheduler.runJobNow(normalJob);
    assert.equal(firstRun.status, "running");
    await new Promise((r) => setTimeout(r, 80));

    const cancelledFirst = await runner.cancelRun(normalJob.id, firstRun.id);
    assert.equal(cancelledFirst.status, "cancelled");

    const immediateRerun = await scheduler.runJobNow(normalJob);
    assert.equal(
      immediateRerun.status,
      "running",
      "Immediate re-run after cancelRun must not hit busy skip",
    );
    await runner.cancelRun(normalJob.id, immediateRerun.id);

    // 2. SIGTERM-trapping script that takes ~1.9s to exit (> 1.5s grace window):
    //    cancelRun must keep status="running" until process actually finishes, then finalize to "cancelled"
    const readySentinel = join(tempDir, "stubborn.ready");
    const stubbornJob = await storage.saveJob({
      name: "Stubborn Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'const fs = require("node:fs"); process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1900)); fs.writeFileSync(${JSON.stringify(readySentinel)}, "ready"); setInterval(() => {}, 1000);'`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const stubbornRun = await scheduler.runJobNow(stubbornJob);
    const sentinelDeadline = Date.now() + 5_000;
    while (Date.now() < sentinelDeadline) {
      const ready = await readFile(readySentinel, "utf8").catch(() => null);
      if (ready === "ready") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      await readFile(readySentinel, "utf8").catch(() => null),
      "ready",
      "Stubborn script must register SIGTERM handler before cancelRun",
    );

    const midCancel = await runner.cancelRun(stubbornJob.id, stubbornRun.id);
    assert.equal(
      midCancel.status,
      "running",
      "While process is still trapping SIGTERM, run must stay running to match active lock",
    );

    const finalized = await waitForRunCompletion(storage, stubbornJob.id, stubbornRun.id, 6000);
    assert.equal(finalized.status, "cancelled");

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("agentHandle.reload() on cancel and timeout does not re-inject automation_notify or SILENT_IDLE_PROMPT", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-reload-no-reinject-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const agentTools = new AutomationAgentTools();

    let capturedHook:
      | ((
          input: {
            request: {
              purpose: string;
              labels?: Record<string, string>;
              tools: Array<{ name: string; execute: (input: { title?: string; message: string }) => unknown }>;
              appendSystemPrompt?: string[];
            };
          },
          context: { paseo: PaseoApi },
        ) => Promise<
          | {
              tools: Array<{ name: string; execute: (input: { title?: string; message: string }) => unknown }>;
              appendSystemPrompt?: string[];
            }
          | undefined
        >)
      | null = null;

    const fakeServer = {
      addHook: (name: string, fn: typeof capturedHook) => {
        if (name === "agent.open.before") {
          capturedHook = fn;
        }
        return () => {
          capturedHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const removeHook = agentTools.install(fakeServer);
    assert.ok(capturedHook);

    let mode: "timeout" | "cancel" = "timeout";
    const reloadHookResults: Array<unknown> = [];
    let releaseWait: (() => void) | null = null;

    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: makeMockWorkspaces(async (opts: { labels?: Record<string, string> }) => {
        // Initial turn open SHOULD inject automation_notify + silent prompt
        const initialOpen = await capturedHook!(
          { request: { purpose: "turn", labels: opts.labels, tools: [] } },
          { paseo: mockApi },
        );
        assert.ok(initialOpen, "Initial agent open should inject tool");
        const notifyTool = initialOpen.tools.find((t) => t.name === "automation_notify");
        assert.ok(notifyTool);
        notifyTool.execute({ title: "Pre-abort", message: "Captured before reload" });

        return {
          id: `agent_${mode}`,
          reload: async () => {
            // Simulate Paseo firing agent.open.before during reload()
            const reloadRes = await capturedHook!(
              { request: { purpose: "turn", labels: opts.labels, tools: [] } },
              { paseo: mockApi },
            );
            reloadHookResults.push(reloadRes);
            releaseWait?.();
            return null;
          },
          waitForFinish: async () => {
            if (mode === "timeout") {
              return { status: "timeout", final: null, error: null, lastMessage: null };
            }
            await new Promise<void>((resolve) => {
              releaseWait = resolve;
            });
            return { status: "idle", final: null, error: null, lastMessage: null };
          },
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    const job = await storage.saveJob({
      name: "Reload Guard Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Check inbox",
        silentWhenIdle: true,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });

    // 1. Timeout path triggers reload() -> must NOT re-inject
    mode = "timeout";
    const timeoutRun = await scheduler.runJobNow(job);
    const finishedTimeout = await waitForRunCompletion(storage, job.id, timeoutRun.id);
    assert.equal(finishedTimeout.status, "failed");
    assert.equal(reloadHookResults.length, 1);
    assert.equal(
      reloadHookResults[0],
      undefined,
      "reload() on timeout must not re-inject automation_notify or SILENT_IDLE_PROMPT",
    );

    // 2. Cancel path triggers reload() -> must NOT re-inject
    mode = "cancel";
    const cancelRun = await scheduler.runJobNow(job);
    const waitStart = Date.now();
    while (!releaseWait && Date.now() - waitStart < 3_000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(releaseWait, "Agent should reach waitForFinish before cancel");
    const cancelled = await runner.cancelRun(job.id, cancelRun.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(reloadHookResults.length, 2);
    assert.equal(
      reloadHookResults[1],
      undefined,
      "reload() on cancel must not re-inject automation_notify or SILENT_IDLE_PROMPT",
    );

    removeHook();
    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduler TOCTOU concurrent pause or reschedule during tick does not launch or overwrite job", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-toctou-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    const now = new Date("2026-11-26T09:00:30.000Z");

    // Job 1: due cron job that gets paused concurrently after listJobs()
    const pausedDuringTick = await storage.saveJob({
      name: "Paused Mid-Tick",
      enabled: true,
      mode: "script",
      schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" },
      script: {
        command: `echo "should not launch"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(pausedDuringTick.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-26T08:00:00.000Z",
      lastScheduledAt: null,
    }));

    // Job 2: due once job that gets rescheduled to the future concurrently after listJobs()
    const rescheduledOnce = await storage.saveJob({
      name: "Rescheduled Mid-Tick",
      enabled: true,
      mode: "script",
      schedule: { kind: "once", at: "2026-11-26T09:00:00.000Z" },
      script: {
        command: `echo "should not fire old slot"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(rescheduledOnce.id, (cur) => ({
      ...cur,
      createdAt: "2026-11-26T08:00:00.000Z",
      lastScheduledAt: null,
    }));

    // Job 3: expired once job that gets rescheduled to the future concurrently after listJobs()
    const revivedExpiredOnce = await storage.saveJob({
      name: "Revived Expired Once",
      enabled: true,
      mode: "script",
      schedule: { kind: "once", at: "2026-11-25T08:00:00.000Z" },
      script: {
        command: `echo "should not expire"`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    // Simulate concurrent user mutations arriving right after scheduler.runTick reads listJobs()
    const origListJobs = storage.listJobs.bind(storage);
    let injectedRace = false;
    storage.listJobs = async () => {
      const snapshot = await origListJobs();
      if (!injectedRace) {
        injectedRace = true;
        await storage.updateJobFields(pausedDuringTick.id, (cur) => ({
          ...cur,
          enabled: false,
        }));
        await storage.updateJobFields(rescheduledOnce.id, (cur) => ({
          ...cur,
          schedule: { kind: "once", at: "2026-11-27T09:00:00.000Z" },
        }));
        await storage.updateJobFields(revivedExpiredOnce.id, (cur) => ({
          ...cur,
          schedule: { kind: "once", at: "2026-11-27T10:00:00.000Z" },
        }));
      }
      return snapshot;
    };

    await scheduler.tick(now);

    const pausedAfter = await storage.getJob(pausedDuringTick.id);
    assert.equal(pausedAfter?.enabled, false);
    assert.equal(pausedAfter?.lastScheduledAt, null);
    assert.equal(
      (await storage.queryRuns({ jobId: pausedDuringTick.id, filter: "all", limit: 10 })).runs
        .length,
      0,
    );

    const rescheduledAfter = await storage.getJob(rescheduledOnce.id);
    assert.equal(rescheduledAfter?.enabled, true);
    assert.equal(rescheduledAfter?.lastScheduledAt, null);
    assert.equal(
      (await storage.queryRuns({ jobId: rescheduledOnce.id, filter: "all", limit: 10 })).runs
        .length,
      0,
    );

    const revivedAfter = await storage.getJob(revivedExpiredOnce.id);
    assert.equal(revivedAfter?.enabled, true);
    assert.equal(
      (await storage.queryRuns({ jobId: revivedExpiredOnce.id, filter: "all", limit: 10 })).runs
        .length,
      0,
    );

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("signal-terminated script and preRun gate fail with exitCode null and signal info even when skipExitCodes includes 1", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-signal-exit-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);

    const killSelfCmd = `exec ${JSON.stringify(process.execPath)} -e 'process.kill(process.pid, "SIGKILL")'`;

    const scriptJob = await storage.saveJob({
      name: "Killed Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: killSelfCmd,
        timeoutMs: 10_000,
        skipExitCodes: [1, 2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const scriptRun = await scheduler.runJobNow(scriptJob);
    const finishedScript = await waitForRunCompletion(storage, scriptJob.id, scriptRun.id);
    assert.equal(finishedScript.status, "failed");
    assert.equal(finishedScript.exitCode, null);
    assert.match(finishedScript.error ?? "", /SIGKILL/);
    assert.match(finishedScript.summary ?? "", /SIGKILL/);

    const agentJob = await storage.saveJob({
      name: "Killed PreRun Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Never reached because preRun was killed by signal",
        preRun: {
          command: killSelfCmd,
          skipExitCodes: [1, 2],
          injectOutput: true,
          timeoutMs: 10_000,
        },
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });

    const agentRun = await scheduler.runJobNow(agentJob);
    const finishedAgent = await waitForRunCompletion(storage, agentJob.id, agentRun.id);
    assert.equal(finishedAgent.status, "failed");
    assert.equal(finishedAgent.exitCode, null);
    assert.match(finishedAgent.error ?? "", /SIGKILL/);
    assert.match(finishedAgent.summary ?? "", /SIGKILL/);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runner.cancelRun transitions a stranded running record in storage to cancelled", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-stranded-cancel-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});

    const job = await storage.saveJob({
      name: "Stranded Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `echo ok`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const startedAt = new Date(Date.now() - 5_000).toISOString();
    await storage.upsertRun({
      id: "run_stranded_1",
      jobId: job.id,
      jobName: job.name,
      mode: "script",
      trigger: "manual",
      scheduledFor: startedAt,
      startedAt,
      endedAt: null,
      durationMs: null,
      status: "running",
      exitCode: null,
      agentId: null,
      summary: "正在运行脚本…",
      resultText: null,
      error: null,
      notified: false,
      readAt: null,
    });

    const cancelled = await runner.cancelRun(job.id, "run_stranded_1");
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.endedAt);
    assert.ok(typeof cancelled.durationMs === "number" && cancelled.durationMs >= 0);

    const stored = await storage.getRun(job.id, "run_stranded_1");
    assert.equal(stored?.status, "cancelled");
    assert.equal(stored?.endedAt, cancelled.endedAt);

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveScriptCommand prefers explicit cwd over scriptsDir and executes project-local scripts & preRun gates", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-cwd-resolve-"));
  try {
    const scriptsDir = join(tempDir, "shared-scripts");
    const projectDir = join(tempDir, "my project");
    await mkdir(join(scriptsDir), { recursive: true });
    await mkdir(join(projectDir, "scripts"), { recursive: true });

    const sharedScript = join(scriptsDir, "shared.sh");
    await writeFile(sharedScript, "#!/bin/sh\necho from-shared\n", { mode: 0o755 });

    const localGate = join(projectDir, "scripts", "gate.sh");
    await writeFile(localGate, "#!/bin/sh\nexit 2\n", { mode: 0o755 });

    const localTask = join(projectDir, "scripts", "task.sh");
    await writeFile(localTask, "#!/bin/sh\necho from-project:$1\n", { mode: 0o755 });

    // Dot-relative paths always resolve against explicit cwd
    assert.equal(
      resolveScriptCommand("./scripts/task.sh hi", scriptsDir, true, projectDir),
      `'${localTask}' hi`,
    );
    assert.equal(
      resolveScriptCommand("./scripts/missing.sh", scriptsDir, true, projectDir),
      `'${join(projectDir, "scripts/missing.sh")}'`,
    );
    // Relative path with slash resolves against cwd when present there
    assert.equal(
      resolveScriptCommand("scripts/task.sh hi", scriptsDir, true, projectDir),
      `'${localTask}' hi`,
    );
    // Bare script filename falls back to scriptsDir when not present in cwd
    assert.equal(
      resolveScriptCommand("shared.sh", scriptsDir, true, projectDir),
      sharedScript,
    );

    const storage = new AutomationStorage(tempDir);
    await storage.init();
    await storage.saveSettings({
      ...(await storage.getSettings()),
      scriptsDir,
    });
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);

    // Script job with explicit projectDir cwd running ./scripts/task.sh
    const scriptJob = await storage.saveJob({
      name: "Project Local Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "./scripts/task.sh ok",
        cwd: projectDir,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const scriptRun = await scheduler.runJobNow(scriptJob);
    const finishedScript = await waitForRunCompletion(storage, scriptJob.id, scriptRun.id);
    assert.equal(finishedScript.status, "success");
    assert.equal(finishedScript.resultText?.trim(), "from-project:ok");

    // Agent job with explicit projectDir cwd and ./scripts/gate.sh preRun returning exit 2
    const agentJob = await storage.saveJob({
      name: "Project Local PreRun",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Should be skipped by project-local preRun gate",
        cwd: projectDir,
        preRun: {
          command: "./scripts/gate.sh",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const agentRun = await scheduler.runJobNow(agentJob);
    const finishedAgent = await waitForRunCompletion(storage, agentJob.id, agentRun.id);
    assert.equal(finishedAgent.status, "skipped");
    assert.equal(finishedAgent.skipReason, "pre_run_exit_2");

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("AutomationService rejects cross-mode fields and invalid agent timeoutMs in flat create/update", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-flat-mode-check-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });

    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Bad Script With Agent Field",
          mode: "script",
          scheduleKind: "interval",
          intervalMinutes: 60,
          command: "echo hi",
          silentWhenIdle: true,
        }),
      /Agent 专属字段.*silentWhenIdle/,
    );

    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Bad Agent With Script Field",
          mode: "agent",
          scheduleKind: "interval",
          intervalMinutes: 60,
          prompt: "Check status",
          command: "echo hi",
        }),
      /脚本专属字段.*command/,
    );

    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Agent Too Short Timeout",
          mode: "agent",
          scheduleKind: "interval",
          intervalMinutes: 60,
          prompt: "Check status",
          timeoutMs: 2000,
        }),
      /5000/,
    );

    const { job: agentJob } = await service.createJobFromFlat({
      name: "Valid Agent Job",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Check status",
    });

    // Updating agent job with script-only field without mode: "script" must fail
    await assert.rejects(
      () => service.updateJobFromFlat(agentJob.id, { command: "echo hi" }),
      /mode: "script"/,
    );

    // Explicit mode switch succeeds
    const { job: switched } = await service.updateJobFromFlat(agentJob.id, {
      mode: "script",
      command: "echo hi",
    });
    assert.equal(switched.mode, "script");
    assert.equal(switched.script?.command, "echo hi");

    // Now updating script job with agent-only field without mode: "agent" must fail
    await assert.rejects(
      () => service.updateJobFromFlat(switched.id, { preRunCommand: "./gate.sh" }),
      /mode: "agent"/,
    );

    // Blank optional strings and empty arg lists normalize to undefined; schema defaults apply.
    const { job: blankAgent } = await service.createJobFromFlat({
      name: "  Blank Overrides  ",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Check status",
      provider: "  ",
      model: "",
      thinking: "",
      preRunCommand: "./gate.sh",
      preRunCwd: " ",
    });
    assert.equal(blankAgent.name, "Blank Overrides");
    assert.equal(blankAgent.agent?.provider, undefined);
    assert.equal(blankAgent.agent?.model, undefined);
    assert.equal(blankAgent.agent?.preRun?.cwd, undefined);
    assert.equal(blankAgent.agent?.preRun?.timeoutMs, 120_000);
    assert.deepEqual(blankAgent.agent?.preRun?.skipExitCodes, [2]);
    assert.equal(blankAgent.agent?.timeoutMs, 600_000);

    const { job: emptyArgs } = await service.createJobFromFlat({
      name: "Empty Args",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "echo hi",
      args: [],
    });
    assert.equal(emptyArgs.script?.args, undefined);
    assert.equal(emptyArgs.script?.timeoutMs, 300_000);
    const { job: withArgs } = await service.updateJobFromFlat(emptyArgs.id, { args: ["--x"] });
    assert.deepEqual(withArgs.script?.args, ["--x"]);
    const { job: clearedArgs } = await service.updateJobFromFlat(emptyArgs.id, { args: [] });
    assert.equal(clearedArgs.script?.args, undefined);
    await assert.rejects(
      () => service.updateJobFromFlat(emptyArgs.id, { name: "   " }),
      /任务名称不能为空/,
    );

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("automation_notify rejects whitespace-only message", async () => {
  const agentTools = new AutomationAgentTools();
  let hookHandler:
    | ((
        payload: {
          request: {
            purpose: string;
            background: boolean;
            labels?: Record<string, string>;
            tools: Array<{ name: string; input: { safeParse: (v: unknown) => { success: boolean } } }>;
            appendSystemPrompt?: string[];
          };
        },
        context: { paseo: PaseoApi },
      ) => Promise<unknown>)
    | null = null;

  const fakeServer = {
    addHook(_name: string, fn: typeof hookHandler) {
      hookHandler = fn;
      return () => {};
    },
  } as unknown as PluginServerContext;

  agentTools.install(fakeServer);
  agentTools.registerRun("run_ws_1", { silentWhenIdle: true });

  const result = (await hookHandler!(
    {
      request: {
        purpose: "automation",
        background: true,
        labels: { [AUTOMATION_RUN_LABEL]: "run_ws_1" },
        tools: [],
      },
    },
    { paseo: {} as PaseoApi },
  )) as { tools: Array<{ name: string; input: { safeParse: (v: unknown) => { success: boolean } } }> };

  const notifyTool = result.tools.find((t) => t.name === "automation_notify");
  assert.ok(notifyTool);
  assert.equal(notifyTool.input.safeParse({ message: "   \n\t  " }).success, false);
  assert.equal(notifyTool.input.safeParse({ message: "  Alert!  " }).success, true);

  agentTools.clearRun("run_ws_1");
});

test("getMostRecentDueAt backward jump matches brute-force scan across DST transitions and 7-day windows", () => {
  function bruteForceDueAt(
    expression: string,
    timeZone: string,
    now: Date,
    since: Date,
    catchUpWindowMinutes: number,
  ): Date | null {
    const nowMinMs = Math.floor(now.getTime() / 60_000) * 60_000;
    const windowFloorMs = nowMinMs - Math.max(0, catchUpWindowMinutes) * 60_000;
    const minScanMs = Math.max(
      windowFloorMs,
      Math.floor(since.getTime() / 60_000) * 60_000 + 60_000,
    );
    for (let cursorMs = nowMinMs; cursorMs >= minScanMs; cursorMs -= 60_000) {
      const candidate = new Date(cursorMs);
      if (matchesCronAt(expression, timeZone, candidate)) {
        return candidate;
      }
    }
    return null;
  }

  const cases: Array<{
    label: string;
    expression: string;
    timeZone: string;
    now: string;
    since: string;
    windowMin: number;
  }> = [
    {
      label: "7-day weekly cron catch-up",
      expression: "15 7 * * 1",
      timeZone: "Asia/Shanghai",
      now: "2026-11-27T11:30:00+08:00",
      since: "2026-11-18T00:00:00+08:00",
      windowMin: 10_080,
    },
    {
      label: "US spring-forward DST (23h day)",
      expression: "30 1 * * *",
      timeZone: "America/New_York",
      now: "2026-03-08T15:42:00-04:00",
      since: "2026-03-07T00:00:00-05:00",
      windowMin: 2880,
    },
    {
      label: "US fall-back DST (25h day, previous day target)",
      expression: "59 23 31 10 *",
      timeZone: "America/New_York",
      now: "2026-11-01T15:42:00-05:00",
      since: "2026-10-30T00:00:00-04:00",
      windowMin: 2880,
    },
    {
      label: "US fall-back DST (second 01:30 match)",
      expression: "30 1 * * *",
      timeZone: "America/New_York",
      now: "2026-11-01T04:10:00-05:00",
      since: "2026-10-31T23:00:00-04:00",
      windowMin: 720,
    },
    {
      label: "Lord Howe 30-min spring-forward DST",
      expression: "45 1 * * *",
      timeZone: "Australia/Lord_Howe",
      now: "2026-10-04T02:50:00+11:00",
      since: "2026-10-03T00:00:00+10:30",
      windowMin: 1440,
    },
    {
      label: "No match inside 7-day window",
      expression: "0 9 1 1 *",
      timeZone: "Asia/Shanghai",
      now: "2026-11-27T11:30:00+08:00",
      since: "2026-11-18T00:00:00+08:00",
      windowMin: 10_080,
    },
  ];

  for (const tc of cases) {
    const now = new Date(tc.now);
    const since = new Date(tc.since);
    const actual = getMostRecentDueAt(
      { kind: "cron", expression: tc.expression, timeZone: tc.timeZone },
      now,
      since,
      tc.windowMin,
    );
    const expected = bruteForceDueAt(tc.expression, tc.timeZone, now, since, tc.windowMin);
    assert.equal(actual?.toISOString() ?? null, expected?.toISOString() ?? null, tc.label);
  }

  assert.equal(
    isSameScheduleRule(
      { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
      { timeZone: "Asia/Shanghai", expression: "0 9 * * *", kind: "cron" },
    ),
    true,
  );
  assert.equal(
    isSameScheduleRule(
      { kind: "interval", minutes: 30 },
      { kind: "interval", minutes: 60 },
    ),
    false,
  );
});

test("getNextRunAt handles non-hourly/midnight DST jumps and formatters handle cross-year & timezone ISO", () => {
  function bruteNextAt(expression: string, timeZone: string, after: Date): Date | null {
    const startMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
    const limitMs = startMs + 7 * 24 * 3600_000;
    for (let cursorMs = startMs; cursorMs <= limitMs; cursorMs += 60_000) {
      const candidate = new Date(cursorMs);
      if (matchesCronAt(expression, timeZone, candidate)) return candidate;
    }
    return null;
  }

  const dstCases: Array<{ label: string; expression: string; timeZone: string; after: string }> = [
    {
      label: "Pacific/Chatham spring-forward (:45 jump)",
      expression: "50 3 * * *",
      timeZone: "Pacific/Chatham",
      after: "2026-09-26T13:25:00.000Z",
    },
    {
      label: "Pacific/Chatham fall-back (:45 repeat)",
      expression: "50 2 * * *",
      timeZone: "Pacific/Chatham",
      after: "2026-04-04T13:30:00.000Z",
    },
    {
      label: "Australia/Lord_Howe 30-min spring-forward",
      expression: "35 2 * * *",
      timeZone: "Australia/Lord_Howe",
      after: "2026-10-03T15:10:00.000Z",
    },
    {
      label: "America/Havana midnight spring-forward",
      expression: "5 1 * * *",
      timeZone: "America/Havana",
      after: "2026-03-08T04:10:00.000Z",
    },
  ];

  for (const tc of dstCases) {
    const after = new Date(tc.after);
    const actual = getNextRunAt(
      { kind: "cron", expression: tc.expression, timeZone: tc.timeZone },
      after,
    );
    const expected = bruteNextAt(tc.expression, tc.timeZone, after);
    assert.equal(actual?.toISOString() ?? null, expected?.toISOString() ?? null, tc.label);
  }

  const decLastYear = "2025-12-31T10:00:00+08:00";
  const janThisYear = new Date("2026-01-05T10:00:00+08:00");
  assert.equal(
    formatRelativeTime(decLastYear, janThisYear, "Asia/Shanghai", "zh-CN"),
    "2025年12月31日 10:00",
  );
  assert.equal(
    formatRelativeTime(decLastYear, janThisYear, "Asia/Shanghai", "en"),
    "Dec 31, 2025 10:00",
  );

  const shanghaiIso = formatIsoInTimeZone(
    new Date("2026-11-28T04:00:00.000Z"),
    "Asia/Shanghai",
  );
  assert.equal(shanghaiIso, "2026-11-28T12:00:00+08:00");
  assert.equal(validateOnceTimestamp(shanghaiIso, { allowPast: true }).ok, true);
  assert.equal(
    formatIsoInTimeZone(new Date("2026-11-28T04:00:00.000Z"), "UTC"),
    "2026-11-28T04:00:00Z",
  );
});

test("service/storage enforce whitespace validation, orphan preRun check, maxRunsPerJob pruning, and resolveScriptsDir", async () => {
  assert.equal(resolveScriptsDir("Automation/scripts"), join(homedir(), "Automation/scripts"));
  assert.equal(resolveScriptsDir("~/my-scripts"), join(homedir(), "my-scripts"));
  assert.equal(resolveScriptsDir("/tmp/scripts"), "/tmp/scripts");

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-validation-prune-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: new DaemonConnectionManager(),
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    assert.throws(
      () =>
        validateJobDraft({
          name: "   ",
          enabled: true,
          mode: "script",
          schedule: { kind: "interval", minutes: 60 },
          script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
          notifyPolicy: "history_only",
        }),
      /任务名称不能为空/,
    );

    await assert.rejects(
      () =>
        service.saveJob({
          name: "Blank PreRun",
          enabled: true,
          mode: "agent",
          schedule: { kind: "interval", minutes: 60 },
          agent: {
            prompt: "hi",
            preRun: { command: "   ", timeoutMs: 10_000, skipExitCodes: [2], injectOutput: true },
            silentWhenIdle: false,
            timeoutMs: 10_000,
          },
          notifyPolicy: "history_only",
        }),
      /前置门禁命令不能为空/,
    );

    const { job: agentJob } = await service.createJobFromFlat({
      name: "  Agent Trim Test  ",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "  Check status  ",
      notes: "   ",
    });
    assert.equal(agentJob.name, "Agent Trim Test");
    assert.equal(agentJob.agent?.prompt, "Check status");
    assert.equal(agentJob.notes, undefined);

    await assert.rejects(
      () => service.updateJobFromFlat(agentJob.id, { preRunTimeoutMs: 60_000 }),
      /preRunCommand/,
    );

    const { job: clearedPreRun } = await service.updateJobFromFlat(agentJob.id, {
      preRunCommand: "",
      preRunTimeoutMs: 60_000,
    });
    assert.equal(clearedPreRun.agent?.preRun, undefined);

    const currentSettings = await storage.getSettings();
    await assert.rejects(
      () => service.updateSettings({ ...currentSettings, scriptsDir: "   " }),
      /默认脚本目录不能为空/,
    );

    // Populate 15 runs + log files, then lower maxRunsPerJob to 10 and assert immediate pruning
    const { job: scriptJob } = await service.createJobFromFlat({
      name: "Prune History Job",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "echo ok",
    });
    const baseMs = Date.parse("2026-11-27T00:00:00.000Z");
    const runIds: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const runId = `run_prune_${i}`;
      runIds.push(runId);
      const ts = new Date(baseMs + i * 60_000).toISOString();
      await storage.upsertRun({
        id: runId,
        jobId: scriptJob.id,
        jobName: scriptJob.name,
        mode: "script",
        trigger: "manual",
        scheduledFor: ts,
        startedAt: ts,
        endedAt: ts,
        durationMs: 5,
        status: "success",
        exitCode: 0,
        agentId: null,
        summary: `ok ${i}`,
        resultText: null,
        error: null,
        notified: true,
        readAt: ts,
      });
      await storage.writeRunLog(runId, `log ${i}`);
    }

    await service.updateSettings({
      ...currentSettings,
      scriptsDir: tempDir,
      maxRunsPerJob: 10,
    });

    const { runs } = await storage.queryRuns({ jobId: scriptJob.id, filter: "all", limit: 50 });
    assert.equal(runs.length, 10);
    assert.equal(runs[0]?.id, "run_prune_14");
    assert.equal(runs[9]?.id, "run_prune_5");
    await new Promise((r) => setTimeout(r, 30));
    const oldestLog = await storage.readRunLog("run_prune_0");
    assert.equal(oldestLog.content, "");
    const newestLog = await storage.readRunLog("run_prune_14");
    assert.equal(newestLog.content, "log 14");

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runner safely slices UTF-16 surrogates and skips redundant jobs.json write on disabled once manual run", async () => {
  const isWellFormedUtf16 = (value: string) =>
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-surrogate-once-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);

    const emojiSummaryJob = await storage.saveJob({
      name: "Emoji Summary",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("🚀".repeat(200))'`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const okRun = await scheduler.runJobNow(emojiSummaryJob);
    const finishedOk = await waitForRunCompletion(storage, emojiSummaryJob.id, okRun.id);
    assert.equal(finishedOk.status, "success");
    assert.equal(isWellFormedUtf16(finishedOk.summary), true);

    const emojiErrorJob = await storage.saveJob({
      name: "Emoji Error",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'process.stderr.write("🚀".repeat(2500)); process.exit(1)'`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const failRun = await scheduler.runJobNow(emojiErrorJob);
    const finishedFail = await waitForRunCompletion(storage, emojiErrorJob.id, failRun.id);
    assert.equal(finishedFail.status, "failed");
    assert.equal(isWellFormedUtf16(finishedFail.error ?? ""), true);
    assert.equal(isWellFormedUtf16(finishedFail.summary), true);

    const disabledOnceJob = await storage.saveJob({
      name: "Disabled Once",
      enabled: false,
      mode: "script",
      schedule: { kind: "once", at: "2026-11-20T09:00:00+08:00" },
      script: {
        command: `echo once-manual`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await new Promise((r) => setTimeout(r, 15));
    const manualRun = await scheduler.runJobNow(disabledOnceJob);
    const finishedManual = await waitForRunCompletion(storage, disabledOnceJob.id, manualRun.id);
    assert.equal(finishedManual.status, "success");
    const afterManual = await storage.getJob(disabledOnceJob.id);
    assert.equal(afterManual?.enabled, false);
    assert.equal(afterManual?.updatedAt, disabledOnceJob.updatedAt);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("service.saveJob with a stale id rejects instead of resurrecting a deleted job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-stale-save-"));
  const storage = new AutomationStorage(dir);
  const connection = new DaemonConnectionManager();
  const notifier = new DefaultNotificationDispatcher();
  const runner = new AutomationRunner(storage, connection, new AutomationAgentTools(), notifier, () => {});
  const scheduler = new AutomationScheduler(storage, runner);
  const service = new AutomationService({
    storage,
    runner,
    scheduler,
    connection,
    notifier,
    notifySubscribers: () => {},
  });
  await storage.init();

  const created = await service.saveJob({
    name: "stale",
    enabled: true,
    mode: "script",
    schedule: { kind: "interval", minutes: 5 },
    script: { command: "echo hi", timeoutMs: 5000, skipExitCodes: [2], skipOnEmptyOutput: true },
    notifyPolicy: "history_only",
  });
  const renamed = await service.saveJob({ ...created, name: "renamed" });
  assert.equal(renamed.id, created.id);
  assert.equal(renamed.createdAt, created.createdAt);

  assert.equal(await service.deleteJob(created.id), true);
  await assert.rejects(service.saveJob({ ...created, name: "ghost" }), /任务不存在/);
  assert.equal((await storage.listJobs()).length, 0);
  await storage.flush();
  await rm(dir, { recursive: true, force: true });
});

test("classifyRunError covers full 12-kind matrix with structured signals taking precedence over text", () => {
  // Structured signals always win over text heuristics
  assert.equal(
    classifyRunError({ phase: "script", timedOut: true, error: "401 Unauthorized" }),
    "timeout",
  );
  assert.equal(
    classifyRunError({ phase: "agent", waitStatus: "timeout", error: "429 rate limit" }),
    "timeout",
  );
  assert.equal(
    classifyRunError({ phase: "script", spawnError: true, error: "spawn ENOENT 429" }),
    "spawn_error",
  );
  assert.equal(
    classifyRunError({ phase: "pre_run", spawnError: true, error: "EACCES" }),
    "spawn_error",
  );
  assert.equal(
    classifyRunError({ phase: "agent", waitStatus: "permission", error: "rate limit" }),
    "permission_blocked",
  );
  assert.equal(
    classifyRunError({ phase: "script", error: "HTTP 429 Too Many Requests" }),
    "script_error",
  );
  assert.equal(
    classifyRunError({ phase: "pre_run", error: "401 invalid api key" }),
    "pre_run_error",
  );
  assert.equal(
    classifyRunError({ phase: "daemon", error: "Local Paseo daemon is not reachable." }),
    "daemon_unavailable",
  );
  assert.equal(
    classifyRunError({ phase: "target", error: "Target agent archived" }),
    "target_unavailable",
  );
  assert.equal(
    classifyRunError({ phase: "unknown", error: "429 rate limit" }),
    "unknown",
  );

  // Agent / Provider case-insensitive text fallback
  for (const msg of [
    "HTTP 429 Too Many Requests",
    "Rate limit exceeded",
    "Usage limit reached for today",
    "You exceeded your current QUOTA",
    "Anthropic API Overloaded",
    "Rate limit reached: token limit per minute",
  ]) {
    assert.equal(
      classifyRunError({ phase: "agent", waitStatus: "error", error: msg }),
      "rate_limit",
      `Expected rate_limit for: ${msg}`,
    );
  }

  for (const msg of [
    "HTTP 401 Unauthorized",
    "403 Forbidden",
    "Authentication failed",
    "Invalid API key provided",
  ]) {
    assert.equal(
      classifyRunError({ phase: "agent", waitStatus: "error", error: msg }),
      "auth_error",
      `Expected auth_error for: ${msg}`,
    );
  }

  for (const msg of [
    "This model's maximum context length is 128000 tokens",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "Exceeded token limit for conversation",
  ]) {
    assert.equal(
      classifyRunError({ phase: "agent", waitStatus: "error", error: msg }),
      "context_overflow",
      `Expected context_overflow for: ${msg}`,
    );
  }

  // Mid-run daemon disconnect on agent/provider calls (real @getpaseo/client error shapes)
  for (const msg of [
    "Transport closed (code 1006)",
    "Transport not connected (status: disconnected)",
    "Daemon client closed",
    "Daemon client is closed",
    "Daemon client is disposed",
    "The managing daemon is offline",
    "WebSocket not open (readyState=3)",
    "WebSocket closed while draining",
  ]) {
    assert.equal(
      classifyRunError({ phase: "agent", error: new Error(msg) }),
      "daemon_unavailable",
      `Expected daemon_unavailable for: ${msg}`,
    );
    assert.equal(
      classifyRunError({ phase: "provider", error: new Error(msg) }),
      "daemon_unavailable",
      `Expected daemon_unavailable on provider phase for: ${msg}`,
    );
  }

  // Provider / model resolution & generic agent turn errors -> provider_error
  assert.equal(
    classifyRunError({
      phase: "provider",
      error: "未能从 Paseo 获取可用主模型，请检查 Paseo Provider 配置",
    }),
    "provider_error",
  );
  assert.equal(
    classifyRunError({
      phase: "agent",
      waitStatus: "error",
      error: "Upstream model stream aborted unexpectedly",
    }),
    "provider_error",
  );
  assert.equal(
    classifyRunError({ phase: "agent", error: new Error("HTTP 503 error") }),
    "provider_error",
  );

  // Unrecognized non-provider errors -> unknown (bare numbers like 500ms must not trigger provider_error)
  assert.equal(
    classifyRunError({ phase: "agent", error: new Error("Unexpected internal invariant") }),
    "unknown",
  );
  assert.equal(
    classifyRunError({ phase: "agent", error: new Error("Operation waited 500 ms before failing") }),
    "unknown",
  );
  assert.equal(classifyRunError({ error: "Something completely generic" }), "unknown");
});

test("Phase 5A end-to-end: runner classifies script/agent failures, clears errorKind on cancel, propagates to status-summary, notifier, storage recovery, and RPC", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-5a-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager({
      fallbackConnector: async () => {
        throw new Error("Local Paseo daemon is not reachable.");
      },
    });
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const receivedEvents: AutomationNotificationEvent[] = [];
    const spyChannel: AutomationNotifierChannel = {
      id: "spy",
      label: "Spy",
      description: "Captures events for assertions",
      isEnabled: () => true,
      shouldSend: () => true,
      async send(event) {
        receivedEvents.push(event);
      },
    };
    notifier.register(spyChannel);

    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });

    // 1. Script error whose stderr contains "429" must stay script_error (structured > text)
    const scriptErrJob = await storage.saveJob({
      name: "Script 429 Stderr",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'console.error("HTTP 429 rate limit"); process.exit(1)'`,
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "on_error",
    });
    const scriptErrRun = await waitForRunCompletion(
      storage,
      scriptErrJob.id,
      (await scheduler.runJobNow(scriptErrJob)).id,
    );
    assert.equal(scriptErrRun.status, "failed");
    assert.equal(scriptErrRun.errorKind, "script_error");
    assert.equal(
      receivedEvents.find((e) => e.runId === scriptErrRun.id)?.meta?.errorKind,
      "script_error",
    );

    // 2. Script timeout -> timeout
    const timeoutJob = await storage.saveJob({
      name: "Script Timeout",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 10000)'`,
        timeoutMs: 1_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const timeoutRun = await waitForRunCompletion(
      storage,
      timeoutJob.id,
      (await scheduler.runJobNow(timeoutJob)).id,
    );
    assert.equal(timeoutRun.status, "failed");
    assert.equal(timeoutRun.errorKind, "timeout");

    // 3. Script spawn error (args mode bypasses login shell) -> spawn_error
    const spawnJob = await storage.saveJob({
      name: "Script Spawn Error",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "/nonexistent/paseo-automations-missing-bin",
        args: ["--check"],
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const spawnRun = await waitForRunCompletion(
      storage,
      spawnJob.id,
      (await scheduler.runJobNow(spawnJob)).id,
    );
    assert.equal(spawnRun.status, "failed");
    assert.equal(spawnRun.errorKind, "spawn_error");

    // 4. Cancelled run keeps errorKind: null
    const cancelJob = await storage.saveJob({
      name: "Cancel Me",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 10000)'`,
        timeoutMs: 30_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const cancelLaunched = await scheduler.runJobNow(cancelJob);
    const cancelled = await runner.cancelRun(cancelJob.id, cancelLaunched.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.errorKind ?? null, null);

    // 5. Agent preRun failure -> pre_run_error; daemon unreachable -> daemon_unavailable
    const preRunFailJob = await storage.saveJob({
      name: "Agent PreRun Fail",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Summarize",
        preRun: {
          command: `${JSON.stringify(process.execPath)} -e 'console.error("401 unauthorized"); process.exit(3)'`,
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const preRunFail = await waitForRunCompletion(
      storage,
      preRunFailJob.id,
      (await scheduler.runJobNow(preRunFailJob)).id,
    );
    assert.equal(preRunFail.status, "failed");
    assert.equal(preRunFail.errorKind, "pre_run_error");

    const daemonFailJob = await storage.saveJob({
      name: "Agent Daemon Offline",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "test-model",
        prompt: "Ping",
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const daemonFail = await waitForRunCompletion(
      storage,
      daemonFailJob.id,
      (await scheduler.runJobNow(daemonFailJob)).id,
    );
    assert.equal(daemonFail.status, "failed");
    assert.equal(daemonFail.errorKind, "daemon_unavailable");

    // 6. Attach mock PaseoApi to test permission_blocked, rate_limit, auth_error, context_overflow, provider_error
    let nextWaitOutcome: { status: string; error: string | null } = {
      status: "permission",
      error: null,
    };
    const mockPaseo = {
      providers: {
        snapshot: async () => ({ entries: [] }),
        listModels: async () => ({ models: [] }),
      },
      config: { get: async () => ({}) },
      workspaces: makeMockWorkspaces(async () => ({
        id: "agt_5a_mock",
        reload: async () => {},
        waitForFinish: async () => ({
          status: nextWaitOutcome.status,
          final: null,
          error: nextWaitOutcome.error,
          lastMessage: null,
        }),
        timeline: { refetch: async () => ({ entries: [] }) },
      })),
    } as unknown as PaseoApi;
    connection.attach(mockPaseo);

    const agentCases: Array<{
      name: string;
      outcome: { status: string; error: string | null };
      expected: string;
    }> = [
      { name: "Perm", outcome: { status: "permission", error: null }, expected: "permission_blocked" },
      { name: "Rate", outcome: { status: "error", error: "429 Too Many Requests" }, expected: "rate_limit" },
      { name: "Auth", outcome: { status: "error", error: "401 invalid api key" }, expected: "auth_error" },
      { name: "Ctx", outcome: { status: "error", error: "maximum context length exceeded" }, expected: "context_overflow" },
      { name: "Prov", outcome: { status: "error", error: "Upstream 502 bad gateway" }, expected: "provider_error" },
    ];

    for (const item of agentCases) {
      nextWaitOutcome = item.outcome;
      const run = await waitForRunCompletion(
        storage,
        daemonFailJob.id,
        (await scheduler.runJobNow(daemonFailJob)).id,
      );
      assert.equal(run.status, "failed", item.name);
      assert.equal(run.errorKind, item.expected, item.name);
      const log = await storage.readRunLog(run.id);
      assert.match(log.content, new RegExp(`ErrorKind: ${item.expected}`));
    }

    // 7. status-summary.json validates against StatusSummarySchema and carries errorKind
    const summaryRaw = JSON.parse(
      await readFile(join(tempDir, "status-summary.json"), "utf8"),
    );
    const parsedSummary = StatusSummarySchema.parse(summaryRaw);
    const scriptFailureEntry = parsedSummary.failuresLast24h.find(
      (f) => f.jobId === scriptErrJob.id,
    );
    assert.equal(scriptFailureEntry?.errorKind, "script_error");

    // 8. RPC Zod contract validates runs with errorKind
    const listed = await service.listRuns({ filter: "failed", limit: 20 });
    const parsedRpc = listRunsRpc.output.parse(listed);
    assert.ok(parsedRpc.runs.some((r) => r.errorKind === "context_overflow"));

    // 9. Backward compatibility: legacy JSONL failed run (no errorKind) + stranded running run recovery
    const legacyDir = await mkdtemp(join(tmpdir(), "paseo-auto-5a-legacy-"));
    try {
      await mkdir(join(legacyDir, "runs"), { recursive: true });
      const nowIso = new Date().toISOString();
      await writeFile(
        join(legacyDir, "jobs.json"),
        JSON.stringify([
          {
            id: "job_legacy_1",
            name: "Legacy Job",
            enabled: true,
            mode: "script",
            schedule: { kind: "interval", minutes: 60 },
            script: {
              command: "echo hi",
              timeoutMs: 10_000,
              skipExitCodes: [2],
              skipOnEmptyOutput: true,
            },
            notifyPolicy: "history_only",
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ]),
      );
      await writeFile(
        join(legacyDir, "runs", "job_legacy_1.jsonl"),
        [
          JSON.stringify({
            id: "run_legacy_failed",
            jobId: "job_legacy_1",
            jobName: "Legacy Job",
            mode: "script",
            trigger: "schedule",
            scheduledFor: nowIso,
            startedAt: nowIso,
            endedAt: nowIso,
            durationMs: 100,
            status: "failed",
            summary: "Old failure without errorKind",
            error: "boom",
            notified: false,
            readAt: null,
          }),
          JSON.stringify({
            id: "run_stranded_running",
            jobId: "job_legacy_1",
            jobName: "Legacy Job",
            mode: "script",
            trigger: "schedule",
            scheduledFor: nowIso,
            startedAt: nowIso,
            endedAt: null,
            durationMs: null,
            status: "running",
            summary: "Running before restart",
            notified: false,
            readAt: null,
          }),
        ].join("\n") + "\n",
      );

      const legacyStorage = new AutomationStorage(legacyDir);
      await legacyStorage.init();
      const legacyFailed = await legacyStorage.getRun("job_legacy_1", "run_legacy_failed");
      assert.equal(legacyFailed?.status, "failed");
      assert.equal(legacyFailed?.errorKind, undefined);

      const recovered = await legacyStorage.getRun("job_legacy_1", "run_stranded_running");
      assert.equal(recovered?.status, "failed");
      assert.equal(recovered?.errorKind, "daemon_unavailable");

      const legacySummary = StatusSummarySchema.parse(await legacyStorage.getStatusSummary());
      const legacyEntry = legacySummary.failuresLast24h.find((f) => f.error === "boom");
      assert.ok(legacyEntry);
      assert.equal("errorKind" in legacyEntry, false);
      const recoveredEntry = legacySummary.failuresLast24h.find((f) =>
        f.error.includes("daemon restarted"),
      );
      assert.equal(recoveredEntry?.errorKind, "daemon_unavailable");
      await legacyStorage.flush();
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }

    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("shared formatDurationMs, cron month-day validation, and weekday human formatting edge cases", () => {
  assert.equal(formatDurationMs(-50), "0ms");
  assert.equal(formatDurationMs(999.4), "999ms");
  assert.equal(formatDurationMs(999.6), "1.0s");
  assert.equal(formatDurationMs(9950), "10s");
  assert.equal(formatDurationMs(59_600), "1m");
  assert.equal(formatDurationMs(119_600), "2m");
  assert.equal(formatDurationMs(3_599_400), "59m 59s");
  assert.equal(formatDurationMs(3_599_600), "1h");
  assert.equal(formatDurationMs(3_600_000), "1h");
  assert.equal(formatDurationMs(4_500_000), "1h 15m");
  assert.equal(formatDurationMs(5_405_000), "1h 30m 5s");
  assert.equal(formatDurationMs(3_605_000), "1h 5s");
  assert.equal(formatDurationMs(86_400_000), "24h");

  // Impossible month + day combinations are rejected when weekday is wildcard
  assert.equal(validateCronExpression("0 9 31 2 *").ok, false);
  assert.equal(validateCronExpression("0 9 31 4 *").ok, false);
  assert.equal(validateCronExpression("0 9 29 2 *").ok, true);
  // Standard cron OR semantics still allow weekday matches when dow is constrained
  assert.equal(validateCronExpression("0 9 31 2 1").ok, true);

  // Invalid weekday/time/dom/month digits must fall back to raw cron expression
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 * * 8", timeZone: "Asia/Shanghai" }),
    "0 9 * * 8 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "65 25 * * *", timeZone: "Asia/Shanghai" }),
    "65 25 * * * · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 35 * *", timeZone: "Asia/Shanghai" }),
    "0 9 35 * * · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 1 13 *", timeZone: "Asia/Shanghai" }),
    "0 9 1 13 * · Asia/Shanghai",
  );
});

test("model normalization, cross-provider/mode cleanup, query args match, and toggleJob semantics", async () => {
  assert.deepEqual(normalizeAgentModelFields("codex/gpt-5.4", undefined), {
    provider: "codex",
    model: "gpt-5.4",
  });
  assert.deepEqual(normalizeAgentModelFields("pi", "pi/magpie/group/code"), {
    provider: "pi",
    model: "magpie/group/code",
  });

  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-norm-toggle-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const runner = new AutomationRunner(
      storage,
      new DaemonConnectionManager(),
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const service = new AutomationService({
      storage,
      runner,
      scheduler: new AutomationScheduler(storage, runner),
      connection: new DaemonConnectionManager(),
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // 1. Flat create normalizes embedded "provider/model"
    const { job: created } = await service.createJobFromFlat({
      name: "Combined Provider Spec",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Ping",
      provider: "codex/gpt-5.4",
      thinking: "high",
    });
    assert.equal(created.agent?.provider, "codex");
    assert.equal(created.agent?.model, "gpt-5.4");
    assert.equal(created.agent?.thinking, "high");

    // 2. Switching provider clears stale model & thinking from prior provider
    const { job: switchedProvider } = await service.updateJobFromFlat(created.id, {
      provider: "pi",
    });
    assert.equal(switchedProvider.agent?.provider, "pi");
    assert.equal(switchedProvider.agent?.model, undefined);
    assert.equal(switchedProvider.agent?.thinking, undefined);

    // 3. saveJob switching mode strips stale cross-mode config
    const switchedToScript = await service.saveJob({
      ...switchedProvider,
      mode: "script",
      script: {
        command: "run.sh",
        args: ["--target=prod"],
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
    });
    assert.equal(switchedToScript.mode, "script");
    assert.equal(switchedToScript.agent, undefined);
    assert.equal(matchesJobQuery(switchedToScript, "--target=prod"), true);

    // 4. toggleJob no-op does not rewrite updatedAt
    await new Promise((r) => setTimeout(r, 15));
    const sameEnabled = await service.toggleJob(switchedToScript.id, true);
    assert.equal(sameEnabled.updatedAt, switchedToScript.updatedAt);

    // 5. Re-enabling a future once job clears stale lastScheduledAt
    const futureAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const onceJob = await storage.saveJob({
      name: "Re-enabled Once",
      enabled: false,
      mode: "script",
      schedule: { kind: "once", at: futureAt },
      script: {
        command: "echo once",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(onceJob.id, (j) => ({
      ...j,
      lastScheduledAt: new Date(Date.now() - 60_000).toISOString(),
    }));
    const reEnabledOnce = await service.toggleJob(onceJob.id, true);
    assert.equal(reEnabledOnce.enabled, true);
    assert.equal(reEnabledOnce.lastScheduledAt, null);

    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("storage.getSnapshotData retains meaningful/unread-failed runs behind consecutive skipped runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-snapshot-meaningful-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const job = await storage.saveJob({
      name: "Noisy PreRun Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 5 },
      script: {
        command: "echo ok",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const baseMs = Date.parse("2026-11-27T00:00:00.000Z");
    const ts = (idx: number) => new Date(baseMs + idx * 60_000).toISOString();

    await storage.upsertRun({
      id: "run_unread_fail",
      jobId: job.id,
      jobName: job.name,
      mode: "script",
      trigger: "schedule",
      scheduledFor: ts(0),
      startedAt: ts(0),
      endedAt: ts(0),
      durationMs: 10,
      status: "failed",
      summary: "boom",
      error: "boom",
      errorKind: "script_error",
      notified: false,
      readAt: null,
    });
    await storage.upsertRun({
      id: "run_old_success",
      jobId: job.id,
      jobName: job.name,
      mode: "script",
      trigger: "schedule",
      scheduledFor: ts(1),
      startedAt: ts(1),
      endedAt: ts(1),
      durationMs: 10,
      status: "success",
      summary: "good",
      resultText: "good",
      notified: true,
      readAt: ts(1),
    });

    for (let i = 2; i < 16; i += 1) {
      await storage.upsertRun({
        id: `run_skip_${i}`,
        jobId: job.id,
        jobName: job.name,
        mode: "script",
        trigger: "schedule",
        scheduledFor: ts(i),
        startedAt: ts(i),
        endedAt: ts(i),
        durationMs: 5,
        status: "skipped",
        skipReason: "exit_code_2",
        summary: "skipped",
        notified: false,
        readAt: ts(i),
      });
    }

    const snap = await storage.getSnapshotData(12);
    const recent = snap.recentRunsByJob[job.id] ?? [];
    assert.equal(recent[0]?.id, "run_skip_15");
    assert.ok(recent.some((r) => r.id === "run_old_success"));
    assert.ok(recent.some((r) => r.id === "run_unread_fail"));
    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveScriptCommand handles shell operators, formatErrorMessage extracts plain objects, and default-scheduler skips non-configurable provider IDs", () => {
  assert.equal(
    resolveScriptCommand("./check.sh&&echo ok", "/tmp/scripts", true, "/tmp/my project"),
    "'/tmp/my project/check.sh'&&echo ok",
  );
  assert.equal(
    resolveScriptCommand("./check.sh|cat", "/tmp/scripts", true, "/tmp/my project"),
    "'/tmp/my project/check.sh'|cat",
  );

  assert.equal(formatErrorMessage({ message: "RPC object error" }), "RPC object error");
  assert.equal(formatErrorMessage(null), "");

  const status = inspectDefaultSchedulerStatus(
    { mcp: { enabled: true, injectIntoAgents: true }, providers: {} },
    [
      { provider: "pi", label: "Pi", enabled: true, status: "ready" },
      { provider: "plugin.custom_id", label: "Plugin Provider", enabled: true, status: "ready" },
    ],
  );
  assert.deepEqual(
    status.providers.map((p) => p.providerId),
    ["pi"],
  );
});

test("failed agent runs do not mark explicit=true even if automation_notify was called before error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-explicit-fail-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const agentTools = new AutomationAgentTools();
    let hookHandler:
      | ((
          payload: { request: { purpose: string; labels?: Record<string, string>; tools: Array<{ name: string; execute: (input: { message: string }) => unknown }> } },
          context: { paseo: PaseoApi },
        ) => Promise<{ tools: Array<{ name: string; execute: (input: { message: string }) => unknown }> } | undefined>)
      | null = null;
    const fakeServer = {
      addHook(name: string, fn: typeof hookHandler) {
        if (name === "agent.open.before") hookHandler = fn;
        return () => {};
      },
    } as unknown as PluginServerContext;
    agentTools.install(fakeServer);

    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: makeMockWorkspaces(async (opts: { labels?: Record<string, string> }) => {
        const opened = await hookHandler!(
          { request: { purpose: "turn", labels: opts.labels, tools: [] } },
          { paseo: mockApi },
        );
        opened?.tools.find((t) => t.name === "automation_notify")?.execute({
          message: "Partial output before failing",
        });
        return {
          id: "agt_explicit_fail",
          reload: async () => null,
          waitForFinish: async () => ({
            status: "error",
            final: null,
            error: "Upstream model aborted",
            lastMessage: null,
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const notifier = new DefaultNotificationDispatcher();
    const sent: AutomationNotificationEvent[] = [];
    notifier.register({
      id: "spy",
      label: "Spy",
      description: "Spy",
      isEnabled: () => true,
      shouldSend: () => true,
      async send(event) {
        sent.push(event);
      },
    });
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const job = await storage.saveJob({
      name: "Explicit Only Failing Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { prompt: "Run", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "explicit_only",
    });

    const launched = await runner.launchJob(job, "manual", new Date());
    const finished = await waitForRunCompletion(storage, job.id, launched.id);
    assert.equal(finished.status, "failed");
    assert.equal(finished.notified, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.explicit, false);
    assert.equal(sent[0]?.status, "failed");

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent runs create a background workspace with a non-background primary agent and archive orphaned workspace on failure or cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-bg-ws-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    const workspaceCreateCalls: Array<Record<string, unknown>> = [];
    const agentCreateCalls: Array<Record<string, unknown>> = [];
    let archiveCount = 0;
    let mode: "ok" | "agent_fail" | "cancel_after_ws" = "ok";
    let releaseWorkspaceCreate: (() => void) | undefined;
    let workspaceCreatedGate: (() => void) | undefined;

    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: makeMockWorkspaces(
        async (opts: Record<string, unknown>) => {
          agentCreateCalls.push(opts);
          if (mode === "agent_fail") {
            throw new Error("Upstream 502 bad gateway");
          }
          return {
            id: "agt_visible_primary",
            reload: async () => null,
            waitForFinish: async () => ({
              status: "idle",
              final: null,
              error: null,
              lastMessage: "All done",
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
        {
          onCreateWorkspace: async (opts) => {
            workspaceCreateCalls.push(opts);
            if (mode === "cancel_after_ws") {
              workspaceCreatedGate?.();
              await new Promise<void>((resolve) => {
                releaseWorkspaceCreate = resolve;
              });
            }
          },
          onArchiveWorkspace: () => {
            archiveCount += 1;
          },
        },
      ),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );

    const job = await storage.saveJob({
      name: "Visible Agent In Background Workspace",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: dir, prompt: "Inspect workspace", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });

    // 1a. Happy path with default archiveOnFinish (true): background=true on workspace, NOT on primary agent, archived on finish
    const okRun = await runner.launchJob(job, "manual", new Date());
    const okDone = await waitForRunCompletion(storage, job.id, okRun.id);
    assert.equal(okDone.status, "success");
    assert.equal(okDone.agentId, "agt_visible_primary");
    assert.equal(okDone.workspaceId, "wks_mock");
    assert.equal(okDone.archiveStatus, "archived");
    assert.equal(okDone.archiveNote, null);
    assert.equal(archiveCount, 1);
    assert.equal(workspaceCreateCalls.length, 1);
    assert.deepEqual(workspaceCreateCalls[0], {
      source: { kind: "directory", path: dir },
      title: "[Automation] Visible Agent In Background Workspace",
      background: true,
    });
    assert.equal(agentCreateCalls.length, 1);
    assert.equal("background" in agentCreateCalls[0], false);
    assert.equal(agentCreateCalls[0].title, "[Automation] Visible Agent In Background Workspace");
    assert.deepEqual(agentCreateCalls[0].labels, {
      [AUTOMATION_JOB_LABEL]: job.id,
      [AUTOMATION_RUN_LABEL]: okRun.id,
    });

    // 1b. Explicit archiveOnFinish: false keeps workspace unarchived
    const keepJob = await storage.saveJob({
      name: "Keep Workspace Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: dir, prompt: "Inspect workspace", silentWhenIdle: false, timeoutMs: 10_000, archiveOnFinish: false },
      notifyPolicy: "history_only",
    });
    const keepRun = await runner.launchJob(keepJob, "manual", new Date());
    const keepDone = await waitForRunCompletion(storage, keepJob.id, keepRun.id);
    assert.equal(keepDone.status, "success");
    assert.equal(keepDone.workspaceId, "wks_mock");
    assert.equal(keepDone.archiveStatus, "kept");
    assert.equal(keepDone.archiveNote, null);
    assert.equal(archiveCount, 1);

    // 2. Agent creation failure: newly created background workspace must be archived
    mode = "agent_fail";
    const failRun = await runner.launchJob(job, "manual", new Date());
    const failDone = await waitForRunCompletion(storage, job.id, failRun.id);
    assert.equal(failDone.status, "failed");
    assert.equal(failDone.errorKind, "provider_error");
    assert.equal(archiveCount, 2);

    // 3. Cancellation during workspace creation: workspace archived & agents.create never called
    mode = "cancel_after_ws";
    const wsReached = new Promise<void>((resolve) => {
      workspaceCreatedGate = resolve;
    });
    const agentCallsBeforeCancel = agentCreateCalls.length;
    const cancelRun = await runner.launchJob(job, "manual", new Date());
    await wsReached;
    const cancelPromise = runner.cancelRun(job.id, cancelRun.id);
    releaseWorkspaceCreate?.();
    await cancelPromise;
    const cancelDone = await waitForRunCompletion(storage, job.id, cancelRun.id);
    assert.equal(cancelDone.status, "cancelled");
    assert.equal(archiveCount, 3);
    assert.equal(agentCreateCalls.length, agentCallsBeforeCancel);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("review fixes: empty-catalog model summary, cold-boot empty snapshot waitForReady, createJobFromFlat schedule validation, once re-enable, and stopped connection attach", async () => {
  // 1. Empty provider catalog must not duplicate Paseo Primary label
  assert.equal(
    describeEffectiveAgentModel(undefined, { provider: "" }, [], [], "zh-CN"),
    "Paseo 主模型（自动）",
  );
  assert.equal(
    describeEffectiveAgentModel(undefined, { provider: "" }, [], [], "en"),
    "Paseo Primary (Auto)",
  );

  // 2. DaemonConnectionManager.attach() after stop() is ignored
  const stoppedConn = new DaemonConnectionManager();
  await stoppedConn.stop();
  stoppedConn.attach({} as PaseoApi);
  assert.equal(stoppedConn.connected, false);

  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-review-fixes-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    // 3. Cold boot: snapshot() returns empty entries [], runner must still await waitForReady()
    let waitForReadyCalls = 0;
    const coldBootApi = {
      providers: {
        snapshot: async () => ({ entries: [] }),
        waitForReady: async () => {
          waitForReadyCalls += 1;
          return {
            entries: [
              {
                provider: "pi",
                label: "Pi",
                status: "ready",
                enabled: true,
                models: [{ id: "code", label: "Code", isDefault: true, isSelectable: true }],
              },
            ],
          };
        },
      },
      config: {
        get: async () => ({ config: {} }),
      },
      workspaces: makeMockWorkspaces(
        async () => ({
          id: "agt_cold_boot",
          waitForFinish: async () => ({ status: "completed", lastMessage: "Cold boot ok" }),
          reload: async () => {},
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      ),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(coldBootApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    const coldJob = await storage.saveJob({
      name: "Cold Boot Agent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: dir, prompt: "Ping", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run = await runner.launchJob(coldJob, "manual", new Date());
    const done = await waitForRunCompletion(storage, coldJob.id, run.id);
    assert.equal(done.status, "success");
    assert.equal(waitForReadyCalls, 1);

    // 4. createJobFromFlat rejects mismatched schedule fields
    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Bad Interval With Cron",
          mode: "script",
          scheduleKind: "interval",
          intervalMinutes: 15,
          cron: "0 9 * * *",
          command: "echo hi",
        }),
      /不能直接设置 cron\/timeZone/,
    );
    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Bad Cron With RunAt",
          mode: "script",
          scheduleKind: "cron",
          cron: "0 9 * * *",
          runAt: "2099-01-01T00:00:00Z",
          command: "echo hi",
        }),
      /不能直接设置 runAt/,
    );

    // 5. Re-enabling a paused future once job via updateJobFromFlat clears lastScheduledAt
    const futureAt = new Date(Date.now() + 3_600_000).toISOString();
    const { job: pausedOnce } = await service.createJobFromFlat({
      name: "Paused Future Once",
      mode: "script",
      scheduleKind: "once",
      runAt: futureAt,
      enabled: false,
      command: "echo once",
    });
    await storage.updateJobFields(pausedOnce.id, (cur) => ({
      ...cur,
      lastScheduledAt: futureAt,
    }));
    const { job: reEnabledOnce } = await service.updateJobFromFlat(pausedOnce.id, {
      enabled: true,
    });
    assert.equal(reEnabledOnce.enabled, true);
    assert.equal(reEnabledOnce.lastScheduledAt, null);

    // 6. getJobDetail(id, 0) returns empty recentRuns cleanly
    const detailZero = await service.getJobDetail(coldJob.id, 0);
    assert.ok(detailZero);
    assert.deepEqual(detailZero.recentRuns, []);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("review cleanup: preRun empty-command/cwd handling, cancelled setup run log header, and invalid Date in getZonedParts", async () => {
  // 1. getZonedParts does not throw on invalid Date
  const invalidParts = getZonedParts(new Date("invalid"), "Asia/Shanghai");
  assert.equal(typeof invalidParts.year, "number");

  const dir = await mkdtemp(join(tmpdir(), "paseo-auto-cleanup-reg-"));
  const scriptsDir = join(dir, "scripts");
  const projectDir = join(dir, "project");
  await mkdir(scriptsDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    await storage.saveSettings({
      ...(await storage.getSettings()),
      scriptsDir,
    });

    let releaseSnapshot: (() => void) | undefined;
    let snapshotEntered: (() => void) | undefined;
    const slowApi = {
      providers: {
        snapshot: async () => {
          snapshotEntered?.();
          await new Promise<void>((resolve) => {
            releaseSnapshot = resolve;
          });
          return { entries: [] };
        },
      },
      config: { get: async () => ({ config: {} }) },
      workspaces: makeMockWorkspaces(async () => {
        throw new Error("should not create agent after cancel");
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(slowApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // 2. Empty preRunCommand combined with preRun* options is rejected on create & update,
    // while preRunCommand: "" alone clears preRun on update
    await assert.rejects(
      () =>
        service.createJobFromFlat({
          name: "Orphan PreRun Create",
          mode: "agent",
          scheduleKind: "interval",
          intervalMinutes: 60,
          prompt: "Ping",
          preRunCommand: "  ",
          preRunTimeoutMs: 5_000,
        }),
      /preRunCommand/,
    );

    const { job: agentJob } = await service.createJobFromFlat({
      name: "PreRun Cwd Fallback",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      cwd: projectDir,
      prompt: "Ping",
      preRunCommand: "pwd",
    });

    const { job: clearedPreRun } = await service.updateJobFromFlat(agentJob.id, {
      preRunCommand: "",
    });
    assert.equal(clearedPreRun.agent?.preRun, undefined);

    await assert.rejects(
      () => service.updateJobFromFlat(clearedPreRun.id, { preRunTimeoutMs: 5_000 }),
      /preRunCommand/,
    );

    // 3. Empty string preRun.cwd falls back to agent.cwd (not scriptsDir)
    const preRunFallbackJob = await storage.saveJob({
      name: "PreRun Empty Cwd",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        cwd: projectDir,
        prompt: "Ping",
        preRun: {
          command: "pwd && exit 2",
          cwd: "   ",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const preRunLaunched = await runner.launchJob(preRunFallbackJob, "manual", new Date());
    const preRunDone = await waitForRunCompletion(storage, preRunFallbackJob.id, preRunLaunched.id);
    assert.equal(preRunDone.status, "skipped");
    const preRunLog = await storage.readRunLog(preRunLaunched.id);
    assert.ok(preRunLog.content.includes(`CWD: ${projectDir}`));

    // 4. Cancelling during Step 2 writes consistent # Automation Agent Run header
    const cancelDuringSetupJob = await storage.saveJob({
      name: "Cancel During Setup",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        cwd: projectDir,
        prompt: "Ping",
        preRun: {
          command: "echo gate-ok",
          timeoutMs: 10_000,
          skipExitCodes: [2],
          injectOutput: true,
        },
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const reachedSnapshot = new Promise<void>((resolve) => {
      snapshotEntered = resolve;
    });
    const setupRun = await runner.launchJob(cancelDuringSetupJob, "manual", new Date());
    await reachedSnapshot;
    const cancelPromise = runner.cancelRun(cancelDuringSetupJob.id, setupRun.id);
    releaseSnapshot?.();
    const setupDone = await cancelPromise;
    assert.equal(setupDone.status, "cancelled");
    const setupLog = await storage.readRunLog(setupRun.id);
    assert.match(setupLog.content, /^# Automation Agent Run/m);
    assert.match(setupLog.content, /^FinishStatus: cancelled$/m);
    assert.match(setupLog.content, /gate-ok/);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Phase 5B end-to-end: reuse_own continuation, agent_busy skip, archived fallback rebuild, existing_agent paths, and reset session", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-5b-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    // --- Mock daemon state: a registry of persistent agent sessions ---
    type MockAgentState = {
      id: string;
      status: string;
      archivedAt: string | null;
      cwd: string;
      provider: string;
      model: string;
      runCalls: string[];
      runGate: Promise<void> | null;
      runResult: { status: string; final: null; error: null; lastMessage: string | null };
      timelineEntries: Array<Record<string, unknown>>;
    };
    const agentStore = new Map<string, MockAgentState>();
    let nextAgentCounter = 0;
    let workspaceCreates = 0;
    const createdAgentLabels: Array<Record<string, string> | undefined> = [];
    const createdAgentPrompts: string[] = [];

    const makeAgentState = (overrides?: Partial<MockAgentState>): MockAgentState => {
      const id = `agt_5b_${++nextAgentCounter}`;
      const state: MockAgentState = {
        id: overrides?.id ?? id,
        status: "idle",
        archivedAt: null,
        cwd: tempDir,
        provider: "pi",
        model: "pi/test-model",
        runCalls: [],
        runGate: null,
        runResult: { status: "idle", final: null, error: null, lastMessage: "continued reply" },
        timelineEntries: [],
        ...overrides,
      };
      return state;
    };

    const makeAgentHandle = (state: MockAgentState) => {
      const handle = {
        id: state.id,
        refresh: async () => {
          if (!agentStore.has(state.id)) return null;
          return {
            agent: {
              archivedAt: state.archivedAt,
              status: state.status,
              cwd: state.cwd,
              provider: "pi",
              model: "test-model",
            },
            project: null,
          };
        },
        run: async (text: string) => {
          if (!agentStore.has(state.id)) {
            throw new Error("Agent not found");
          }
          state.runCalls.push(text);
          if (state.runGate) {
            const gate = state.runGate;
            state.runGate = null;
            await gate;
          }
          return { ...state.runResult };
        },
        waitForFinish: async () => ({
          status: "idle",
          final: null,
          error: null,
          lastMessage: "fresh reply",
        }),
        reload: async () => null,
        timeline: {
          refetch: async (opts?: { limit?: number; wholeTurns?: boolean }) => {
            if (opts?.wholeTurns) {
              return { entries: state.timelineEntries };
            }
            return {
              entries: state.timelineEntries.slice(-1),
              window: {
                maxSeq: Math.max(
                  0,
                  ...state.timelineEntries.map((e) => Number((e as { seq?: number }).seq ?? 0)),
                ),
              },
            };
          },
        },
      };
      return handle;
    };

    const handles = new Map<string, ReturnType<typeof makeAgentHandle>>();
    const handleFor = (id: string) => {
      let handle = handles.get(id);
      if (!handle) {
        const state = agentStore.get(id);
        assert.ok(state, `mock agent ${id} must exist`);
        handle = makeAgentHandle(state);
        handles.set(id, handle);
      }
      return handle;
    };

    const mockPaseo = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "test-model", label: "Test Model", isDefault: true }],
            },
          ],
        }),
        listModels: async () => ({ models: [] }),
      },
      agents: {
        ref: (agentId: string) => {
          if (agentStore.has(agentId)) {
            return handleFor(agentId);
          }
          // Handle for a missing agent: refresh() resolves null, run() throws target-missing
          return {
            id: agentId,
            refresh: async () => null,
            run: async () => {
              throw new Error("Agent not found or archived");
            },
            waitForFinish: async () => ({
              status: "error",
              final: null,
              error: "agent missing",
              lastMessage: null,
            }),
            reload: async () => null,
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
      },
      workspaces: makeMockWorkspaces(
        async (opts: { labels?: Record<string, string>; prompt?: string }) => {
          workspaceCreates += 1;
          createdAgentLabels.push(opts.labels);
          createdAgentPrompts.push(String(opts.prompt ?? ""));
          const state = makeAgentState();
          agentStore.set(state.id, state);
          return handleFor(state.id);
        },
      ),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockPaseo);
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });

    // --- 1. reuse_own: first run creates persistent session with correct labels & binds job ---
    const reuseJob = await storage.saveJob({
      name: "Persistent Digest",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "test-model",
        prompt: "Summarize the day",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });

    const run1 = await waitForRunCompletion(
      storage,
      reuseJob.id,
      (await scheduler.runJobNow(reuseJob)).id,
    );
    assert.equal(run1.status, "success");
    assert.equal(run1.summary, "fresh reply");
    const persistentId = run1.agentId;
    assert.ok(persistentId, "run1 must record agentId");
    const boundJob = await storage.getJob(reuseJob.id);
    assert.equal(boundJob?.persistentAgentId, persistentId, "job must bind persistentAgentId");
    assert.equal(workspaceCreates, 1, "first reuse_own run creates one workspace");
    assert.equal(createdAgentLabels[0]?.[AUTOMATION_SESSION_MODE_LABEL], "persistent");
    assert.equal(createdAgentLabels[0]?.[AUTOMATION_JOB_LABEL], reuseJob.id);
    assert.equal(
      createdAgentLabels[0]?.[AUTOMATION_RUN_LABEL],
      undefined,
      "persistent sessions must not bind a single runId label",
    );
    const persistentState = agentStore.get(persistentId!)!;
    assert.equal(
      persistentState.runCalls.length,
      0,
      "first run passes prompt at creation, not via run()",
    );
    const log1 = await storage.readRunLog(run1.id);
    assert.match(log1.content, /SessionMode: reuse_own/);
    assert.match(log1.content, /SessionReused: false/);

    // --- 2. second run reuses the persistent session via agents.ref().run() ---
    const run2 = await waitForRunCompletion(
      storage,
      reuseJob.id,
      (await scheduler.runJobNow(reuseJob)).id,
    );
    assert.equal(run2.status, "success");
    assert.equal(run2.agentId, persistentId, "second run must reuse the same session");
    assert.equal(workspaceCreates, 1, "no new workspace created for continuation");
    assert.equal(persistentState.runCalls.length, 1, "continuation uses handle.run()");
    assert.match(persistentState.runCalls[0]!, /Summarize the day/);
    const log2 = await storage.readRunLog(run2.id);
    assert.match(log2.content, /SessionReused: true/);

    // --- 3. continuation skips when the persistent session is busy ---
    persistentState.status = "running";
    const run3 = await waitForRunCompletion(
      storage,
      reuseJob.id,
      (await scheduler.runJobNow(reuseJob)).id,
    );
    assert.equal(run3.status, "skipped");
    assert.equal(run3.skipReason, "agent_busy");
    assert.equal(run3.agentId, persistentId);
    assert.equal(persistentState.runCalls.length, 1, "busy session must not receive another run");
    persistentState.status = "idle";

    // --- 4. archived persistent session triggers fallback rebuild with a fresh session ---
    persistentState.archivedAt = new Date().toISOString();
    const run4 = await waitForRunCompletion(
      storage,
      reuseJob.id,
      (await scheduler.runJobNow(reuseJob)).id,
    );
    assert.equal(run4.status, "success");
    assert.ok(run4.agentId && run4.agentId !== persistentId, "must create a fresh session");
    assert.equal(workspaceCreates, 2, "archived fallback creates a new workspace");
    const reboundJob = await storage.getJob(reuseJob.id);
    assert.equal(reboundJob?.persistentAgentId, run4.agentId, "job rebinds to the new session");
    const log4 = await storage.readRunLog(run4.id);
    assert.match(log4.content, /SessionNote: .*archived/);
    const rebuiltId = run4.agentId!;

    // --- 5. deleted persistent session (refresh() -> null) also rebuilds ---
    agentStore.delete(rebuiltId);
    const run5 = await waitForRunCompletion(
      storage,
      reuseJob.id,
      (await scheduler.runJobNow(reuseJob)).id,
    );
    assert.equal(run5.status, "success");
    assert.ok(run5.agentId && run5.agentId !== rebuiltId);
    const log5 = await storage.readRunLog(run5.id);
    assert.match(log5.content, /SessionNote: .*not found/);

    // --- 6. resetJobSession unbinds without deleting the old session ---
    const resetResult = await service.resetJobSession(reuseJob.id);
    assert.equal(resetResult.previousAgentId, run5.agentId);
    assert.equal(resetResult.job.persistentAgentId, null);
    // Idempotent no-op when nothing is bound
    const resetAgain = await service.resetJobSession(reuseJob.id);
    assert.equal(resetAgain.previousAgentId, null);

    // --- 7. changing cwd silently unbinds the persistent session ---
    const stateAfterReset = makeAgentState();
    agentStore.set(stateAfterReset.id, stateAfterReset);
    await storage.updateJobFields(reuseJob.id, (cur) => ({
      ...cur,
      persistentAgentId: stateAfterReset.id,
    }));
    await service.updateJobFromFlat(reuseJob.id, { cwd: "/tmp/other-cwd-5b" });
    const afterCwdChange = await storage.getJob(reuseJob.id);
    assert.equal(
      afterCwdChange?.persistentAgentId,
      null,
      "changing cwd must unbind the persistent session",
    );

    // --- 8. resetSession validation: only reuse_own agent jobs support it ---
    await assert.rejects(
      service.updateJobFromFlat(reuseJob.id, { resetSession: true, sessionMode: "fresh" }),
      /reuse_own/,
    );
    const scriptJob = await storage.saveJob({
      name: "Plain Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo hi",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    await assert.rejects(service.resetJobSession(scriptJob.id), /reuse_own/);

    // --- 9. existing_agent: missing targetAgentId rejected at draft validation ---
    await assert.rejects(
      service.createJobFromFlat({
        name: "Broken Existing",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "x",
        sessionMode: "existing_agent",
      }),
      /targetAgentId/,
    );

    // --- 10. existing_agent + silentWhenIdle combination rejected ---
    const targetState = makeAgentState();
    agentStore.set(targetState.id, targetState);
    await assert.rejects(
      service.createJobFromFlat({
        name: "Silent Existing",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "x",
        sessionMode: "existing_agent",
        targetAgentId: targetState.id,
        silentWhenIdle: true,
      }),
      /silentWhenIdle|静默/,
    );
    // targetAgentId without existing_agent mode is also rejected
    await assert.rejects(
      service.createJobFromFlat({
        name: "Orphan Target",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "x",
        targetAgentId: targetState.id,
      }),
      /sessionMode/,
    );

    // --- 11. existing_agent happy path: continues the targeted session ---
    const existingJob = await storage.saveJob({
      name: "Continue Existing",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Continue the thread",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "existing_agent",
        targetAgentId: targetState.id,
      },
      notifyPolicy: "history_only",
    });
    const exRun1 = await waitForRunCompletion(
      storage,
      existingJob.id,
      (await scheduler.runJobNow(existingJob)).id,
    );
    assert.equal(exRun1.status, "success");
    assert.equal(exRun1.agentId, targetState.id);
    assert.equal(targetState.runCalls.length, 1);
    assert.match(targetState.runCalls[0]!, /Continue the thread/);
    assert.equal(workspaceCreates, 3, "existing_agent never creates a workspace");
    const exLog1 = await storage.readRunLog(exRun1.id);
    assert.match(exLog1.content, /SessionMode: existing_agent/);

    // --- 12. existing_agent busy -> skipped agent_busy ---
    targetState.status = "running";
    const exRun2 = await waitForRunCompletion(
      storage,
      existingJob.id,
      (await scheduler.runJobNow(existingJob)).id,
    );
    assert.equal(exRun2.status, "skipped");
    assert.equal(exRun2.skipReason, "agent_busy");
    assert.equal(targetState.runCalls.length, 1);
    targetState.status = "idle";

    // --- 13. existing_agent archived -> failed target_unavailable ---
    targetState.archivedAt = new Date().toISOString();
    const exRun3 = await waitForRunCompletion(
      storage,
      existingJob.id,
      (await scheduler.runJobNow(existingJob)).id,
    );
    assert.equal(exRun3.status, "failed");
    assert.equal(exRun3.errorKind, "target_unavailable");
    assert.match(exRun3.error ?? "", /已归档/);

    // --- 14. existing_agent missing target -> failed target_unavailable ---
    agentStore.delete(targetState.id);
    await assert.rejects(
      service.updateJobFromFlat(existingJob.id, { targetAgentId: "" }),
      /targetAgentId/,
    );
    await service.updateJobFromFlat(existingJob.id, { targetAgentId: "agt_gone_404" });
    const exRun4 = await waitForRunCompletion(
      storage,
      existingJob.id,
      (await scheduler.runJobNow(existingJob)).id,
    );
    assert.equal(exRun4.status, "failed");
    assert.equal(exRun4.errorKind, "target_unavailable");
    assert.match(exRun4.error ?? "", /不存在/);

    // --- 15. reuse_own silentWhenIdle: jobId-routed automation_notify across continued runs ---
    let capturedHook5b:
      | ((
          payload: {
            request: {
              purpose?: string;
              labels?: Record<string, string>;
              agentId?: string;
              tools: Array<{ name: string }>;
              appendSystemPrompt?: string[];
            };
          },
          context: { paseo: PaseoApi },
        ) => Promise<
          | {
              tools: Array<{
                name: string;
                execute: (input: { title?: string; message: string }) => unknown;
              }>;
              appendSystemPrompt?: string[];
            }
          | undefined
        >)
      | null = null;
    const fakeServer5b = {
      addHook: (name: string, fn: typeof capturedHook5b) => {
        if (name === "agent.open.before") capturedHook5b = fn;
        return () => {
          capturedHook5b = null;
        };
      },
    } as unknown as PluginServerContext;
    agentTools.install(fakeServer5b, { service });
    assert.ok(capturedHook5b, "agent.open.before hook registered");
    const getHook5b = () => {
      const hook = capturedHook5b as ((
        payload: {
          request: {
            purpose?: string;
            labels?: Record<string, string>;
            agentId?: string;
            tools: Array<{ name: string }>;
            appendSystemPrompt?: string[];
          };
        },
        context: { paseo: PaseoApi },
      ) => Promise<
        | {
            tools: Array<{
              name: string;
              execute: (input: { title?: string; message: string }) => unknown;
            }>;
            appendSystemPrompt?: string[];
          }
        | undefined
      >) | null;
      assert.ok(hook, "agent.open.before hook captured");
      return hook;
    };

    const silentReuseJob = await storage.saveJob({
      name: "Silent Persistent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "test-model",
        prompt: "Watch quietly",
        silentWhenIdle: true,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "on_result",
    });

    // First run: creates persistent session; session-open hook with persistent label
    // must expose a jobId-routed automation_notify that lands in the ACTIVE run.
    const sRun1Launched = await scheduler.runJobNow(silentReuseJob);
    const sJobAfterFirst = await storage.getJob(silentReuseJob.id);
    // Wait until persistent agent binding happened (hook fires on creation before bind completes)
    const sRun1 = await waitForRunCompletion(storage, silentReuseJob.id, sRun1Launched.id);
    const sPersistentId = sRun1.agentId!;
    assert.ok(sPersistentId);
    assert.equal(sJobAfterFirst?.persistentAgentId ?? sPersistentId, sPersistentId);

    // Simulate the daemon re-opening the persistent session mid-run: tool routes by jobId.
    // No active run right now -> resolver must report inactive.
    const idleHookRes = await getHook5b()(
      {
        request: {
          purpose: "turn",
          labels: {
            [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
            [AUTOMATION_JOB_LABEL]: silentReuseJob.id,
          },
          agentId: sPersistentId,
          tools: [],
        },
      },
      { paseo: mockPaseo },
    );
    assert.ok(idleHookRes, "persistent automation session always gets automation_notify");
    const idleNotify = idleHookRes.tools.find(
      (t: { name: string }) => t.name === "automation_notify",
    );
    assert.ok(idleNotify);
    const idleResult = idleNotify.execute({ message: "nothing active" }) as {
      structuredContent: { ok: boolean; active?: boolean };
    };
    assert.equal(idleResult.structuredContent.ok, false, "no active run -> inert notification");

    // Second run: notify called mid-continuation routes to the active run
    const silentPersistentState = agentStore.get(sPersistentId)!;
    let capturedNotifyTool: {
      execute: (input: { title?: string; message: string }) => unknown;
    } | null = null;
    silentPersistentState.runResult = {
      status: "idle",
      final: null,
      error: null,
      lastMessage: "continuation reply",
    };
    // Fire the injected tool while the run is active. Defer the mock turn completion
    // via the run gate so the notification lands mid-turn rather than after the run
    // already finished (stopInjecting would make the resolver inert).
    let releaseRun2Gate!: () => void;
    silentPersistentState.runGate = new Promise<void>((resolve) => {
      releaseRun2Gate = resolve;
    });
    const sRun2Launched = await scheduler.runJobNow(silentReuseJob);
    // Wait until the runner actually calls handle.run(): registration of the active run
    // (jobId -> runId routing) is guaranteed to have happened by then.
    {
      const deadline = Date.now() + 5_000;
      while (silentPersistentState.runCalls.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    assert.equal(silentPersistentState.runCalls.length, 1, "continuation must invoke handle.run()");
    const midRunHookRes = await getHook5b()(
      {
        request: {
          purpose: "turn",
          labels: {
            [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
            [AUTOMATION_JOB_LABEL]: silentReuseJob.id,
          },
          agentId: sPersistentId,
          tools: [],
        },
      },
      { paseo: mockPaseo },
    );
    capturedNotifyTool =
      midRunHookRes?.tools.find(
        (t: { name: string }) => t.name === "automation_notify",
      ) ?? null;
    assert.ok(capturedNotifyTool, "mid-run reopen must inject automation_notify");
    capturedNotifyTool.execute({ title: "Heads up", message: "Something noteworthy" });
    releaseRun2Gate();
    const sRun2 = await waitForRunCompletion(storage, silentReuseJob.id, sRun2Launched.id);
    assert.equal(sRun2.status, "success");
    assert.equal(sRun2.notified, true);
    assert.equal(sRun2.summary, "Heads up");
    assert.match(sRun2.resultText ?? "", /Something noteworthy/);
    assert.equal(sRun2.agentId, sPersistentId, "silent reuse continues the same session");

    // Third run: no notify -> silent_idle skipped
    const sRun3 = await waitForRunCompletion(
      storage,
      silentReuseJob.id,
      (await scheduler.runJobNow(silentReuseJob)).id,
    );
    assert.equal(sRun3.status, "skipped");
    assert.equal(sRun3.skipReason, "silent_idle");

    // RPC contract: reset session round-trips through shared schema
    const resetRpcOut = resetJobSessionRpc.output.parse({
      job: await storage.getJob(silentReuseJob.id),
      previousAgentId: sPersistentId,
    });
    assert.equal(resetRpcOut.previousAgentId, sPersistentId);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("code review hardening: persistent session hook guard, silentWhenIdle unbind, concurrent config drift, target_unavailable unbind, deleted-job run completion, and cron formatting", async () => {
  // 1. formatScheduleHuman supports `?` wildcards and rejects out-of-range minute/step patterns
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 * * ?", timeZone: "Asia/Shanghai" }, "Asia/Shanghai", "zh-CN"),
    "每天 09:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0,65 * * * *", timeZone: "UTC" }, "UTC", "en"),
    "0,65 * * * * · UTC",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "*/0 * * * *", timeZone: "UTC" }, "UTC", "en"),
    "*/0 * * * * · UTC",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 18-9 * * *", timeZone: "UTC" }, "UTC", "en"),
    "0 18-9 * * * · UTC",
  );

  // 2. hasPersistentSessionConfigChanged tracks silentWhenIdle + normalized strings
  assert.equal(
    hasPersistentSessionConfigChanged(
      { cwd: "/tmp/a", provider: "pi", model: "m1", thinking: "low", silentWhenIdle: false },
      { cwd: " /tmp/a ", provider: "pi", model: "m1", thinking: "low", silentWhenIdle: false },
    ),
    false,
  );
  assert.equal(
    hasPersistentSessionConfigChanged(
      { cwd: "/tmp/a", silentWhenIdle: false },
      { cwd: "/tmp/a", silentWhenIdle: true },
    ),
    true,
  );

  // 3. AutomationAgentTools without service must NOT inject automation_notify into inactive persistent sessions
  const standaloneTools = new AutomationAgentTools();
  type StandaloneHook = (
    payload: {
      request: {
        purpose?: string;
        labels?: Record<string, string>;
        agentId?: string;
        tools: Array<{ name: string }>;
      };
    },
    context: { paseo: PaseoApi },
  ) => Promise<{ tools: Array<{ name: string }> } | undefined>;
  let capturedStandaloneHook: StandaloneHook | null = null;
  const fakeStandaloneServer = {
    addHook: (name: string, fn: StandaloneHook) => {
      if (name === "agent.open.before") capturedStandaloneHook = fn;
      return () => {
        capturedStandaloneHook = null;
      };
    },
  } as unknown as PluginServerContext;
  standaloneTools.install(fakeStandaloneServer);
  const standaloneHook = capturedStandaloneHook as StandaloneHook | null;
  assert.ok(standaloneHook);
  const inactivePersistentRes = await standaloneHook(
    {
      request: {
        purpose: "turn",
        agentId: "agt_orphan",
        labels: {
          [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
          [AUTOMATION_JOB_LABEL]: "job_inactive",
        },
        tools: [],
      },
    },
    { paseo: {} as PaseoApi },
  );
  assert.equal(
    inactivePersistentRes,
    undefined,
    "persistent session without active run or service verification must not receive automation_notify",
  );

  // 4-7. Storage & Runner session continuation hardening
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-review-hardening-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    let createEntered!: () => void;
    let releaseCreate!: () => void;
    let createGate: Promise<void> | null = null;
    let runCallCount = 0;
    let failRunWithMissing = false;
    let onBaselineRead: (() => Promise<void>) | null = null;
    let nextAgentSeq = 1;

    const mockPaseo = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
        listModels: async () => ({ models: [] }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          refresh: async () => ({
            agent: {
              id: agentId,
              provider: "pi",
              model: "m1",
              cwd: tempDir,
              status: "idle",
              archivedAt: null,
            },
          }),
          run: async () => {
            runCallCount += 1;
            if (failRunWithMissing) {
              throw new Error("Agent not found");
            }
            return { status: "idle", final: null, error: null, lastMessage: "ok" };
          },
          waitForFinish: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "created ok",
          }),
          reload: async () => null,
          timeline: {
            refetch: async () => {
              if (onBaselineRead) {
                const cb = onBaselineRead;
                onBaselineRead = null;
                await cb();
              }
              return { entries: [], window: { maxSeq: 0 } };
            },
          },
        }),
      },
      workspaces: makeMockWorkspaces(async () => {
        const id = `agt_hard_${nextAgentSeq++}`;
        createEntered?.();
        if (createGate) {
          const gate = createGate;
          createGate = null;
          await gate;
        }
        return {
          id,
          waitForFinish: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "created ok",
          }),
          reload: async () => null,
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockPaseo);
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });

    // 4. Toggling silentWhenIdle on a bound reuse_own job unbinds persistentAgentId
    const silentToggleJob = await storage.saveJob({
      name: "Silent Unbind",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "m1",
        prompt: "Check",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "on_result",
    });
    const firstRun = await waitForRunCompletion(
      storage,
      silentToggleJob.id,
      (await scheduler.runJobNow(silentToggleJob)).id,
    );
    assert.equal(firstRun.status, "success");
    assert.ok((await storage.getJob(silentToggleJob.id))?.persistentAgentId);

    await service.updateJobFromFlat(silentToggleJob.id, { silentWhenIdle: true });
    assert.equal(
      (await storage.getJob(silentToggleJob.id))?.persistentAgentId,
      null,
      "changing silentWhenIdle must unbind persistentAgentId so system prompt refreshes",
    );

    // 5. Concurrent config edit during reuse_own creation must NOT bind the stale-config agent
    const driftJob = await storage.saveJob({
      name: "Config Drift",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "m1",
        cwd: tempDir,
        prompt: "Hello",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });
    const enteredPromise = new Promise<void>((resolve) => {
      createEntered = resolve;
    });
    createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const driftLaunched = await scheduler.runJobNow(driftJob);
    await enteredPromise;
    await service.updateJobFromFlat(driftJob.id, { cwd: join(tempDir, "new-dir") });
    releaseCreate();
    await waitForRunCompletion(storage, driftJob.id, driftLaunched.id);
    assert.equal(
      (await storage.getJob(driftJob.id))?.persistentAgentId,
      null,
      "agent created with stale cwd must not bind after concurrent config edit",
    );

    // 6. target_unavailable thrown by handle.run() on reuse_own auto-unbinds dead persistentAgentId
    const vanishJob = await storage.saveJob({
      name: "Vanishing Persistent",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "m1",
        prompt: "Ping",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(vanishJob.id, (cur) => ({
      ...cur,
      persistentAgentId: "agt_vanished",
    }));
    failRunWithMissing = true;
    const vanishRun = await waitForRunCompletion(
      storage,
      vanishJob.id,
      (await scheduler.runJobNow((await storage.getJob(vanishJob.id))!)).id,
    );
    failRunWithMissing = false;
    assert.equal(vanishRun.status, "failed");
    assert.equal(vanishRun.errorKind, "target_unavailable");
    assert.equal(
      (await storage.getJob(vanishJob.id))?.persistentAgentId,
      null,
      "target_unavailable during reuse_own continuation must auto-unbind dead persistentAgentId",
    );

    // 7. Job deleted mid-setup: the in-flight run is not aborted and records its real outcome
    const deleteRaceJob = await storage.saveJob({
      name: "Delete Race",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Still runs",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "existing_agent",
        targetAgentId: "agt_target_live",
      },
      notifyPolicy: "history_only",
    });
    const prevRunCalls = runCallCount;
    onBaselineRead = async () => {
      await service.deleteJob(deleteRaceJob.id);
    };
    const deleteRaceRun = await waitForRunCompletion(
      storage,
      deleteRaceJob.id,
      (await scheduler.runJobNow(deleteRaceJob)).id,
    );
    assert.equal(await storage.getJob(deleteRaceJob.id), null);
    assert.equal(runCallCount, prevRunCalls + 1, "Deleting a job must not abort its in-flight run");
    assert.equal(deleteRaceRun.status, "success");

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("review fixes: reuse_own cancel archives workspace without binding, baseline cancel keeps agentId, cron leading zeros, and withStandardPath", async () => {
  // 1. formatScheduleHuman normalizes leading-zero cron tokens
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 05 * *", timeZone: "Asia/Shanghai" }, "Asia/Shanghai", "zh-CN"),
    "每月 5 日 09:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 05 03 *", timeZone: "Asia/Shanghai" }, "Asia/Shanghai", "zh-CN"),
    "每年 3 月 5 日 09:00 · Asia/Shanghai",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "0 9 05 03 *", timeZone: "UTC" }, "UTC", "en"),
    "Yearly Mar 5 09:00 · UTC",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "*/05 * * * *", timeZone: "UTC" }, "UTC", "zh-CN"),
    "每 5 分钟 · UTC",
  );
  assert.equal(
    formatScheduleHuman({ kind: "cron", expression: "*/05 * * * *", timeZone: "UTC" }, "UTC", "en"),
    "Every 5 min · UTC",
  );

  // 2. withStandardPath preserves extraEnv.PATH while still appending standard dirs
  const customEnv = withStandardPath({ PATH: "/custom/bin:/other/bin" });
  assert.ok(customEnv.PATH?.startsWith("/custom/bin:/other/bin:"));
  assert.ok(customEnv.PATH?.includes("/usr/bin"));

  // 3. Cancelling a reuse_own run during agents.create archives workspace & does NOT bind persistentAgentId
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-review-fixes2-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    let archiveCount = 0;
    let createEntered!: () => void;
    let releaseCreate!: () => void;
    let baselineEntered!: () => void;
    let releaseBaseline!: () => void;

    const mockPaseo = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          refresh: async () => ({
            agent: {
              id: agentId,
              status: "idle",
              archivedAt: null,
              provider: "pi",
              model: "m1",
              cwd: tempDir,
            },
          }),
          run: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "should not run",
          }),
          waitForFinish: async () => ({
            status: "idle",
            final: null,
            error: null,
            lastMessage: "ok",
          }),
          reload: async () => null,
          timeline: {
            refetch: async () => {
              baselineEntered?.();
              await new Promise<void>((resolve) => {
                releaseBaseline = resolve;
              });
              return { entries: [], window: { maxSeq: 1 } };
            },
          },
        }),
      },
      workspaces: makeMockWorkspaces(
        async () => {
          createEntered?.();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
          return {
            id: "agt_cancelled_persistent",
            reload: async () => null,
            waitForFinish: async () => ({
              status: "idle",
              final: null,
              error: null,
              lastMessage: "ok",
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
        {
          onArchiveWorkspace: () => {
            archiveCount += 1;
          },
        },
      ),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockPaseo);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);

    const reuseJob = await storage.saveJob({
      name: "Cancel During Create",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "m1",
        prompt: "Hello",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });

    const createEnteredPromise = new Promise<void>((resolve) => {
      createEntered = resolve;
    });
    const launched = await scheduler.runJobNow(reuseJob);
    await createEnteredPromise;
    const cancelPromise = runner.cancelRun(reuseJob.id, launched.id);
    releaseCreate();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, "cancelled");
    assert.equal(archiveCount, 1, "newly created workspace must be archived on cancel before start");
    assert.equal(
      (await storage.getJob(reuseJob.id))?.persistentAgentId,
      null,
      "cancelled reuse_own run must never bind persistentAgentId to an archived workspace",
    );

    // 4. Cancelling during readTimelineBaseline on existing_agent preserves agentId on cancelled run
    const existingJob = await storage.saveJob({
      name: "Cancel During Baseline",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Continue",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "existing_agent",
        targetAgentId: "agt_target_baseline",
      },
      notifyPolicy: "history_only",
    });

    const baselineEnteredPromise = new Promise<void>((resolve) => {
      baselineEntered = resolve;
    });
    const launched2 = await scheduler.runJobNow(existingJob);
    await baselineEnteredPromise;
    const cancelPromise2 = runner.cancelRun(existingJob.id, launched2.id);
    releaseBaseline();
    const cancelled2 = await cancelPromise2;
    assert.equal(cancelled2.status, "cancelled");
    assert.equal(
      cancelled2.agentId,
      "agt_target_baseline",
      "cancelled run during baseline read must preserve target agentId",
    );

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("audit fixes: reuse_own busy skips tool registration, pre-run cancel avoids handle.run, setup error log includes agentId, connection.stop clears pluginApi", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-audit-fixes-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    // 1. DaemonConnectionManager.stop() clears pluginApi
    const stoppedConn = new DaemonConnectionManager();
    stoppedConn.attach({} as unknown as PaseoApi);
    assert.equal(stoppedConn.connected, true);
    await stoppedConn.stop();
    assert.equal(stoppedConn.connected, false);
    assert.throws(() => stoppedConn.acquirePaseo());

    // 2. reuse_own agent_busy never routes automation_notify to the skipped run,
    //    and cancel arriving right before Step 3 never calls handle.run()
    let releaseBusyRefresh: (() => void) | null = null;
    let busyRefreshEntered: (() => void) | null = null;
    let existingRunCalls = 0;
    let existingReloadCalls = 0;

    const agentTools = new AutomationAgentTools();
    let capturedHook:
      | ((
          payload: {
            request: {
              purpose: string;
              background?: boolean;
              agentId: string;
              labels?: Record<string, string>;
              tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<unknown> }>;
              appendSystemPrompt?: string[];
            };
          },
          context: { paseo: PaseoApi },
        ) => Promise<{
          tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<unknown> }>;
        } | undefined>)
      | null = null;

    const mockServer = {
      addHook: (_name: string, handler: typeof capturedHook) => {
        capturedHook = handler;
        return () => {};
      },
    } as unknown as PluginServerContext;

    const mockPaseo = {
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          refresh: async () => {
            if (agentId === "agt_busy_persistent") {
              busyRefreshEntered?.();
              await new Promise<void>((resolve) => {
                releaseBusyRefresh = resolve;
              });
              return {
                agent: {
                  id: agentId,
                  status: "running",
                  provider: "pi",
                  model: "m1",
                  cwd: tempDir,
                  archivedAt: null,
                },
              };
            }
            if (agentId === "agt_archived_target") {
              return {
                agent: {
                  id: agentId,
                  status: "idle",
                  provider: "pi",
                  model: "m1",
                  cwd: tempDir,
                  archivedAt: "2026-11-28T00:00:00.000Z",
                },
              };
            }
            return {
              agent: {
                id: agentId,
                status: "idle",
                provider: "pi",
                model: "m1",
                cwd: tempDir,
                archivedAt: null,
              },
            };
          },
          run: async () => {
            existingRunCalls += 1;
            return { status: "idle", final: null, error: null, lastMessage: "should not run" };
          },
          reload: async () => {
            existingReloadCalls += 1;
          },
          timeline: {
            refetch: async () => ({ entries: [], window: { maxSeq: 1 } }),
          },
        }),
      },
      workspaces: makeMockWorkspaces(async () => {
        throw new Error("workspaces.create should not be called");
      }),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockPaseo);
    const runner = new AutomationRunner(
      storage,
      connection,
      agentTools,
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });
    agentTools.install(mockServer, { service });

    // Create a reuse_own job bound to a busy persistent agent
    const busyJob = await storage.saveJob({
      name: "Busy Persistent Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "pi",
        model: "m1",
        prompt: "Check status",
        silentWhenIdle: true,
        timeoutMs: 10_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(busyJob.id, (current) => ({
      ...current,
      persistentAgentId: "agt_busy_persistent",
    }));

    // Install notify tool for the persistent session (as if opened earlier)
    const hookRes = await capturedHook!(
      {
        request: {
          purpose: "automation",
          agentId: "agt_busy_persistent",
          labels: {
            "paseo-automations.jobId": busyJob.id,
            "paseo-automations.sessionMode": "persistent",
          },
          tools: [],
        },
      },
      { paseo: mockPaseo },
    );
    const notifyTool = hookRes?.tools.find((t) => t.name === "automation_notify");
    assert.ok(notifyTool, "persistent session should receive automation_notify tool");

    const busyEnteredPromise = new Promise<void>((resolve) => {
      busyRefreshEntered = resolve;
    });
    const busyRun = await scheduler.runJobNow((await storage.getJob(busyJob.id))!);
    await busyEnteredPromise;

    // While refresh() is in flight for an already-busy persistent session, calling automation_notify
    // from the interactive turn must NOT route to the pending run.
    const notifyDuringRefresh = (await notifyTool.execute(
      { message: "interactive chat message" },
      {},
    )) as { structuredContent?: { ok?: boolean; active?: boolean } };
    assert.equal(notifyDuringRefresh.structuredContent?.ok, false);
    assert.equal(notifyDuringRefresh.structuredContent?.active, false);

    releaseBusyRefresh!();
    const skippedBusy = await waitForRunCompletion(storage, busyJob.id, busyRun.id);
    assert.equal(skippedBusy.status, "skipped");
    assert.equal(skippedBusy.skipReason, "agent_busy");

    // 3. Cancel arriving during upsertRun(runningWithAgent) before handle.run() must NOT call handle.run()
    const cancelPreRunJob = await storage.saveJob({
      name: "Cancel Before Handle Run",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Do not send if cancelled",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "existing_agent",
        targetAgentId: "agt_pre_run_cancel",
      },
      notifyPolicy: "history_only",
    });

    const origUpsert = storage.upsertRun.bind(storage);
    let cancelTriggered = false;
    let cancelPromise: Promise<unknown> | null = null;
    storage.upsertRun = async (run) => {
      const res = await origUpsert(run);
      if (run.jobId === cancelPreRunJob.id && run.agentId === "agt_pre_run_cancel" && !cancelTriggered) {
        cancelTriggered = true;
        cancelPromise = runner.cancelRun(cancelPreRunJob.id, run.id);
      }
      return res;
    };
    try {
      const launched = await scheduler.runJobNow(cancelPreRunJob);
      const settled = await waitForRunCompletion(storage, cancelPreRunJob.id, launched.id);
      if (cancelPromise) await cancelPromise;
      assert.equal(settled.status, "cancelled");
      assert.equal(existingRunCalls, 0, "handle.run must not be called after run is cancelled");
      assert.equal(existingReloadCalls, 0, "cancelled existing_agent run must not reload the session");
    } finally {
      storage.upsertRun = origUpsert;
    }

    // 4. Setup failure log on existing_agent includes AgentId header
    const archivedJob = await storage.saveJob({
      name: "Archived Target Log",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Ping",
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "existing_agent",
        targetAgentId: "agt_archived_target",
      },
      notifyPolicy: "history_only",
    });
    const archivedRun = await scheduler.runJobNow(archivedJob);
    const archivedSettled = await waitForRunCompletion(storage, archivedJob.id, archivedRun.id);
    assert.equal(archivedSettled.status, "failed");
    assert.equal(archivedSettled.errorKind, "target_unavailable");
    const archivedLog = await storage.readRunLog(archivedRun.id);
    assert.match(archivedLog.content, /AgentId: agt_archived_target/);

    await runner.cancelAll();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveTimeZoneOptions includes UTC, common zones, current value, and sorts", () => {
  const zones = resolveTimeZoneOptions("Asia/Shanghai");
  assert.ok(zones.includes("UTC"), "UTC must always be selectable");
  assert.ok(zones.includes("Asia/Shanghai"), "current zone must be included");
  assert.ok(zones.includes("Asia/Tokyo"), "canonical zones must be included");
  assert.ok(zones.length >= 20, `expected a meaningful zone list, got ${zones.length}`);

  // Sorted output (localeCompare ordering, stable regardless of insertion order)
  const sortedCopy = [...zones].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(zones, sortedCopy);

  // Invalid or alias values stay selectable so existing settings remain visible
  const withInvalid = resolveTimeZoneOptions("Invalid/Zone");
  assert.ok(withInvalid.includes("Invalid/Zone"));
  const withAlias = resolveTimeZoneOptions("US/Pacific");
  assert.ok(withAlias.includes("US/Pacific"));

  // No duplicates when the current value is already in the base list
  const utcZones = resolveTimeZoneOptions("UTC");
  assert.equal(utcZones.filter((z) => z === "UTC").length, 1);

  // Undefined/empty current value yields the base list
  const base = resolveTimeZoneOptions();
  assert.ok(base.includes("UTC"));
  assert.ok(!base.includes(""));

  // Extra time zones (e.g. legacy system alias like Asia/Calcutta) are trimmed, deduplicated, and sorted
  const withExtras = resolveTimeZoneOptions("  Asia/Shanghai  ", [" Asia/Calcutta ", "UTC", "", "  ", "Asia/Calcutta"]);
  assert.ok(withExtras.includes("Asia/Calcutta"), "system alias extra zone must be included");
  assert.equal(withExtras.filter((z) => z === "Asia/Calcutta").length, 1);
  assert.equal(withExtras.filter((z) => z === "Asia/Shanghai").length, 1);
  assert.equal(withExtras.filter((z) => z === "UTC").length, 1);
  assert.deepEqual(withExtras, [...withExtras].sort((a, b) => a.localeCompare(b)));
  const commonWithAlias = getCommonTimeZones("Asia/Calcutta", new Set(withExtras));
  assert.equal(commonWithAlias[0], "Asia/Calcutta", "system alias must appear first in Common list");
});

test("time zone picker metadata, offsets, common list, and region/query filtering", () => {
  const winterDate = new Date("2026-01-15T12:00:00Z");
  assert.equal(getTimeZoneOffsetLabel("UTC", winterDate), "UTC+00:00");
  assert.equal(getTimeZoneOffsetLabel("Asia/Shanghai", winterDate), "UTC+08:00");
  assert.equal(getTimeZoneOffsetLabel("Asia/Kolkata", winterDate), "UTC+05:30");
  assert.equal(getTimeZoneOffsetLabel("America/New_York", winterDate), "UTC-05:00");
  assert.equal(getTimeZoneOffsetLabel("Invalid/Zone", winterDate), "");

  assert.equal(formatCompactUtcOffset("UTC+00:00"), "UTC");
  assert.equal(formatCompactUtcOffset("UTC+08:00"), "UTC+8");
  assert.equal(formatCompactUtcOffset("UTC-05:00"), "UTC-5");
  assert.equal(formatCompactUtcOffset("UTC+05:30"), "UTC+5:30");
  assert.equal(formatCompactUtcOffset(""), "");

  const sample = [
    "Africa/Cairo",
    "America/Los_Angeles",
    "America/New_York",
    "Asia/Kolkata",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Europe/London",
    "Invalid/Zone",
    "Pacific/Auckland",
    "UTC",
  ];
  const meta = resolveTimeZoneMeta(sample, winterDate);
  const la = meta.find((m) => m.id === "America/Los_Angeles")!;
  assert.equal(la.region, "America");
  assert.equal(la.city, "Los Angeles");
  assert.equal(la.offsetLabel, "UTC-08:00");
  assert.equal(la.compactOffset, "UTC-8");

  const invalid = meta.find((m) => m.id === "Invalid/Zone")!;
  assert.equal(invalid.offsetLabel, "");
  assert.equal(invalid.compactOffset, "");

  const common = getCommonTimeZones("Australia/Sydney", new Set(sample));
  assert.equal(common[0], "Australia/Sydney", "system zone should be pinned first");
  assert.equal(common.filter((z) => z === "Australia/Sydney").length, 1);
  assert.ok(common.includes("Asia/Shanghai"));
  assert.ok(!common.includes("Asia/Singapore"), "unavailable zone excluded when available set is passed");

  // Common region preserves curated order
  const commonFiltered = filterTimeZoneMeta(meta, "", "common", common);
  assert.equal(commonFiltered[0]?.id, "Australia/Sydney");
  assert.equal(commonFiltered[1]?.id, "Asia/Shanghai");

  // Oceania combines Australia + Pacific
  const oceania = filterTimeZoneMeta(meta, "", "Oceania", common).map((m) => m.id);
  assert.deepEqual(oceania, ["Australia/Sydney", "Pacific/Auckland"]);

  // Query searches globally across all regions, including by city and common UTC/GMT offset notations
  for (const query of ["+8", "+08:00", "+8:00", "UTC+8", "GMT+8", "gmt+08:00"]) {
    const ids = filterTimeZoneMeta(meta, query, "Europe", common).map((m) => m.id);
    assert.deepEqual(ids, ["Asia/Shanghai"], `expected query "${query}" to match Asia/Shanghai`);
  }
  for (const query of ["-5", "-05:00", "-5:00", "UTC-5", "GMT-5", "gmt-5:00"]) {
    const ids = filterTimeZoneMeta(meta, query, "Asia", common).map((m) => m.id);
    assert.deepEqual(ids, ["America/New_York"], `expected query "${query}" to match America/New_York`);
  }
  for (const query of ["+5:30", "+05:30", "UTC+5:30", "GMT+5:30"]) {
    const ids = filterTimeZoneMeta(meta, query, "Europe", common).map((m) => m.id);
    assert.deepEqual(ids, ["Asia/Kolkata"], `expected query "${query}" to match Asia/Kolkata`);
  }
  for (const query of ["UTC+0", "GMT+0"]) {
    const ids = filterTimeZoneMeta(meta, query, "Asia", common).map((m) => m.id);
    assert.ok(ids.includes("UTC") && ids.includes("Europe/London"), `expected query "${query}" to match UTC+00:00 zones`);
    assert.ok(!ids.includes("America/New_York") && !ids.includes("Australia/Sydney"), `expected query "${query}" not to match -05/+11 zones`);
  }
  for (const query of ["+0:00", "+00:00", "UTC+0:00", "GMT+0:00"]) {
    const ids = filterTimeZoneMeta(meta, query, "Asia", common).map((m) => m.id);
    assert.ok(ids.includes("UTC") && ids.includes("Europe/London"), `expected query "${query}" to match UTC+00:00 zones`);
    assert.ok(!ids.includes("Asia/Shanghai"), `expected query "${query}" not to match UTC+08:00`);
  }
  const byCity = filterTimeZoneMeta(meta, "los angeles", "Asia", common).map((m) => m.id);
  assert.deepEqual(byCity, ["America/Los_Angeles"]);

  // Full 400+ IANA catalog repeated resolution stays accurate and cache-stable
  const allZones = resolveTimeZoneOptions("Invalid/Zone", ["Asia/Calcutta"]);
  assert.ok(allZones.length >= 400, `expected full IANA catalog (400+ zones), got ${allZones.length}`);
  const firstPass = resolveTimeZoneMeta(allZones, winterDate);
  const secondPass = resolveTimeZoneMeta(allZones, winterDate);
  assert.deepEqual(secondPass, firstPass);
  for (const item of secondPass) {
    if (item.id === "Invalid/Zone") {
      assert.equal(item.offsetLabel, "");
      assert.equal(isValidTimeZone(item.id), false);
    } else {
      assert.match(item.offsetLabel, /^UTC[+-]\d{2}:\d{2}$/, `expected valid offsetLabel for ${item.id}`);
      assert.equal(getTimeZoneOffsetLabel(item.id, winterDate), item.offsetLabel);
      assert.equal(isValidTimeZone(item.id), true);
    }
  }
  assert.equal(formatIsoInTimeZone(winterDate, "Asia/Shanghai"), "2026-01-15T20:00:00+08:00");
  assert.equal(formatIsoInTimeZone(winterDate, "UTC"), "2026-01-15T12:00:00Z");
  assert.equal(formatIsoInTimeZone(winterDate, "Invalid/Zone"), winterDate.toISOString());
});

test("buildPaseoNotificationPayload formats title/body cleanly, truncates surrogate-safely, and bounds open/data", () => {
  // 1. Failure event uses job-scoped failure key and screen deep-link
  const failedPayload = buildPaseoNotificationPayload({
    runId: "run_fail_1",
    jobId: "job_sync",
    jobName: "Nightly Sync",
    mode: "script",
    status: "failed",
    severity: "error",
    title: "Nightly Sync 执行失败",
    body: "ECONNREFUSED 127.0.0.1:5432",
    occurredAt: "2026-12-15T01:00:00.000Z",
    explicit: false,
  });
  assert.equal(failedPayload.title, "Nightly Sync 执行失败");
  assert.equal(failedPayload.body, "ECONNREFUSED 127.0.0.1:5432");
  assert.equal(failedPayload.key, "job:job_sync:failed");
  assert.deepEqual(failedPayload.open, {
    type: "screen",
    screenId: "main",
    params: { jobId: "job_sync", runId: "run_fail_1" },
  });
  assert.deepEqual(failedPayload.data, {
    jobId: "job_sync",
    runId: "run_fail_1",
    status: "failed",
  });

  // 2. Script success avoids repeating identical summary in title + body
  const scriptPayload = buildPaseoNotificationPayload({
    runId: "run_ok_1",
    jobId: "job_backup",
    jobName: "Backup",
    mode: "script",
    status: "success",
    severity: "success",
    title: "Backed up 12 files",
    body: "Backed up 12 files\nTotal: 42 MB",
    occurredAt: "2026-12-15T02:00:00.000Z",
    explicit: false,
  });
  assert.equal(scriptPayload.title, "Backup");
  assert.equal(scriptPayload.body, "Backed up 12 files\nTotal: 42 MB");
  assert.equal(scriptPayload.key, "run:run_ok_1");

  // 3. Explicit agent notification combines job name + headline and strips duplicate **title** prefix from body
  const explicitPayload = buildPaseoNotificationPayload({
    runId: "run_explicit_1",
    jobId: "trg_pr",
    jobName: "PR Watcher",
    mode: "agent",
    status: "success",
    severity: "success",
    title: "PR #42 needs review",
    body: "**PR #42 needs review**\nAlice opened a new PR touching auth middleware.",
    occurredAt: "2026-12-15T03:00:00.000Z",
    explicit: true,
  });
  assert.equal(explicitPayload.title, "PR Watcher: PR #42 needs review");
  assert.equal(explicitPayload.body, "Alice opened a new PR touching auth middleware.");
  assert.equal(explicitPayload.key, "run:run_explicit_1");

  // 4. Surrogate-safe truncation respects Paseo's 160/500 char limits and oversized IDs fall back cleanly
  const longEmoji = "🚀".repeat(400);
  const longId = "x".repeat(400);
  const boundedPayload = buildPaseoNotificationPayload({
    runId: longId,
    jobId: longId,
    jobName: longEmoji,
    mode: "script",
    status: "failed",
    severity: "error",
    title: "",
    body: longEmoji,
    occurredAt: "2026-12-15T04:00:00.000Z",
    explicit: false,
  });
  assert.ok(boundedPayload.title.length > 0 && boundedPayload.title.length <= 160);
  assert.ok(boundedPayload.body.length > 0 && boundedPayload.body.length <= 500);
  assert.ok((boundedPayload.key?.length ?? 0) <= 128);
  assert.equal(Buffer.from(boundedPayload.title, "utf8").toString("utf8"), boundedPayload.title);
  assert.equal(Buffer.from(boundedPayload.body, "utf8").toString("utf8"), boundedPayload.body);
  assert.deepEqual(boundedPayload.open, { type: "screen", screenId: "main" });
  assert.ok(Buffer.byteLength(JSON.stringify(boundedPayload.open), "utf8") <= 1024);
  if (boundedPayload.data !== undefined) {
    assert.ok(Buffer.byteLength(JSON.stringify(boundedPayload.data), "utf8") <= 1024);
  }
});

test("PaseoNotifierChannel enforces policy/channel/global toggle, handles all Paseo statuses, and integrates with runner", async () => {
  const sentInputs: PluginNotificationSendInput[] = [];
  let nextResult: PluginNotificationSendResult = { status: "sent", notificationId: "ntf_1" };
  const fakeNotifications: PluginNotifications = {
    async send(input) {
      sentInputs.push(input);
      return nextResult;
    },
  };

  // Unavailable channel when server.notifications is absent
  const unavailableChannel = new PaseoNotifierChannel(undefined);
  assert.equal(unavailableChannel.isAvailable(), false);
  assert.equal(unavailableChannel.isEnabled(DEFAULT_PLUGIN_SETTINGS), false);
  assert.deepEqual(await unavailableChannel.sendTest(), { status: "unavailable" });

  const unavailableDispatcher = new DefaultNotificationDispatcher();
  unavailableDispatcher.register(unavailableChannel);
  const unavailablePaseoInfo = unavailableDispatcher
    .listChannels(DEFAULT_PLUGIN_SETTINGS)
    .find((c) => c.id === "paseo");
  assert.equal(unavailablePaseoInfo?.available, false);
  assert.equal(unavailablePaseoInfo?.enabled, false);
  assert.equal(
    unavailableDispatcher.listChannels(DEFAULT_PLUGIN_SETTINGS).find((c) => c.id === "history")?.available,
    true,
  );

  // Enabled by default when server.notifications is present
  const paseoChannel = new PaseoNotifierChannel(fakeNotifications);
  const dispatcher = new DefaultNotificationDispatcher();
  dispatcher.register(paseoChannel);

  const defaultChannels = dispatcher.listChannels(DEFAULT_PLUGIN_SETTINGS);
  const defaultPaseoInfo = defaultChannels.find((c) => c.id === "paseo");
  assert.equal(defaultPaseoInfo?.available, true);
  assert.equal(defaultPaseoInfo?.enabled, true);

  const disabledSettings = {
    ...DEFAULT_PLUGIN_SETTINGS,
    notifications: {
      channels: {
        paseo: { enabled: false, config: {} },
      },
    },
  };
  const disabledPaseoInfo = dispatcher.listChannels(disabledSettings).find((c) => c.id === "paseo");
  assert.equal(disabledPaseoInfo?.available, true);
  assert.equal(disabledPaseoInfo?.enabled, false);

  const baseEvent: AutomationNotificationEvent = {
    runId: "run_1",
    jobId: "job_1",
    jobName: "Check Alerts",
    mode: "agent",
    status: "success",
    severity: "success",
    title: "All clear",
    body: "Checked 3 endpoints",
    occurredAt: "2026-12-15T05:00:00.000Z",
    explicit: false,
  };

  // Global disabled blocks delivery even when policy matches
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "on_result" }, disabledSettings);
  assert.equal(sentInputs.length, 0);

  // history_only never pushes
  await dispatcher.dispatch({ ...baseEvent, status: "failed", severity: "error" }, { notifyPolicy: "history_only" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 0);

  // on_result skips skipped, pushes BOTH success & failed
  await dispatcher.dispatch({ ...baseEvent, status: "skipped", severity: "info" }, { notifyPolicy: "on_result" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 0);
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "on_result" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 1);
  await dispatcher.dispatch({ ...baseEvent, status: "failed", severity: "error" }, { notifyPolicy: "on_result" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 2);

  // legacy on_error / explicit_only normalize to on_result in dispatcher as well
  await dispatcher.dispatch({ ...baseEvent, status: "skipped", severity: "info" }, { notifyPolicy: "on_error" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 2);
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "on_error" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 3);
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "explicit_only" }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 4);

  // notifyChannels exclusion respected
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "on_result", notifyChannels: ["other"] }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 4);
  await dispatcher.dispatch(baseEvent, { notifyPolicy: "on_result", notifyChannels: ["paseo"] }, DEFAULT_PLUGIN_SETTINGS);
  assert.equal(sentInputs.length, 5);

  // sendTest maps all 4 Paseo statuses cleanly
  nextResult = { status: "sent", notificationId: "ntf_test_1" };
  assert.deepEqual(await paseoChannel.sendTest({ title: "Ping", body: "Pong" }), {
    status: "sent",
    notificationId: "ntf_test_1",
  });
  nextResult = { status: "suppressed", reason: "focused" };
  assert.deepEqual(await paseoChannel.sendTest(), { status: "suppressed", reason: "focused" });
  nextResult = { status: "deduplicated" };
  assert.deepEqual(await paseoChannel.sendTest(), { status: "deduplicated" });
  nextResult = { status: "rate_limited" };
  assert.deepEqual(await paseoChannel.sendTest(), { status: "rate_limited" });

  // End-to-end runner integration:
  // - Notifications ON (on_result) pushes both errors and results AND records history
  // - Notifications OFF (history_only) suppresses push AND still records history
  sentInputs.length = 0;
  nextResult = { status: "sent", notificationId: "ntf_e2e_1" };
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-paseo-notify-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const runner = new AutomationRunner(storage, connection, agentTools, dispatcher, () => {});
    const failJob = await storage.saveJob({
      name: "Mobile Push Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo disk full >&2; exit 1",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "on_result",
    });

    const launchedFail = await runner.launchJob(failJob, "manual", new Date());
    const finishedFail = await waitForRunCompletion(storage, failJob.id, launchedFail.id);
    assert.equal(finishedFail.status, "failed");
    assert.equal(sentInputs.length, 1);
    assert.equal(sentInputs[0]?.title, "Mobile Push Script 执行失败");
    assert.match(sentInputs[0]?.body ?? "", /disk full/);
    assert.equal(sentInputs[0]?.key, `job:${failJob.id}:failed`);
    assert.deepEqual(sentInputs[0]?.open, {
      type: "screen",
      screenId: "main",
      params: { jobId: failJob.id, runId: launchedFail.id },
    });

    const okJob = await storage.saveJob({
      name: "Daily Report Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo report ready",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "on_result",
    });
    const launchedOk = await runner.launchJob(okJob, "manual", new Date());
    const finishedOk = await waitForRunCompletion(storage, okJob.id, launchedOk.id);
    assert.equal(finishedOk.status, "success");
    assert.equal(sentInputs.length, 2);
    assert.equal(sentInputs[1]?.title, "Daily Report Script");
    assert.match(sentInputs[1]?.body ?? "", /report ready/);

    const silentJob = await storage.saveJob({
      name: "Silent History Script",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo logged only",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });
    const launchedSilent = await runner.launchJob(silentJob, "manual", new Date());
    const finishedSilent = await waitForRunCompletion(storage, silentJob.id, launchedSilent.id);
    assert.equal(finishedSilent.status, "success");
    assert.equal(sentInputs.length, 2, "history_only must not send Paseo push notifications");

    const history = await storage.queryRuns({ filter: "all", limit: 20 });
    assert.deepEqual(
      new Set(history.runs.map((r) => r.id)),
      new Set([launchedFail.id, launchedOk.id, launchedSilent.id]),
      "history must record all runs regardless of notification switch",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("storage auto-migrates legacy on_error/explicit_only notifyPolicy to on_result while preserving history_only", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-notify-migrate-"));
  try {
    const now = "2026-12-15T12:00:00.000Z";
    const baseJob = {
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 30 },
      script: { command: "echo hi", timeoutMs: 60_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      createdAt: now,
      updatedAt: now,
    };
    await writeFile(
      join(tempDir, "jobs.json"),
      JSON.stringify(
        {
          version: 1,
          jobs: [
            { ...baseJob, id: "job_on_error", name: "Legacy On Error", notifyPolicy: "on_error" },
            {
              ...baseJob,
              id: "job_explicit",
              name: "Legacy Explicit Only",
              mode: "agent",
              script: undefined,
              agent: { prompt: "Check", silentWhenIdle: false, timeoutMs: 60_000, sessionMode: "fresh" },
              notifyPolicy: "explicit_only",
            },
            { ...baseJob, id: "job_history", name: "Silent History", notifyPolicy: "history_only" },
            { ...baseJob, id: "job_missing", name: "Pre-v1.1 No Policy" },
            { ...baseJob, id: "job_on_result", name: "Already On Result", notifyPolicy: "on_result" },
          ],
        },
        null,
        2,
      ),
    );

    const storage = new AutomationStorage(tempDir);
    await storage.init();

    assert.equal((await storage.getJob("job_on_error"))?.notifyPolicy, "on_result");
    assert.equal((await storage.getJob("job_on_error"))?.script?.skipOnEmptyOutput, true);
    assert.equal((await storage.getJob("job_explicit"))?.notifyPolicy, "on_result");
    assert.equal((await storage.getJob("job_history"))?.notifyPolicy, "history_only");
    assert.equal((await storage.getJob("job_history"))?.script?.skipOnEmptyOutput, false);
    assert.equal((await storage.getJob("job_missing"))?.notifyPolicy, "history_only");
    assert.equal((await storage.getJob("job_missing"))?.script?.skipOnEmptyOutput, false);
    assert.equal((await storage.getJob("job_on_result"))?.notifyPolicy, "on_result");
    assert.equal((await storage.getJob("job_on_result"))?.script?.skipOnEmptyOutput, true);

    // Migrated policies are persisted to disk so subsequent loads see canonical values
    const persisted = JSON.parse(await readFile(join(tempDir, "jobs.json"), "utf8")) as {
      jobs: Array<{ id: string; notifyPolicy: string }>;
    };
    const byId = new Map(persisted.jobs.map((j) => [j.id, j.notifyPolicy]));
    assert.equal(byId.get("job_on_error"), "on_result");
    assert.equal(byId.get("job_explicit"), "on_result");
    assert.equal(byId.get("job_history"), "history_only");
    assert.equal(byId.get("job_missing"), "history_only");
    assert.equal(byId.get("job_on_result"), "on_result");

    // Reloading on a fresh AutomationStorage instance is idempotent
    const reloaded = new AutomationStorage(tempDir);
    await reloaded.init();
    assert.equal((await reloaded.getJob("job_on_error"))?.notifyPolicy, "on_result");
    assert.equal((await reloaded.getJob("job_history"))?.notifyPolicy, "history_only");

    // Saving a legacy draft through AutomationService normalizes to on_result
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(reloaded, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(reloaded, runner);
    const service = new AutomationService({
      storage: reloaded,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });
    const saved = await service.saveJob({
      name: "Legacy Draft Save",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 30 },
      script: { command: "echo hi", timeoutMs: 60_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "explicit_only",
    });
    assert.equal(saved.notifyPolicy, "on_result");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("flat create/update defaults enable notifications and silent-when-idle while auto-disabling silentWhenIdle on existing_agent switch", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-create-defaults-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const connection = new DaemonConnectionManager();
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner, () => {});
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });

    const scriptRes = await service.createJobFromFlat({
      name: "Default Script",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "echo ok",
    });
    assert.equal(scriptRes.job.script?.skipOnEmptyOutput, true);
    assert.equal(scriptRes.job.notifyPolicy, "on_result");

    const agentRes = await service.createJobFromFlat({
      name: "Default Agent",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Check alerts",
    });
    assert.equal(agentRes.job.agent?.silentWhenIdle, true);
    assert.equal(agentRes.job.notifyPolicy, "on_result");

    const existingRes = await service.createJobFromFlat({
      name: "Default Existing Agent",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Check thread",
      sessionMode: "existing_agent",
      targetAgentId: "agent_123",
    });
    assert.equal(existingRes.job.agent?.silentWhenIdle, false);
    assert.equal(existingRes.job.notifyPolicy, "on_result");

    // Switching a default agent job (silentWhenIdle=true) to existing_agent without explicit silentWhenIdle succeeds and disables it
    const switchedToExisting = await service.updateJobFromFlat(agentRes.job.id, {
      sessionMode: "existing_agent",
      targetAgentId: "agent_456",
    });
    assert.equal(switchedToExisting.job.agent?.sessionMode, "existing_agent");
    assert.equal(switchedToExisting.job.agent?.silentWhenIdle, false);

    // Explicitly passing silentWhenIdle=true with existing_agent still rejects
    await assert.rejects(
      () =>
        service.updateJobFromFlat(agentRes.job.id, {
          sessionMode: "existing_agent",
          targetAgentId: "agent_456",
          silentWhenIdle: true,
        }),
      /existing_agent.*silentWhenIdle/,
    );

    // Updating a fresh agent job with explicit silentWhenIdle=false preserves the saved value
    const explicitFalseAgent = await service.createJobFromFlat({
      name: "Non-silent Agent",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Always report",
      silentWhenIdle: false,
    });
    const updatedNonSilent = await service.updateJobFromFlat(explicitFalseAgent.job.id, {
      notes: "Keep non-silent",
    });
    assert.equal(updatedNonSilent.job.agent?.silentWhenIdle, false);

    // Switching script -> agent (fresh) with no prior silentWhenIdle defaults to true
    const scriptToAgent = await service.updateJobFromFlat(scriptRes.job.id, {
      mode: "agent",
      prompt: "Now agent",
    });
    assert.equal(scriptToAgent.job.agent?.silentWhenIdle, true);

    // Event-triggered jobs created via createEventJobFromFlat share the same defaults
    const conn = await storage.saveTriggerConnection({
      name: "GH Conn",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_test_token_123",
    });
    const eventAgent = await service.createEventJobFromFlat({
      name: "Default Event Agent",
      mode: "agent",
      connectionId: conn.id,
      repository: "acme/repo",
      resources: ["issues"],
      prompt: "Triage issue",
    });
    assert.equal(eventAgent.job.agent?.silentWhenIdle, true);
    assert.equal(eventAgent.job.notifyPolicy, "on_result");

    const eventExisting = await service.createEventJobFromFlat({
      name: "Default Event Existing Agent",
      mode: "agent",
      connectionId: conn.id,
      repository: "acme/repo",
      resources: ["issues"],
      prompt: "Post to thread",
      sessionMode: "existing_agent",
      targetAgentId: "agent_789",
    });
    assert.equal(eventExisting.job.agent?.silentWhenIdle, false);
    assert.equal(eventExisting.job.notifyPolicy, "on_result");

    const eventSwitched = await service.updateEventJobFromFlat(eventAgent.job.id, {
      sessionMode: "existing_agent",
      targetAgentId: "agent_789",
    });
    assert.equal(eventSwitched.job.agent?.sessionMode, "existing_agent");
    assert.equal(eventSwitched.job.agent?.silentWhenIdle, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("notifications gate silent-when-idle and skip-on-empty-output across service, runner, and persistent sessions", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-notify-gate-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const capturedPrompts: string[][] = [];
    let hookFn: ((event: { request: { purpose: string; labels?: Record<string, string>; agentId?: string; tools: Array<{ name: string; execute: (input: Record<string, unknown>) => unknown }>; appendSystemPrompt?: string[] } }, ctx: { paseo: unknown }) => Promise<{ tools: unknown[]; appendSystemPrompt?: string[] } | undefined>) | null = null;
    const mockServer = {
      addHook: (_name: string, fn: typeof hookFn) => {
        hookFn = fn;
        return () => { hookFn = null; };
      },
    } as unknown as Parameters<AutomationAgentTools["install"]>[0];

    const agentTools = new AutomationAgentTools();
    let seq = 0;
    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: makeMockWorkspaces(async (opts: { labels?: Record<string, string> }) => {
        const agentId = `agt_gate_${++seq}`;
        const hooked = await hookFn?.(
          { request: { purpose: "turn", labels: opts.labels, agentId, tools: [] } },
          { paseo: mockApi },
        );
        capturedPrompts.push(hooked?.appendSystemPrompt ?? []);
        return {
          id: agentId,
          reload: async () => null,
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "Nothing new" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          refresh: async () => ({ agent: { id: agentId, status: "idle", provider: "pi", model: "m1", cwd: tempDir, archivedAt: null } }),
          run: async () => ({ status: "idle", final: null, error: null, lastMessage: "Still nothing new" }),
          cancel: async () => {},
        };
      }),
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          refresh: async () => ({ agent: { id: agentId, status: "idle", provider: "pi", model: "m1", cwd: tempDir, archivedAt: null } }),
          timeline: { refetch: async () => ({ entries: [] }) },
          run: async () => ({ status: "idle", final: null, error: null, lastMessage: "Continued" }),
          cancel: async () => {},
        }),
      },
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner, () => {});
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: () => {},
    });
    const removeHook = agentTools.install(mockServer, { service });

    try {
      // 1. Creating jobs with notifyPolicy="history_only" disables skipOnEmptyOutput & silentWhenIdle by default,
      //    while explicitly requesting silent/skip=true with history_only fails with a clear conflict error.
      await assert.rejects(
        () =>
          service.createJobFromFlat({
            name: "Conflicting Script",
            mode: "script",
            scheduleKind: "interval",
            intervalMinutes: 60,
            command: `printf "   \\n"`,
            skipOnEmptyOutput: true,
            notifyPolicy: "history_only",
          }),
        /history_only.*skipOnEmptyOutput|skipOnEmptyOutput.*on_result/,
      );

      const quietScript = await service.createJobFromFlat({
        name: "Quiet Script",
        mode: "script",
        scheduleKind: "interval",
        intervalMinutes: 60,
        command: `printf "   \\n"`,
        notifyPolicy: "history_only",
      });
      assert.equal(quietScript.job.notifyPolicy, "history_only");
      assert.equal(quietScript.job.script?.skipOnEmptyOutput, false);

      await assert.rejects(
        () => service.updateJobFromFlat(quietScript.job.id, { skipOnEmptyOutput: true }),
        /已关闭通知.*skipOnEmptyOutput.*on_result/,
      );

      // Running an empty-output script with notifications OFF finishes as success (not skipped)
      const quietScriptRun = await waitForRunCompletion(
        storage,
        quietScript.job.id,
        (await scheduler.runJobNow(quietScript.job)).id,
      );
      assert.equal(quietScriptRun.status, "success");

      // Enabling notifications via updateJobFromFlat defaults skipOnEmptyOutput back to true
      const reenabledScript = await service.updateJobFromFlat(quietScript.job.id, {
        notifyPolicy: "on_result",
      });
      assert.equal(reenabledScript.job.notifyPolicy, "on_result");
      assert.equal(reenabledScript.job.script?.skipOnEmptyOutput, true);

      // 2. Agent job with notifications OFF disables silentWhenIdle by default, rejects explicit silentWhenIdle=true,
      //    omits SILENT_IDLE_PROMPT, and finishes as success
      await assert.rejects(
        () =>
          service.createJobFromFlat({
            name: "Conflicting Agent",
            mode: "agent",
            scheduleKind: "interval",
            intervalMinutes: 60,
            prompt: "Check status",
            silentWhenIdle: true,
            notifyPolicy: "history_only",
          }),
        /history_only.*silentWhenIdle|silentWhenIdle.*on_result/,
      );
      await assert.rejects(
        () =>
          service.createJobFromFlat({
            name: "Conflicting Existing Agent",
            mode: "agent",
            scheduleKind: "interval",
            intervalMinutes: 60,
            prompt: "Check status",
            sessionMode: "existing_agent",
            targetAgentId: "agt_existing_1",
            silentWhenIdle: true,
            notifyPolicy: "history_only",
          }),
        /existing_agent.*silentWhenIdle/,
      );

      const quietAgent = await service.createJobFromFlat({
        name: "Quiet Agent",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "Check status",
        notifyPolicy: "history_only",
      });
      assert.equal(quietAgent.job.notifyPolicy, "history_only");
      assert.equal(quietAgent.job.agent?.silentWhenIdle, false);

      await assert.rejects(
        () => service.updateJobFromFlat(quietAgent.job.id, { silentWhenIdle: true }),
        /已关闭通知.*silentWhenIdle.*on_result/,
      );

      const quietAgentRun = await waitForRunCompletion(
        storage,
        quietAgent.job.id,
        (await scheduler.runJobNow(quietAgent.job)).id,
      );
      assert.equal(quietAgentRun.status, "success");
      assert.equal(
        (capturedPrompts.at(-1) ?? []).some((p) => p.includes("silent-when-idle")),
        false,
        "history_only agent must not receive SILENT_IDLE_PROMPT",
      );

      // Re-enabling notifications defaults silentWhenIdle to true unless explicitly set to false
      const reenabledExplicitFalse = await service.updateJobFromFlat(quietAgent.job.id, {
        notifyPolicy: "on_result",
        silentWhenIdle: false,
      });
      assert.equal(reenabledExplicitFalse.job.agent?.silentWhenIdle, false);

      await service.updateJobFromFlat(quietAgent.job.id, { notifyPolicy: "history_only" });
      const reenabledDefaultTrue = await service.updateJobFromFlat(quietAgent.job.id, {
        notifyPolicy: "on_result",
      });
      assert.equal(reenabledDefaultTrue.job.agent?.silentWhenIdle, true);

      // 3. Turning notifications OFF on a bound reuse_own job with silentWhenIdle=true resets persistentAgentId
      const persistentSilent = await service.createJobFromFlat({
        name: "Persistent Silent Agent",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "Monitor",
        sessionMode: "reuse_own",
        silentWhenIdle: true,
        notifyPolicy: "on_result",
      });
      await waitForRunCompletion(
        storage,
        persistentSilent.job.id,
        (await scheduler.runJobNow(persistentSilent.job)).id,
      );
      assert.ok((await storage.getJob(persistentSilent.job.id))?.persistentAgentId);
      assert.ok(
        capturedPrompts.at(-1)?.some((p) => p.includes("silent-when-idle")),
        "on_result + silentWhenIdle must append SILENT_IDLE_PROMPT",
      );

      const turnedOff = await service.updateJobFromFlat(persistentSilent.job.id, {
        notifyPolicy: "history_only",
      });
      assert.equal(turnedOff.job.agent?.silentWhenIdle, false);
      assert.equal(
        turnedOff.job.persistentAgentId,
        null,
        "disabling notifications must unbind persistentAgentId when silentWhenIdle was active",
      );

      // 4. Runtime defense-in-depth: even if storage has legacy history_only + silentWhenIdle=true, runner ignores silence
      const unmigratedAgent = await storage.saveJob({
        name: "Unmigrated Legacy Agent",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        agent: { prompt: "Check", silentWhenIdle: true, timeoutMs: 10_000 },
        notifyPolicy: "history_only",
      });
      const unmigratedRun = await waitForRunCompletion(
        storage,
        unmigratedAgent.id,
        (await scheduler.runJobNow(unmigratedAgent)).id,
      );
      assert.equal(unmigratedRun.status, "success");
      assert.equal(
        (capturedPrompts.at(-1) ?? []).some((p) => p.includes("silent-when-idle")),
        false,
      );
    } finally {
      removeHook();
      await runner.cancelAll();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("history run filters support all, success, and failed with all as default", async () => {
  assert.equal(listRunsRpc.input.parse({}).filter, "all");

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-run-filters-"));
  try {
    const storage = new AutomationStorage(tempDir);
    const job = await storage.saveJob({
      name: "Filter Test Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 60 },
      script: {
        command: "echo ok",
        timeoutMs: 10_000,
        skipExitCodes: [2],
        skipOnEmptyOutput: true,
      },
      notifyPolicy: "history_only",
    });

    const base = Date.parse("2026-12-16T00:00:00.000Z");
    const statuses: Array<{ id: string; status: "success" | "failed" | "skipped" | "cancelled" | "running" }> = [
      { id: "run_success", status: "success" },
      { id: "run_failed", status: "failed" },
      { id: "run_skipped", status: "skipped" },
      { id: "run_cancelled", status: "cancelled" },
      { id: "run_running", status: "running" },
    ];
    for (let i = 0; i < statuses.length; i += 1) {
      const { id, status } = statuses[i]!;
      const ts = new Date(base + i * 60_000).toISOString();
      await storage.upsertRun({
        id,
        jobId: job.id,
        jobName: job.name,
        mode: "script",
        trigger: "manual",
        scheduledFor: ts,
        startedAt: ts,
        endedAt: status === "running" ? null : ts,
        durationMs: status === "running" ? null : 10,
        status,
        exitCode: null,
        agentId: null,
        summary: status,
        resultText: null,
        error: null,
        notified: false,
        readAt: null,
      });
    }

    const allRes = await storage.queryRuns({ filter: "all", limit: 20 });
    assert.deepEqual(
      allRes.runs.map((r) => r.id),
      ["run_running", "run_cancelled", "run_skipped", "run_failed", "run_success"],
    );

    const successRes = await storage.queryRuns({ filter: "success", limit: 20 });
    assert.deepEqual(
      successRes.runs.map((r) => r.id),
      ["run_success"],
    );

    const failedRes = await storage.queryRuns({ filter: "failed", limit: 20 });
    assert.deepEqual(
      failedRes.runs.map((r) => r.id),
      ["run_failed"],
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("automation_finish_self lets opted-in runs delete or pause only their own job and always reports the reason", async () => {
  type RunTool = { name: string; execute: (input: Record<string, unknown>) => unknown };
  type OpenRequest = {
    purpose?: string;
    agentId?: string;
    labels?: Record<string, string>;
    tools: RunTool[];
    appendSystemPrompt?: string[];
  };
  type OpenHook = (
    payload: { request: OpenRequest },
    context: { paseo: PaseoApi },
  ) => Promise<OpenRequest | undefined>;
  type ToolResult = { isError?: boolean; text: string };

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-finish-self-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const agentTools = new AutomationAgentTools();
    const captured: { hook?: OpenHook } = {};
    let duringRun: (tool: RunTool | undefined, opened: OpenRequest) => Promise<void> = async () => {};
    let onReusedRun: ((agentId: string) => Promise<string | null>) | null = null;
    let assistantReplyText = "done";
    let agentFails = false;
    let agentSeq = 0;

    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "pi", status: "ready", enabled: true, models: [{ id: "m1", label: "M1", isDefault: true }] }],
        }),
      },
      workspaces: makeMockWorkspaces(async (opts: { labels?: Record<string, string> }) => {
        agentSeq += 1;
        const agentId = `agent_finish_${agentSeq}`;
        const opened = await captured.hook!(
          { request: { purpose: "turn", agentId, labels: opts.labels, tools: [] } },
          { paseo: mockApi },
        );
        assert.ok(opened, "active automation run must receive run tools");
        await duringRun(opened.tools.find((t) => t.name === "automation_finish_self"), opened);
        return {
          id: agentId,
          reload: async () => null,
          waitForFinish: async () =>
            agentFails
              ? { status: "error", final: null, error: "provider exploded", lastMessage: null }
              : { status: "idle", final: null, error: null, lastMessage: assistantReplyText },
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      }),
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          reload: async () => null,
          refresh: async () => ({
            agent: { id: agentId, status: "idle", provider: "pi", model: "m1", cwd: tempDir, archivedAt: null },
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
          run: async () => {
            const reply = onReusedRun ? await onReusedRun(agentId) : assistantReplyText;
            return { status: "idle", final: null, error: null, lastMessage: reply };
          },
          cancel: async () => {},
        }),
      },
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const pushed: AutomationNotificationEvent[] = [];
    const dispatchedRuns = new Set<string>();
    const notifier = new DefaultNotificationDispatcher();
    const origDispatch = notifier.dispatch.bind(notifier);
    notifier.dispatch = async (event, job, settings) => {
      try {
        await origDispatch(event, job, settings);
      } finally {
        dispatchedRuns.add(event.runId);
      }
    };
    notifier.register({
      id: "capture",
      label: "capture",
      description: "capture",
      isEnabled: () => true,
      shouldSend: () => true,
      send: async (event) => {
        pushed.push(event);
      },
    });
    const runner = new AutomationRunner(storage, connection, agentTools, notifier, () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({ storage, runner, scheduler, connection, notifier, notifySubscribers: () => {} });
    agentTools.install(
      {
        addHook: (_name: string, fn: OpenHook) => {
          captured.hook = fn;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service },
    );

    const createJob = async (
      name: string,
      extra: {
        sessionMode?: "fresh" | "reuse_own";
        notifyPolicy?: "on_result" | "history_only";
      } = {},
    ) =>
      (
        await service.createJobFromFlat({
          name,
          mode: "agent",
          scheduleKind: "interval",
          intervalMinutes: 60,
          prompt: "Watch until shipped",
          ...extra,
        })
      ).job;
    const runOnce = async (jobId: string) =>
      waitForRunCompletion(storage, jobId, (await service.runJobNow(jobId)).id);

    const bystander = await createJob("Bystander");

    // Always enabled by default for fresh/reuse_own: tool and prompt are exposed, idle run still skips if unused.
    duringRun = async (tool, opened) => {
      assert.ok(tool, "fresh run must always expose automation_finish_self");
      assert.ok(opened.appendSystemPrompt?.some((p) => p.includes("automation_finish_self")));
    };
    assert.equal((await runOnce(bystander.id)).skipReason, "silent_idle");

    // Delete, in both plugin-owned session modes; silent-when-idle must not swallow the reason.
    for (const sessionMode of ["fresh", "reuse_own"] as const) {
      const job = await createJob(`Retire ${sessionMode}`, { sessionMode });
      let staleTool: RunTool | undefined;
      duringRun = async (tool, opened) => {
        assert.ok(tool, `${sessionMode} run must expose automation_finish_self`);
        assert.ok(opened.appendSystemPrompt?.some((p) => p.includes("automation_finish_self")));
        staleTool = tool;
        const res = (await tool.execute({ action: "delete", reason: "v2 shipped" })) as ToolResult;
        assert.ok(!res.isError, res.text);
      };
      const run = await runOnce(job.id);
      assert.equal(await storage.getJob(job.id), null);
      assert.equal(run.status, "success");
      assert.match(run.summary, /删除/);
      assert.match(run.resultText ?? "", /v2 shipped/);
      while (!pushed.some((e) => e.runId === run.id)) await new Promise((r) => setTimeout(r, 5));
      assert.match(pushed.find((e) => e.runId === run.id)!.body, /v2 shipped/);

      const late = (await staleTool!.execute({ action: "delete", reason: "again" })) as ToolResult;
      assert.equal(late.isError, true, "tool must be inert once the run has ended");
    }

    // history_only (disables silentWhenIdle) + always-on self-finish: no push notification, job deleted, assistantReply preserved.
    const historyOnlyJob = await createJob("History Only Self Delete", {
      notifyPolicy: "history_only",
    });
    assistantReplyText = "Detailed final report: v3 rollout verified across all regions.";
    duringRun = async (tool) => {
      const res = (await tool!.execute({ action: "delete", reason: "v3 rollout complete" })) as ToolResult;
      assert.ok(!res.isError, res.text);
    };
    const historyOnlyRun = await runOnce(historyOnlyJob.id);
    assistantReplyText = "done";
    while (!dispatchedRuns.has(historyOnlyRun.id)) await new Promise((r) => setTimeout(r, 5));
    assert.equal(await storage.getJob(historyOnlyJob.id), null);
    assert.equal(historyOnlyRun.status, "success");
    assert.match(historyOnlyRun.summary, /删除/);
    assert.match(historyOnlyRun.resultText ?? "", /v3 rollout complete/);
    assert.match(
      historyOnlyRun.resultText ?? "",
      /Detailed final report: v3 rollout verified across all regions\./,
    );
    assert.equal(
      pushed.some((e) => e.runId === historyOnlyRun.id),
      false,
      "history_only job must not send push notification even after automation_finish_self",
    );

    // Repeated automation_finish_self calls in one run: pause twice keeps only the latest single pause entry.
    const doublePauseJob = await createJob("Double Pause");
    duringRun = async (tool) => {
      const first = (await tool!.execute({ action: "pause", reason: "initial hesitation" })) as ToolResult;
      assert.ok(!first.isError, first.text);
      const second = (await tool!.execute({ action: "pause", reason: "confirmed pause" })) as ToolResult;
      assert.ok(!second.isError, second.text);
    };
    const doublePauseRun = await runOnce(doublePauseJob.id);
    assert.equal((await storage.getJob(doublePauseJob.id))?.enabled, false);
    assert.equal(doublePauseRun.status, "success");
    assert.match(doublePauseRun.summary, /暂停/);
    assert.match(doublePauseRun.resultText ?? "", /confirmed pause/);
    assert.doesNotMatch(doublePauseRun.resultText ?? "", /initial hesitation/);
    assert.equal((doublePauseRun.resultText ?? "").match(/任务已由 Agent 暂停/g)?.length, 1);

    // Repeated automation_finish_self calls in one run: pause followed by delete keeps only the decisive delete entry.
    const pauseThenDeleteJob = await createJob("Pause Then Delete");
    duringRun = async (tool) => {
      const paused = (await tool!.execute({ action: "pause", reason: "temporary pause" })) as ToolResult;
      assert.ok(!paused.isError, paused.text);
      const deleted = (await tool!.execute({ action: "delete", reason: "confirmed permanently done" })) as ToolResult;
      assert.ok(!deleted.isError, deleted.text);
    };
    const pauseThenDeleteRun = await runOnce(pauseThenDeleteJob.id);
    assert.equal(await storage.getJob(pauseThenDeleteJob.id), null);
    assert.equal(pauseThenDeleteRun.status, "success");
    assert.match(pauseThenDeleteRun.summary, /删除/);
    assert.match(pauseThenDeleteRun.resultText ?? "", /confirmed permanently done/);
    assert.doesNotMatch(pauseThenDeleteRun.resultText ?? "", /temporary pause/);
    assert.doesNotMatch(pauseThenDeleteRun.resultText ?? "", /任务已由 Agent 暂停/);
    assert.equal((pauseThenDeleteRun.resultText ?? "").match(/任务已由 Agent 删除/g)?.length, 1);

    // reuse_own second reused run + reopening bound persistent session outside an active run.
    const reuseJob = await createJob("Reuse Second Run Retire", {
      sessionMode: "reuse_own",
    });
    duringRun = async (tool) => {
      assert.ok(tool, "first reuse_own run must expose automation_finish_self");
    };
    const reuseRun1 = await runOnce(reuseJob.id);
    assert.equal(reuseRun1.skipReason, "silent_idle");
    const boundAgentId = (await storage.getJob(reuseJob.id))?.persistentAgentId;
    assert.ok(boundAgentId, "first reuse_own run must bind persistentAgentId");

    // Reopen the bound persistent session when NO run is active (exercises `else if (options.service)` branch).
    const idleOpened = await captured.hook!(
      {
        request: {
          purpose: "interactive",
          agentId: boundAgentId,
          labels: {
            [AUTOMATION_JOB_LABEL]: reuseJob.id,
            [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
          },
          tools: [],
        },
      },
      { paseo: mockApi },
    );
    assert.ok(idleOpened, "idle persistent session reopen must inject run tools via options.service");
    const idleFinishTool = idleOpened.tools.find((t) => t.name === "automation_finish_self");
    assert.ok(idleFinishTool, "idle persistent session reopen must include automation_finish_self");
    assert.ok(idleOpened.appendSystemPrompt?.some((p) => p.includes("automation_finish_self")));

    const outsideRunRes = (await idleFinishTool.execute({
      action: "delete",
      reason: "should fail outside active run",
    })) as ToolResult;
    assert.equal(outsideRunRes.isError, true, "automation_finish_self must fail outside an active run");
    assert.equal((await storage.getJob(reuseJob.id))?.enabled, true, "job must remain intact outside an active run");

    // Second run reuses the bound persistent session via handle.run and retires the job.
    let reusedRunCount = 0;
    onReusedRun = async (agentId) => {
      reusedRunCount += 1;
      assert.equal(agentId, boundAgentId);
      const res = (await idleFinishTool.execute({
        action: "delete",
        reason: "finished on second reused run",
      })) as ToolResult;
      assert.ok(!res.isError, res.text);
      return "Reused run completed";
    };
    const reuseRun2 = await runOnce(reuseJob.id);
    onReusedRun = null;
    assert.equal(reusedRunCount, 1);
    assert.equal(reuseRun2.agentId, boundAgentId);
    assert.equal(await storage.getJob(reuseJob.id), null);
    assert.equal(reuseRun2.status, "success");
    assert.match(reuseRun2.summary, /删除/);
    assert.match(reuseRun2.resultText ?? "", /finished on second reused run/);

    // Pause keeps the job; a failing run still records why the job stopped.
    const pausable = await createJob("Pause me");
    agentFails = true;
    duringRun = async (tool) => {
      const res = (await tool!.execute({ action: "pause", reason: "looks finished" })) as ToolResult;
      assert.ok(!res.isError, res.text);
    };
    const failed = await runOnce(pausable.id);
    agentFails = false;
    assert.equal((await storage.getJob(pausable.id))?.enabled, false);
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /looks finished[\s\S]*provider exploded/);

    // Cannot be disabled via saveJob (forced enabled for fresh/reuse_own); switching to existing_agent mid-run revokes it.
    const cannotDisable = await service.saveJob({
      name: "Hardcoded Self Delete",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "ping",
        silentWhenIdle: true,
        allowSelfDelete: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "on_result",
    });
    assert.equal(cannotDisable.agent?.allowSelfDelete, true);

    const revoked = await createJob("Revoked");
    duringRun = async (tool) => {
      await service.updateJobFromFlat(revoked.id, { sessionMode: "existing_agent", targetAgentId: "agent_x" });
      const res = (await tool!.execute({ action: "delete", reason: "nope" })) as ToolResult;
      assert.equal(res.isError, true);
    };
    assert.equal((await runOnce(revoked.id)).skipReason, "silent_idle");
    assert.ok(await storage.getJob(revoked.id));
    assert.equal((await storage.getJob(bystander.id))?.enabled, true, "other jobs stay untouched");

    // existing_agent never supports it — direct service.saveJob rejects explicit allowSelfDelete: true and strips it on switch.
    await assert.rejects(
      () =>
        service.saveJob({
          name: "Direct Existing Agent Self Delete",
          enabled: true,
          mode: "agent",
          schedule: { kind: "interval", minutes: 60 },
          agent: {
            prompt: "ping",
            sessionMode: "existing_agent",
            targetAgentId: "agent_x",
            silentWhenIdle: false,
            allowSelfDelete: true,
            timeoutMs: 10_000,
          },
          notifyPolicy: "on_result",
        }),
      /existing_agent.*allowSelfDelete/,
    );
    await assert.rejects(
      () =>
        service.saveJob({
          id: revoked.id,
          name: revoked.name,
          enabled: true,
          mode: "agent",
          schedule: revoked.schedule,
          agent: {
            prompt: "ping",
            sessionMode: "existing_agent",
            targetAgentId: "agent_x",
            silentWhenIdle: false,
            allowSelfDelete: true,
            timeoutMs: 10_000,
          },
          notifyPolicy: "on_result",
        }),
      /existing_agent.*allowSelfDelete/,
    );
    const switchedBack = await service.updateJobFromFlat(revoked.id, { sessionMode: "fresh" });
    assert.equal(switchedBack.job.agent?.allowSelfDelete, true);
    const switched = await service.updateJobFromFlat(revoked.id, { sessionMode: "existing_agent", targetAgentId: "agent_x" });
    assert.equal(switched.job.agent?.allowSelfDelete, undefined);

    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("interaction mode resolution defaults to Full/YOLO/unattended across providers and honors Settings overrides", async () => {
  const antigravityModes = [
    { id: "default", label: "Default" },
    { id: "accept-edits", label: "Accept edits" },
    { id: "auto", label: "Auto", isUnattended: false },
    { id: "plan", label: "Plan" },
    { id: "full-access", label: "Full access", isUnattended: true },
  ];
  const kimiModes = [
    { id: "default", label: "Default" },
    { id: "plan", label: "Plan" },
    { id: "auto", label: "Auto" },
    { id: "yolo", label: "YOLO" },
  ];
  const devinModes = [
    { id: "accept-edits", label: "Code" },
    { id: "smart", label: "Smart" },
    { id: "plan", label: "Plan" },
    { id: "bypass", label: "Bypass Permissions" },
  ];

  // Unit tests for preferred unattended mode & effective modeId resolution
  assert.equal(resolvePreferredUnattendedMode(antigravityModes)?.id, "full-access");
  assert.equal(resolvePreferredUnattendedMode(kimiModes)?.id, "yolo");
  assert.equal(resolvePreferredUnattendedMode(devinModes)?.id, "bypass");
  assert.equal(resolvePreferredUnattendedMode([{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }]), null);
  assert.equal(resolvePreferredUnattendedMode([]), null);

  assert.equal(resolveEffectiveModeId(undefined, antigravityModes), "full-access");
  assert.equal(resolveEffectiveModeId("plan", antigravityModes), "plan");
  assert.equal(resolveEffectiveModeId("yolo", antigravityModes), "full-access");
  assert.equal(resolveEffectiveModeId(undefined, kimiModes), "yolo");
  assert.equal(resolveEffectiveModeId("full-access", kimiModes), "yolo");
  assert.equal(resolveEffectiveModeId("auto", kimiModes), "auto");
  assert.equal(resolveEffectiveModeId("full-access", []), "");
  assert.equal(resolveEffectiveModeId("full-access", null), "full-access");
  assert.equal(resolveEffectiveModeId(undefined, null), "");

  // Global modeId inherits only when provider matches defaultAgent (including auto-following Paseo primary)
  assert.equal(
    resolveEffectiveAgentConfig(undefined, { provider: "antigravity", modeId: "plan" }).effectiveModeId,
    "plan",
  );
  assert.equal(
    resolveEffectiveAgentConfig({ provider: "kimi" }, { provider: "antigravity", modeId: "plan" }).effectiveModeId,
    "",
  );
  assert.equal(
    resolveEffectiveAgentConfig(
      { provider: "antigravity", model: "gemini-4-neon" },
      { provider: "", modeId: "plan" },
      "antigravity",
    ).effectiveModeId,
    "plan",
  );
  assert.equal(
    resolveEffectiveAgentConfig(
      { provider: "kimi", model: "k2" },
      { provider: "", modeId: "plan" },
      "antigravity",
    ).effectiveModeId,
    "",
  );
  assert.equal(
    resolveEffectiveAgentConfig(
      { provider: "antigravity", model: "gemini-4-neon" },
      { provider: "claude", modeId: "plan" },
      "antigravity",
    ).effectiveModeId,
    "",
  );

  // End-to-end persistence via service.updateSettings and runner execution across providers
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-mode-test-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const createdConfigs: Array<{ provider: string; modeId?: string; thinkingOptionId?: string }> = [];
    let listModesCalls = 0;

    const mockApi = {
      config: {
        get: async () => ({
          requestId: "req_mode",
          config: { metadataGeneration: { providers: [{ provider: "antigravity" }] } },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              label: "Antigravity",
              status: "ready",
              enabled: true,
              models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
              modes: antigravityModes,
            },
            {
              provider: "kimi",
              label: "Kimi Code CLI",
              status: "ready",
              enabled: true,
              models: [{ id: "k2", label: "K2", isDefault: true }],
              // Omit modes from snapshot to verify listModes fallback even when provider+model are explicit
            },
            {
              provider: "pi",
              label: "Pi",
              status: "ready",
              enabled: true,
              models: [{ id: "code", label: "Code", isDefault: true }],
              modes: [],
            },
          ],
        }),
        listModes: async (provider: string) => {
          listModesCalls += 1;
          if (provider === "kimi") return { modes: kimiModes };
          return { modes: [] };
        },
      },
      workspaces: makeMockWorkspaces(
        async (opts: { config: { provider: string; modeId?: string; thinkingOptionId?: string } }) => {
          createdConfigs.push(opts.config);
          return {
            id: `agent_mode_${createdConfigs.length}`,
            reload: async () => null,
            waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "ok" }),
            timeline: { refetch: async () => ({ entries: [] }) },
          };
        },
      ),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const runner = new AutomationRunner(
      storage,
      connection,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // 1. Default settings (modeId unset) -> auto-resolves Antigravity to "full-access" and logs Mode header
    const agJob = await storage.saveJob({
      name: "Auto Antigravity Mode",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: tempDir, prompt: "check", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run1 = await scheduler.runJobNow(agJob);
    const final1 = await waitForRunCompletion(storage, agJob.id, run1.id);
    assert.equal(final1.status, "success");
    assert.deepEqual(createdConfigs[0], { provider: "antigravity/gemini-4-neon", modeId: "full-access" });
    const log1 = await storage.readRunLog(run1.id);
    assert.match(log1.content, /^Mode: full-access$/m);

    // 2. Explicit global modeId saved via service.updateSettings (trimmed) is passed through
    const currentSettings = await service.getSettings();
    const savedSettings = await service.updateSettings({
      ...currentSettings,
      defaultAgent: { provider: "antigravity", model: "gemini-4-neon", modeId: "  plan  " },
    });
    assert.equal(savedSettings.defaultAgent.modeId, "plan");
    const run2 = await scheduler.runJobNow(agJob);
    await waitForRunCompletion(storage, agJob.id, run2.id);
    assert.deepEqual(createdConfigs[1], { provider: "antigravity/gemini-4-neon", modeId: "plan" });

    // 3. Cross-provider job (explicit kimi/k2) ignores antigravity's "plan", probes listModes, and picks "yolo"
    const kimiJob = await storage.saveJob({
      name: "Kimi YOLO Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { provider: "kimi", model: "k2", cwd: tempDir, prompt: "check", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    const run3 = await scheduler.runJobNow(kimiJob);
    await waitForRunCompletion(storage, kimiJob.id, run3.id);
    assert.equal(listModesCalls >= 1, true, "runner should fall back to listModes when snapshot omits modes");
    assert.deepEqual(createdConfigs[2], { provider: "kimi/k2", modeId: "yolo" });

    // 4. Auto-following global provider (provider: "") with explicit modeId ("plan"):
    //    - Job targeting the same provider as Paseo primary (antigravity/gemini-4-neon) inherits "plan"
    //    - Job targeting a different provider (kimi/k2) ignores "plan" and auto-selects "yolo"
    await service.updateSettings({
      ...savedSettings,
      defaultAgent: { provider: "", modeId: "plan" },
    });
    const explicitPrimaryProviderJob = await storage.saveJob({
      name: "Explicit Same Primary Provider Model",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: tempDir,
        prompt: "check",
        silentWhenIdle: false,
        timeoutMs: 10_000,
      },
      notifyPolicy: "history_only",
    });
    const run4 = await scheduler.runJobNow(explicitPrimaryProviderJob);
    await waitForRunCompletion(storage, explicitPrimaryProviderJob.id, run4.id);
    assert.deepEqual(createdConfigs[3], { provider: "antigravity/gemini-4-neon", modeId: "plan" });

    const run5 = await scheduler.runJobNow(kimiJob);
    await waitForRunCompletion(storage, kimiJob.id, run5.id);
    assert.deepEqual(createdConfigs[4], { provider: "kimi/k2", modeId: "yolo" });

    // 5. Stale unsupported modeId on Pi (modes: []) omits modeId cleanly; whitespace modeId resets to undefined
    await service.updateSettings({
      ...savedSettings,
      defaultAgent: { provider: "pi", model: "code", modeId: "full-access" },
    });
    const run6 = await scheduler.runJobNow(agJob);
    await waitForRunCompletion(storage, agJob.id, run6.id);
    assert.deepEqual(createdConfigs[5], { provider: "pi/code" });

    const cleared = await service.updateSettings({
      ...savedSettings,
      defaultAgent: { provider: "", modeId: "   " },
    });
    assert.equal(cleared.defaultAgent.modeId, undefined);

    await connection.stop();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("custom timeouts longer than one hour (up to 24h) work consistently across schema, agent tools, and runner", async (t) => {
  // 1. Defaults remain unchanged
  assert.equal(ScriptExecutionSchema.parse({ command: "echo hi" }).timeoutMs, DEFAULT_SCRIPT_TIMEOUT_MS);
  assert.equal(PreRunGateSchema.parse({ command: "echo gate" }).timeoutMs, DEFAULT_PRE_RUN_TIMEOUT_MS);
  assert.equal(AgentExecutionSchema.parse({ prompt: "hi" }).timeoutMs, DEFAULT_AGENT_TIMEOUT_MS);
  assert.equal(MAX_EXECUTION_TIMEOUT_MS, 86_400_000);

  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-long-timeout-"));
  const sentinelPath = join(tempDir, "finish.sentinel");
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();
    const waitTimeouts: number[] = [];
    const runTimeouts: number[] = [];
    const agentHandle = {
      id: "agent_long_1",
      refresh: async () => ({
        agent: {
          id: "agent_long_1",
          status: "idle",
          archivedAt: null,
          cwd: tempDir,
          provider: "codex",
          model: "gpt-5.4",
        },
        project: null,
      }),
      waitForFinish: async (timeoutMs?: number) => {
        if (timeoutMs !== undefined) waitTimeouts.push(timeoutMs);
        return { status: "idle", final: null, error: null, lastMessage: "done" };
      },
      run: async (_prompt: string, opts?: { timeoutMs?: number }) => {
        if (opts?.timeoutMs !== undefined) runTimeouts.push(opts.timeoutMs);
        return { status: "idle", final: null, error: null, lastMessage: "done-reused" };
      },
      interrupt: async () => {},
      reload: async () => null,
      timeline: { refetch: async () => ({ entries: [], window: { maxSeq: 0 } }) },
    };
    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-5.4", isDefault: true }] }],
        }),
        listModels: async () => ({ models: [] }),
      },
      config: { get: async () => ({ requestId: "r", config: {} }) },
      agents: {
        ref: () => agentHandle,
      },
      workspaces: makeMockWorkspaces(async () => agentHandle),
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager({
      fallbackConnector: async () => ({ api: fakePaseo, close: async () => {} }),
    });
    connection.attach(fakePaseo);
    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const finishedWaiters: Array<{ resolve: (reason: string) => void }> = [];
    const onChanged = (reason: string) => {
      if (reason === "run_success" || reason === "run_failed" || reason === "run_cancelled" || reason === "run_skipped") {
        const next = finishedWaiters.shift();
        next?.resolve(reason);
      }
    };
    const nextRunFinish = () =>
      new Promise<string>((resolve) => {
        finishedWaiters.push({ resolve });
      });

    const runner = new AutomationRunner(storage, connection, agentTools, notifier, onChanged);
    const scheduler = new AutomationScheduler(storage, runner, onChanged);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier,
      notifySubscribers: onChanged,
    });

    // Install agent tools on a stub server to test tool schemas and error messages
    type CapturedTool = {
      name: string;
      input: {
        safeParse: (v: unknown) => { success: true; data: unknown } | { success: false; error: { message: string } };
      };
      execute: (
        input: unknown,
        ctx: unknown,
      ) => Promise<{ isError?: boolean; text?: string; structuredContent?: Record<string, unknown> }>;
    };
    type HookFn = (input: unknown, ctx: unknown) => Promise<{ tools?: CapturedTool[] } | undefined>;
    let hookHandler: HookFn | null = null;
    agentTools.install(
      {
        addHook: (_name: string, fn: HookFn) => {
          hookHandler = fn;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service, ready: Promise.resolve() },
    );
    assert.ok(hookHandler);
    const invokeHook = hookHandler as HookFn;
    const opened = await invokeHook(
      {
        request: {
          agentId: "agent_interactive_timeout",
          workspaceId: null,
          provider: "codex",
          cwd: tempDir,
          reason: "create",
          purpose: "interactive",
          title: "Chat",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: fakePaseo },
    );
    const capturedTools = opened?.tools ?? [];

    const getTool = (name: string) => {
      const tool = capturedTools.find((item) => item.name === name);
      assert.ok(tool, `Expected tool ${name}`);
      return tool;
    };
    const callTool = async (name: string, rawInput: unknown) => {
      const tool = getTool(name);
      const parsed = tool.input.safeParse(rawInput);
      assert.equal(parsed.success, true, parsed.success ? "" : parsed.error?.message);
      return tool.execute(parsed.data, {
        agent: { cwd: tempDir },
        paseo: fakePaseo,
        signal: new AbortController().signal,
      });
    };

    // 2. Tool validation rejects out-of-range timeouts and includes the allowed range
    const createTool = getTool("automations_create");
    const overMax = createTool.input.safeParse({
      name: "Too Long",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 60,
      command: "echo hi",
      timeoutMs: MAX_EXECUTION_TIMEOUT_MS + 1,
    });
    assert.equal(overMax.success, false);
    if (!overMax.success) {
      assert.match(overMax.error.message, /1000–86400000/);
      assert.match(overMax.error.message, /5000–86400000/);
    }

    const preRunOverMax = createTool.input.safeParse({
      name: "PreRun Too Long",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "check",
      preRunCommand: "echo gate",
      preRunTimeoutMs: MAX_EXECUTION_TIMEOUT_MS + 1,
    });
    assert.equal(preRunOverMax.success, false);
    if (!preRunOverMax.success) {
      assert.match(preRunOverMax.error.message, /1000.*86400000/);
    }

    const agentTooLow = await callTool("automations_create", {
      name: "Agent Too Short",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "check",
      timeoutMs: 4999,
    });
    assert.equal(agentTooLow.isError, true);
    assert.match(agentTooLow.text ?? "", /5000–86400000/);

    // 3. Agent job with independent 90m agent timeout + 2m pre-run timeout persists and passes 5_400_000ms to Paseo handle
    const createdAgent = await callTool("automations_create", {
      name: "Long Agent Report",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 180,
      prompt: "generate report",
      provider: "codex",
      model: "gpt-5.4",
      sessionMode: "reuse_own",
      silentWhenIdle: false,
      timeoutMs: 5_400_000,
      preRunCommand: "echo ready",
      preRunTimeoutMs: 120_000,
    });
    assert.equal(createdAgent.isError, undefined);
    const createdAgentJob = createdAgent.structuredContent?.job as {
      id: string;
      agent?: { timeoutMs: number; preRun?: { timeoutMs: number } };
    };
    assert.equal(createdAgentJob.agent?.timeoutMs, 5_400_000);
    assert.equal(createdAgentJob.agent?.preRun?.timeoutMs, 120_000);

    // Reload storage from disk to verify persistence
    const reloadedStorage = new AutomationStorage(tempDir);
    await reloadedStorage.init();
    const reloadedAgent = await reloadedStorage.getJob(createdAgentJob.id);
    assert.equal(reloadedAgent?.agent?.timeoutMs, 5_400_000);
    assert.equal(reloadedAgent?.agent?.preRun?.timeoutMs, 120_000);
    await reloadedStorage.flush();

    const agentRun1Done = nextRunFinish();
    const agentRun1 = await scheduler.runJobNow((await storage.getJob(createdAgentJob.id))!);
    assert.equal(await agentRun1Done, "run_success");
    assert.equal(waitTimeouts[0], 5_400_000);

    const agentRun2Done = nextRunFinish();
    await scheduler.runJobNow((await storage.getJob(createdAgentJob.id))!);
    assert.equal(await agentRun2Done, "run_success");
    assert.equal(runTimeouts[0], 5_400_000);
    assert.ok(agentRun1.id);

    // 4. Script job with 90m timeout: finishes normally at 75m, and times out when still running at 90m
    const startedPath = join(tempDir, "started.sentinel");
    const waitScript = `
      const fs = require("node:fs");
      const started = ${JSON.stringify(startedPath)};
      const sentinel = ${JSON.stringify(sentinelPath)};
      fs.writeFileSync(started, "started");
      console.log("STARTED");
      const check = () => {
        if (fs.existsSync(sentinel)) {
          console.log("REPORT_DONE");
          process.exit(0);
        }
        setTimeout(check, 15);
      };
      check();
    `;
    const waitForFile = async (filePath: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          await stat(filePath);
          return;
        } catch {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      throw new Error(`Timed out waiting for ${filePath}`);
    };
    const createdScript = await callTool("automations_create", {
      name: "90m Report Script",
      mode: "script",
      scheduleKind: "interval",
      intervalMinutes: 360,
      command: process.execPath,
      args: ["-e", waitScript],
      timeoutMs: 5_400_000,
    });
    assert.equal(createdScript.isError, undefined);
    const scriptJobId = (createdScript.structuredContent?.job as { id: string; script?: { timeoutMs: number } }).id;
    assert.equal((await storage.getJob(scriptJobId))?.script?.timeoutMs, 5_400_000);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      // 4a. 75-minute run completes cleanly under a 90-minute timeout
      await rm(startedPath, { force: true });
      await rm(sentinelPath, { force: true });
      const scriptDone1 = nextRunFinish();
      const scriptRun1 = await scheduler.runJobNow((await storage.getJob(scriptJobId))!);
      await waitForFile(startedPath);
      t.mock.timers.tick(75 * 60_000);
      await writeFile(sentinelPath, "ok", "utf8");
      assert.equal(await scriptDone1, "run_success");
      const savedRun1 = (await storage.queryRuns({ jobId: scriptJobId, filter: "all", limit: 5 })).runs.find(
        (r) => r.id === scriptRun1.id,
      );
      assert.equal(savedRun1?.status, "success");
      assert.equal(savedRun1?.errorKind, null);
      assert.match(savedRun1?.resultText ?? "", /REPORT_DONE/);

      // 4b. Script still running at 90 minutes times out and is marked failed with errorKind: "timeout"
      await rm(startedPath, { force: true });
      await rm(sentinelPath, { force: true });
      const scriptDone2 = nextRunFinish();
      const scriptRun2 = await scheduler.runJobNow((await storage.getJob(scriptJobId))!);
      await waitForFile(startedPath);
      t.mock.timers.tick(75 * 60_000);
      const midRun2 = (await storage.queryRuns({ jobId: scriptJobId, filter: "all", limit: 5 })).runs.find(
        (r) => r.id === scriptRun2.id,
      );
      assert.equal(midRun2?.status, "running", "script must still be running at 75m under a 90m limit");

      t.mock.timers.tick(15 * 60_000);
      assert.equal(await scriptDone2, "run_failed");
      const savedRun2 = (await storage.queryRuns({ jobId: scriptJobId, filter: "all", limit: 5 })).runs.find(
        (r) => r.id === scriptRun2.id,
      );
      assert.equal(savedRun2?.status, "failed");
      assert.equal(savedRun2?.errorKind, "timeout");
      assert.match(savedRun2?.summary ?? "", />5400s/);
      assert.match(savedRun2?.error ?? "", /Timed out after 5400000ms/);
    } finally {
      t.mock.timers.reset();
    }

    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fresh archiveOnFinish cleans up across all terminal states, respects non-force archive safeguards, and records status/notes in runs, logs, and AI tools", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-archive-finish-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const archiveCalls: Array<{ wsId: string; args: unknown[] }> = [];
    let wsSeq = 0;
    let nextWaitMode: "success" | "silent_idle" | "error" | "cancel_mid_turn" = "success";
    let nextArchiveBehavior:
      | "archived"
      | "blocked_warnings"
      | "rpc_error"
      | "canceled"
      | "throw"
      | "left_behind" = "archived";
    let turnEntered!: () => void;
    let releaseTurn!: () => void;

    const mockApi = {
      config: { get: async () => ({ requestId: "r", config: {} }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: {
        create: async () => {
          const wsId = `wks_auto_${++wsSeq}`;
          return {
            id: wsId,
            directory: tempDir,
            agents: {
              create: async () => ({
                id: `agt_auto_${wsSeq}`,
                workspaceId: wsId,
                reload: async () => {
                  releaseTurn?.();
                  return null;
                },
                waitForFinish: async () => {
                  if (nextWaitMode === "cancel_mid_turn") {
                    turnEntered?.();
                    await new Promise<void>((resolve) => {
                      releaseTurn = resolve;
                    });
                    return { status: "idle", final: null, error: null, lastMessage: "" };
                  }
                  if (nextWaitMode === "error") {
                    return { status: "error", final: null, error: "Provider exploded", lastMessage: "" };
                  }
                  if (nextWaitMode === "silent_idle") {
                    return { status: "idle", final: null, error: null, lastMessage: "Nothing new." };
                  }
                  return { status: "idle", final: null, error: null, lastMessage: "Completed work." };
                },
                timeline: { refetch: async () => ({ entries: [] }) },
              }),
            },
            archive: async (...args: unknown[]) => {
              archiveCalls.push({ wsId, args });
              if (nextArchiveBehavior === "throw") {
                throw new Error("Socket closed during archive");
              }
              if (nextArchiveBehavior === "blocked_warnings") {
                return {
                  requestId: "r_arch",
                  workspaceId: wsId,
                  archivedAt: null,
                  error: null,
                  warnings: [
                    { message: "Uncommitted worktree changes detected", code: "git_dirty" },
                    { message: "Active PR review session", plugin: { id: "pr-guard", name: "PR Guard" } },
                  ],
                };
              }
              if (nextArchiveBehavior === "rpc_error") {
                return {
                  requestId: "r_arch",
                  workspaceId: wsId,
                  archivedAt: null,
                  error: "Permission denied removing worktree",
                };
              }
              if (nextArchiveBehavior === "canceled") {
                return {
                  requestId: "r_arch",
                  workspaceId: wsId,
                  archivedAt: null,
                  error: null,
                  canceled: true,
                };
              }
              if (nextArchiveBehavior === "left_behind") {
                return {
                  requestId: "r_arch",
                  workspaceId: wsId,
                  archivedAt: "2026-12-25T05:00:00.000Z",
                  error: null,
                  directoryLeftBehind: {
                    path: "/tmp/wt-leftover",
                    reason: "uncommitted changes",
                  },
                };
              }
              return {
                requestId: "r_arch",
                workspaceId: wsId,
                archivedAt: "2026-12-25T05:00:00.000Z",
                error: null,
              };
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const agentTools = new AutomationAgentTools();
    const runner = new AutomationRunner(storage, connection, agentTools, new DefaultNotificationDispatcher(), () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // Install AI tools to verify automations_runs output formatting
    let openHook: ((payload: { request: Record<string, unknown> }, ctx: { paseo: PaseoApi }) => Promise<{ tools?: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<{ text: string; structuredContent?: Record<string, unknown> }> }> } | undefined>) | null = null;
    agentTools.install(
      {
        addHook(_name: string, handler: typeof openHook) {
          openHook = handler;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service },
    );
    const hookRes = await openHook!({ request: { purpose: "interactive", background: false, labels: {}, tools: [] } }, { paseo: mockApi });
    const runsTool = hookRes?.tools?.find((t) => t.name === "automations_runs");
    assert.ok(runsTool);

    const job = await storage.saveJob({
      name: "Recurring Fresh Archiver",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: tempDir, prompt: "Check repo", silentWhenIdle: false, timeoutMs: 10_000 },
      notifyPolicy: "history_only",
    });
    assert.equal(resolveEffectiveArchiveOnFinish(job), true);

    // 1. Completed run -> archived without force; recurring job stays enabled & history/log preserved
    nextWaitMode = "success";
    nextArchiveBehavior = "archived";
    const r1 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r1.status, "success");
    assert.equal(r1.workspaceId, "wks_auto_1");
    assert.equal(r1.archiveStatus, "archived");
    assert.equal(r1.archiveNote, null);
    assert.equal((await storage.getJob(job.id))?.enabled, true);
    const log1 = await storage.readRunLog(r1.id);
    assert.match(log1.content, /WorkspaceId: wks_auto_1/);
    assert.match(log1.content, /Isolation: local/);
    assert.match(log1.content, /ArchiveOnFinish: true/);
    assert.match(log1.content, /ArchiveStatus: archived/);

    // 2. silent_idle run -> archived
    const silentJob = await storage.saveJob({
      name: "Silent Fresh Archiver",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: tempDir, prompt: "Monitor", silentWhenIdle: true, timeoutMs: 10_000 },
      notifyPolicy: "on_result",
    });
    nextWaitMode = "silent_idle";
    nextArchiveBehavior = "archived";
    const r2 = await waitForRunCompletion(storage, silentJob.id, (await runner.launchJob(silentJob, "manual", new Date())).id);
    assert.equal(r2.status, "skipped");
    assert.equal(r2.skipReason, "silent_idle");
    assert.equal(r2.archiveStatus, "archived");

    // 3. failed run -> archived
    nextWaitMode = "error";
    nextArchiveBehavior = "archived";
    const r3 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r3.status, "failed");
    assert.equal(r3.archiveStatus, "archived");

    // 4. mid-turn cancelled run -> archived
    nextWaitMode = "cancel_mid_turn";
    nextArchiveBehavior = "archived";
    const entered = new Promise<void>((resolve) => {
      turnEntered = resolve;
    });
    const launchedCancel = await runner.launchJob(job, "manual", new Date());
    await entered;
    await runner.cancelRun(job.id, launchedCancel.id);
    const r4 = await waitForRunCompletion(storage, job.id, launchedCancel.id);
    assert.equal(r4.status, "cancelled");
    assert.equal(r4.archiveStatus, "archived");

    // 5. Blocked by Paseo 0.22+ warnings -> NEVER retries with force: true, records blocked + warning text, keeps run success
    nextWaitMode = "success";
    nextArchiveBehavior = "blocked_warnings";
    const callsBeforeBlocked = archiveCalls.length;
    const r5 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r5.status, "success");
    assert.equal(r5.archiveStatus, "blocked");
    assert.equal(r5.archiveNote, "Uncommitted worktree changes detected; [PR Guard] Active PR review session");
    assert.equal(archiveCalls.length, callsBeforeBlocked + 1, "must NOT retry archive with force: true when blocked");
    assert.deepEqual(archiveCalls[archiveCalls.length - 1]!.args, []);
    const log5 = await storage.readRunLog(r5.id);
    assert.match(log5.content, /ArchiveStatus: blocked/);
    assert.match(log5.content, /ArchiveNote: Uncommitted worktree changes detected; \[PR Guard\] Active PR review session/);

    // 6. Archive RPC error -> records failed + error note without breaking completed run status
    nextWaitMode = "success";
    nextArchiveBehavior = "rpc_error";
    const r6 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r6.status, "success");
    assert.equal(r6.archiveStatus, "failed");
    assert.equal(r6.archiveNote, "Permission denied removing worktree");

    // 7. Archive throws -> records failed + error message without breaking completed run status
    nextWaitMode = "success";
    nextArchiveBehavior = "throw";
    const r7 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r7.status, "success");
    assert.equal(r7.archiveStatus, "failed");
    assert.match(r7.archiveNote ?? "", /Socket closed during archive/);
    const log7 = await storage.readRunLog(r7.id);
    assert.match(log7.content, /ArchiveStatus: failed/);
    assert.match(log7.content, /Socket closed during archive/);

    // 8. Older host archivedAt != null + directoryLeftBehind -> archived with preserved-directory note
    nextWaitMode = "success";
    nextArchiveBehavior = "left_behind";
    const r8 = await waitForRunCompletion(storage, job.id, (await runner.launchJob(job, "manual", new Date())).id);
    assert.equal(r8.status, "success");
    assert.equal(r8.archiveStatus, "archived");
    assert.equal(r8.archiveNote, "Workspace archived, directory preserved (/tmp/wt-leftover): uncommitted changes");

    // 9. archiveOnFinish: false -> keeps workspace without calling archive()
    const keepJob = await storage.saveJob({
      name: "Keep Fresh Workspace",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: { cwd: tempDir, prompt: "Keep me", silentWhenIdle: false, timeoutMs: 10_000, archiveOnFinish: false },
      notifyPolicy: "history_only",
    });
    assert.equal(resolveEffectiveArchiveOnFinish(keepJob), false);
    const callsBeforeKeep = archiveCalls.length;
    nextWaitMode = "success";
    const r9 = await waitForRunCompletion(storage, keepJob.id, (await runner.launchJob(keepJob, "manual", new Date())).id);
    assert.equal(r9.status, "success");
    assert.equal(r9.archiveStatus, "kept");
    assert.equal(r9.archiveNote, null);
    assert.equal(archiveCalls.length, callsBeforeKeep);
    const log9 = await storage.readRunLog(r9.id);
    assert.match(log9.content, /ArchiveOnFinish: false/);
    assert.match(log9.content, /ArchiveStatus: kept/);

    // Verify no archive call EVER passed { force: true }
    for (const call of archiveCalls) {
      assert.deepEqual(call.args, [], `archive(${call.wsId}) must never pass force: true`);
    }

    // Verify automations_runs includes archiveStatus/archiveNote and surfaces blocked/failed markers in text
    const toolRunsRes = await runsTool!.execute({ jobId: job.id, limit: 20 }, { paseo: mockApi });
    assert.match(toolRunsRes.text, /archive:blocked \(Uncommitted worktree changes detected; \[PR Guard\] Active PR review session\)/);
    assert.match(toolRunsRes.text, /archive:failed \(Permission denied removing worktree\)/);
    assert.match(toolRunsRes.text, /archive:failed \(Socket closed during archive\)/);

    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("worktree isolation, per-job modeId override, validation rules, and reuse_own session reset on modeId change", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "paseo-auto-worktree-mode-"));
  try {
    const storage = new AutomationStorage(tempDir);
    await storage.init();

    const workspaceCreateCalls: Array<Record<string, unknown>> = [];
    const agentCreateConfigs: Array<Record<string, unknown>> = [];
    let agtSeq = 0;

    const mockApi = {
      config: {
        get: async () => ({
          requestId: "r_cfg",
          config: { metadataGeneration: { providers: [{ provider: "antigravity" }] } },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              label: "Antigravity",
              status: "ready",
              enabled: true,
              models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
              modes: [
                { id: "plan", label: "Plan", isUnattended: false },
                { id: "full-access", label: "Full Access", isUnattended: true },
              ],
            },
            {
              provider: "kimi",
              label: "Kimi",
              status: "ready",
              enabled: true,
              models: [{ id: "k2", label: "K2", isDefault: true }],
              modes: [
                { id: "auto", label: "Auto" },
                { id: "yolo", label: "YOLO", isUnattended: true },
              ],
            },
          ],
        }),
      },
      workspaces: {
        create: async (opts: Record<string, unknown>) => {
          workspaceCreateCalls.push(opts);
          const idx = ++agtSeq;
          return {
            id: `wks_wt_${idx}`,
            directory: `/tmp/worktrees/wks_wt_${idx}`,
            agents: {
              create: async (agentOpts: { config: Record<string, unknown> }) => {
                agentCreateConfigs.push(agentOpts.config);
                return {
                  id: `agt_wt_${idx}`,
                  workspaceId: `wks_wt_${idx}`,
                  reload: async () => null,
                  waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "done" }),
                  timeline: { refetch: async () => ({ entries: [] }) },
                };
              },
            },
            archive: async () => ({
              requestId: "r_a",
              workspaceId: `wks_wt_${idx}`,
              archivedAt: "2026-12-25T05:00:00.000Z",
              error: null,
            }),
          };
        },
      },
    } as unknown as PaseoApi;

    const connection = new DaemonConnectionManager();
    connection.attach(mockApi);
    const runner = new AutomationRunner(storage, connection, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // 1. Unit checks: resolveEffectiveAgentConfig with per-job modeId override & hasPersistentSessionConfigChanged
    const overGlobal = resolveEffectiveAgentConfig(
      { provider: "antigravity", modeId: "full-access" },
      { provider: "antigravity", modeId: "plan" },
    );
    assert.equal(overGlobal.effectiveModeId, "full-access");
    assert.equal(overGlobal.modeInherited, false);
    const inherited = resolveEffectiveAgentConfig(
      { provider: "antigravity" },
      { provider: "antigravity", modeId: "plan" },
    );
    assert.equal(inherited.effectiveModeId, "plan");
    assert.equal(inherited.modeInherited, true);
    assert.equal(resolveAgentWorkspaceIsolation(undefined), "local");
    assert.equal(resolveAgentWorkspaceIsolation({ isolation: "worktree" }), "worktree");
    assert.equal(
      hasPersistentSessionConfigChanged({ silentWhenIdle: false, modeId: "plan" }, { silentWhenIdle: false, modeId: "full-access" }),
      true,
    );
    assert.equal(
      hasPersistentSessionConfigChanged({ silentWhenIdle: false, modeId: " plan " }, { silentWhenIdle: false, modeId: "plan" }),
      false,
    );

    // 2. Validation rejections for reuse_own, existing_agent, and baseBranch without worktree
    await assert.rejects(
      service.createJobFromFlat({
        name: "Bad Reuse Archive",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "hi",
        sessionMode: "reuse_own",
        archiveOnFinish: true,
      }),
      /archiveOnFinish/,
    );
    await assert.rejects(
      service.createJobFromFlat({
        name: "Bad Existing Worktree",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "hi",
        sessionMode: "existing_agent",
        targetAgentId: "agt_1",
        isolation: "worktree",
      }),
      /worktree/,
    );
    await assert.rejects(
      service.createJobFromFlat({
        name: "Bad Reuse Worktree",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "hi",
        sessionMode: "reuse_own",
        isolation: "worktree",
      }),
      /worktree/,
    );
    await assert.rejects(
      service.createJobFromFlat({
        name: "Bad Local BaseBranch",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "hi",
        isolation: "local",
        baseBranch: "origin/main",
      }),
      /baseBranch/,
    );
    await assert.rejects(
      service.saveJob({
        name: "Bad SaveJob Reuse Archive",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        agent: { prompt: "hi", silentWhenIdle: false, timeoutMs: 10_000, sessionMode: "reuse_own", archiveOnFinish: true },
        notifyPolicy: "history_only",
      }),
      /archiveOnFinish/,
    );
    await assert.rejects(
      service.saveJob({
        name: "Bad SaveJob BaseBranch",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        agent: { prompt: "hi", silentWhenIdle: false, timeoutMs: 10_000, sessionMode: "fresh", baseBranch: "origin/main" },
        notifyPolicy: "history_only",
      }),
      /baseBranch/,
    );
    await assert.rejects(
      service.saveJob({
        name: "Bad SaveJob Worktree No Cwd",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        agent: { prompt: "hi", silentWhenIdle: false, timeoutMs: 10_000, sessionMode: "fresh", isolation: "worktree" },
        notifyPolicy: "history_only",
      }),
      /cwd/,
    );
    await assert.rejects(
      service.createJobFromFlat({
        name: "Bad Flat Worktree No Cwd",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "hi",
        isolation: "worktree",
      }),
      /cwd/,
    );

    // Worktree with callerCwd fallback succeeds on createJobFromFlat, and clearing cwd via updateJobFromFlat is rejected
    const { job: wtCallerCwdJob } = await service.createJobFromFlat(
      {
        name: "Worktree Caller Cwd",
        mode: "agent",
        scheduleKind: "interval",
        intervalMinutes: 60,
        prompt: "Audit with callerCwd",
        isolation: "worktree",
        silentWhenIdle: false,
        notifyPolicy: "history_only",
      },
      { callerCwd: tempDir },
    );
    assert.equal(wtCallerCwdJob.agent?.cwd, tempDir);
    assert.equal(wtCallerCwdJob.agent?.isolation, "worktree");
    await assert.rejects(
      service.updateJobFromFlat(wtCallerCwdJob.id, { cwd: "" }),
      /cwd/,
    );

    // Switching a local job without cwd to worktree fails without cwd, and succeeds when cwd is supplied
    const { job: localNoCwdJob } = await service.createJobFromFlat({
      name: "Local No Cwd",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      prompt: "Run locally",
      silentWhenIdle: false,
      notifyPolicy: "history_only",
    });
    await assert.rejects(
      service.updateJobFromFlat(localNoCwdJob.id, { isolation: "worktree" }),
      /cwd/,
    );
    const { job: upgradedToWorktree } = await service.updateJobFromFlat(localNoCwdJob.id, {
      isolation: "worktree",
      cwd: tempDir,
    });
    assert.equal(upgradedToWorktree.agent?.isolation, "worktree");
    assert.equal(upgradedToWorktree.agent?.cwd, tempDir);

    // saveJob with worktree + cwd succeeds
    const savedWorktreeJob = await service.saveJob({
      name: "SaveJob Worktree With Cwd",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "hi",
        cwd: tempDir,
        silentWhenIdle: false,
        timeoutMs: 10_000,
        sessionMode: "fresh",
        isolation: "worktree",
      },
      notifyPolicy: "history_only",
    });
    assert.equal(savedWorktreeJob.agent?.isolation, "worktree");
    assert.equal(savedWorktreeJob.agent?.cwd, tempDir);

    // 3. Worktree isolation (without and with baseBranch) sends exact payload and does NOT mkdir a non-existent repo path
    const missingRepoDir = join(tempDir, "non-existent-repo");
    const { job: wtJob1 } = await service.createJobFromFlat({
      name: "Worktree Default Base",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      cwd: missingRepoDir,
      prompt: "Audit code",
      isolation: "worktree",
      silentWhenIdle: false,
      notifyPolicy: "history_only",
    });
    const wtRun1 = await waitForRunCompletion(storage, wtJob1.id, (await runner.launchJob(wtJob1, "manual", new Date())).id);
    assert.equal(wtRun1.status, "success");
    assert.deepEqual(workspaceCreateCalls[0], {
      source: { kind: "worktree", cwd: missingRepoDir, action: "branch-off" },
      title: "[Automation] Worktree Default Base",
      background: true,
    });
    await assert.rejects(stat(missingRepoDir), "worktree mode must not silently mkdir a missing repo path");

    const { job: wtJob2 } = await service.createJobFromFlat({
      name: "Worktree Explicit Base",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      cwd: tempDir,
      prompt: "Review diff",
      isolation: "worktree",
      baseBranch: "origin/main",
      silentWhenIdle: false,
      notifyPolicy: "history_only",
    });
    const wtRun2 = await waitForRunCompletion(storage, wtJob2.id, (await runner.launchJob(wtJob2, "manual", new Date())).id);
    assert.equal(wtRun2.status, "success");
    assert.deepEqual(workspaceCreateCalls[1], {
      source: { kind: "worktree", cwd: tempDir, action: "branch-off", refName: "origin/main", baseBranch: "origin/main" },
      title: "[Automation] Worktree Explicit Base",
      background: true,
    });
    const wtLog2 = await storage.readRunLog(wtRun2.id);
    assert.match(wtLog2.content, /Isolation: worktree/);
    assert.match(wtLog2.content, /BaseBranch: origin\/main/);

    // Switching wtJob2 from fresh (with worktree/baseBranch) to reuse_own cleanly strips fresh-only fields
    const { job: switchedToReuse } = await service.updateJobFromFlat(wtJob2.id, { sessionMode: "reuse_own" });
    assert.equal(switchedToReuse.agent?.sessionMode, "reuse_own");
    assert.equal(switchedToReuse.agent?.isolation, undefined);
    assert.equal(switchedToReuse.agent?.baseBranch, undefined);
    assert.equal(switchedToReuse.agent?.archiveOnFinish, undefined);

    // 4. Per-job modeId overrides global defaultAgent.modeId AND Auto unattended; provider switch clears modeId
    await service.updateSettings({
      ...(await service.getSettings()),
      defaultAgent: { provider: "antigravity", model: "gemini-4-neon", modeId: "plan" },
    });
    const { job: modeJob } = await service.createJobFromFlat({
      name: "Per-Job Mode Override",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      cwd: tempDir,
      prompt: "Execute changes",
      provider: "antigravity",
      modeId: "full-access",
      silentWhenIdle: false,
      notifyPolicy: "history_only",
    });
    await waitForRunCompletion(storage, modeJob.id, (await runner.launchJob(modeJob, "manual", new Date())).id);
    assert.deepEqual(agentCreateConfigs[2], { provider: "antigravity/gemini-4-neon", modeId: "full-access" });

    // Switching provider on update without supplying modeId clears stale provider-specific modeId -> resolves Auto ("yolo")
    const { job: switchedProvider } = await service.updateJobFromFlat(modeJob.id, { provider: "kimi" });
    assert.equal(switchedProvider.agent?.modeId, undefined);
    await waitForRunCompletion(storage, switchedProvider.id, (await runner.launchJob(switchedProvider, "manual", new Date())).id);
    assert.deepEqual(agentCreateConfigs[3], { provider: "kimi/k2", modeId: "yolo" });

    // 5. Changing modeId on a bound reuse_own job resets persistentAgentId
    const { job: reuseModeJob } = await service.createJobFromFlat({
      name: "Reuse Mode Reset",
      mode: "agent",
      scheduleKind: "interval",
      intervalMinutes: 60,
      cwd: tempDir,
      prompt: "Stay bound",
      sessionMode: "reuse_own",
      provider: "antigravity",
      modeId: "plan",
      silentWhenIdle: false,
      notifyPolicy: "history_only",
    });
    const boundRun = await waitForRunCompletion(storage, reuseModeJob.id, (await runner.launchJob(reuseModeJob, "manual", new Date())).id);
    assert.equal(boundRun.status, "success");
    assert.ok((await storage.getJob(reuseModeJob.id))?.persistentAgentId);

    const { job: afterModeChange } = await service.updateJobFromFlat(reuseModeJob.id, { modeId: "full-access" });
    assert.equal(afterModeChange.agent?.modeId, "full-access");
    assert.equal(afterModeChange.persistentAgentId, null, "changing modeId on reuse_own must reset persistentAgentId");

    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("contribute prefers long-lived server.paseo and never overwrites it with caller-scoped context.paseo", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-auto-server-paseo-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tempHome;

  const handlers = new Map<
    string,
    (input: unknown, ctx: PluginHandlerContext) => Promise<unknown> | unknown
  >();
  let openBeforeHook:
    | ((
        payload: { request: Record<string, unknown> },
        ctx: { paseo: PaseoApi },
      ) => Promise<Record<string, unknown> | undefined>)
    | null = null;

  let serverPaseoCalls = 0;
  let expiredContextCalls = 0;
  const serverPaseo = {
    config: { get: async () => ({ requestId: "srv", config: {} }) },
    providers: {
      snapshot: async () => {
        serverPaseoCalls += 1;
        return {
          entries: [
            {
              provider: "pi",
              status: "ready",
              enabled: true,
              models: [{ id: "m1", label: "M1", isDefault: true }],
            },
          ],
        };
      },
    },
    workspaces: {
      create: async () => {
        serverPaseoCalls += 1;
        return {
          id: "ws_srv_1",
          archive: async () => ({ archived: true, warnings: [] }),
          agents: {
            create: async () => ({
              id: "agent_srv_1",
              reload: async () => null,
              waitForFinish: async () => ({
                status: "idle",
                final: null,
                error: null,
                lastMessage: "Done via server.paseo",
              }),
              timeline: { refetch: async () => ({ entries: [] }) },
            }),
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const makeScopedContextPaseo = () => {
    let active = true;
    const assertActive = () => {
      if (!active) {
        expiredContextCalls += 1;
        throw new Error(
          "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.",
        );
      }
    };
    const paseo = {
      config: {
        get: async () => {
          assertActive();
          return { requestId: "ctx", config: {} };
        },
      },
      providers: {
        snapshot: async () => {
          assertActive();
          return { entries: [] };
        },
      },
      workspaces: {
        create: async () => {
          assertActive();
          throw new Error("Should not create workspace on caller-scoped context.paseo");
        },
      },
    } as unknown as PaseoApi;
    return {
      paseo,
      expire: () => {
        active = false;
      },
    };
  };

  const mockServer = {
    paseo: serverPaseo,
    handle: (
      def: { name: string },
      handler: (input: unknown, ctx: PluginHandlerContext) => Promise<unknown>,
    ) => {
      handlers.set(def.name, handler);
    },
    addHook: (name: string, handler: typeof openBeforeHook) => {
      if (name === "agent.open.before") openBeforeHook = handler;
      return () => {
        if (name === "agent.open.before") openBeforeHook = null;
      };
    },
  } as unknown as PluginServerContext;

  const callRpcWithScopedPaseo = async <TInput, TOutput>(
    rpcDef: {
      name: string;
      input: { parse: (v: unknown) => TInput };
      output: { parse: (v: unknown) => TOutput };
    },
    rawInput: unknown,
  ): Promise<TOutput> => {
    const handler = handlers.get(rpcDef.name);
    assert.ok(handler, `RPC handler ${rpcDef.name} should be registered`);
    const scoped = makeScopedContextPaseo();
    try {
      const result = await handler(rpcDef.input.parse(rawInput), {
        paseo: scoped.paseo,
      } as PluginHandlerContext);
      return rpcDef.output.parse(result);
    } finally {
      scoped.expire();
    }
  };

  const cleanup = contribute(mockServer);
  const watchController = new AbortController();
  try {
    // 1. Open and close a watch subscription with a scoped context.paseo
    const watchScoped = makeScopedContextPaseo();
    const watchHandler = handlers.get(automationsWatchSub.name) as (
      input: unknown,
      ctx: { paseo: PaseoApi; push: (ev: unknown) => Promise<void>; signal: AbortSignal },
    ) => void;
    watchHandler(automationsWatchSub.input.parse({}), {
      paseo: watchScoped.paseo,
      push: async () => {},
      signal: watchController.signal,
    });
    watchController.abort();
    watchScoped.expire();

    // 2. Call RPCs with expiring caller-scoped context.paseo
    const snap = await callRpcWithScopedPaseo(getSnapshotRpc, {});
    assert.equal(snap.daemonConnected, true);

    // 3. Fire agent.open.before and an injected management tool with expiring caller-scoped context.paseo
    const hook = openBeforeHook as
      | ((
          payload: { request: Record<string, unknown> },
          ctx: { paseo: PaseoApi },
        ) => Promise<Record<string, unknown> | undefined>)
      | null;
    assert.ok(hook, "agent.open.before should be registered");
    const hookScoped = makeScopedContextPaseo();
    const hookRes = (await hook(
      {
        request: {
          agentId: "agent_interactive",
          workspaceId: null,
          provider: "pi",
          cwd: tempHome,
          reason: "create",
          purpose: "interactive",
          title: "Chat",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        },
      },
      { paseo: hookScoped.paseo },
    )) as {
      tools?: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<unknown> }>;
    } | undefined;
    hookScoped.expire();

    const statusTool = hookRes?.tools?.find((t) => t.name === "automations_status");
    assert.ok(statusTool, "automations_status tool should be injected");
    const toolScoped = makeScopedContextPaseo();
    await statusTool.execute({}, { paseo: toolScoped.paseo, agent: { cwd: tempHome } });
    toolScoped.expire();

    // 4. Create and run an Agent job via RPC (whose context.paseo expires immediately upon return)
    const saved = await callRpcWithScopedPaseo(saveJobRpc, {
      draft: {
        name: "Server Paseo Agent Job",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        agent: {
          prompt: "Run unattended",
          cwd: tempHome,
          provider: "pi",
          model: "m1",
          silentWhenIdle: false,
          cleanLaunch: false,
          timeoutMs: 10_000,
        },
        notifyPolicy: "history_only",
      },
    });
    const launched = await callRpcWithScopedPaseo(runJobNowRpc, { jobId: saved.job.id });

    // Wait for background run to finish via listRunsRpc
    const deadline = Date.now() + 10_000;
    let finalRun = launched.run;
    while (finalRun.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      const listed = await callRpcWithScopedPaseo(listRunsRpc, { jobId: saved.job.id, limit: 5 });
      const found = listed.runs.find((r) => r.id === launched.run.id);
      if (found) finalRun = found;
    }

    assert.equal(
      finalRun.status,
      "success",
      `Background Agent run must use server.paseo instead of expired context.paseo (got: ${finalRun.error ?? finalRun.status})`,
    );
    assert.ok(serverPaseoCalls > 0, "server.paseo should be used for background Agent run");
    assert.equal(expiredContextCalls, 0, "expired caller-scoped context.paseo must never be called");
  } finally {
    watchController.abort();
    await cleanup?.();
    if (prevPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = prevPaseoHome;
    }
    await rm(tempHome, { recursive: true, force: true });
  }
});
