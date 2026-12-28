import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFormState,
  composeValidatedDraft,
  formatTimeoutSecHint,
  isNotifyEnabled,
  parseCommaList,
  resolveCleanLaunchHint,
  resolveDisplayPollMinutes,
  resolveScheduleRule,
  runDraftFlush,
  snapshotDraft,
  toggleNotifyPolicy,
  validateTriggerConfig,
  type EditorFormState,
} from "../client/components/draft-helpers";
import type { AppTranslate } from "../client/messages";
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_PRE_RUN_TIMEOUT_MS,
  DEFAULT_SCRIPT_TIMEOUT_MS,
  MAX_EXECUTION_TIMEOUT_SEC,
  MIN_AGENT_TIMEOUT_SEC,
  MIN_PRE_RUN_TIMEOUT_SEC,
  MIN_SCRIPT_TIMEOUT_SEC,
  type AutomationJob,
  type EventAutomationJob,
} from "../shared/schema";
import type { TriggerConnection } from "../shared/trigger";

const fakeT = ((key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as AppTranslate;

const SAMPLE_CONNECTION: TriggerConnection = {
  id: "conn_1",
  name: "Personal GitHub",
  provider: "github",
  baseUrl: "https://api.github.com",
  hasCredential: true,
  accountLogin: "versun",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const SAMPLE_JOB: AutomationJob = {
  id: "job_1",
  name: "Daily Digest",
  enabled: true,
  mode: "script",
  schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
  script: {
    command: "echo hi",
    timeoutMs: 60_000,
    skipExitCodes: [2],
    skipOnEmptyOutput: true,
  },
  notifyPolicy: "history_only",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const SAMPLE_EVENT_JOB: EventAutomationJob = {
  id: "trg_1",
  name: "Triage Issues",
  group: "triage",
  enabled: true,
  schedule: {
    kind: "event",
    provider: "github",
    connectionId: "conn_1",
    repository: "owner/repo",
    resources: ["issues", "pull_requests"],
    filters: {
      states: ["open"],
      labels: ["bug"],
      branches: ["main"],
      ignoreBots: true,
      ignoreDrafts: false,
      includeComments: false,
    },
    pollIntervalMinutes: 5,
  },
  mode: "agent",
  agent: {
    prompt: "Triage incoming items",
    silentWhenIdle: false,
    timeoutMs: 300_000,
    sessionMode: "fresh",
  },
  notifyPolicy: "on_error",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

test("parseCommaList splits ASCII commas, Chinese commas, and newlines cleanly", () => {
  assert.deepEqual(parseCommaList("bug, high，urgent\n needs-triage , , "), [
    "bug",
    "high",
    "urgent",
    "needs-triage",
  ]);
  assert.deepEqual(parseCommaList(" , ， \n "), []);
});

test("buildFormState keeps regular jobs independent of trigger connections loading", () => {
  const withoutConnections = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const withConnections = buildFormState(SAMPLE_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);

  assert.equal(withoutConnections.triggerConnectionId, "");
  assert.equal(withConnections.triggerConnectionId, "");
  assert.equal(snapshotDraft(withoutConnections), snapshotDraft(withConnections));

  const newTrigger = buildFormState(null, "Asia/Shanghai", [SAMPLE_CONNECTION], "trigger");
  assert.equal(newTrigger.preset, "trigger");
  assert.equal(newTrigger.triggerConnectionId, "conn_1");

  const existingTrigger = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", []);
  assert.equal(existingTrigger.preset, "trigger");
  assert.equal(existingTrigger.triggerConnectionId, "conn_1");
});

test("resolveDisplayPollMinutes guards against non-positive and invalid poll inputs", () => {
  assert.equal(resolveDisplayPollMinutes("15", 5), 15);
  assert.equal(resolveDisplayPollMinutes(" 1 ", 5), 1);
  assert.equal(resolveDisplayPollMinutes("1440", 5), 1440);
  assert.equal(resolveDisplayPollMinutes("-5", 5), 5);
  assert.equal(resolveDisplayPollMinutes("0", 5), 5);
  assert.equal(resolveDisplayPollMinutes("1441", 5), 5);
  assert.equal(resolveDisplayPollMinutes("abc", 5), 5);
  assert.equal(resolveDisplayPollMinutes("", 5), 5);
});

test("validateTriggerConfig and composeValidatedDraft validate trigger config consistently", () => {
  const base = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  base.triggerLabelsText = "bug，high\np0";
  base.triggerBranchesText = "main，release/*";

  const okDraft = composeValidatedDraft(base, SAMPLE_EVENT_JOB, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(okDraft.ok, true);
  if (okDraft.ok) {
    assert.equal(okDraft.draft.schedule.kind, "event");
    if (okDraft.draft.schedule.kind === "event") {
      assert.deepEqual(okDraft.draft.schedule.filters.labels, ["bug", "high", "p0"]);
      assert.deepEqual(okDraft.draft.schedule.filters.branches, ["main", "release/*"]);
    }
  }

  const emptyRepo = validateTriggerConfig({ ...base, triggerRepository: "   " }, [SAMPLE_CONNECTION], fakeT, "en");
  assert.equal(emptyRepo.ok, false);
  if (!emptyRepo.ok) assert.equal(emptyRepo.error, "triggers.editor.errorRepoRequired");

  const negativePoll = validateTriggerConfig({ ...base, triggerPollMinutes: "-5" }, [SAMPLE_CONNECTION], fakeT, "en");
  assert.equal(negativePoll.ok, false);

  const missingConn = validateTriggerConfig({ ...base, triggerConnectionId: "missing" }, [SAMPLE_CONNECTION], fakeT, "en");
  assert.equal(missingConn.ok, false);
  if (!missingConn.ok) assert.equal(missingConn.error, "triggers.editor.errorConnectionRequired");
});

test("composeValidatedDraft supports live switching existing jobs between cron and event presets", () => {
  // 1. Existing cron job switched to "trigger" preset -> schedule.kind === "event", preserving id, group, enabled, notifyPolicy
  const cronJob: AutomationJob = {
    ...SAMPLE_JOB,
    group: "ops",
    enabled: false,
    notifyPolicy: "on_result",
  };
  const switchedToEvent: EditorFormState = {
    ...buildFormState(cronJob, "Asia/Shanghai", [SAMPLE_CONNECTION]),
    preset: "trigger",
    triggerConnectionId: SAMPLE_CONNECTION.id,
    triggerRepository: "owner/repo",
    triggerResources: ["issues", "releases"],
    triggerPollMinutes: "10",
    triggerLabelsText: "urgent, bug",
  };
  const eventComposed = composeValidatedDraft(switchedToEvent, cronJob, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(eventComposed.ok, true);
  if (eventComposed.ok) {
    assert.equal(eventComposed.draft.id, cronJob.id);
    assert.equal(eventComposed.draft.group, "ops");
    assert.equal(eventComposed.draft.enabled, false);
    assert.equal(eventComposed.draft.notifyPolicy, "on_result");
    assert.equal(eventComposed.draft.schedule.kind, "event");
    if (eventComposed.draft.schedule.kind === "event") {
      assert.equal(eventComposed.draft.schedule.provider, "github");
      assert.equal(eventComposed.draft.schedule.connectionId, "conn_1");
      assert.equal(eventComposed.draft.schedule.repository, "owner/repo");
      assert.deepEqual(eventComposed.draft.schedule.resources, ["issues", "releases"]);
      assert.equal(eventComposed.draft.schedule.pollIntervalMinutes, 10);
      assert.deepEqual(eventComposed.draft.schedule.filters.labels, ["urgent", "bug"]);
    }
  }

  // 2. Existing event job switched to "daily" preset -> schedule.kind === "cron", preserving id, group, enabled, notifyPolicy
  const pausedEventJob: EventAutomationJob = {
    ...SAMPLE_EVENT_JOB,
    enabled: false,
  };
  const switchedToDaily: EditorFormState = {
    ...buildFormState(pausedEventJob, "Asia/Shanghai", [SAMPLE_CONNECTION]),
    preset: "daily",
    hour: "08",
    minute: "30",
    timeZone: "Asia/Shanghai",
  };
  const dailyComposed = composeValidatedDraft(switchedToDaily, pausedEventJob, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(dailyComposed.ok, true);
  if (dailyComposed.ok) {
    assert.equal(dailyComposed.draft.id, pausedEventJob.id);
    assert.equal(dailyComposed.draft.group, "triage");
    assert.equal(dailyComposed.draft.enabled, false);
    assert.equal(dailyComposed.draft.notifyPolicy, "on_result");
    assert.equal(dailyComposed.draft.schedule.kind, "cron");
    if (dailyComposed.draft.schedule.kind === "cron") {
      assert.equal(dailyComposed.draft.schedule.expression, "30 8 * * *");
      assert.equal(dailyComposed.draft.schedule.timeZone, "Asia/Shanghai");
    }
  }

  // 3. Existing event job switched to raw "cron" preset -> schedule.kind === "cron", preserving id, group, enabled
  const switchedToCron: EditorFormState = {
    ...buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]),
    preset: "cron",
    cronExpr: "15 10 * * 1-5",
    timeZone: "UTC",
  };
  const cronComposed = composeValidatedDraft(switchedToCron, SAMPLE_EVENT_JOB, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(cronComposed.ok, true);
  if (cronComposed.ok) {
    assert.equal(cronComposed.draft.id, SAMPLE_EVENT_JOB.id);
    assert.equal(cronComposed.draft.group, "triage");
    assert.equal(cronComposed.draft.enabled, true);
    assert.equal(cronComposed.draft.schedule.kind, "cron");
    if (cronComposed.draft.schedule.kind === "cron") {
      assert.equal(cronComposed.draft.schedule.expression, "15 10 * * 1-5");
      assert.equal(cronComposed.draft.schedule.timeZone, "UTC");
    }
  }
});

test("runDraftFlush: clean or suppressed draft is a no-op", async () => {
  const state = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const baseline = snapshotDraft(state);
  let saveCalls = 0;
  let abandonedCalls = 0;

  // Clean draft
  await runDraftFlush({
    getValues: () => state,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => null,
    getSubmittedSnapshot: () => null,
    validate: () => ({ ok: true }),
    saveSilent: async () => {
      saveCalls += 1;
      return true;
    },
    onAbandoned: () => {
      abandonedCalls += 1;
    },
  });
  assert.equal(saveCalls, 0);
  assert.equal(abandonedCalls, 0);

  // Dirty but suppressed (entity deleted)
  const dirtyState: EditorFormState = { ...state, name: "Edited before delete" };
  await runDraftFlush({
    isSuppressed: () => true,
    getValues: () => dirtyState,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => null,
    getSubmittedSnapshot: () => null,
    validate: () => ({ ok: true }),
    saveSilent: async () => {
      saveCalls += 1;
      return true;
    },
    onAbandoned: () => {
      abandonedCalls += 1;
    },
  });
  assert.equal(saveCalls, 0);
  assert.equal(abandonedCalls, 0);
});

test("runDraftFlush: parks draft when an in-flight save fails and no further edits occurred", async () => {
  const initial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const baseline = snapshotDraft(initial);
  const edited: EditorFormState = { ...initial, name: "Updated Name" };
  const submittedSnap = snapshotDraft(edited);

  let resolveInFlight!: (ok: boolean) => void;
  const inFlight = new Promise<boolean>((resolve) => {
    resolveInFlight = resolve;
  });

  let saveSilentCalls = 0;
  const abandoned: Array<{ name: string; invalid: boolean }> = [];

  const flushPromise = runDraftFlush({
    getValues: () => edited,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => inFlight,
    getSubmittedSnapshot: () => submittedSnap,
    validate: () => ({ ok: true }),
    saveSilent: async () => {
      saveSilentCalls += 1;
      return true;
    },
    onAbandoned: (v, opts) => {
      abandoned.push({ name: v.name, invalid: opts.invalid });
    },
  });

  resolveInFlight(false);
  await flushPromise;

  assert.equal(saveSilentCalls, 0, "should not immediately retry identical failed save");
  assert.deepEqual(abandoned, [{ name: "Updated Name", invalid: false }]);
});

test("runDraftFlush: waits out in-flight save and re-saves continued edits", async () => {
  const initial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  let baseline = snapshotDraft(initial);
  const firstEdit: EditorFormState = { ...initial, name: "First Edit" };
  const secondEdit: EditorFormState = { ...initial, name: "Second Edit" };
  const submittedSnap = snapshotDraft(firstEdit);

  let current = firstEdit;
  let resolveInFlight!: (ok: boolean) => void;
  const inFlight = new Promise<boolean>((resolve) => {
    resolveInFlight = resolve;
  });

  const savedNames: string[] = [];
  const abandoned: Array<{ name: string; invalid: boolean }> = [];

  const flushPromise = runDraftFlush({
    getValues: () => current,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => inFlight,
    getSubmittedSnapshot: () => submittedSnap,
    validate: () => ({ ok: Boolean(current.name.trim()) }),
    saveSilent: async () => {
      savedNames.push(current.name);
      baseline = snapshotDraft(current);
      return true;
    },
    onAbandoned: (v, opts) => {
      abandoned.push({ name: v.name, invalid: opts.invalid });
    },
  });

  // User keeps typing while the first save is in flight; first save succeeds.
  current = secondEdit;
  baseline = submittedSnap;
  resolveInFlight(true);
  await flushPromise;

  assert.deepEqual(savedNames, ["Second Edit"]);
  assert.deepEqual(abandoned, []);
});

test("runDraftFlush: invalid draft and failed silent save invoke onAbandoned with correct flags", async () => {
  const initial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const baseline = snapshotDraft(initial);

  // Invalid draft
  const invalidEdit: EditorFormState = { ...initial, name: "" };
  const abandoned: Array<{ name: string; invalid: boolean }> = [];
  await runDraftFlush({
    getValues: () => invalidEdit,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => null,
    getSubmittedSnapshot: () => null,
    validate: () => ({ ok: false }),
    saveSilent: async () => {
      assert.fail("saveSilent must not be called for invalid draft");
    },
    onAbandoned: (v, opts) => abandoned.push({ name: v.name, invalid: opts.invalid }),
  });
  assert.deepEqual(abandoned, [{ name: "", invalid: true }]);

  // Valid draft whose silent save fails
  const validEdit: EditorFormState = { ...initial, name: "Valid Name" };
  await runDraftFlush({
    getValues: () => validEdit,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => null,
    getSubmittedSnapshot: () => null,
    validate: () => ({ ok: true }),
    saveSilent: async () => false,
    onAbandoned: (v, opts) => abandoned.push({ name: v.name, invalid: opts.invalid }),
  });
  assert.deepEqual(abandoned, [
    { name: "", invalid: true },
    { name: "Valid Name", invalid: false },
  ]);
});

test("runDraftFlush: deleting during in-flight save suppresses follow-up save and parking", async () => {
  const initial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const baseline = snapshotDraft(initial);
  const edited: EditorFormState = { ...initial, name: "Edited" };
  const submittedSnap = snapshotDraft(edited);

  let suppressed = false;
  let resolveInFlight!: (ok: boolean) => void;
  const inFlight = new Promise<boolean>((resolve) => {
    resolveInFlight = resolve;
  });

  let saveSilentCalls = 0;
  let abandonedCalls = 0;
  const flushPromise = runDraftFlush({
    isSuppressed: () => suppressed,
    getValues: () => edited,
    getBaseline: () => baseline,
    snapshotOf: snapshotDraft,
    getInFlightSave: () => inFlight,
    getSubmittedSnapshot: () => submittedSnap,
    validate: () => ({ ok: true }),
    saveSilent: async () => {
      saveSilentCalls += 1;
      return true;
    },
    onAbandoned: () => {
      abandonedCalls += 1;
    },
  });

  suppressed = true;
  resolveInFlight(false);
  await flushPromise;

  assert.equal(saveSilentCalls, 0);
  assert.equal(abandonedCalls, 0);
});

test("snapshotDraft masks inactive preset fields so preview-toggling presets does not leak dirty state", () => {
  // Existing daily job: daily -> trigger (with connection backfill) -> daily is clean
  const dailyInitial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const dailyBaseline = snapshotDraft(dailyInitial);

  const previewTrigger: EditorFormState = {
    ...dailyInitial,
    preset: "trigger",
    triggerConnectionId: SAMPLE_CONNECTION.id,
  };
  assert.notEqual(
    snapshotDraft(previewTrigger),
    dailyBaseline,
    "switching to trigger preset must mark existing daily job dirty",
  );

  const backToDaily: EditorFormState = {
    ...previewTrigger,
    preset: "daily",
  };
  assert.equal(
    snapshotDraft(backToDaily),
    dailyBaseline,
    "toggling back to daily after trigger connection backfill must not remain dirty",
  );
  // Original object was not mutated by snapshotDraft
  assert.equal(backToDaily.triggerConnectionId, SAMPLE_CONNECTION.id);

  // Switching daily -> weekly or changing time fields while on daily still marks dirty
  assert.notEqual(snapshotDraft({ ...dailyInitial, preset: "weekly" }), dailyBaseline);
  assert.notEqual(snapshotDraft({ ...dailyInitial, hour: "10" }), dailyBaseline);

  // Existing trigger job: trigger -> daily (with edited time fields) -> trigger is clean
  const triggerInitial = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const triggerBaseline = snapshotDraft(triggerInitial);
  const previewDaily: EditorFormState = {
    ...triggerInitial,
    preset: "daily",
    hour: "11",
    cronExpr: "0 11 * * *",
  };
  assert.notEqual(snapshotDraft(previewDaily), triggerBaseline);
  const backToTrigger: EditorFormState = {
    ...previewDaily,
    preset: "trigger",
  };
  assert.equal(snapshotDraft(backToTrigger), triggerBaseline);
});

test("composeValidatedDraft rejects past once timestamp when switching a paused event job, but allows editing a paused once job", () => {
  const pastIso = "2020-01-01T00:00:00Z";

  // 1. Paused event job switched to "once" with a past timestamp -> rejected
  const pausedEventJob: EventAutomationJob = {
    ...SAMPLE_EVENT_JOB,
    enabled: false,
  };
  const eventSwitchedToPastOnce: EditorFormState = {
    ...buildFormState(pausedEventJob, "Asia/Shanghai", [SAMPLE_CONNECTION]),
    preset: "once",
    onceText: pastIso,
  };
  const rejected = composeValidatedDraft(eventSwitchedToPastOnce, pausedEventJob, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(rejected.ok, false, "paused event job switching to past once timestamp must be rejected");

  // 2. Already-paused once job with a past timestamp -> allowed when editing other fields
  const pausedOnceJob: AutomationJob = {
    ...SAMPLE_JOB,
    enabled: false,
    schedule: { kind: "once", at: pastIso },
  };
  const editingPausedOnce: EditorFormState = {
    ...buildFormState(pausedOnceJob, "Asia/Shanghai", [SAMPLE_CONNECTION]),
    name: "Renamed Paused Once",
  };
  const allowed = composeValidatedDraft(editingPausedOnce, pausedOnceJob, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(allowed.ok, true, "editing an already-paused once job with a past timestamp must remain allowed");
  if (allowed.ok) {
    assert.equal(allowed.draft.name, "Renamed Paused Once");
    assert.deepEqual(allowed.draft.schedule, { kind: "once", at: pastIso });
  }
});

test("resolveScheduleRule returns { ok: true, rule: null } for trigger preset instead of a dummy interval rule", () => {
  const triggerState = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(triggerState.preset, "trigger");
  const result = resolveScheduleRule(triggerState, "Asia/Shanghai", false, false, fakeT, "en");
  assert.deepEqual(result, { ok: true, rule: null });
});

test("new draft defaults enable silent-when-idle and notifications while existing jobs preserve saved values", () => {
  const newTimeJob = buildFormState(null, "Asia/Shanghai", []);
  assert.equal(newTimeJob.skipOnEmptyOutput, true);
  assert.equal(newTimeJob.silentWhenIdle, true);
  assert.equal(newTimeJob.notifyPolicy, "on_result");
  assert.equal(isNotifyEnabled(newTimeJob.notifyPolicy), true);

  const newTriggerJob = buildFormState(null, "Asia/Shanghai", [SAMPLE_CONNECTION], "trigger");
  assert.equal(newTriggerJob.mode, "agent");
  assert.equal(newTriggerJob.silentWhenIdle, true);
  assert.equal(newTriggerJob.notifyPolicy, "on_result");

  // Existing jobs preserve explicit false / history_only values and normalize legacy active policies to on_result
  const existingScript = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  assert.equal(existingScript.notifyPolicy, "history_only");
  const existingAgent = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(existingAgent.silentWhenIdle, false);
  assert.equal(existingAgent.notifyPolicy, "on_result");
  const existingExplicit = buildFormState({ ...SAMPLE_EVENT_JOB, notifyPolicy: "explicit_only" }, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(existingExplicit.notifyPolicy, "on_result");
});

test("draft form notification toggle maps off -> history_only and on -> on_result cleanly", () => {
  assert.equal(isNotifyEnabled("history_only"), false);
  assert.equal(isNotifyEnabled("on_result"), true);
  assert.equal(isNotifyEnabled("on_error"), true);
  assert.equal(isNotifyEnabled("explicit_only"), true);

  assert.equal(toggleNotifyPolicy("history_only"), "on_result");
  assert.equal(toggleNotifyPolicy("on_result"), "history_only");
  assert.equal(toggleNotifyPolicy("on_error"), "history_only");
  assert.equal(toggleNotifyPolicy("explicit_only"), "history_only");

  const initial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  assert.equal(initial.notifyPolicy, "history_only");
  assert.equal(isNotifyEnabled(initial.notifyPolicy), false);
  const baseline = snapshotDraft(initial);

  const edited: EditorFormState = { ...initial, notifyPolicy: toggleNotifyPolicy(initial.notifyPolicy) };
  assert.equal(edited.notifyPolicy, "on_result");
  assert.notEqual(snapshotDraft(edited), baseline, "toggling notifications on must mark draft dirty");

  const composed = composeValidatedDraft(edited, SAMPLE_JOB, {
    connections: [],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(composed.ok, true);
  if (composed.ok) {
    assert.equal(composed.draft.notifyPolicy, "on_result");
  }

  const reverted: EditorFormState = { ...edited, notifyPolicy: toggleNotifyPolicy(edited.notifyPolicy) };
  assert.equal(reverted.notifyPolicy, "history_only");
  assert.equal(snapshotDraft(reverted), baseline, "toggling notifications back off must clear dirty state");
});

test("switching session mode to existing_agent and back preserves silentWhenIdle while saving false for existing_agent", () => {
  // 1. New agent draft keeps default silentWhenIdle=true after previewing existing_agent and returning to fresh
  const newAgent = buildFormState(null, "Asia/Shanghai", [SAMPLE_CONNECTION], "trigger");
  assert.equal(newAgent.silentWhenIdle, true);
  const previewExisting: EditorFormState = { ...newAgent, agentSessionMode: "existing_agent", agentTargetAgentId: "agent_target_1" };
  assert.equal(previewExisting.silentWhenIdle, true, "previewing existing_agent must not overwrite silentWhenIdle in form state");
  const backToFresh: EditorFormState = { ...previewExisting, agentSessionMode: "fresh" };
  assert.equal(backToFresh.silentWhenIdle, true);

  // 2. Composing while in existing_agent coerces silentWhenIdle to false on save
  const composedExisting = composeValidatedDraft(
    { ...previewExisting, name: "Continue Thread", triggerRepository: "owner/repo", agentPrompt: "Check thread" },
    null,
    { connections: [SAMPLE_CONNECTION], defaultTimeZone: "Asia/Shanghai", t: fakeT, locale: "en" },
  );
  assert.equal(composedExisting.ok, true);
  if (composedExisting.ok) {
    assert.equal(composedExisting.draft.agent?.sessionMode, "existing_agent");
    assert.equal(composedExisting.draft.agent?.silentWhenIdle, false);
  }

  // 3. Existing reuse_own job with silentWhenIdle=true returning from existing_agent clears dirty state
  const reuseJob: AutomationJob = {
    ...SAMPLE_EVENT_JOB,
    agent: { ...SAMPLE_EVENT_JOB.agent!, sessionMode: "reuse_own", silentWhenIdle: true },
    notifyPolicy: "on_result",
  };
  const initial = buildFormState(reuseJob, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const baseline = snapshotDraft(initial);
  const visitedExisting: EditorFormState = { ...initial, agentSessionMode: "existing_agent" };
  const returnedReuse: EditorFormState = { ...visitedExisting, agentSessionMode: "reuse_own" };
  assert.equal(returnedReuse.silentWhenIdle, true);
  assert.equal(snapshotDraft(returnedReuse), baseline, "returning to reuse_own must not leave draft dirty");
});

test("turning notifications off coerces silent-when-idle on save, remembers in-session toggle, and keeps dirty state clean", () => {
  // 1. Script draft: turning notifications off coerces skipOnEmptyOutput=false on save, while toggling back on restores true
  const newScript = buildFormState(null, "Asia/Shanghai", []);
  const scriptNotifyOff: EditorFormState = {
    ...newScript,
    name: "Quiet Script",
    scriptCommand: "echo hi",
    notifyPolicy: toggleNotifyPolicy(newScript.notifyPolicy),
  };
  assert.equal(scriptNotifyOff.notifyPolicy, "history_only");
  assert.equal(scriptNotifyOff.skipOnEmptyOutput, true, "form state remembers skipOnEmptyOutput across in-session toggles");
  const composedScriptOff = composeValidatedDraft(scriptNotifyOff, null, {
    connections: [],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(composedScriptOff.ok, true);
  if (composedScriptOff.ok) {
    assert.equal(composedScriptOff.draft.notifyPolicy, "history_only");
    assert.equal(composedScriptOff.draft.script?.skipOnEmptyOutput, false);
  }
  const scriptNotifyBackOn: EditorFormState = {
    ...scriptNotifyOff,
    notifyPolicy: toggleNotifyPolicy(scriptNotifyOff.notifyPolicy),
  };
  const composedScriptOn = composeValidatedDraft(scriptNotifyBackOn, null, {
    connections: [],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(composedScriptOn.ok, true);
  if (composedScriptOn.ok) {
    assert.equal(composedScriptOn.draft.notifyPolicy, "on_result");
    assert.equal(composedScriptOn.draft.script?.skipOnEmptyOutput, true);
  }

  // 2. Agent draft: turning notifications off coerces silentWhenIdle=false on save
  const newAgent = buildFormState(null, "Asia/Shanghai", [SAMPLE_CONNECTION], "trigger");
  const agentNotifyOff: EditorFormState = {
    ...newAgent,
    name: "Quiet Agent",
    triggerRepository: "owner/repo",
    agentPrompt: "Check",
    notifyPolicy: "history_only",
  };
  const composedAgentOff = composeValidatedDraft(agentNotifyOff, null, {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  });
  assert.equal(composedAgentOff.ok, true);
  if (composedAgentOff.ok) {
    assert.equal(composedAgentOff.draft.notifyPolicy, "history_only");
    assert.equal(composedAgentOff.draft.agent?.silentWhenIdle, false);
  }

  // 3. Existing history_only job with stored silentWhenIdle=false defaults silentWhenIdle=true when notifications turn on,
  //    and toggling on -> changing silent -> toggling back off clears dirty state
  const historyAgentJob: AutomationJob = {
    ...SAMPLE_EVENT_JOB,
    agent: { ...SAMPLE_EVENT_JOB.agent!, silentWhenIdle: false },
    notifyPolicy: "history_only",
  };
  const initial = buildFormState(historyAgentJob, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(initial.notifyPolicy, "history_only");
  assert.equal(initial.silentWhenIdle, true, "re-enabling notifications on a history_only job defaults silentWhenIdle to true");
  const baseline = snapshotDraft(initial);

  const turnedOnAndUnsilenced: EditorFormState = {
    ...initial,
    notifyPolicy: "on_result",
    silentWhenIdle: false,
  };
  assert.notEqual(snapshotDraft(turnedOnAndUnsilenced), baseline);

  const turnedBackOff: EditorFormState = {
    ...turnedOnAndUnsilenced,
    notifyPolicy: "history_only",
  };
  assert.equal(snapshotDraft(turnedBackOff), baseline, "returning to history_only must not leave draft dirty");
});

test("allowSelfDelete is always enabled for fresh/reuse_own and dropped for existing_agent", () => {
  const opts = { connections: [SAMPLE_CONNECTION], defaultTimeZone: "UTC", t: ((k: string) => k) as never, locale: "en" };
  const values = buildFormState(SAMPLE_EVENT_JOB, "UTC", [SAMPLE_CONNECTION]);
  const saved = composeValidatedDraft(values, SAMPLE_EVENT_JOB, opts);
  assert.ok(saved.ok);
  assert.equal(saved.draft.agent?.allowSelfDelete, true);
  const asReuse = composeValidatedDraft({ ...values, agentSessionMode: "reuse_own" }, SAMPLE_EVENT_JOB, opts);
  assert.ok(asReuse.ok);
  assert.equal(asReuse.draft.agent?.allowSelfDelete, true);
  const existing = composeValidatedDraft(
    { ...values, agentSessionMode: "existing_agent", agentTargetAgentId: "agent_x" },
    SAMPLE_EVENT_JOB,
    opts,
  );
  assert.ok(existing.ok);
  assert.equal(existing.draft.agent?.allowSelfDelete, undefined);
});

test("agentCleanLaunch defaults on, round-trips false/true, and is masked for script or existing_agent", () => {
  const opts = { connections: [SAMPLE_CONNECTION], defaultTimeZone: "UTC", t: ((k: string) => k) as never, locale: "en" };
  const freshInitial = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(freshInitial.agentCleanLaunch, true);

  const savedOff = composeValidatedDraft({ ...freshInitial, agentCleanLaunch: false }, SAMPLE_EVENT_JOB, opts);
  assert.ok(savedOff.ok);
  assert.equal(savedOff.draft.agent?.cleanLaunch, false);

  const existingAgentJob: AutomationJob = {
    ...SAMPLE_EVENT_JOB,
    agent: {
      ...SAMPLE_EVENT_JOB.agent!,
      sessionMode: "existing_agent",
      targetAgentId: "agent_target_1",
      silentWhenIdle: false,
    },
  };
  const existingInitial = buildFormState(existingAgentJob, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const existingBaseline = snapshotDraft(existingInitial);

  const toggledOnFresh: EditorFormState = {
    ...existingInitial,
    agentSessionMode: "fresh",
    agentCleanLaunch: false,
  };
  assert.notEqual(
    snapshotDraft(toggledOnFresh),
    existingBaseline,
    "switching to fresh and disabling agentCleanLaunch must mark draft dirty",
  );

  const backToExisting: EditorFormState = {
    ...toggledOnFresh,
    agentSessionMode: "existing_agent",
  };
  assert.equal(
    snapshotDraft(backToExisting),
    existingBaseline,
    "returning to existing_agent after toggling agentCleanLaunch must not leave draft dirty",
  );

  const scriptInitial = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const scriptBaseline = snapshotDraft(scriptInitial);
  const previewAgent: EditorFormState = {
    ...scriptInitial,
    mode: "agent",
    agentCleanLaunch: false,
  };
  assert.notEqual(snapshotDraft(previewAgent), scriptBaseline);
  assert.equal(
    snapshotDraft({ ...previewAgent, mode: "script" }),
    scriptBaseline,
    "returning to script mode after toggling agentCleanLaunch must not leave draft dirty",
  );

  assert.notEqual(
    snapshotDraft({ ...freshInitial, agentCleanLaunch: false }),
    snapshotDraft(freshInitial),
  );
});

test("resolveCleanLaunchHint hides full isolation (including Paseo primary Pi) and distinguishes partial, generic, and auto", () => {
  const base = {
    mode: "agent" as const,
    sessionMode: "fresh" as const,
    cleanLaunch: true,
    jobProvider: "",
    defaultProvider: "",
    primaryProvider: undefined as string | null | undefined,
  };

  // Hidden when not applicable (script, existing_agent, or disabled)
  assert.equal(resolveCleanLaunchHint({ ...base, mode: "script", jobProvider: "claude" }, fakeT), null);
  assert.equal(resolveCleanLaunchHint({ ...base, sessionMode: "existing_agent", jobProvider: "claude" }, fakeT), null);
  assert.equal(resolveCleanLaunchHint({ ...base, cleanLaunch: false, jobProvider: "claude" }, fakeT), null);

  // Full isolation (Pi) hides the hint across job, default, primary, and provider/model slash syntax
  assert.equal(resolveCleanLaunchHint({ ...base, jobProvider: "pi" }, fakeT), null);
  assert.equal(resolveCleanLaunchHint({ ...base, jobProvider: "pi/claude-sonnet" }, fakeT), null);
  assert.equal(resolveCleanLaunchHint({ ...base, defaultProvider: "pi" }, fakeT), null);
  assert.equal(resolveCleanLaunchHint({ ...base, primaryProvider: "pi" }, fakeT), null);

  // Partial isolation shows flags across job, default, and primary providers
  assert.match(
    resolveCleanLaunchHint({ ...base, jobProvider: "claude" }, fakeT) ?? "",
    /^editor\.cleanLaunchHintPartial:.*--disable-slash-commands/,
  );
  assert.match(
    resolveCleanLaunchHint({ ...base, primaryProvider: "antigravity" }, fakeT) ?? "",
    /^editor\.cleanLaunchHintPartial:.*--include-default-customizations=false/,
  );

  // Job provider overrides default/primary
  assert.equal(
    resolveCleanLaunchHint({ ...base, jobProvider: "pi", defaultProvider: "claude", primaryProvider: "claude" }, fakeT),
    null,
  );
  assert.match(
    resolveCleanLaunchHint({ ...base, jobProvider: "codex", primaryProvider: "pi" }, fakeT) ?? "",
    /^editor\.cleanLaunchHintGeneric$/,
  );

  // Unknown provider (including via primary) falls back to generic; unresolved empty falls back to auto
  assert.equal(resolveCleanLaunchHint({ ...base, primaryProvider: "codex" }, fakeT), "editor.cleanLaunchHintGeneric");
  assert.equal(resolveCleanLaunchHint(base, fakeT), "editor.cleanLaunchHintAuto");
});

test("formatTimeoutSecHint formats valid >=60s inputs and ignores sub-minute or out-of-range values", () => {
  assert.equal(formatTimeoutSecHint("1", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("59", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("60", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "1m");
  assert.equal(formatTimeoutSecHint("90", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "1m 30s");
  assert.equal(formatTimeoutSecHint("120", MIN_PRE_RUN_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "2m");
  assert.equal(formatTimeoutSecHint("300", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "5m");
  assert.equal(formatTimeoutSecHint("3600", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "1h");
  assert.equal(formatTimeoutSecHint("5400", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "1h 30m");
  assert.equal(formatTimeoutSecHint("86400", MIN_AGENT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), "24h");
  assert.equal(formatTimeoutSecHint("0", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("4", MIN_AGENT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("86401", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("-60", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("abc", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
  assert.equal(formatTimeoutSecHint("", MIN_SCRIPT_TIMEOUT_SEC, MAX_EXECUTION_TIMEOUT_SEC), null);
});

test("editor draft validation supports independent >1h timeouts up to 24h while keeping defaults and range errors", () => {
  const opts = {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  };

  // Defaults for new jobs remain unchanged (300s script / 600s agent / 120s pre-run)
  const freshDraft = buildFormState(null, "Asia/Shanghai", []);
  assert.equal(freshDraft.scriptTimeoutSec, String(DEFAULT_SCRIPT_TIMEOUT_MS / 1000));
  assert.equal(freshDraft.agentTimeoutSec, String(DEFAULT_AGENT_TIMEOUT_MS / 1000));
  assert.equal(freshDraft.preRunTimeoutSec, String(DEFAULT_PRE_RUN_TIMEOUT_MS / 1000));

  // Script job accepts 5400s (90m) and 86400s (24h)
  const scriptBase = buildFormState(SAMPLE_JOB, "Asia/Shanghai", []);
  const script90m = composeValidatedDraft({ ...scriptBase, scriptTimeoutSec: "5400" }, SAMPLE_JOB, opts);
  assert.equal(script90m.ok, true);
  if (script90m.ok) assert.equal(script90m.draft.script?.timeoutMs, 5_400_000);

  const script24h = composeValidatedDraft({ ...scriptBase, scriptTimeoutSec: "86400" }, SAMPLE_JOB, opts);
  assert.equal(script24h.ok, true);
  if (script24h.ok) assert.equal(script24h.draft.script?.timeoutMs, 86_400_000);

  // Script invalid values report the exact allowed range (1..86400)
  const scriptTooLow = composeValidatedDraft({ ...scriptBase, scriptTimeoutSec: "0" }, SAMPLE_JOB, opts);
  assert.equal(scriptTooLow.ok, false);
  if (!scriptTooLow.ok) {
    assert.match(scriptTooLow.error, /"min":1,"max":86400/);
  }
  const scriptTooHigh = composeValidatedDraft({ ...scriptBase, scriptTimeoutSec: "86401" }, SAMPLE_JOB, opts);
  assert.equal(scriptTooHigh.ok, false);
  if (!scriptTooHigh.ok) {
    assert.match(scriptTooHigh.error, /"min":1,"max":86400/);
  }

  // Agent job supports independent agent & pre-run timeouts (90m agent + 2m pre-run, and 5m agent + 2h pre-run)
  const agentBase = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const agent90mPre2m = composeValidatedDraft(
    { ...agentBase, agentTimeoutSec: "5400", preRunCommand: "echo check", preRunTimeoutSec: "120" },
    SAMPLE_EVENT_JOB,
    opts,
  );
  assert.equal(agent90mPre2m.ok, true);
  if (agent90mPre2m.ok) {
    assert.equal(agent90mPre2m.draft.agent?.timeoutMs, 5_400_000);
    assert.equal(agent90mPre2m.draft.agent?.preRun?.timeoutMs, 120_000);
  }

  const agent5mPre2h = composeValidatedDraft(
    { ...agentBase, agentTimeoutSec: "300", preRunCommand: "echo check", preRunTimeoutSec: "7200" },
    SAMPLE_EVENT_JOB,
    opts,
  );
  assert.equal(agent5mPre2h.ok, true);
  if (agent5mPre2h.ok) {
    assert.equal(agent5mPre2h.draft.agent?.timeoutMs, 300_000);
    assert.equal(agent5mPre2h.draft.agent?.preRun?.timeoutMs, 7_200_000);
  }

  // Agent & pre-run invalid bounds report their respective allowed ranges
  const agentTooLow = composeValidatedDraft({ ...agentBase, agentTimeoutSec: "4" }, SAMPLE_EVENT_JOB, opts);
  assert.equal(agentTooLow.ok, false);
  if (!agentTooLow.ok) assert.match(agentTooLow.error, /"min":5,"max":86400/);

  const agentTooHigh = composeValidatedDraft({ ...agentBase, agentTimeoutSec: "86401" }, SAMPLE_EVENT_JOB, opts);
  assert.equal(agentTooHigh.ok, false);
  if (!agentTooHigh.ok) assert.match(agentTooHigh.error, /"min":5,"max":86400/);

  const preRunTooHigh = composeValidatedDraft(
    { ...agentBase, agentTimeoutSec: "600", preRunCommand: "echo check", preRunTimeoutSec: "86401" },
    SAMPLE_EVENT_JOB,
    opts,
  );
  assert.equal(preRunTooHigh.ok, false);
  if (!preRunTooHigh.ok) assert.match(preRunTooHigh.error, /"min":1,"max":86400/);
});

test("editor draft form handles agentModeId, agentArchiveOnFinish, agentIsolation, and agentBaseBranch cleanly", () => {
  const opts = {
    connections: [SAMPLE_CONNECTION],
    defaultTimeZone: "Asia/Shanghai",
    t: fakeT,
    locale: "en",
  };

  // 1. New draft defaults: archiveOnFinish=true, isolation="local", baseBranch="", modeId=""
  const newDraft = buildFormState(null, "Asia/Shanghai", [SAMPLE_CONNECTION], "trigger");
  assert.equal(newDraft.agentModeId, "");
  assert.equal(newDraft.agentArchiveOnFinish, true);
  assert.equal(newDraft.agentIsolation, "local");
  assert.equal(newDraft.agentBaseBranch, "");

  // 2. Round-trip fresh job with worktree + cwd + baseBranch + archiveOnFinish=false + modeId
  const freshWorktreeJob: AutomationJob = {
    ...SAMPLE_EVENT_JOB,
    agent: {
      ...SAMPLE_EVENT_JOB.agent!,
      cwd: "/repo/app",
      modeId: "plan",
      archiveOnFinish: false,
      isolation: "worktree",
      baseBranch: "origin/main",
    },
  };
  const loaded = buildFormState(freshWorktreeJob, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  assert.equal(loaded.agentModeId, "plan");
  assert.equal(loaded.agentArchiveOnFinish, false);
  assert.equal(loaded.agentIsolation, "worktree");
  assert.equal(loaded.agentBaseBranch, "origin/main");

  const composed = composeValidatedDraft(loaded, freshWorktreeJob, opts);
  assert.equal(composed.ok, true);
  if (composed.ok) {
    assert.equal(composed.draft.agent?.cwd, "/repo/app");
    assert.equal(composed.draft.agent?.modeId, "plan");
    assert.equal(composed.draft.agent?.archiveOnFinish, false);
    assert.equal(composed.draft.agent?.isolation, "worktree");
    assert.equal(composed.draft.agent?.baseBranch, "origin/main");
  }

  // Worktree isolation rejects missing/blank cwd
  const missingCwdWorktree = composeValidatedDraft({ ...loaded, agentCwd: "   " }, freshWorktreeJob, opts);
  assert.deepEqual(missingCwdWorktree, { ok: false, error: "editor.error.worktreeCwdRequired" });

  // 3. Switching fresh -> reuse_own drops fresh-only fields while preserving modeId; switching -> existing_agent drops all four
  const asReuse = composeValidatedDraft({ ...loaded, agentSessionMode: "reuse_own" }, freshWorktreeJob, opts);
  assert.equal(asReuse.ok, true);
  if (asReuse.ok) {
    assert.equal(asReuse.draft.agent?.modeId, "plan");
    assert.equal(asReuse.draft.agent?.archiveOnFinish, undefined);
    assert.equal(asReuse.draft.agent?.isolation, undefined);
    assert.equal(asReuse.draft.agent?.baseBranch, undefined);
  }
  const asExisting = composeValidatedDraft(
    { ...loaded, agentSessionMode: "existing_agent", agentTargetAgentId: "agt_1" },
    freshWorktreeJob,
    opts,
  );
  assert.equal(asExisting.ok, true);
  if (asExisting.ok) {
    assert.equal(asExisting.draft.agent?.modeId, undefined);
    assert.equal(asExisting.draft.agent?.archiveOnFinish, undefined);
    assert.equal(asExisting.draft.agent?.isolation, undefined);
    assert.equal(asExisting.draft.agent?.baseBranch, undefined);
  }

  // 4. Switching worktree -> local drops baseBranch
  const asLocal = composeValidatedDraft({ ...loaded, agentIsolation: "local" }, freshWorktreeJob, opts);
  assert.equal(asLocal.ok, true);
  if (asLocal.ok) {
    assert.equal(asLocal.draft.agent?.isolation, "local");
    assert.equal(asLocal.draft.agent?.baseBranch, undefined);
  }

  // 5. snapshotDraft masks inactive fields so previewing and returning does not leak dirty state
  const localFreshInitial = buildFormState(SAMPLE_EVENT_JOB, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const localFreshBaseline = snapshotDraft(localFreshInitial);
  const previewWorktree: EditorFormState = {
    ...localFreshInitial,
    agentIsolation: "worktree",
    agentBaseBranch: "origin/develop",
  };
  assert.notEqual(snapshotDraft(previewWorktree), localFreshBaseline);
  assert.equal(
    snapshotDraft({ ...previewWorktree, agentIsolation: "local" }),
    localFreshBaseline,
    "returning from worktree to local must mask agentBaseBranch so draft is clean",
  );

  const reuseJob: AutomationJob = {
    ...SAMPLE_EVENT_JOB,
    agent: { ...SAMPLE_EVENT_JOB.agent!, sessionMode: "reuse_own" },
  };
  const reuseInitial = buildFormState(reuseJob, "Asia/Shanghai", [SAMPLE_CONNECTION]);
  const reuseBaseline = snapshotDraft(reuseInitial);
  const previewFreshFromReuse: EditorFormState = {
    ...reuseInitial,
    agentSessionMode: "fresh",
    agentIsolation: "worktree",
    agentBaseBranch: "origin/main",
    agentArchiveOnFinish: false,
  };
  assert.notEqual(snapshotDraft(previewFreshFromReuse), reuseBaseline);
  assert.equal(
    snapshotDraft({ ...previewFreshFromReuse, agentSessionMode: "reuse_own" }),
    reuseBaseline,
    "returning to reuse_own must mask fresh-only workspace fields so draft is clean",
  );
});
