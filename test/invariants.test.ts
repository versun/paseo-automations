import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  AUTOMATIONS_SYSTEM_PROMPT,
  AutomationAgentTools,
} from "../server/agent-tools";
import type { DaemonConnectionManager } from "../server/connection";
import { DefaultNotificationDispatcher } from "../server/notifier";
import { AutomationRunner } from "../server/runner";
import type { AutomationService } from "../server/service";
import { AutomationStorage } from "../server/storage";
import { getSnapshotRpc } from "../shared/rpc";
import {
  AUTOMATION_JOB_LABEL,
  AUTOMATION_RUN_LABEL,
  AUTOMATION_SESSION_MODE_LABEL,
  AutomationJobSchema,
  AutomationRunSchema,
  DEFAULT_PLUGIN_SETTINGS,
  EventScheduleSchema,
  EventTriggerStateSchema,
  PluginSettingsSchema,
  SkipReasonSchema,
  TriggerEventSummarySchema,
} from "../shared/schema";
import {
  TriggerConnectionSchema,
  redactTriggerCredentials,
} from "../shared/trigger";

function collectJsonSchemaKeys(node: unknown, path = "", out: Array<{ path: string; key: string }> = []): Array<{ path: string; key: string }> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectJsonSchemaKeys(node[i], `${path}[${i}]`, out);
    }
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
    for (const [key, value] of Object.entries(rec.properties as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      out.push({ path: nextPath, key });
      collectJsonSchemaKeys(value, nextPath, out);
    }
  }
  for (const branchKey of ["items", "additionalProperties", "anyOf", "oneOf", "allOf"]) {
    if (rec[branchKey] !== undefined) {
      collectJsonSchemaKeys(rec[branchKey], `${path}.${branchKey}`, out);
    }
  }
  return out;
}

function findCombinators(node: unknown, path = "", out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      findCombinators(node[i], `${path}[${i}]`, out);
    }
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.oneOf)) out.push(`${path}.oneOf`);
  if (Array.isArray(rec.anyOf)) out.push(`${path}.anyOf`);
  for (const [key, value] of Object.entries(rec)) {
    findCombinators(value, path ? `${path}.${key}` : key, out);
  }
  return out;
}

test("invariant: persisted and snapshot Zod schemas never define plaintext secret or token fields", () => {
  const schemas: Array<[string, z.ZodType]> = [
    ["PluginSettingsSchema", PluginSettingsSchema],
    ["AutomationJobSchema", AutomationJobSchema],
    ["AutomationRunSchema", AutomationRunSchema],
    ["TriggerConnectionSchema", TriggerConnectionSchema],
    ["EventScheduleSchema", EventScheduleSchema],
    ["EventTriggerStateSchema", EventTriggerStateSchema],
    ["TriggerEventSummarySchema", TriggerEventSummarySchema],
    ["getSnapshotRpc.output", getSnapshotRpc.output],
  ];

  for (const [name, schema] of schemas) {
    const jsonSchema = z.toJSONSchema(schema);
    for (const { path, key } of collectJsonSchemaKeys(jsonSchema)) {
      if (/(?:secret|token)/i.test(key)) {
        assert.fail(`${name} exposes credential field "${path}"`);
      }
    }
  }
});

test("invariant: AI management tools are deterministic, flat (no oneOf/anyOf), secret-free, and interactive-only", async () => {
  type HookHandler = (
    payload: {
      request: {
        purpose: "interactive" | "history" | "automation";
        background?: boolean;
        agentId?: string;
        labels?: Record<string, string>;
        tools: unknown[];
      };
    },
    context: { paseo: PaseoApi },
  ) => Promise<
    | {
        tools?: Array<{ name: string; description: string; input: z.ZodType }>;
        appendSystemPrompt?: string[];
      }
    | undefined
  >;

  let registeredHook: HookHandler | null = null;
  const fakeServer = {
    addHook(name: string, handler: HookHandler) {
      assert.equal(name, "agent.open.before");
      registeredHook = handler;
      return () => {};
    },
  } as unknown as PluginServerContext;

  const stubService = {
    async getSettings() {
      return { ...DEFAULT_PLUGIN_SETTINGS, exposeToAgents: true };
    },
  } as unknown as AutomationService;

  const tools = new AutomationAgentTools();
  tools.install(fakeServer, { service: stubService });
  assert.ok(registeredHook, "agent.open.before hook must be registered");
  const invokeHook = registeredHook as HookHandler;

  const fakeContext = { paseo: {} as PaseoApi };
  const interactive1 = await invokeHook(
    { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
    fakeContext,
  );
  const interactive2 = await invokeHook(
    { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
    fakeContext,
  );

  assert.ok(interactive1?.tools && interactive1.tools.length > 0);
  assert.deepEqual(interactive1.appendSystemPrompt, [AUTOMATIONS_SYSTEM_PROMPT]);
  assert.deepEqual(interactive2?.appendSystemPrompt, [AUTOMATIONS_SYSTEM_PROMPT]);

  // Determinism across invocations (prevents plugin reload from reopening idle sessions).
  const serializeTools = (
    list: Array<{ name: string; description: string; input: z.ZodType }>,
  ) =>
    list.map((tool) => ({
      name: tool.name,
      description: tool.description,
      schema: z.toJSONSchema(tool.input),
    }));
  assert.deepEqual(serializeTools(interactive1.tools), serializeTools(interactive2!.tools!));

  // Every management tool must have a flat JSON schema (no oneOf/anyOf) and no secret/token params.
  for (const tool of interactive1.tools) {
    assert.ok(tool.name.startsWith("automations_"), `unexpected tool name: ${tool.name}`);
    const jsonSchema = z.toJSONSchema(tool.input);
    const combinators = findCombinators(jsonSchema);
    assert.deepEqual(
      combinators,
      [],
      `${tool.name} input schema must stay flat without oneOf/anyOf (found: ${combinators.join(", ")})`,
    );
    for (const { path, key } of collectJsonSchemaKeys(jsonSchema)) {
      assert.ok(
        !/(?:secret|token)/i.test(key),
        `${tool.name} must not accept credential parameter "${path}"`,
      );
    }
  }

  // Non-interactive, background, or automation-labeled sessions must NEVER get management tools.
  const deniedRequests: Array<{
    purpose: "interactive" | "history" | "automation";
    background?: boolean;
    labels?: Record<string, string>;
    tools: unknown[];
  }> = [
    { purpose: "history", background: false, labels: {}, tools: [] },
    { purpose: "automation", background: false, labels: {}, tools: [] },
    { purpose: "interactive", background: true, labels: {}, tools: [] },
    { purpose: "interactive", background: false, labels: { [AUTOMATION_JOB_LABEL]: "job_1" }, tools: [] },
    { purpose: "interactive", background: false, labels: { [AUTOMATION_RUN_LABEL]: "run_1" }, tools: [] },
  ];
  for (const request of deniedRequests) {
    const result = await invokeHook({ request }, fakeContext);
    const hasManagement = (result?.tools ?? []).some((t) => t.name.startsWith("automations_"));
    assert.equal(hasManagement, false, `management tools leaked into request: ${JSON.stringify(request)}`);
  }
});

test("invariant: automation_finish_self is never injected into interactive foreground sessions or non-opted-in automation runs", async () => {
  type HookHandler = (
    payload: {
      request: {
        purpose: "interactive" | "history" | "automation" | "turn";
        background?: boolean;
        agentId?: string;
        labels?: Record<string, string>;
        tools: unknown[];
      };
    },
    context: { paseo: PaseoApi },
  ) => Promise<
    | {
        tools?: Array<{ name: string }>;
        appendSystemPrompt?: string[];
      }
    | undefined
  >;

  let registeredHook: HookHandler | null = null;
  const fakeServer = {
    addHook(name: string, handler: HookHandler) {
      assert.equal(name, "agent.open.before");
      registeredHook = handler;
      return () => {};
    },
  } as unknown as PluginServerContext;

  const stubService = {
    async getSettings() {
      return { ...DEFAULT_PLUGIN_SETTINGS, exposeToAgents: true };
    },
    async getJobDetail(jobId: string) {
      if (jobId !== "job_persist_no_opt") return null;
      return {
        job: {
          id: "job_persist_no_opt",
          mode: "agent",
          notifyPolicy: "on_result",
          persistentAgentId: "agt_persist_1",
          agent: {
            prompt: "Monitor",
            sessionMode: "reuse_own",
            silentWhenIdle: true,
            allowSelfDelete: false,
            timeoutMs: 30_000,
          },
        },
      };
    },
  } as unknown as AutomationService;

  const tools = new AutomationAgentTools();
  tools.install(fakeServer, { service: stubService });
  assert.ok(registeredHook, "agent.open.before hook must be registered");
  const invokeHook = registeredHook as HookHandler;
  const fakeContext = { paseo: {} as PaseoApi };

  // 1. Interactive foreground session must never receive automation_finish_self.
  const interactive = await invokeHook(
    { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
    fakeContext,
  );
  assert.ok(interactive?.tools && interactive.tools.length > 0);
  assert.equal(
    interactive.tools.some((t) => t.name === "automation_finish_self"),
    false,
    "interactive foreground session must never receive automation_finish_self",
  );
  assert.equal(
    (interactive.appendSystemPrompt ?? []).some((p) => p.includes("automation_finish_self")),
    false,
    "interactive foreground session must not receive SELF_FINISH_PROMPT",
  );

  // 2. Active fresh automation run whose job did not opt in to allowSelfDelete.
  tools.registerRun("run_fresh_no_opt", { silentWhenIdle: true });
  const freshNoOpt = await invokeHook(
    {
      request: {
        purpose: "turn",
        labels: { [AUTOMATION_JOB_LABEL]: "job_fresh_no_opt", [AUTOMATION_RUN_LABEL]: "run_fresh_no_opt" },
        tools: [],
      },
    },
    fakeContext,
  );
  assert.ok(freshNoOpt?.tools);
  assert.ok(freshNoOpt.tools.some((t) => t.name === "automation_notify"));
  assert.equal(
    freshNoOpt.tools.some((t) => t.name === "automation_finish_self"),
    false,
    "fresh run without allowSelfDelete must never receive automation_finish_self",
  );
  assert.equal(
    (freshNoOpt.appendSystemPrompt ?? []).some((p) => p.includes("automation_finish_self")),
    false,
    "fresh run without allowSelfDelete must not receive SELF_FINISH_PROMPT",
  );
  tools.clearRun("run_fresh_no_opt");

  // 3. Active persistent reuse_own run whose job did not opt in to allowSelfDelete.
  tools.registerRun("run_persist_no_opt", {
    jobId: "job_persist_no_opt",
    agentId: "agt_persist_1",
    silentWhenIdle: true,
  });
  const persistActiveNoOpt = await invokeHook(
    {
      request: {
        purpose: "turn",
        agentId: "agt_persist_1",
        labels: {
          [AUTOMATION_JOB_LABEL]: "job_persist_no_opt",
          [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
        },
        tools: [],
      },
    },
    fakeContext,
  );
  assert.ok(persistActiveNoOpt?.tools);
  assert.ok(persistActiveNoOpt.tools.some((t) => t.name === "automation_notify"));
  assert.equal(
    persistActiveNoOpt.tools.some((t) => t.name === "automation_finish_self"),
    false,
    "active persistent run without allowSelfDelete must never receive automation_finish_self",
  );
  assert.equal(
    (persistActiveNoOpt.appendSystemPrompt ?? []).some((p) => p.includes("automation_finish_self")),
    false,
  );
  tools.clearRun("run_persist_no_opt");

  // 4. Idle reopened persistent reuse_own session whose job did not opt in to allowSelfDelete.
  const persistIdleNoOpt = await invokeHook(
    {
      request: {
        purpose: "interactive",
        agentId: "agt_persist_1",
        labels: {
          [AUTOMATION_JOB_LABEL]: "job_persist_no_opt",
          [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
        },
        tools: [],
      },
    },
    fakeContext,
  );
  assert.ok(persistIdleNoOpt?.tools);
  assert.ok(persistIdleNoOpt.tools.some((t) => t.name === "automation_notify"));
  assert.equal(
    persistIdleNoOpt.tools.some((t) => t.name === "automation_finish_self"),
    false,
    "idle persistent session without allowSelfDelete must never receive automation_finish_self",
  );
  assert.equal(
    (persistIdleNoOpt.appendSystemPrompt ?? []).some((p) => p.includes("automation_finish_self")),
    false,
  );
});

test("invariant: SkipReasonSchema enforces canonical skip reasons and rejects arbitrary strings", () => {
  const valid = [
    "busy",
    "expired",
    "empty_output",
    "agent_busy",
    "silent_idle",
    "exit_code_2",
    "exit_code_0",
    "pre_run_exit_2",
  ];
  for (const value of valid) {
    assert.equal(SkipReasonSchema.safeParse(value).success, true, `expected valid SkipReason: ${value}`);
  }
  for (const invalid of ["", "other", "exit_code_", "exit_code_abc", "busy "]) {
    assert.equal(SkipReasonSchema.safeParse(invalid).success, false, `expected invalid SkipReason: ${invalid}`);
  }
});

test("invariant: trigger credential redaction scrubs platform tokens, auth headers, and known credentials", () => {
  const ghClassic = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
  const ghPat = ["github", "_pat_", "11AAABBBCCC0123456789_XYZ9876543210"].join("");
  const glPat = ["glpat", "-", "XyZ1234567890abcdefGH"].join("");
  const opaqueGitea = "9f8e7d6c5b4a3210fedcba9876543210abcdef01";

  const raw = [
    `Authorization: Bearer ${ghClassic}`,
    `PRIVATE-TOKEN: ${glPat}`,
    `Leak1=${ghPat}`,
    `Leak2=${opaqueGitea}`,
  ].join("\n");

  const redacted = redactTriggerCredentials(raw, [opaqueGitea]);
  assert.ok(!redacted.includes(ghClassic));
  assert.ok(!redacted.includes(ghPat));
  assert.ok(!redacted.includes(glPat));
  assert.ok(!redacted.includes(opaqueGitea));
  assert.ok(redacted.includes("[REDACTED]"));
});

test("invariant: runner creates background workspaces without setting background: true on main agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-bg-inv-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    const workspaceCalls: Array<Record<string, unknown>> = [];
    const agentCalls: Array<Record<string, unknown>> = [];

    const fakePaseo = {
      workspaces: {
        async create(opts: Record<string, unknown>) {
          workspaceCalls.push(opts);
          return {
            id: "wks_bg_1",
            async archive() {
              return {
                requestId: "req_arch",
                workspaceId: "wks_bg_1",
                archivedAt: "2026-12-25T05:00:00.000Z",
                error: null,
              };
            },
            agents: {
              async create(agentOpts: Record<string, unknown>) {
                agentCalls.push(agentOpts);
                return {
                  id: "agt_main_1",
                  async reload() {
                    return null;
                  },
                  async waitForFinish() {
                    return { status: "idle", final: null, error: null, lastMessage: "done" };
                  },
                  timeline: {
                    async refetch() {
                      return { entries: [] };
                    },
                  },
                };
              },
            },
          };
        },
      },
      config: {
        async get() {
          return {
            requestId: "req_cfg",
            config: { metadataGeneration: { providers: [{ provider: "pi" }] } },
          };
        },
      },
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "pi",
                label: "Pi",
                enabled: true,
                status: "ready",
                models: [{ id: "m1", label: "M1", isDefault: true, thinkingOptions: [] }],
              },
            ],
          };
        },
        async listModels() {
          return { models: [{ id: "m1", label: "M1", isDefault: true, thinkingOptions: [] }] };
        },
      },
    } as unknown as PaseoApi;

    const fakeConn = {
      connected: true,
      async connectNow() {},
      acquirePaseo() {
        return { paseo: fakePaseo, release() {} };
      },
    } as unknown as DaemonConnectionManager;

    const runner = new AutomationRunner(
      storage,
      fakeConn,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );

    const job = await storage.saveJob({
      name: "BG Invariant Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      agent: {
        prompt: "Say hello",
        cwd: dir,
        silentWhenIdle: false,
        timeoutMs: 30_000,
        sessionMode: "fresh",
      },
      notifyPolicy: "history_only",
    });

    const launched = await runner.launchJob(job, "manual", new Date());
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const latest = await storage.getRun(job.id, launched.id);
      if (latest && latest.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(workspaceCalls.length, 1);
    assert.equal(workspaceCalls[0]!.background, true, "workspace must be created with background: true");
    assert.equal(agentCalls.length, 1);
    assert.notEqual(
      agentCalls[0]!.background,
      true,
      "main agent inside background workspace must NOT set background: true",
    );
    const finished = await storage.getRun(job.id, launched.id);
    assert.equal(finished?.workspaceId, "wks_bg_1");
    assert.equal(finished?.archiveStatus, "archived");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invariant: fallback connection enables workspace_archive_warnings, runner never force-archives, and OVERVIEW docs forbid install commands", () => {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

  const connectionSrc = readFileSync(join(root, "server/connection.ts"), "utf8");
  assert.match(
    connectionSrc,
    /capabilities:\s*\{\s*workspace_archive_warnings:\s*true\s*\}/,
    "fallback createHostClient must opt into workspace_archive_warnings capability",
  );
  assert.equal(
    connectionSrc.includes("@getpaseo/protocol"),
    false,
    "server/connection.ts must not import @getpaseo/protocol directly",
  );

  const runnerSrc = readFileSync(join(root, "server/runner.ts"), "utf8");
  assert.equal(
    /\.archive\(\s*\{[^}]*force\s*:\s*true/.test(runnerSrc),
    false,
    "server/runner.ts must never force-bypass Paseo archive safeguards",
  );

  for (const docName of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    const content = readFileSync(join(root, docName), "utf8");
    assert.equal(
      /\bpaseo\s+plugin\s+add\b|\bnpm\s+install\b|\bnpm\s+i\b/.test(content),
      false,
      `${docName} must never contain install commands (paseo plugin add / npm install / npm i)`,
    );
  }
});
