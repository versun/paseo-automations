import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AutomationAgentTools } from "../server/agent-tools";
import type { DaemonConnectionManager } from "../server/connection";
import { DefaultNotificationDispatcher } from "../server/notifier";
import { AutomationRunner } from "../server/runner";
import { AutomationScheduler } from "../server/scheduler";
import { AutomationService } from "../server/service";
import { AutomationStorage } from "../server/storage";
import { TriggerPoller } from "../server/trigger-poller";
import {
  buildPrimaryEventSummary,
  buildTriggerScriptEnv,
  evaluatePollDiff,
  fetchTriggerJson,
  formatTriggerPromptContext,
  getTriggerAdapter,
  isBotAccount,
  matchesTriggerFilters,
  parseRateLimitReset,
  type DetectedTriggerEvent,
  type ObservedTriggerItem,
  type TriggerFetchFn,
} from "../server/triggers/index";
import { isEventJob, type EventSchedule, type TriggerProvider } from "../shared/schema";
import {
  DEFAULT_TRIGGER_FILTERS,
  formatPollIntervalHuman,
  getNextTriggerPollAt,
  maskCredentialPreview,
  normalizeRepositoryPath,
  normalizeTriggerBaseUrl,
  redactTriggerCredentials,
} from "../shared/trigger";

function makeEventSchedule(
  provider: TriggerProvider,
  repository: string,
  overrides: Partial<Omit<EventSchedule, "kind" | "provider" | "repository">> = {},
): EventSchedule {
  return {
    kind: "event",
    provider,
    connectionId: overrides.connectionId ?? "conn_1",
    repository,
    resources: overrides.resources ?? ["issues"],
    pollIntervalMinutes: overrides.pollIntervalMinutes ?? 5,
    filters: overrides.filters ?? DEFAULT_TRIGGER_FILTERS,
  };
}

function makeJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const status = init.status ?? 200;
  const headers = new Headers({
    "content-type": "application/json",
    ...(init.headers ?? {}),
  });
  if (status === 304) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(JSON.stringify(body), { status, headers });
}

test("trigger URL, repository path, masking, and interval formatters validate and normalize inputs", () => {
  // Base URL normalization
  assert.deepEqual(normalizeTriggerBaseUrl("github", ""), {
    ok: true,
    baseUrl: "https://api.github.com",
  });
  assert.deepEqual(normalizeTriggerBaseUrl("github", "https://github.com/"), {
    ok: true,
    baseUrl: "https://api.github.com",
  });
  assert.deepEqual(normalizeTriggerBaseUrl("github", "https://ghe.corp.internal/"), {
    ok: true,
    baseUrl: "https://ghe.corp.internal",
  });
  assert.deepEqual(normalizeTriggerBaseUrl("gitea", "https://git.local/api/v1/"), {
    ok: true,
    baseUrl: "https://git.local",
  });
  assert.deepEqual(normalizeTriggerBaseUrl("gitlab", "https://gitlab.corp.com/api/v4"), {
    ok: true,
    baseUrl: "https://gitlab.corp.com",
  });
  assert.equal(normalizeTriggerBaseUrl("github", "ftp://github.com").ok, false);
  assert.equal(normalizeTriggerBaseUrl("gitea", "https://user:pass@gitea.local").ok, false);
  assert.equal(normalizeTriggerBaseUrl("gitlab", "https://gitlab.com?foo=1").ok, false);

  // Repository path normalization
  assert.deepEqual(normalizeRepositoryPath("github", "https://github.com/octocat/hello.git"), {
    ok: true,
    repository: "octocat/hello",
  });
  assert.equal(normalizeRepositoryPath("github", "a/b/c").ok, false);
  assert.equal(normalizeRepositoryPath("gitea", "../secret").ok, false);
  assert.deepEqual(normalizeRepositoryPath("gitlab", "org/sub-team/service.git"), {
    ok: true,
    repository: "org/sub-team/service",
  });
  assert.equal(normalizeRepositoryPath("gitlab", "onlyone").ok, false);

  // Credential preview & formatting
  const syntheticGh = ["ghp", "_", "1234567890abcdefWXYZ"].join("");
  assert.equal(maskCredentialPreview(syntheticGh), "ghp_••••WXYZ");
  assert.equal(maskCredentialPreview("0123456789abcdef"), "0123••••cdef");
  assert.equal(formatPollIntervalHuman(5, "zh-CN"), "每 5 分钟");
  assert.equal(formatPollIntervalHuman(60, "en"), "Every hour");
  assert.equal(formatPollIntervalHuman(120, "en"), "Every 2h");

  // Next trigger poll time calculation (minute-aligned with 5s jitter tolerance)
  const now = new Date("2026-12-09T06:12:30.000Z");
  assert.equal(
    getNextTriggerPollAt({ enabled: false, pollIntervalMinutes: 5, lastPolledAt: null }, now),
    null,
  );
  assert.equal(
    getNextTriggerPollAt({ enabled: true, pollIntervalMinutes: 5, lastPolledAt: null }, now)?.toISOString(),
    "2026-12-09T06:13:00.000Z",
  );
  // Minute-boundary poll + 5s jitter tolerance stays aligned to the exact 5m tick
  assert.equal(
    getNextTriggerPollAt(
      { enabled: true, pollIntervalMinutes: 5, lastPolledAt: "2026-12-09T06:10:03.000Z" },
      now,
    )?.toISOString(),
    "2026-12-09T06:15:00.000Z",
  );
  // Mid-minute manual poll waits until the next tick after interval - 5s
  assert.equal(
    getNextTriggerPollAt(
      { enabled: true, pollIntervalMinutes: 5, lastPolledAt: "2026-12-09T06:10:40.000Z" },
      now,
    )?.toISOString(),
    "2026-12-09T06:16:00.000Z",
  );
  // Overdue poll falls back to the very next minute tick
  assert.equal(
    getNextTriggerPollAt(
      { enabled: true, pollIntervalMinutes: 5, lastPolledAt: "2026-12-09T05:00:00.000Z" },
      now,
    )?.toISOString(),
    "2026-12-09T06:13:00.000Z",
  );
  // 24h interval lands on the next day
  assert.equal(
    getNextTriggerPollAt(
      { enabled: true, pollIntervalMinutes: 1440, lastPolledAt: "2026-12-09T06:12:00.000Z" },
      now,
    )?.toISOString(),
    "2026-12-10T06:12:00.000Z",
  );
});

test("GitHub, Gitea, and GitLab adapters test connections and poll issues, PR/MR, actions, and releases", async () => {
  const seenRequests: Array<{ url: string; auth?: string | null; etag?: string | null }> = [];
  const ghToken = ["ghp", "_", "MockGitHubToken0123456789"].join("");
  const gtToken = "gitea_opaque_token_1234567890";
  const glToken = ["glpat", "-", "MockGitLabToken0123456789"].join("");

  const mockFetch: TriggerFetchFn = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenRequests.push({
      url,
      auth: headers.get("authorization") ?? headers.get("private-token"),
      etag: headers.get("if-none-match"),
    });

    // GitHub endpoints
    if (url === "https://api.github.com/user") {
      return makeJsonResponse({ login: "octocat" });
    }
    if (url.startsWith("https://api.github.com/repos/acme/app/issues")) {
      if (headers.get("if-none-match") === '"etag-issues-1"') {
        return makeJsonResponse(null, { status: 304, headers: { etag: '"etag-issues-1"' } });
      }
      return makeJsonResponse(
        [
          {
            number: 10,
            title: "Bug in login",
            state: "open",
            html_url: "https://github.com/acme/app/issues/10",
            body: "Steps to reproduce",
            comments: 2,
            updated_at: "2026-12-08T01:00:00Z",
            user: { login: "alice", type: "User" },
            labels: [{ name: "bug" }],
          },
          {
            number: 11,
            title: "PR disguised as issue",
            state: "open",
            pull_request: { url: "https://api.github.com/repos/acme/app/pulls/11" },
            user: { login: "bob", type: "User" },
          },
        ],
        { headers: { etag: '"etag-issues-1"' } },
      );
    }
    if (url.startsWith("https://api.github.com/repos/acme/app/pulls")) {
      return makeJsonResponse([
        {
          number: 11,
          title: "Fix auth",
          state: "closed",
          draft: false,
          merged_at: "2026-12-08T01:30:00Z",
          html_url: "https://github.com/acme/app/pull/11",
          user: { login: "bob", type: "User" },
          labels: [{ name: "auth" }],
          base: { ref: "main" },
        },
      ]);
    }
    if (url.startsWith("https://api.github.com/repos/acme/app/actions/runs")) {
      return makeJsonResponse({
        workflow_runs: [
          {
            id: 5001,
            name: "CI",
            display_title: "build & test",
            run_number: 42,
            status: "completed",
            conclusion: "failure",
            head_branch: "main",
            html_url: "https://github.com/acme/app/actions/runs/5001",
            actor: { login: "alice", type: "User" },
          },
        ],
      });
    }
    if (url.startsWith("https://api.github.com/repos/acme/app/releases")) {
      return makeJsonResponse([
        {
          id: 901,
          tag_name: "v2.0.0",
          name: "Release v2.0.0",
          draft: false,
          prerelease: false,
          html_url: "https://github.com/acme/app/releases/tag/v2.0.0",
          author: { login: "alice", type: "User" },
        },
      ]);
    }

    // Gitea endpoints (including 404 fallback from /actions/runs -> /actions/tasks)
    if (url === "https://git.local/api/v1/user") {
      return makeJsonResponse({ username: "gitea-dev" });
    }
    if (url.startsWith("https://git.local/api/v1/repos/team/srv/actions/runs")) {
      return makeJsonResponse({ message: "Not Found" }, { status: 404 });
    }
    if (url.startsWith("https://git.local/api/v1/repos/team/srv/actions/tasks")) {
      return makeJsonResponse({
        workflow_runs: [
          {
            id: 77,
            index: 9,
            name: "deploy.yml",
            status: "failure",
            head_branch: "release/v1",
            html_url: "https://git.local/team/srv/actions/runs/9",
            actor: { login: "gitea-dev" },
          },
        ],
      });
    }
    if (url.startsWith("https://git.local/api/v1/repos/team/srv/pulls")) {
      return makeJsonResponse([
        {
          number: 4,
          title: "WIP: Refactor cache",
          state: "open",
          merged: false,
          user: { login: "gitea-dev" },
          base: { ref: "main" },
        },
      ]);
    }

    // GitLab endpoints (including /user 403 -> /personal_access_tokens/self fallback & nested subgroup)
    if (url === "https://gitlab.corp/api/v4/user") {
      return makeJsonResponse({ message: "403 Forbidden" }, { status: 403 });
    }
    if (url === "https://gitlab.corp/api/v4/personal_access_tokens/self") {
      return makeJsonResponse({ name: "ci-reader-bot", user_id: 99 });
    }
    if (url.startsWith("https://gitlab.corp/api/v4/projects/org%2Fsub%2Fapi/merge_requests")) {
      return makeJsonResponse([
        {
          iid: 19,
          title: "Add metrics",
          state: "merged",
          draft: false,
          web_url: "https://gitlab.corp/org/sub/api/-/merge_requests/19",
          target_branch: "main",
          author: { username: "carol", bot: false },
          labels: ["observability"],
        },
      ]);
    }
    if (url.startsWith("https://gitlab.corp/api/v4/projects/org%2Fsub%2Fapi/pipelines")) {
      return makeJsonResponse([
        {
          id: 8801,
          iid: 120,
          status: "failed",
          ref: "main",
          web_url: "https://gitlab.corp/org/sub/api/-/pipelines/8801",
        },
      ]);
    }

    return makeJsonResponse({ message: `Unexpected URL: ${url}` }, { status: 404 });
  };

  // GitHub
  const gh = getTriggerAdapter("github");
  const ghTest = await gh.testConnection({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    fetchImpl: mockFetch,
  });
  assert.equal(ghTest.ok, true);
  assert.equal(ghTest.accountLogin, "octocat");

  const ghIssues = await gh.pollResource({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    repository: "acme/app",
    resource: "issues",
    fetchImpl: mockFetch,
  });
  assert.equal(ghIssues.items.length, 1, "PR disguised as issue must be excluded");
  assert.equal(ghIssues.items[0]?.number, 10);
  assert.equal(ghIssues.etag, '"etag-issues-1"');

  const ghIssues304 = await gh.pollResource({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    repository: "acme/app",
    resource: "issues",
    etag: ghIssues.etag,
    fetchImpl: mockFetch,
  });
  assert.equal(ghIssues304.notModified, true);

  const ghPrs = await gh.pollResource({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    repository: "acme/app",
    resource: "pull_requests",
    fetchImpl: mockFetch,
  });
  assert.equal(ghPrs.items[0]?.state, "merged");

  const ghActions = await gh.pollResource({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    repository: "acme/app",
    resource: "actions",
    fetchImpl: mockFetch,
  });
  assert.equal(ghActions.items[0]?.state, "failure");
  assert.equal(ghActions.items[0]?.ref, "main");

  const ghReleases = await gh.pollResource({
    baseUrl: "https://api.github.com",
    credential: ghToken,
    repository: "acme/app",
    resource: "releases",
    fetchImpl: mockFetch,
  });
  assert.equal(ghReleases.items[0]?.ref, "v2.0.0");

  // Gitea
  const gt = getTriggerAdapter("gitea");
  const gtTest = await gt.testConnection({
    baseUrl: "https://git.local",
    credential: gtToken,
    fetchImpl: mockFetch,
  });
  assert.equal(gtTest.accountLogin, "gitea-dev");

  const gtActions = await gt.pollResource({
    baseUrl: "https://git.local",
    credential: gtToken,
    repository: "team/srv",
    resource: "actions",
    fetchImpl: mockFetch,
  });
  assert.equal(gtActions.items.length, 1);
  assert.equal(gtActions.items[0]?.state, "failure");
  assert.equal(gtActions.items[0]?.ref, "release/v1");

  const gtPrs = await gt.pollResource({
    baseUrl: "https://git.local",
    credential: gtToken,
    repository: "team/srv",
    resource: "pull_requests",
    fetchImpl: mockFetch,
  });
  assert.equal(gtPrs.items[0]?.isDraft, true);

  // GitLab
  const gl = getTriggerAdapter("gitlab");
  const glTest = await gl.testConnection({
    baseUrl: "https://gitlab.corp",
    credential: glToken,
    fetchImpl: mockFetch,
  });
  assert.equal(glTest.ok, true);
  assert.equal(glTest.accountLogin, "ci-reader-bot");

  const glMrs = await gl.pollResource({
    baseUrl: "https://gitlab.corp",
    credential: glToken,
    repository: "org/sub/api",
    resource: "pull_requests",
    fetchImpl: mockFetch,
  });
  assert.equal(glMrs.items[0]?.state, "merged");
  assert.equal(glMrs.items[0]?.ref, "main");

  const glPipes = await gl.pollResource({
    baseUrl: "https://gitlab.corp",
    credential: glToken,
    repository: "org/sub/api",
    resource: "actions",
    fetchImpl: mockFetch,
  });
  assert.equal(glPipes.items[0]?.state, "failure");
  assert.ok(seenRequests.some((r) => r.auth === `token ${gtToken}`));
  assert.ok(seenRequests.some((r) => r.auth === glToken));
});

test("evaluatePollDiff seeds baseline cleanly, filters bots/drafts/labels/branches, and detects draft-to-ready transitions", () => {
  const nowIso = "2026-12-08T03:00:00.000Z";
  const initialItems = [
    {
      itemKey: "pull_requests:1",
      resource: "pull_requests" as const,
      state: "open",
      activityStamp: "0:2026-12-08T01:00:00Z",
      title: "Draft feature",
      author: "alice",
      isDraft: true,
      ref: "main",
      labels: ["feature"],
    },
  ];

  // Baseline seed produces zero events
  const seed = evaluatePollDiff({
    seeded: false,
    prevSeen: {},
    observedItems: initialItems,
    filters: { ...DEFAULT_TRIGGER_FILTERS, ignoreDrafts: true, branches: ["main"] },
    nowIso,
  });
  assert.equal(seed.initializedNow, true);
  assert.equal(seed.events.length, 0);

  // Draft becomes ready for review, plus a bot issue that should be ignored
  const next = evaluatePollDiff({
    seeded: true,
    prevSeen: seed.nextSeen,
    observedItems: [
      { ...initialItems[0]!, isDraft: false },
      {
        itemKey: "pull_requests:2",
        resource: "pull_requests",
        state: "open",
        activityStamp: "0:2026-12-08T02:00:00Z",
        title: "Bump deps",
        author: "dependabot[bot]",
        authorIsBot: true,
        ref: "main",
      },
    ],
    filters: { ...DEFAULT_TRIGGER_FILTERS, ignoreBots: true, ignoreDrafts: true, branches: ["main"] },
    nowIso,
  });
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0]?.eventType, "pull_requests.ready_for_review");

  const summary = buildPrimaryEventSummary(
    { schedule: makeEventSchedule("github", "acme/app") },
    next.events,
  );
  assert.equal(summary?.eventType, "pull_requests.ready_for_review");
  const promptCtx = formatTriggerPromptContext(
    { id: "trg_1", name: "PR Watcher", schedule: makeEventSchedule("github", "acme/app") },
    next.events,
  );
  assert.ok(promptCtx.includes("[UNTRUSTED TRIGGER EVENT CONTEXT]"));
  assert.ok(promptCtx.includes("Draft feature"));
});

test("end-to-end independent triggers: 0o600 credential storage, baseline seeding, script execution with env context, AI tools, and retention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-triggers-e2e-"));
  try {
    const ghToken = ["ghp", "_", "EndToEndSecretToken9988776655"].join("");
    let issueList: Array<Record<string, unknown>> = [
      {
        number: 1,
        title: "Old existing issue",
        state: "open",
        html_url: "https://github.com/acme/repo/issues/1",
        comments: 0,
        updated_at: "2026-12-07T10:00:00Z",
        user: { login: "alice", type: "User" },
        labels: [{ name: "bug" }],
      },
    ];
    let releaseList: Array<Record<string, unknown>> = [
      {
        id: 100,
        tag_name: "v1.0.0",
        name: "Old Release",
        draft: false,
        prerelease: false,
        html_url: "https://github.com/acme/repo/releases/tag/v1.0.0",
        author: { login: "alice", type: "User" },
      },
    ];

    const mockFetch: TriggerFetchFn = async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") {
        return makeJsonResponse({ login: "acme-bot-admin" });
      }
      if (url.startsWith("https://api.github.com/repos/acme/repo/issues")) {
        return makeJsonResponse(issueList);
      }
      if (url.startsWith("https://api.github.com/repos/acme/repo/releases")) {
        return makeJsonResponse(releaseList);
      }
      return makeJsonResponse({ message: `Not found: ${url}` }, { status: 404 });
    };

    const storage = new AutomationStorage(dir);
    await storage.init();

    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("not used in script test");
      },
    } as unknown as DaemonConnectionManager;

    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, fakeConn, agentTools, notifier, () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier,
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    // 1. Save connection & verify 0o600 credential isolation
    const conn = await service.saveTriggerConnection({
      name: "Acme GitHub",
      provider: "github",
      baseUrl: "https://github.com",
      credential: ghToken,
    });
    assert.equal(conn.baseUrl, "https://api.github.com");
    assert.equal(conn.hasCredential, true);
    assert.ok(conn.credentialPreview?.endsWith("6655"));

    const connJson = readFileSync(join(dir, "trigger-connections.json"), "utf8");
    assert.ok(!connJson.includes(ghToken), "trigger-connections.json must never contain plaintext token");
    const credPath = join(dir, "trigger-credentials.json");
    assert.equal(statSync(credPath).mode & 0o777, 0o600, "trigger-credentials.json must be mode 0600");

    // 2. Test connection persists accountLogin
    const testRes = await service.testTriggerConnection({ connectionId: conn.id });
    assert.equal(testRes.ok, true);
    assert.equal(testRes.accountLogin, "acme-bot-admin");
    assert.equal(testRes.connection?.lastTestOk, true);

    // 3. Create trigger via AI management tool (flat schema, no credentials)
    let hookHandler: ((p: unknown, c: unknown) => Promise<unknown>) | null = null;
    agentTools.install(
      {
        addHook(_name: string, fn: (p: unknown, c: unknown) => Promise<unknown>) {
          hookHandler = fn;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service },
    );
    const opened = (await hookHandler!(
      { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
      { paseo: {} as PaseoApi },
    )) as {
      tools: Array<{
        name: string;
        input: { parse: (v: unknown) => unknown };
        execute: (
          input: unknown,
          ctx: { agent: { cwd: string }; paseo: PaseoApi; signal: AbortSignal },
        ) => Promise<{ text: string; structuredContent?: Record<string, unknown>; isError?: boolean }>;
      }>;
    };
    const callTool = async (name: string, args: unknown) => {
      const tool = opened.tools.find((t) => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      return tool.execute(tool.input.parse(args), {
        agent: { cwd: dir },
        paseo: {} as PaseoApi,
        signal: new AbortController().signal,
      });
    };

    const createdRes = await callTool("automations_triggers_create", {
      name: "Bug Issue Notifier",
      connectionId: conn.id,
      repository: "acme/repo",
      resources: ["issues"],
      pollIntervalMinutes: 5,
      labels: ["bug"],
      mode: "script",
      command:
        'node -e "console.log(process.env.PASEO_AUTOMATIONS_TRIGGER_PROVIDER + \':\' + process.env.PASEO_AUTOMATIONS_TRIGGER_EVENT_TYPE + \':\' + process.env.PASEO_AUTOMATIONS_TRIGGER_EVENT_TITLE)"',
    });
    assert.notEqual(createdRes.isError, true, createdRes.text);
    const jobId = (createdRes.structuredContent?.job as { id: string }).id;

    // Cannot delete connection while referenced by an event job
    await assert.rejects(() => service.deleteTriggerConnection(conn.id), /正被 1 个事件任务使用/);

    // 4. First poll initializes baseline without firing on existing issue #1
    const poll1 = await service.pollJobNow(jobId);
    assert.equal(poll1.initialized, true);
    assert.equal(poll1.matchedCount, 0);
    assert.equal(poll1.run, null);

    // 5. Add a newly added resource (`releases`) to an already-seeded event job -> old release #100 must NOT fire!
    await callTool("automations_triggers_update", {
      jobId,
      resources: ["issues", "releases"],
    });
    const pollSeedReleases = await service.pollJobNow(jobId);
    assert.equal(pollSeedReleases.initialized, true);
    assert.equal(pollSeedReleases.matchedCount, 0);
    assert.equal(pollSeedReleases.run, null);

    // 6. Now a new bug issue #2 arrives -> fires script run with injected trigger context!
    issueList = [
      {
        number: 2,
        title: `Crash on startup ${ghToken}`,
        state: "open",
        html_url: "https://github.com/acme/repo/issues/2",
        comments: 0,
        updated_at: "2026-12-08T03:05:00Z",
        user: { login: "bob", type: "User" },
        labels: [{ name: "bug" }],
      },
      ...issueList,
    ];
    const poll2 = await service.pollJobNow(jobId);
    assert.equal(poll2.matchedCount, 1);
    assert.ok(poll2.run);

    // Wait for script execution to finish
    const deadline = Date.now() + 5_000;
    let finishedRun = poll2.run;
    while (Date.now() < deadline) {
      const latest = await storage.getRun(jobId, poll2.run.id);
      if (latest && latest.status !== "running") {
        finishedRun = latest;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(finishedRun.status, "success");
    assert.equal(finishedRun.trigger, "trigger");
    assert.equal(finishedRun.triggerEvent?.eventType, "issues.opened");
    assert.ok(finishedRun.resultText?.includes("github:issues.opened:Crash on startup [REDACTED]"));
    assert.ok(!finishedRun.resultText?.includes(ghToken), "credential must be redacted from script env & output");

    // 7. Snapshot includes unified jobs, triggerConnections, recentRunsByJob; prune spares live event job runs
    const snap = await service.getSnapshot();
    assert.equal(snap.jobs.length, 1);
    assert.equal(snap.jobs[0]?.schedule.kind, "event");
    assert.equal(snap.triggerConnections.length, 1);
    assert.equal(snap.recentRunsByJob[jobId]?.length, 1);
    const prunedWhileLive = await storage.pruneDeletedJobRuns(
      new Date(Date.now() + 60 * 86_400_000),
      0,
    );
    assert.equal(prunedWhileLive, 0, "live event job runs must not be pruned");

    // 8. Delete event job via unified tool, then delete connection succeeds
    const delRes = await callTool("automations_delete", { jobId });
    assert.notEqual(delRes.isError, true);
    assert.equal(await service.deleteTriggerConnection(conn.id), true);

    // Verify redaction utility explicitly
    assert.equal(redactTriggerCredentials(`tok=${ghToken}`, [ghToken]), "tok=[REDACTED]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeTriggerBaseUrl, normalizeRepositoryPath (en/zh locale), and isBotAccount handle edge cases", () => {
  // English locale validation errors
  const enProto = normalizeTriggerBaseUrl("github", "ftp://github.com", "en");
  assert.equal(enProto.ok, false);
  if (!enProto.ok) assert.match(enProto.error, /https:\/\/ or http:\/\//);

  const enCreds = normalizeTriggerBaseUrl("gitea", "https://u:p@gitea.local", "en-US");
  assert.equal(enCreds.ok, false);
  if (!enCreds.ok) assert.match(enCreds.error, /embedded credentials/i);

  const enQuery = normalizeTriggerBaseUrl("gitlab", "https://gitlab.com?x=1", "en");
  assert.equal(enQuery.ok, false);
  if (!enQuery.ok) assert.match(enQuery.error, /query parameters or fragments/i);

  const enInvalid = normalizeTriggerBaseUrl("github", "not-a-url", "en");
  assert.equal(enInvalid.ok, false);
  if (!enInvalid.ok) assert.match(enInvalid.error, /Invalid instance base URL/);

  const enRepoEmpty = normalizeRepositoryPath("github", "   ", "en");
  assert.equal(enRepoEmpty.ok, false);
  if (!enRepoEmpty.ok) assert.match(enRepoEmpty.error, /Repository path cannot be empty/);

  const enRepoGh = normalizeRepositoryPath("github", "a/b/c", "en");
  assert.equal(enRepoGh.ok, false);
  if (!enRepoGh.ok) assert.match(enRepoGh.error, /GitHub repository path must be in owner\/repo/);

  const enRepoGl = normalizeRepositoryPath("gitlab", "onlyone", "en");
  assert.equal(enRepoGl.ok, false);
  if (!enRepoGl.ok) assert.match(enRepoGl.error, /GitLab project path must be in group\/project/);

  const enRepoSeg = normalizeRepositoryPath("gitea", "../secret", "en");
  assert.equal(enRepoSeg.ok, false);
  if (!enRepoSeg.ok) assert.match(enRepoSeg.error, /invalid segment/i);

  // Default zh locale still returns Chinese messages
  const zhRepo = normalizeRepositoryPath("github", "onlyone");
  assert.equal(zhRepo.ok, false);
  if (!zhRepo.ok) assert.match(zhRepo.error, /owner\/repo/);

  // Bot account detection (prefix + suffix + type)
  assert.equal(isBotAccount("dependabot-preview"), true);
  assert.equal(isBotAccount("dependabot[bot]"), true);
  assert.equal(isBotAccount("dependabot"), true);
  assert.equal(isBotAccount("renovate-bot"), true);
  assert.equal(isBotAccount("github-actions[bot]"), true);
  assert.equal(isBotAccount("gitlab-bot"), true);
  assert.equal(isBotAccount("release_bot"), true);
  assert.equal(isBotAccount("custom-user", "Bot"), true);
  assert.equal(isBotAccount("alice"), false);
  assert.equal(isBotAccount("renovation"), false);
});

test("fetchTriggerJson enforces timeout during body read, redacts parse errors, and adapters validate JSON shapes & GitHub fine-grained 403 fallback", async () => {
  const secret = "opaque_secret_token_99887766";

  // 1. Body read hang times out cleanly instead of hanging forever
  const hangingBodyFetch: TriggerFetchFn = async () =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => new Promise(() => {}),
      text: () => new Promise(() => {}),
    }) as unknown as Response;

  await assert.rejects(
    () =>
      fetchTriggerJson({
        url: "https://api.github.com/user",
        headers: {},
        credential: secret,
        fetchImpl: hangingBodyFetch,
        timeoutMs: 40,
      }),
    /timed out after 40ms/i,
  );

  // 2. JSON parse failure redacts credential if present in error message
  const badJsonFetch: TriggerFetchFn = async () =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => {
        throw new SyntaxError(`Unexpected token while reading ${secret}`);
      },
    }) as unknown as Response;

  await assert.rejects(
    () =>
      fetchTriggerJson({
        url: "https://api.github.com/user",
        headers: {},
        credential: secret,
        fetchImpl: badJsonFetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secret), "secret must be redacted from JSON parse errors");
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    },
  );

  // 3. Non-array JSON responses throw clear Error (never raw TypeError) across adapters
  const objResponseFetch: TriggerFetchFn = async () => makeJsonResponse({ unexpected: true });
  for (const [provider, resource] of [
    ["github", "issues"],
    ["github", "pull_requests"],
    ["github", "actions"],
    ["github", "releases"],
    ["gitea", "issues"],
    ["gitea", "actions"],
    ["gitlab", "issues"],
    ["gitlab", "actions"],
  ] as const) {
    await assert.rejects(
      () =>
        getTriggerAdapter(provider).pollResource({
          baseUrl:
            provider === "github"
              ? "https://api.github.com"
              : provider === "gitea"
                ? "https://git.local"
                : "https://gitlab.local",
          credential: secret,
          repository: "acme/app",
          resource,
          fetchImpl: objResponseFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.notEqual(err.name, "TypeError", `${provider}/${resource} must not throw raw TypeError`);
        assert.match(err.message, /Invalid .* response/);
        return true;
      },
    );
  }

  // 4. GitHub testConnection falls back to /rate_limit on fine-grained PAT 403 for /user
  const fgPatFetch: TriggerFetchFn = async (input) => {
    const url = String(input);
    if (url === "https://api.github.com/user") {
      return makeJsonResponse(
        { message: "Resource not accessible by personal access token" },
        { status: 403 },
      );
    }
    if (url === "https://api.github.com/rate_limit") {
      return makeJsonResponse({ resources: { core: { limit: 5000, remaining: 4999 } } });
    }
    return makeJsonResponse({ message: "Not Found" }, { status: 404 });
  };
  const fgOutcome = await getTriggerAdapter("github").testConnection({
    baseUrl: "https://api.github.com",
    credential: secret,
    fetchImpl: fgPatFetch,
  });
  assert.equal(fgOutcome.ok, true);
  assert.equal(fgOutcome.accountLogin, null);
  assert.match(fgOutcome.message, /\/rate_limit/);

  // 5. Rate-limited 403 on /user must NOT fall back to /rate_limit as success
  const futureEpoch = Math.floor(Date.now() / 1000) + 600;
  const rateLimited403Fetch: TriggerFetchFn = async (input) => {
    const url = String(input);
    if (url === "https://api.github.com/user") {
      return makeJsonResponse(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(futureEpoch),
          },
        },
      );
    }
    return makeJsonResponse({ resources: {} });
  };
  await assert.rejects(
    () =>
      getTriggerAdapter("github").testConnection({
        baseUrl: "https://api.github.com",
        credential: secret,
        fetchImpl: rateLimited403Fetch,
      }),
    /HTTP 403/,
  );
});

test("evaluatePollDiff detects create-then-label transitions, upgrades legacy fingerprints quietly, and bounds seen entries per resource without cross-resource eviction", () => {
  const nowIso = "2026-12-08T04:00:00.000Z";
  const filters = {
    ...DEFAULT_TRIGGER_FILTERS,
    labels: ["bug", "p0"],
    includeComments: false,
  };

  // 1. Seed initial baseline with an already-labeled issue and an unlabeled issue
  const baseItems: ObservedTriggerItem[] = [
    {
      itemKey: "issues:1",
      resource: "issues",
      state: "open",
      activityStamp: "0:2026-12-08T01:00:00Z",
      title: "Existing bug",
      labels: ["bug"],
    },
  ];
  const seed = evaluatePollDiff({
    resource: "issues",
    seeded: false,
    prevSeen: {},
    observedItems: baseItems,
    filters,
    nowIso,
  });
  assert.equal(seed.events.length, 0);

  // 2. New issue #2 arrives WITHOUT target label -> recorded in seen, filtered out
  const unlabeledIssue: ObservedTriggerItem = {
    itemKey: "issues:2",
    resource: "issues",
    state: "open",
    activityStamp: "0:2026-12-08T02:00:00Z",
    title: "New triage item",
    labels: ["triage"],
  };
  const pollUnlabeled = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: seed.nextSeen,
    observedItems: [unlabeledIssue, ...baseItems],
    filters,
    nowIso,
  });
  assert.equal(pollUnlabeled.events.length, 0);

  // 3. Target label "bug" is later applied while state stays "open" -> MUST fire!
  const labeledIssue: ObservedTriggerItem = {
    ...unlabeledIssue,
    activityStamp: "0:2026-12-08T02:05:00Z",
    labels: ["triage", "bug"],
  };
  const pollLabeled = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: pollUnlabeled.nextSeen,
    observedItems: [labeledIssue, ...baseItems],
    filters,
    nowIso,
  });
  assert.equal(pollLabeled.events.length, 1);
  assert.equal(pollLabeled.events[0]?.itemKey, "issues:2");
  assert.equal(pollLabeled.events[0]?.eventType, "issues.updated");

  // 4. Subsequent poll with unchanged label "bug" (or unrelated label added) must NOT re-fire
  const pollSameLabel = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: pollLabeled.nextSeen,
    observedItems: [
      { ...labeledIssue, labels: ["triage", "bug", "docs"] },
      ...baseItems,
    ],
    filters,
    nowIso,
  });
  assert.equal(pollSameLabel.events.length, 0);

  // 5. Legacy fingerprint without "|labels=" upgrades silently without false-positive firing
  const legacySeen: Record<string, string> = {
    "issues:9": "open|0:2026-12-08T01:00:00Z",
  };
  const pollLegacy = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: legacySeen,
    observedItems: [
      {
        itemKey: "issues:9",
        resource: "issues",
        state: "open",
        activityStamp: "0:2026-12-08T01:00:00Z",
        title: "Legacy already-labeled bug",
        labels: ["bug"],
      },
    ],
    filters,
    nowIso,
  });
  assert.equal(pollLegacy.events.length, 0, "legacy fingerprint must not spuriously fire on upgrade");
  assert.ok(pollLegacy.nextSeen["issues:9"]?.includes("|labels=bug"));

  // 6. Per-resource bounding: >200 issues entries must NEVER evict pull_requests or actions entries
  const largePrevSeen: Record<string, string> = {};
  for (let i = 1; i <= 250; i += 1) {
    largePrevSeen[`issues:${i}`] = `open|0:t${i}`;
  }
  for (let i = 1; i <= 180; i += 1) {
    largePrevSeen[`pull_requests:${i}`] = `open|0:t${i}`;
  }
  for (let i = 1; i <= 180; i += 1) {
    largePrevSeen[`actions:${i}`] = `success|completed:success:t${i}`;
  }

  const issuePoll = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: largePrevSeen,
    observedItems: [
      {
        itemKey: "issues:251",
        resource: "issues",
        state: "open",
        activityStamp: "0:t251",
        title: "Newest issue",
      },
    ],
    filters: DEFAULT_TRIGGER_FILTERS,
    nowIso,
  });

  const issueCount = Object.keys(issuePoll.nextSeen).filter((k) => k.startsWith("issues:")).length;
  const prCount = Object.keys(issuePoll.nextSeen).filter((k) => k.startsWith("pull_requests:")).length;
  const actionCount = Object.keys(issuePoll.nextSeen).filter((k) => k.startsWith("actions:")).length;
  assert.equal(issueCount, 200, "issues bucket must be bounded to 200");
  assert.equal(prCount, 180, "pull_requests baseline must not be evicted when polling issues");
  assert.equal(actionCount, 180, "actions baseline must not be evicted when polling issues");
  assert.ok(issuePoll.nextSeen["issues:251"], "latest issue key must always be kept");
});

test("buildPrimaryEventSummary redacts opaque tokens and buildTriggerScriptEnv always outputs valid bounded JSON <= 16 KiB", () => {
  const opaqueToken = "gitea_opaque_secret_abcdef0123456789";
  const events: DetectedTriggerEvent[] = Array.from({ length: 20 }, (_, i) => ({
    itemKey: `issues:${i + 1}`,
    resource: "issues",
    eventType: "issues.opened",
    state: "open",
    title: `Event #${i + 1} leaked=${opaqueToken} ${"x".repeat(400)}`,
    url: `https://git.local/acme/repo/issues/${i + 1}?token=${opaqueToken}`,
    author: `user_${opaqueToken}`,
    ref: `branch_${opaqueToken}`,
    labels: ["bug", opaqueToken],
    bodyExcerpt: `Body ${opaqueToken} ${"字".repeat(400)}`,
    occurredAt: "2026-12-08T05:00:00Z",
  }));

  const summary = buildPrimaryEventSummary(
    { schedule: makeEventSchedule("gitea", "acme/repo") },
    events,
    [opaqueToken],
  );
  assert.ok(summary);
  assert.ok(!summary.title.includes(opaqueToken));
  assert.ok(!summary.url?.includes(opaqueToken));
  assert.ok(!summary.author?.includes(opaqueToken));
  assert.ok(!summary.ref?.includes(opaqueToken));
  assert.ok(summary.title.includes("[REDACTED]"));

  const env = buildTriggerScriptEnv(
    { id: "trg_1", name: "Watcher", schedule: makeEventSchedule("gitea", "acme/repo") },
    events,
    [opaqueToken],
  );
  const jsonStr = env.PASEO_AUTOMATIONS_TRIGGER_EVENTS_JSON!;
  assert.ok(
    Buffer.byteLength(jsonStr, "utf8") <= 16 * 1024,
    `PASEO_AUTOMATIONS_TRIGGER_EVENTS_JSON exceeded 16 KiB (${Buffer.byteLength(jsonStr, "utf8")})`,
  );
  assert.ok(!jsonStr.includes(opaqueToken));
  const parsed = JSON.parse(jsonStr) as DetectedTriggerEvent[];
  assert.ok(Array.isArray(parsed) && parsed.length >= 1 && parsed.length < 20);
  assert.ok(!env.PASEO_AUTOMATIONS_TRIGGER_EVENT_URL?.includes(opaqueToken));
  assert.ok(!env.PASEO_AUTOMATIONS_TRIGGER_EVENT_REF?.includes(opaqueToken));

  // Even a single massive event must still produce valid JSON <= 16 KiB
  const hugeEvent: DetectedTriggerEvent = {
    itemKey: "issues:999",
    resource: "issues",
    eventType: "issues.opened",
    state: "open",
    title: "T".repeat(30_000),
    bodyExcerpt: "B".repeat(30_000),
    occurredAt: "2026-12-08T05:00:00Z",
  };
  const hugeEnv = buildTriggerScriptEnv(
    { id: "trg_1", name: "Watcher", schedule: makeEventSchedule("gitea", "acme/repo") },
    [hugeEvent],
    [opaqueToken],
  );
  const hugeJson = hugeEnv.PASEO_AUTOMATIONS_TRIGGER_EVENTS_JSON!;
  assert.ok(Buffer.byteLength(hugeJson, "utf8") <= 16 * 1024);
  const hugeParsed = JSON.parse(hugeJson) as DetectedTriggerEvent[];
  assert.equal(hugeParsed.length, 1);
});

test("GitLab RateLimit headers trigger backoff and abort remaining resources on 429; poller TOCTOU prevents writes after concurrent delete or retarget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-triggers-toctou-"));
  try {
    // 1. Unit check for GitLab RateLimit-Remaining / RateLimit-Reset (no x- prefix)
    const futureSec = Math.floor(Date.now() / 1000) + 120;
    const glHeaders = new Headers({
      "RateLimit-Remaining": "0",
      "RateLimit-Reset": String(futureSec),
    });
    assert.equal(parseRateLimitReset(glHeaders), new Date(futureSec * 1000).toISOString());

    const storage = new AutomationStorage(dir);
    await storage.init();
    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(
      storage,
      fakeConn,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );

    const requestedUrls: string[] = [];
    let pollGateResolve: (() => void) | null = null;
    let pollEnteredResolve: (() => void) | null = null;
    let mode: "rate_limit" | "gated_issue" = "rate_limit";

    const mockFetch: TriggerFetchFn = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (mode === "rate_limit") {
        if (url.includes("/issues")) {
          return makeJsonResponse(
            { message: "Too Many Requests" },
            {
              status: 429,
              headers: {
                "RateLimit-Remaining": "0",
                "RateLimit-Reset": String(futureSec),
              },
            },
          );
        }
        return makeJsonResponse([]);
      }

      // gated_issue mode: pause mid-poll on /issues so caller can delete/retarget trigger concurrently
      if (!url.includes("/issues")) {
        return makeJsonResponse([]);
      }
      pollEnteredResolve?.();
      await new Promise<void>((resolve) => {
        pollGateResolve = resolve;
      });
      return makeJsonResponse([
        {
          iid: 42,
          title: "Stale repo issue",
          state: "open",
          updated_at: "2026-12-08T05:00:00Z",
          author: { username: "alice" },
        },
      ]);
    };

    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    const conn = await service.saveTriggerConnection({
      name: "Corp GitLab",
      provider: "gitlab",
      baseUrl: "https://gitlab.corp",
      credential: ["glpat", "-", "RateLimitSecret12345"].join(""),
    });

    const trig = await service.saveJob({
      name: "GL Multi-Resource",
      enabled: true,
      schedule: makeEventSchedule("gitlab", "org/app", {
        connectionId: conn.id,
        resources: ["issues", "pull_requests", "actions"],
      }),
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // 2. First resource hits 429 with RateLimit-Reset -> remaining resources must be skipped (early break)
    const rlRes = await poller.pollJobNow(trig.id);
    assert.ok(rlRes.error?.includes("429"));
    assert.equal(requestedUrls.length, 1, "must break early on rate-limit error without hitting remaining resources");
    const rlState = await storage.getTriggerPollState(trig.id);
    assert.equal(rlState.rateLimitResetAt, new Date(futureSec * 1000).toISOString());

    // Subsequent tick before reset time must back off and not issue requests
    requestedUrls.length = 0;
    await poller.tick(new Date());
    assert.equal(requestedUrls.length, 0, "tick must respect GitLab RateLimit-Reset backoff");

    // 3. Concurrent repository retarget during in-flight poll must NOT overwrite new target's state
    mode = "gated_issue";
    const entered1 = new Promise<void>((resolve) => {
      pollEnteredResolve = resolve;
    });
    const inFlightRetarget = poller.pollJobNow(trig.id);
    await entered1;

    // Retarget event job to a different repo while poll is in flight
    await service.saveJob({
      ...trig,
      schedule: makeEventSchedule("gitlab", "org/new-repo", {
        connectionId: conn.id,
        resources: ["issues"],
      }),
    });
    pollGateResolve!();
    const retargetOutcome = await inFlightRetarget;
    assert.deepEqual(retargetOutcome, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    const stateAfterRetarget = await storage.getTriggerPollState(trig.id);
    assert.deepEqual(stateAfterRetarget.seededResources, []);
    assert.deepEqual(stateAfterRetarget.seenFingerprints, {});

    // 4. Concurrent connection baseUrl change resets linked event jobs and aborts in-flight poll commit
    const entered2 = new Promise<void>((resolve) => {
      pollEnteredResolve = resolve;
    });
    const inFlightBaseUrl = poller.pollJobNow(trig.id);
    await entered2;

    await service.saveTriggerConnection({
      id: conn.id,
      name: conn.name,
      provider: conn.provider,
      baseUrl: "https://gitlab-v2.corp",
    });
    pollGateResolve!();
    const baseUrlOutcome = await inFlightBaseUrl;
    assert.deepEqual(baseUrlOutcome, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    const stateAfterBaseUrl = await storage.getTriggerPollState(trig.id);
    assert.deepEqual(stateAfterBaseUrl.seededResources, []);
    const trigAfterBaseUrl = await storage.getJob(trig.id);
    assert.equal(trigAfterBaseUrl?.eventState, undefined);

    // Changing provider while linked must reject atomically in storage
    await assert.rejects(
      () =>
        storage.saveTriggerConnection({
          id: conn.id,
          name: conn.name,
          provider: "github",
          baseUrl: "https://api.github.com",
        }),
      /不能更改平台类型/,
    );

    // 5. Concurrent event job deletion during in-flight poll must NOT write orphan poll state
    const entered3 = new Promise<void>((resolve) => {
      pollEnteredResolve = resolve;
    });
    const inFlightDelete = poller.pollJobNow(trig.id);
    await entered3;
    await service.deleteJob(trig.id);
    pollGateResolve!();
    const deleteOutcome = await inFlightDelete;
    assert.deepEqual(deleteOutcome, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    const orphanState = await storage.getTriggerPollState(trig.id);
    assert.deepEqual(orphanState.seededResources, []);
    assert.deepEqual(orphanState.seenFingerprints, {});

    // 6. Scheduler tick is non-blocking with respect to TriggerPoller, and stop() drains active tick
    const trig2 = await service.saveJob({
      name: "Non-blocking Poll Check",
      enabled: true,
      schedule: makeEventSchedule("gitlab", "org/slow", {
        connectionId: conn.id,
        resources: ["issues"],
        pollIntervalMinutes: 1,
      }),
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const entered4 = new Promise<void>((resolve) => {
      pollEnteredResolve = resolve;
    });
    // scheduler.tick() must resolve BEFORE the slow trigger fetch finishes
    await scheduler.tick(new Date());
    await entered4;

    // Concurrent manual poll while in-flight returns in-progress error instead of double-polling
    const concurrentCheck = await poller.pollJobNow(trig2.id);
    assert.match(concurrentCheck.error ?? "", /正在检查事件中/);

    let stopCompleted = false;
    const stopPromise = scheduler.stop().then(() => {
      stopCompleted = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopCompleted, false, "scheduler.stop() must await in-flight triggerPoller tick");
    pollGateResolve!();
    await stopPromise;
    assert.equal(stopCompleted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-mode trigger injects promptPrefix, binds & resets reuse_own session, skips when busy, and AI tools report status & missing delete errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-triggers-agent-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    const receivedPrompts: string[] = [];
    let createdAgents = 0;
    let holdFirstRunResolve: (() => void) | null = null;
    let firstRunStartedResolve: (() => void) | null = null;
    let holdNextRun = false;

    const makeAgentHandle = (id: string) => ({
      id,
      async reload() {
        return null;
      },
      async refresh() {
        return { agent: { id, status: "idle", archivedAt: null } };
      },
      async waitForFinish() {
        if (holdNextRun) {
          holdNextRun = false;
          firstRunStartedResolve?.();
          await new Promise<void>((resolve) => {
            holdFirstRunResolve = resolve;
          });
        }
        return { status: "idle", final: null, error: null, lastMessage: `handled by ${id}` };
      },
      async run(prompt: string) {
        receivedPrompts.push(prompt);
        return { status: "idle", final: null, error: null, lastMessage: `continued by ${id}` };
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
    });

    const handles = new Map<string, ReturnType<typeof makeAgentHandle>>();
    const fakePaseo = {
      workspaces: {
        async create() {
          return {
            id: `wks_${createdAgents + 1}`,
            agents: {
              async create(opts: { prompt: string }) {
                createdAgents += 1;
                receivedPrompts.push(opts.prompt);
                const id = `agt_trg_${createdAgents}`;
                const h = makeAgentHandle(id);
                handles.set(id, h);
                return h;
              },
            },
          };
        },
      },
      agents: {
        ref(id: string) {
          const h = handles.get(id);
          if (!h) {
            return {
              id,
              async refresh() {
                throw new Error(`Agent not found: ${id}`);
              },
            };
          }
          return h;
        },
      },
      config: {
        async get() {
          return {
            requestId: "req_1",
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
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        return { paseo: fakePaseo, release() {} };
      },
    } as unknown as DaemonConnectionManager;

    let issues: Array<Record<string, unknown>> = [
      {
        number: 1,
        title: "Baseline issue",
        state: "open",
        updated_at: "2026-12-08T01:00:00Z",
        user: { login: "alice", type: "User" },
      },
    ];
    const mockFetch: TriggerFetchFn = async (input) => {
      if (String(input).includes("/issues")) return makeJsonResponse(issues);
      return makeJsonResponse({ login: "alice" });
    };

    const agentTools = new AutomationAgentTools();
    const notifier = new DefaultNotificationDispatcher();
    const runner = new AutomationRunner(storage, fakeConn, agentTools, notifier, () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier,
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "AgentModeTriggerSecret12345"].join(""),
    });

    const trigger = await service.saveJob({
      name: "Agent Triage Trigger",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", {
        connectionId: conn.id,
        resources: ["issues"],
      }),
      mode: "agent",
      agent: {
        prompt: "Summarize this issue and propose a fix.",
        cwd: dir,
        silentWhenIdle: false,
        timeoutMs: 30_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });

    // Seed baseline
    const seedRes = await service.pollJobNow(trigger.id);
    assert.equal(seedRes.initialized, true);

    // Trigger first event -> spawns persistent agent & injects promptPrefix
    issues = [
      {
        number: 2,
        title: "Fix null pointer in parser",
        state: "open",
        html_url: "https://github.com/acme/app/issues/2",
        updated_at: "2026-12-08T02:00:00Z",
        user: { login: "bob", type: "User" },
      },
      ...issues,
    ];
    holdNextRun = true;
    const firstStarted = new Promise<void>((resolve) => {
      firstRunStartedResolve = resolve;
    });
    const poll1 = await service.pollJobNow(trigger.id);
    assert.equal(poll1.matchedCount, 1);
    assert.ok(poll1.run);
    await firstStarted;

    // While first run is still active, a second trigger event must record a `busy` skipped run
    issues = [
      {
        number: 3,
        title: "Concurrent issue while busy",
        state: "open",
        html_url: "https://github.com/acme/app/issues/3",
        updated_at: "2026-12-08T02:01:00Z",
        user: { login: "carol", type: "User" },
      },
      ...issues,
    ];
    const busyPoll = await service.pollJobNow(trigger.id);
    assert.equal(busyPoll.matchedCount, 1);
    assert.equal(busyPoll.run?.status, "skipped");
    assert.equal(busyPoll.run?.skipReason, "busy");

    // Release first run and wait for completion
    holdFirstRunResolve!();
    const waitRun = async (runId: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const latest = await storage.getRun(trigger.id, runId);
        if (latest && latest.status !== "running") return latest;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Run ${runId} did not finish`);
    };

    const run1Done = await waitRun(poll1.run.id);
    assert.equal(run1Done.status, "success");
    assert.equal(run1Done.agentId, "agt_trg_1");
    assert.ok(receivedPrompts[0]?.includes("[UNTRUSTED TRIGGER EVENT CONTEXT]"));
    assert.ok(receivedPrompts[0]?.includes("Fix null pointer in parser"));
    assert.ok(receivedPrompts[0]?.includes("Summarize this issue and propose a fix."));

    // Event job should now be bound to agt_trg_1
    const boundTrigger = await storage.getJob(trigger.id);
    assert.equal(boundTrigger?.persistentAgentId, "agt_trg_1");

    // Another event before reset reuses agt_trg_1 (continuation) and injects promptPrefix
    issues = [
      {
        number: 5,
        title: "Follow-up issue for reuse_own",
        state: "open",
        updated_at: "2026-12-08T02:02:00Z",
        user: { login: "eve", type: "User" },
      },
      ...issues,
    ];
    const pollReuse = await service.pollJobNow(trigger.id);
    assert.ok(pollReuse.run);
    const reuseDone = await waitRun(pollReuse.run.id);
    assert.equal(reuseDone.status, "success");
    assert.equal(reuseDone.agentId, "agt_trg_1");
    assert.ok(receivedPrompts[1]?.includes("Follow-up issue for reuse_own"));

    // Reset persistent session via unified service -> unbinds persistentAgentId
    const reset = await service.resetJobSession(trigger.id);
    assert.equal(reset.previousAgentId, "agt_trg_1");
    assert.equal(reset.job.persistentAgentId, null);

    // Next event creates a fresh persistent agent (agt_trg_2)
    issues = [
      {
        number: 4,
        title: "Post-reset issue",
        state: "open",
        updated_at: "2026-12-08T02:05:00Z",
        user: { login: "dave", type: "User" },
      },
      ...issues,
    ];
    const pollAfterReset = await service.pollJobNow(trigger.id);
    assert.ok(pollAfterReset.run);
    const run2Done = await waitRun(pollAfterReset.run.id);
    assert.equal(run2Done.status, "success");
    assert.equal(run2Done.agentId, "agt_trg_2");
    assert.equal((await storage.getJob(trigger.id))?.persistentAgentId, "agt_trg_2");

    // Verify automations_status includes trigger counts & automations_delete errors on missing ID
    let hookHandler: ((p: unknown, c: unknown) => Promise<unknown>) | null = null;
    agentTools.install(
      {
        addHook(_name: string, fn: (p: unknown, c: unknown) => Promise<unknown>) {
          hookHandler = fn;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service },
    );
    const opened = (await hookHandler!(
      { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
      { paseo: fakePaseo },
    )) as {
      tools: Array<{
        name: string;
        input: { parse: (v: unknown) => unknown };
        execute: (
          input: unknown,
          ctx: { agent: { cwd: string }; paseo: PaseoApi; signal: AbortSignal },
        ) => Promise<{ text: string; structuredContent?: Record<string, unknown>; isError?: boolean }>;
      }>;
    };
    const callTool = async (name: string, args: unknown) => {
      const tool = opened.tools.find((t) => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      return tool.execute(tool.input.parse(args), {
        agent: { cwd: dir },
        paseo: fakePaseo,
        signal: new AbortController().signal,
      });
    };

    const statusRes = await callTool("automations_status", {});
    assert.equal(statusRes.structuredContent?.totalTriggers, 1);
    assert.equal(statusRes.structuredContent?.enabledTriggers, 1);
    assert.match(statusRes.text, /Triggers=1\/1 enabled/);

    const missingDel = await callTool("automations_delete", { jobId: "trg_missing" });
    assert.equal(missingDel.isError, true);
    assert.match(missingDel.text, /任务不存在/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluatePollDiff upgrades legacy GitHub PR activityStamp quietly, maintains true LRU ordering, trims filter labels, and redacts itemKey", () => {
  const nowIso = "2026-12-08T06:00:00.000Z";

  // 1. Legacy GitHub PR fingerprint "0:<updated_at>" upgrades silently under includeComments: true
  const legacyPrSeen: Record<string, string> = {
    "pull_requests:7": "open|0:2026-12-08T01:00:00Z",
    "issues:7": "open|0:2026-12-08T01:00:00Z",
  };
  const includeCommentsFilters = {
    ...DEFAULT_TRIGGER_FILTERS,
    includeComments: true,
  };
  const prSameTime = evaluatePollDiff({
    resource: "pull_requests",
    seeded: true,
    prevSeen: legacyPrSeen,
    observedItems: [
      {
        itemKey: "pull_requests:7",
        resource: "pull_requests",
        state: "open",
        activityStamp: "2026-12-08T01:00:00Z",
        title: "Existing PR",
      },
    ],
    filters: includeCommentsFilters,
    nowIso,
  });
  assert.equal(prSameTime.events.length, 0, "legacy 0:<updated_at> PR must not spuriously fire");
  assert.equal(prSameTime.nextSeen["pull_requests:7"], "open|2026-12-08T01:00:00Z");

  // Genuine updated_at advance from legacy fingerprint STILL triggers pull_requests.updated
  const prNewerFromLegacy = evaluatePollDiff({
    resource: "pull_requests",
    seeded: true,
    prevSeen: legacyPrSeen,
    observedItems: [
      {
        itemKey: "pull_requests:7",
        resource: "pull_requests",
        state: "open",
        activityStamp: "2026-12-08T02:00:00Z",
        title: "Existing PR",
      },
    ],
    filters: includeCommentsFilters,
    nowIso,
  });
  assert.equal(prNewerFromLegacy.events.length, 1);
  assert.equal(prNewerFromLegacy.events[0]?.eventType, "pull_requests.updated");

  // Empty activityStamp must NOT match legacy "0:"
  const prEmptyStamp = evaluatePollDiff({
    resource: "pull_requests",
    seeded: true,
    prevSeen: { "pull_requests:8": "open|0:" },
    observedItems: [
      {
        itemKey: "pull_requests:8",
        resource: "pull_requests",
        state: "open",
        activityStamp: "",
        title: "Empty stamp PR",
      },
    ],
    filters: includeCommentsFilters,
    nowIso,
  });
  assert.equal(prEmptyStamp.events.length, 1);

  // 2. True LRU eviction: observing an older entry while under the 200 cap moves it to the tail
  const initial190: ObservedTriggerItem[] = Array.from({ length: 190 }, (_, idx) => ({
    itemKey: `issues:${idx + 1}`,
    resource: "issues",
    state: "open",
    activityStamp: `0:t${idx + 1}`,
    title: `Issue ${idx + 1}`,
  }));
  const seeded190 = evaluatePollDiff({
    resource: "issues",
    seeded: false,
    prevSeen: {},
    observedItems: initial190,
    filters: DEFAULT_TRIGGER_FILTERS,
    nowIso,
  });
  // Observe issues:1 again while total <= 200
  const touchedOldest = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: seeded190.nextSeen,
    observedItems: [initial190[0]!],
    filters: DEFAULT_TRIGGER_FILTERS,
    nowIso,
  });
  // Now add 20 new issues (191..210) without observing issues:1 -> total 210 trimmed to 200
  const new20: ObservedTriggerItem[] = Array.from({ length: 20 }, (_, idx) => ({
    itemKey: `issues:${191 + idx}`,
    resource: "issues",
    state: "open",
    activityStamp: `0:t${191 + idx}`,
    title: `Issue ${191 + idx}`,
  }));
  const afterOverflow = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: touchedOldest.nextSeen,
    observedItems: new20,
    filters: DEFAULT_TRIGGER_FILTERS,
    nowIso,
  });
  assert.equal(Object.keys(afterOverflow.nextSeen).length, 200);
  assert.ok(afterOverflow.nextSeen["issues:1"], "recently observed issues:1 must survive LRU eviction");
  assert.equal(afterOverflow.nextSeen["issues:2"], undefined, "oldest untouched issues:2 must be evicted");
  assert.equal(afterOverflow.nextSeen["issues:11"], undefined, "issues:11 must be evicted");
  assert.ok(afterOverflow.nextSeen["issues:12"], "issues:12 must remain within the 200 budget");

  // 3. matchesTriggerFilters trims item.labels & filters.labels and ignores blank entries
  const sampleIssue: ObservedTriggerItem = {
    itemKey: "issues:50",
    resource: "issues",
    state: "open",
    activityStamp: "0:t50",
    title: "Whitespace labels",
    labels: ["  BUG  ", "  "],
  };
  assert.equal(
    matchesTriggerFilters(sampleIssue, {
      ...DEFAULT_TRIGGER_FILTERS,
      labels: ["   ", " bug "],
    }),
    true,
  );
  assert.equal(
    matchesTriggerFilters(
      { ...sampleIssue, labels: [] },
      { ...DEFAULT_TRIGGER_FILTERS, labels: ["   ", ""] },
    ),
    true,
    "blank-only label filters must be ignored consistently with computeMatchedLabelsKey",
  );

  // 4. redactEventForExport redacts itemKey in serialized script env JSON
  const secret = "opaque_itemkey_secret_987654";
  const env = buildTriggerScriptEnv(
    { id: "trg_1", name: "Watcher", schedule: makeEventSchedule("github", "acme/repo") },
    [
      {
        itemKey: `releases:${secret}`,
        resource: "releases",
        eventType: "releases.published",
        state: "published",
        title: "v1.0.0",
        occurredAt: nowIso,
      },
    ],
    [secret],
  );
  const parsed = JSON.parse(env.PASEO_AUTOMATIONS_TRIGGER_EVENTS_JSON!) as DetectedTriggerEvent[];
  assert.equal(parsed[0]?.itemKey, "releases:[REDACTED]");
});

test("parseRateLimitReset guards against invalid dates, GitHub testConnection tightens 403 fallback, and Gitea accepts total_count: 0", async () => {
  const secret = "opaque_test_secret_55443322";

  // 1. Extreme / ms-scale rate limit headers return null without throwing RangeError
  assert.equal(
    parseRateLimitReset(new Headers({ "Retry-After": "99999999999999999999" })),
    null,
  );
  assert.equal(
    parseRateLimitReset(
      new Headers({
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "9999999999999",
      }),
    ),
    null,
  );
  assert.equal(
    parseRateLimitReset(
      new Headers({
        "RateLimit-Remaining": "0",
        "RateLimit-Reset": String(Date.now() + 60_000),
      }),
    ),
    null,
    "millisecond-scale reset timestamps must be rejected safely",
  );

  // Normal 200 and 304 responses with overflow rate-limit headers must not fail
  const okWithOverflowHeaders: TriggerFetchFn = async (_input, init) => {
    const h = new Headers(init?.headers);
    if (h.get("if-none-match") === '"v1"') {
      return makeJsonResponse(null, {
        status: 304,
        headers: {
          "Retry-After": "99999999999999999999",
        },
      });
    }
    return makeJsonResponse(
      { ok: true },
      {
        status: 200,
        headers: {
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": "9999999999999",
        },
      },
    );
  };
  const res200 = await fetchTriggerJson<{ ok: boolean }>({
    url: "https://api.github.com/user",
    headers: {},
    credential: secret,
    fetchImpl: okWithOverflowHeaders,
  });
  assert.equal(res200.data?.ok, true);
  assert.equal(res200.rateLimitResetAt, null);

  const res304 = await fetchTriggerJson({
    url: "https://api.github.com/user",
    headers: {},
    credential: secret,
    etag: '"v1"',
    fetchImpl: okWithOverflowHeaders,
  });
  assert.equal(res304.notModified, true);
  assert.equal(res304.rateLimitResetAt, null);

  // 2. GitHub testConnection: headerless secondary rate limit 403 must NOT fall back to /rate_limit
  let rateLimitCalled = false;
  const secondaryRateLimitFetch: TriggerFetchFn = async (input) => {
    const url = String(input);
    if (url === "https://api.github.com/user") {
      return makeJsonResponse(
        { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
        { status: 403 },
      );
    }
    if (url === "https://api.github.com/rate_limit") {
      rateLimitCalled = true;
      return makeJsonResponse({ resources: {} });
    }
    return makeJsonResponse({}, { status: 404 });
  };
  await assert.rejects(
    () =>
      getTriggerAdapter("github").testConnection({
        baseUrl: "https://api.github.com",
        credential: secret,
        fetchImpl: secondaryRateLimitFetch,
      }),
    /secondary rate limit/i,
  );
  assert.equal(rateLimitCalled, false, "must not call /rate_limit on rate-limit 403 message");

  // 3. GitHub testConnection: /rate_limit fallback validates resources or rate object shape
  const badRateLimitShapeFetch: TriggerFetchFn = async (input) => {
    const url = String(input);
    if (url === "https://api.github.com/user") {
      return makeJsonResponse({ message: "Resource not accessible by personal access token" }, { status: 403 });
    }
    if (url === "https://api.github.com/rate_limit") {
      return makeJsonResponse({ unexpected: true });
    }
    return makeJsonResponse({}, { status: 404 });
  };
  await assert.rejects(
    () =>
      getTriggerAdapter("github").testConnection({
        baseUrl: "https://api.github.com",
        credential: secret,
        fetchImpl: badRateLimitShapeFetch,
      }),
    /Invalid GitHub rate_limit response/,
  );

  const validRateOnlyFetch: TriggerFetchFn = async (input) => {
    const url = String(input);
    if (url === "https://api.github.com/user") {
      return makeJsonResponse({ message: "Resource not accessible by personal access token" }, { status: 403 });
    }
    if (url === "https://api.github.com/rate_limit") {
      return makeJsonResponse({ rate: { limit: 5000, remaining: 4999 } });
    }
    return makeJsonResponse({}, { status: 404 });
  };
  const validRateRes = await getTriggerAdapter("github").testConnection({
    baseUrl: "https://api.github.com",
    credential: secret,
    fetchImpl: validRateOnlyFetch,
  });
  assert.equal(validRateRes.ok, true);

  // 4. Gitea extractGiteaActionList accepts { total_count: 0 } when list fields are absent
  const giteaEmptyCountFetch: TriggerFetchFn = async () => makeJsonResponse({ total_count: 0 });
  const emptyActions = await getTriggerAdapter("gitea").pollResource({
    baseUrl: "https://git.local",
    credential: secret,
    repository: "team/srv",
    resource: "actions",
    fetchImpl: giteaEmptyCountFetch,
  });
  assert.deepEqual(emptyActions.items, []);

  // Non-zero total_count without list field still rejects
  const giteaBadCountFetch: TriggerFetchFn = async () => makeJsonResponse({ total_count: 2 });
  await assert.rejects(
    () =>
      getTriggerAdapter("gitea").pollResource({
        baseUrl: "https://git.local",
        credential: secret,
        repository: "team/srv",
        resource: "actions",
        fetchImpl: giteaBadCountFetch,
      }),
    /Invalid Gitea actions response/,
  );
});

test("TriggerPoller breaks on headerless 429, preserves unexpired backoff on full failure, and stop() awaits in-flight manual polls without committing or launching", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-triggers-stop-rl-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    assert.equal("saveTriggerPollState" in storage, false, "unused saveTriggerPollState must be removed");

    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(
      storage,
      fakeConn,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );

    const futureSec = Math.floor(Date.now() / 1000) + 600;
    const expectedResetIso = new Date(futureSec * 1000).toISOString();
    const requestedUrls: string[] = [];
    let fetchMode:
      | "seed"
      | "rl_with_header"
      | "rl_headerless_429"
      | "network_error"
      | "success_no_header"
      | "gated_new_issue" = "seed";
    let gateResolve: (() => void) | null = null;
    let enteredResolve: (() => void) | null = null;

    const mockFetch: TriggerFetchFn = async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (fetchMode === "seed") {
        if (url.includes("/issues")) {
          return makeJsonResponse([
            {
              number: 1,
              title: "Baseline issue",
              state: "open",
              updated_at: "2026-12-08T01:00:00Z",
              user: { login: "alice", type: "User" },
            },
          ]);
        }
        return makeJsonResponse([]);
      }
      if (fetchMode === "rl_with_header") {
        return makeJsonResponse(
          { message: "Rate limit exceeded" },
          {
            status: 429,
            headers: {
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(futureSec),
            },
          },
        );
      }
      if (fetchMode === "rl_headerless_429") {
        return makeJsonResponse({ message: "Too Many Requests" }, { status: 429 });
      }
      if (fetchMode === "network_error") {
        throw new Error("ECONNRESET");
      }
      if (fetchMode === "success_no_header") {
        if (url.includes("/issues")) {
          return makeJsonResponse([
            {
              number: 1,
              title: "Baseline issue",
              state: "open",
              updated_at: "2026-12-08T01:00:00Z",
              user: { login: "alice", type: "User" },
            },
          ]);
        }
        return makeJsonResponse([]);
      }
      // gated_new_issue
      if (url.includes("/issues")) {
        enteredResolve?.();
        await new Promise<void>((resolve) => {
          gateResolve = resolve;
        });
        return makeJsonResponse([
          {
            number: 2,
            title: "Brand new issue during shutdown",
            state: "open",
            updated_at: "2026-12-08T07:00:00Z",
            user: { login: "bob", type: "User" },
          },
          {
            number: 1,
            title: "Baseline issue",
            state: "open",
            updated_at: "2026-12-08T01:00:00Z",
            user: { login: "alice", type: "User" },
          },
        ]);
      }
      return makeJsonResponse([]);
    };

    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "StopAndRateLimitSecret1234"].join(""),
    });
    const trig = await service.saveJob({
      name: "Multi-resource watcher",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", {
        connectionId: conn.id,
        resources: ["issues", "pull_requests", "releases"],
      }),
      mode: "script",
      script: { command: "echo triggered", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Seed baseline
    const seedRes = await poller.pollJobNow(trig.id);
    assert.equal(seedRes.initialized, true);

    // 1. Trigger a rate-limit window with header
    fetchMode = "rl_with_header";
    requestedUrls.length = 0;
    await poller.pollJobNow(trig.id);
    assert.equal(requestedUrls.length, 1);
    assert.equal((await storage.getTriggerPollState(trig.id)).rateLimitResetAt, expectedResetIso);

    // 2. Manual check hitting headerless 429 must ALSO break early AND preserve unexpired rateLimitResetAt
    fetchMode = "rl_headerless_429";
    requestedUrls.length = 0;
    const headerless429Res = await poller.pollJobNow(trig.id);
    assert.ok(headerless429Res.error?.includes("429"));
    assert.equal(requestedUrls.length, 1, "headerless 429 must break early before polling remaining resources");
    assert.equal(
      (await storage.getTriggerPollState(trig.id)).rateLimitResetAt,
      expectedResetIso,
      "unexpired rateLimitResetAt must be preserved on headerless 429",
    );

    // 3. Manual check failing on all resources with network error must preserve unexpired rateLimitResetAt
    fetchMode = "network_error";
    requestedUrls.length = 0;
    const netErrRes = await poller.pollJobNow(trig.id);
    assert.ok(netErrRes.error?.includes("ECONNRESET"));
    assert.equal(requestedUrls.length, 3);
    assert.equal(
      (await storage.getTriggerPollState(trig.id)).rateLimitResetAt,
      expectedResetIso,
      "unexpired rateLimitResetAt must be preserved when all requests fail",
    );

    // 4. Manual check succeeding with no rate-limit header clears rateLimitResetAt
    fetchMode = "success_no_header";
    const okRes = await poller.pollJobNow(trig.id);
    assert.equal(okRes.error, null);
    assert.equal((await storage.getTriggerPollState(trig.id)).rateLimitResetAt, null);

    // 5. stop() waits for an in-flight manual pollJobNow(), discards commit & does NOT launch a run
    const beforeStopTrigger = await storage.getJob(trig.id);
    const beforeStopState = await storage.getTriggerPollState(trig.id);
    assert.ok(beforeStopTrigger?.eventState?.lastPolledAt);

    fetchMode = "gated_new_issue";
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const manualPollPromise = poller.pollJobNow(trig.id, new Date(Date.now() + 60_000));
    await entered;

    let stopDone = false;
    const stopPromise = poller.stop().then(() => {
      stopDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopDone, false, "stop() must await in-flight manual pollJobNow()");

    gateResolve!();
    const [manualResult] = await Promise.all([manualPollPromise, stopPromise]);
    assert.equal(stopDone, true);
    assert.deepEqual(manualResult, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });

    const afterStopTrigger = await storage.getJob(trig.id);
    const afterStopState = await storage.getTriggerPollState(trig.id);
    assert.equal(
      afterStopTrigger?.eventState?.lastPolledAt,
      beforeStopTrigger?.eventState?.lastPolledAt,
      "aborted poll on shutdown must not overwrite lastPolledAt",
    );
    assert.equal(
      afterStopTrigger?.eventState?.lastPollError,
      beforeStopTrigger?.eventState?.lastPollError,
      "aborted poll on shutdown must not overwrite lastPollError",
    );
    assert.equal(
      afterStopState.rateLimitResetAt,
      beforeStopState.rateLimitResetAt,
      "aborted poll on shutdown must not overwrite rateLimitResetAt",
    );
    assert.deepEqual(
      afterStopState.seenFingerprints,
      beforeStopState.seenFingerprints,
      "aborted poll on shutdown must not record unexecuted events in seenFingerprints",
    );
    const runsAfterStop = await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 10 });
    assert.equal(runsAfterStop.runs.length, 0, "stop() must not launch new trigger runs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluatePollDiff stores all item labels under label filter so editing filters.labels causes no retroactive event storm", () => {
  const nowIso = "2026-12-08T08:00:00.000Z";
  const initialItems: ObservedTriggerItem[] = [
    {
      itemKey: "issues:1",
      resource: "issues",
      state: "open",
      activityStamp: "0:2026-12-08T01:00:00Z",
      title: "Already bug and urgent",
      labels: ["bug", "urgent"],
    },
    {
      itemKey: "issues:2",
      resource: "issues",
      state: "open",
      activityStamp: "0:2026-12-08T01:05:00Z",
      title: "Already urgent without bug",
      labels: ["triage", "URGENT", "priority, high"],
    },
    {
      itemKey: "issues:3",
      resource: "issues",
      state: "open",
      activityStamp: "0:2026-12-08T01:10:00Z",
      title: "Triage only",
      labels: ["triage"],
    },
  ];

  // 1. Seed while filtering only on ["bug"]
  const seed = evaluatePollDiff({
    resource: "issues",
    seeded: false,
    prevSeen: {},
    observedItems: initialItems,
    filters: { ...DEFAULT_TRIGGER_FILTERS, labels: ["bug"] },
    nowIso,
  });
  assert.equal(seed.events.length, 0);
  assert.ok(
    seed.nextSeen["issues:2"]?.includes("urgent"),
    "all item labels (including non-matching ones) must be stored in fingerprint",
  );

  // 2. Edit filters.labels from ["bug"] -> ["urgent"] -> ZERO retroactive events
  const afterEditToUrgent = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: seed.nextSeen,
    observedItems: initialItems,
    filters: { ...DEFAULT_TRIGGER_FILTERS, labels: ["urgent"] },
    nowIso,
  });
  assert.equal(
    afterEditToUrgent.events.length,
    0,
    "editing filters.labels to ['urgent'] must not retroactively fire on pre-existing urgent issues",
  );

  // 3. Edit filters.labels to ["bug", "urgent", "priority, high"] -> still ZERO retroactive events
  const afterEditToMulti = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: afterEditToUrgent.nextSeen,
    observedItems: initialItems,
    filters: { ...DEFAULT_TRIGGER_FILTERS, labels: ["bug", "urgent", "priority, high"] },
    nowIso,
  });
  assert.equal(afterEditToMulti.events.length, 0);

  // 4. Genuine new target label on issues:3 fires, while adding an unrelated label to issues:2 does not
  const afterRealLabelAdd = evaluatePollDiff({
    resource: "issues",
    seeded: true,
    prevSeen: afterEditToMulti.nextSeen,
    observedItems: [
      initialItems[0]!,
      { ...initialItems[1]!, labels: ["triage", "urgent", "priority, high", "docs"] },
      { ...initialItems[2]!, labels: ["triage", "priority, high"] },
    ],
    filters: { ...DEFAULT_TRIGGER_FILTERS, labels: ["urgent", "priority, high"] },
    nowIso,
  });
  assert.equal(afterRealLabelAdd.events.length, 1);
  assert.equal(afterRealLabelAdd.events[0]?.itemKey, "issues:3");
  assert.equal(afterRealLabelAdd.events[0]?.eventType, "issues.updated");
});

test("TriggerPoller deduplicates concurrent runTick vs pollTriggerNow, handles partial success + 429 and 200/304 quota exhaustion, guards shutdown commit/launch races, and rejects concurrent filters/resources edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-triggers-races-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;

    const runner = new AutomationRunner(
      storage,
      fakeConn,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );

    const requestedUrls: string[] = [];
    let fetchHandler: TriggerFetchFn = async () => makeJsonResponse([]);
    const mockFetch: TriggerFetchFn = async (input, init) => {
      requestedUrls.push(String(input));
      return fetchHandler(input, init);
    };

    const changedReasons: string[] = [];
    const poller = new TriggerPoller({
      storage,
      runner,
      onChanged: (reason) => changedReasons.push(reason),
      fetchImpl: mockFetch,
    });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH Races",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "ConcurrencyAndRaceSecret123"].join(""),
    });

    const trig = await service.saveJob({
      name: "Race Watcher",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", {
        connectionId: conn.id,
        resources: ["issues", "pull_requests", "releases"],
        filters: { ...DEFAULT_TRIGGER_FILTERS, labels: ["bug"] },
      }),
      mode: "script",
      script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Seed baseline
    fetchHandler = async (input) => {
      if (String(input).includes("/issues")) {
        return makeJsonResponse([
          {
            number: 1,
            title: "Baseline bug",
            state: "open",
            updated_at: "2026-12-08T01:00:00Z",
            user: { login: "alice", type: "User" },
            labels: [{ name: "bug" }],
          },
        ]);
      }
      return makeJsonResponse([]);
    };
    const seedRes = await poller.pollJobNow(trig.id);
    assert.equal(seedRes.initialized, true);

    // 1. Concurrent runTick vs pollJobNow while runTick awaits getTriggerPollState must NOT double-poll
    let stateGateEnteredResolve: (() => void) | null = null;
    let stateGateRelease: (() => void) | null = null;
    const origGetPollState = storage.getTriggerPollState.bind(storage);
    let interceptNextGetState = true;
    storage.getTriggerPollState = async (id: string) => {
      if (interceptNextGetState) {
        interceptNextGetState = false;
        stateGateEnteredResolve?.();
        await new Promise<void>((resolve) => {
          stateGateRelease = resolve;
        });
      }
      return origGetPollState(id);
    };

    let manualFetchEnteredResolve: (() => void) | null = null;
    let manualFetchRelease: (() => void) | null = null;
    let issueFetchCount = 0;
    fetchHandler = async (input) => {
      if (String(input).includes("/issues")) {
        issueFetchCount += 1;
        manualFetchEnteredResolve?.();
        await new Promise<void>((resolve) => {
          manualFetchRelease = resolve;
        });
        return makeJsonResponse([
          {
            number: 1,
            title: "Baseline bug",
            state: "open",
            updated_at: "2026-12-08T01:00:00Z",
            user: { login: "alice", type: "User" },
            labels: [{ name: "bug" }],
          },
        ]);
      }
      return makeJsonResponse([]);
    };

    const tickTime = new Date(Date.now() + 10 * 60_000);
    const stateGateEntered = new Promise<void>((r) => {
      stateGateEnteredResolve = r;
    });
    const tickPromise = poller.tick(tickTime);
    await stateGateEntered;

    // While runTick is suspended on getTriggerPollState, start pollJobNow
    const manualEntered = new Promise<void>((r) => {
      manualFetchEnteredResolve = r;
    });
    const manualPromise = poller.pollJobNow(trig.id, tickTime);
    await manualEntered;

    // Resume runTick: it must re-check inFlightPolls and skip without starting a second fetch
    stateGateRelease!();
    await tickPromise;
    assert.equal(issueFetchCount, 1, "runTick must not double-poll while manual pollJobNow is in flight");

    // Second manual poll while first is still active must still see the first promise in inFlightPolls
    const concurrentManual = await poller.pollJobNow(trig.id, tickTime);
    assert.match(concurrentManual.error ?? "", /正在检查事件中/);

    manualFetchRelease!();
    const manualDone = await manualPromise;
    assert.equal(manualDone.error, null);
    storage.getTriggerPollState = origGetPollState;

    // 2. Partial success + headerless 429 preserves unexpired backoff; 200 & 304 with X-RateLimit-Remaining: 0 break early
    const futureLongSec = Math.floor(Date.now() / 1000) + 900;
    const futureLongIso = new Date(futureLongSec * 1000).toISOString();
    const futureShortSec = Math.floor(Date.now() / 1000) + 300;

    // Establish unexpired backoff T_long
    fetchHandler = async () =>
      makeJsonResponse(
        { message: "Rate limit exceeded" },
        {
          status: 429,
          headers: {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(futureLongSec),
          },
        },
      );
    await poller.pollJobNow(trig.id);
    assert.equal((await storage.getTriggerPollState(trig.id)).rateLimitResetAt, futureLongIso);

    // Partial success (issues 200) followed by headerless 429 on pull_requests -> must preserve T_long & skip releases
    requestedUrls.length = 0;
    fetchHandler = async (input) => {
      const url = String(input);
      if (url.includes("/issues")) {
        return makeJsonResponse([
          {
            number: 1,
            title: "Baseline bug",
            state: "open",
            updated_at: "2026-12-08T01:00:00Z",
            user: { login: "alice", type: "User" },
            labels: [{ name: "bug" }],
          },
        ]);
      }
      if (url.includes("/pulls")) {
        return makeJsonResponse({ message: "Too Many Requests" }, { status: 429 });
      }
      return makeJsonResponse([]);
    };
    const partial429 = await poller.pollJobNow(trig.id);
    assert.ok(partial429.error?.includes("429"));
    assert.equal(requestedUrls.length, 2, "must break after headerless 429 and skip releases");
    assert.equal(
      (await storage.getTriggerPollState(trig.id)).rateLimitResetAt,
      futureLongIso,
      "partial success + headerless 429 must NOT clear unexpired rateLimitResetAt",
    );

    // HTTP 200 with X-RateLimit-Remaining: 0 must process diff AND break early without polling remaining resources,
    // while keeping the later of unexpiredPrevResetAt (T_long) and freshRateLimitResetAt (T_short)
    requestedUrls.length = 0;
    fetchHandler = async (input) => {
      const url = String(input);
      if (url.includes("/issues")) {
        return makeJsonResponse(
          [
            {
              number: 2,
              title: "Quota-exhausting bug",
              state: "open",
              updated_at: "2026-12-08T02:00:00Z",
              user: { login: "bob", type: "User" },
              labels: [{ name: "bug" }],
            },
            {
              number: 1,
              title: "Baseline bug",
              state: "open",
              updated_at: "2026-12-08T01:00:00Z",
              user: { login: "alice", type: "User" },
              labels: [{ name: "bug" }],
            },
          ],
          {
            status: 200,
            headers: {
              etag: '"etag-exhausted-200"',
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(futureShortSec),
            },
          },
        );
      }
      return makeJsonResponse([]);
    };
    const okExhausted = await poller.pollJobNow(trig.id);
    assert.equal(okExhausted.error, null);
    assert.equal(okExhausted.matchedCount, 1, "200 response with remaining=0 must still process events");
    assert.equal(
      requestedUrls.length,
      1,
      "200 response with X-RateLimit-Remaining: 0 must break early before polling pull_requests/releases",
    );
    assert.equal(
      (await storage.getTriggerPollState(trig.id)).rateLimitResetAt,
      futureLongIso,
      "must merge later ISO when hitRateLimit is true on 200",
    );

    // Wait for launched script run from okExhausted to finish so subsequent assertions are deterministic
    if (okExhausted.run) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const latest = await storage.getRun(trig.id, okExhausted.run.id);
        if (latest && latest.status !== "running") break;
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    // HTTP 304 with X-RateLimit-Remaining: 0 during tick must ALSO break early
    requestedUrls.length = 0;
    const futureAfterReset = new Date((futureLongSec + 60) * 1000);
    const futureNextSec = futureLongSec + 600;
    const futureNextIso = new Date(futureNextSec * 1000).toISOString();
    fetchHandler = async (input) => {
      if (String(input).includes("/issues")) {
        return makeJsonResponse(null, {
          status: 304,
          headers: {
            etag: '"etag-exhausted-200"',
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(futureNextSec),
          },
        });
      }
      return makeJsonResponse([]);
    };
    await poller.tick(futureAfterReset);
    assert.equal(
      requestedUrls.length,
      1,
      "304 response with X-RateLimit-Remaining: 0 must break early without polling remaining resources",
    );
    assert.equal((await storage.getTriggerPollState(trig.id)).rateLimitResetAt, futureNextIso);

    // 3. Concurrent filters & resources edits during an in-flight poll discard stale result and do not commit or launch
    const runsBeforeToctou = (await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 20 })).runs.length;
    const stateBeforeFilterEdit = await storage.getTriggerPollState(trig.id);

    let filterGateEnteredResolve: (() => void) | null = null;
    let filterGateRelease: (() => void) | null = null;
    fetchHandler = async (input) => {
      if (String(input).includes("/issues")) {
        filterGateEnteredResolve?.();
        await new Promise<void>((resolve) => {
          filterGateRelease = resolve;
        });
        return makeJsonResponse([
          {
            number: 3,
            title: "Stale bug during filter edit",
            state: "open",
            updated_at: "2026-12-08T03:00:00Z",
            user: { login: "carol", type: "User" },
            labels: [{ name: "bug" }],
          },
        ]);
      }
      return makeJsonResponse([]);
    };

    const filterGateEntered = new Promise<void>((r) => {
      filterGateEnteredResolve = r;
    });
    const inFlightFilterEdit = poller.pollJobNow(trig.id);
    await filterGateEntered;

    // Edit filters.labels concurrently while HTTP poll is in-flight
    const currentTrig1 = (await storage.getJob(trig.id))!;
    assert.ok(isEventJob(currentTrig1));
    await service.saveJob({
      ...currentTrig1,
      schedule: {
        ...currentTrig1.schedule,
        filters: { ...currentTrig1.schedule.filters, labels: ["security"] },
      },
    });
    filterGateRelease!();
    const filterEditRes = await inFlightFilterEdit;
    assert.deepEqual(filterEditRes, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    assert.deepEqual(
      (await storage.getTriggerPollState(trig.id)).seenFingerprints,
      stateBeforeFilterEdit.seenFingerprints,
      "concurrent filters edit must prevent stale seenFingerprints commit",
    );
    assert.equal(
      (await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 20 })).runs.length,
      runsBeforeToctou,
      "concurrent filters edit must not launch stale events",
    );

    // Concurrent resources edit while HTTP poll is in-flight
    let resGateEnteredResolve: (() => void) | null = null;
    let resGateRelease: (() => void) | null = null;
    fetchHandler = async (input) => {
      if (String(input).includes("/issues")) {
        resGateEnteredResolve?.();
        await new Promise<void>((resolve) => {
          resGateRelease = resolve;
        });
        return makeJsonResponse([
          {
            number: 4,
            title: "Stale security issue during resources edit",
            state: "open",
            updated_at: "2026-12-08T04:00:00Z",
            user: { login: "dave", type: "User" },
            labels: [{ name: "security" }],
          },
        ]);
      }
      return makeJsonResponse([]);
    };

    const resGateEntered = new Promise<void>((r) => {
      resGateEnteredResolve = r;
    });
    const inFlightResEdit = poller.pollJobNow(trig.id);
    await resGateEntered;

    const currentTrig2 = (await storage.getJob(trig.id))!;
    assert.ok(isEventJob(currentTrig2));
    await service.saveJob({
      ...currentTrig2,
      schedule: {
        ...currentTrig2.schedule,
        resources: ["issues"],
      },
    });
    resGateRelease!();
    const resEditRes = await inFlightResEdit;
    assert.deepEqual(resEditRes, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    assert.deepEqual(
      (await storage.getTriggerPollState(trig.id)).seenFingerprints,
      stateBeforeFilterEdit.seenFingerprints,
      "concurrent resources edit must prevent stale seenFingerprints commit",
    );
    assert.equal(
      (await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 20 })).runs.length,
      runsBeforeToctou,
      "concurrent resources edit must not launch stale events",
    );

    // 4. Shutdown race around commitTriggerPollResult (shouldAbort inside storage queue) & listAllTriggerCredentials
    const stateBeforeShutdown = await storage.getTriggerPollState(trig.id);
    const trigBeforeShutdown = (await storage.getJob(trig.id))!;
    assert.ok(isEventJob(trigBeforeShutdown));

    // Direct unit check on storage.commitTriggerPollResult shouldAbort
    const abortedCommit = await storage.commitTriggerPollResult({
      jobId: trig.id,
      expectedTarget: {
        provider: trigBeforeShutdown.schedule.provider,
        connectionId: trigBeforeShutdown.schedule.connectionId,
        repository: trigBeforeShutdown.schedule.repository,
        baseUrl: conn.baseUrl,
        resources: trigBeforeShutdown.schedule.resources,
        filters: trigBeforeShutdown.schedule.filters,
      },
      nextState: {
        ...stateBeforeShutdown,
        seenFingerprints: { ...stateBeforeShutdown.seenFingerprints, "issues:999": "open|t999" },
      },
      nowIso: "2026-12-08T09:00:00.000Z",
      hasMatchedEvents: true,
      errorSummary: null,
      shouldAbort: () => true,
    });
    assert.equal(abortedCommit, null, "commitTriggerPollResult must abort cleanly when shouldAbort() is true");
    assert.equal((await storage.getTriggerPollState(trig.id)).seenFingerprints["issues:999"], undefined);

    // End-to-end race: stop() called AFTER HTTP fetch completes while commitTriggerPollResult is queued
    const origCommit = storage.commitTriggerPollResult.bind(storage);
    let commitGateEnteredResolve: (() => void) | null = null;
    let commitGateRelease: (() => void) | null = null;
    storage.commitTriggerPollResult = async (params) => {
      commitGateEnteredResolve?.();
      await new Promise<void>((resolve) => {
        commitGateRelease = resolve;
      });
      return origCommit(params);
    };

    fetchHandler = async () =>
      makeJsonResponse([
        {
          number: 5,
          title: "Security issue arriving right before shutdown commit",
          state: "open",
          updated_at: "2026-12-08T05:00:00Z",
          user: { login: "eve", type: "User" },
          labels: [{ name: "security" }],
        },
      ]);

    const changedBeforeStop = changedReasons.length;
    const commitGateEntered = new Promise<void>((r) => {
      commitGateEnteredResolve = r;
    });
    const shutdownPollPromise = poller.pollJobNow(trig.id);
    await commitGateEntered;

    // Trigger stop() while commitTriggerPollResult is pending before entering storage write
    const stopPromise = poller.stop();
    commitGateRelease!();

    const [shutdownPollRes] = await Promise.all([shutdownPollPromise, stopPromise]);
    storage.commitTriggerPollResult = origCommit;

    assert.deepEqual(shutdownPollRes, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    assert.equal(
      changedReasons.length,
      changedBeforeStop,
      "aborted commit on shutdown must not emit onChanged",
    );
    assert.equal(
      (await storage.getTriggerPollState(trig.id)).seenFingerprints["issues:5"],
      undefined,
      "shouldAbort must prevent writing seenFingerprints after stop()",
    );
    assert.equal(
      (await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 20 })).runs.length,
      runsBeforeToctou,
      "shutdown before commit must not launch runs",
    );

    // Also verify stop() called after commit while listAllTriggerCredentials is pending does NOT launch
    const poller2 = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const origListCreds = storage.listAllTriggerCredentials.bind(storage);
    let credsGateEnteredResolve: (() => void) | null = null;
    let credsGateRelease: (() => void) | null = null;
    storage.listAllTriggerCredentials = async () => {
      credsGateEnteredResolve?.();
      await new Promise<void>((resolve) => {
        credsGateRelease = resolve;
      });
      return origListCreds();
    };
    const credsGateEntered = new Promise<void>((r) => {
      credsGateEnteredResolve = r;
    });
    const launchRacePoll = poller2.pollJobNow(trig.id);
    await credsGateEntered;
    const stop2Promise = poller2.stop();
    credsGateRelease!();
    const [launchRaceRes] = await Promise.all([launchRacePoll, stop2Promise]);
    storage.listAllTriggerCredentials = origListCreds;

    assert.deepEqual(launchRaceRes, {
      initialized: false,
      matchedCount: 0,
      run: null,
      error: null,
    });
    assert.equal(
      (await storage.queryRuns({ jobId: trig.id, filter: "all", limit: 20 })).runs.length,
      runsBeforeToctou,
      "stop() during listAllTriggerCredentials must prevent runner.launchTrigger()",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("testConnection ignores extra url, headers, and etag on options and pollResource rejects asynchronously on URIError", async () => {
  const seen: Array<{ url: string; auth: string | null; privateToken: string | null; ifNoneMatch: string | null }> = [];
  let failGitHubUser = false;
  let failGitLabUser = false;

  const mockFetch: TriggerFetchFn = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({
      url,
      auth: headers.get("authorization"),
      privateToken: headers.get("private-token"),
      ifNoneMatch: headers.get("if-none-match"),
    });

    if (url === "https://api.github.com/user") {
      return failGitHubUser
        ? makeJsonResponse({ message: "Resource not accessible by personal access token" }, { status: 403 })
        : makeJsonResponse({ login: "octocat" });
    }
    if (url === "https://api.github.com/rate_limit") {
      return makeJsonResponse({ resources: { core: { limit: 5000 } } });
    }
    if (url === "https://git.local/api/v1/user") {
      return makeJsonResponse({ username: "gitea-dev" });
    }
    if (url === "https://gitlab.corp/api/v4/user") {
      return failGitLabUser
        ? makeJsonResponse({ message: "403 Forbidden" }, { status: 403 })
        : makeJsonResponse({ username: "gitlab-dev" });
    }
    if (url === "https://gitlab.corp/api/v4/personal_access_tokens/self") {
      return makeJsonResponse({ name: "scoped-token" });
    }
    return makeJsonResponse({ message: `Unexpected URL: ${url}` }, { status: 500 });
  };

  const extraFields = {
    url: "https://hijack.example/wrong",
    headers: {
      Authorization: "Bearer hijack",
      "PRIVATE-TOKEN": "hijack",
      "X-Injected": "1",
    },
    etag: '"stale-etag"',
  };

  // GitHub direct /user
  const ghDirect = await getTriggerAdapter("github").testConnection({
    baseUrl: "https://api.github.com",
    credential: "gh-secret-token",
    fetchImpl: mockFetch,
    ...extraFields,
  } as Parameters<ReturnType<typeof getTriggerAdapter>["testConnection"]>[0]);
  assert.equal(ghDirect.ok, true);
  assert.equal(ghDirect.accountLogin, "octocat");

  // GitHub 403 -> /rate_limit fallback
  failGitHubUser = true;
  const ghFallback = await getTriggerAdapter("github").testConnection({
    baseUrl: "https://api.github.com",
    credential: "gh-secret-token",
    fetchImpl: mockFetch,
    ...extraFields,
  } as Parameters<ReturnType<typeof getTriggerAdapter>["testConnection"]>[0]);
  assert.equal(ghFallback.ok, true);

  // Gitea /user
  const gtRes = await getTriggerAdapter("gitea").testConnection({
    baseUrl: "https://git.local",
    credential: "gt-secret-token",
    fetchImpl: mockFetch,
    ...extraFields,
  } as Parameters<ReturnType<typeof getTriggerAdapter>["testConnection"]>[0]);
  assert.equal(gtRes.ok, true);
  assert.equal(gtRes.accountLogin, "gitea-dev");

  // GitLab direct /user
  const glDirect = await getTriggerAdapter("gitlab").testConnection({
    baseUrl: "https://gitlab.corp",
    credential: "gl-secret-token",
    fetchImpl: mockFetch,
    ...extraFields,
  } as Parameters<ReturnType<typeof getTriggerAdapter>["testConnection"]>[0]);
  assert.equal(glDirect.ok, true);
  assert.equal(glDirect.accountLogin, "gitlab-dev");

  // GitLab 403 -> /personal_access_tokens/self fallback
  failGitLabUser = true;
  const glFallback = await getTriggerAdapter("gitlab").testConnection({
    baseUrl: "https://gitlab.corp",
    credential: "gl-secret-token",
    fetchImpl: mockFetch,
    ...extraFields,
  } as Parameters<ReturnType<typeof getTriggerAdapter>["testConnection"]>[0]);
  assert.equal(glFallback.ok, true);
  assert.equal(glFallback.accountLogin, "scoped-token");

  assert.deepEqual(
    seen.map((r) => r.url),
    [
      "https://api.github.com/user",
      "https://api.github.com/user",
      "https://api.github.com/rate_limit",
      "https://git.local/api/v1/user",
      "https://gitlab.corp/api/v4/user",
      "https://gitlab.corp/api/v4/user",
      "https://gitlab.corp/api/v4/personal_access_tokens/self",
    ],
  );
  for (const req of seen) {
    assert.equal(req.ifNoneMatch, null, `testConnection must not leak etag on ${req.url}`);
  }
  assert.equal(seen[0]!.auth, "Bearer gh-secret-token");
  assert.equal(seen[2]!.auth, "Bearer gh-secret-token");
  assert.equal(seen[3]!.auth, "token gt-secret-token");
  assert.equal(seen[4]!.privateToken, "gl-secret-token");
  assert.equal(seen[6]!.privateToken, "gl-secret-token");

  // pollResource must return a rejected Promise (not throw synchronously) on encodeURIComponent URIError
  const loneSurrogateRepo = "owner/\uD800";
  for (const [provider, baseUrl] of [
    ["github", "https://api.github.com"],
    ["gitea", "https://git.local"],
    ["gitlab", "https://gitlab.corp"],
  ] as const) {
    const promise = getTriggerAdapter(provider).pollResource({
      baseUrl,
      credential: "tok",
      repository: loneSurrogateRepo,
      resource: "issues",
      fetchImpl: mockFetch,
    });
    assert.equal(typeof promise?.then, "function", `${provider} pollResource must return a Promise`);
    await assert.rejects(promise, URIError);
  }
});

test("regression: one-way triggers.json -> jobs.json migration preserves trg_* IDs, eventState, invalid entries, history, baseline, and handles .migrated collision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-migrate-triggers-"));
  const collisionDir = mkdtempSync(join(tmpdir(), "paseo-auto-migrate-collision-"));
  try {
    const ghToken = ["ghp", "_", "MigrationSecretToken0123456"].join("");

    // Seed pre-migration on-disk files
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(
      join(dir, "trigger-connections.json"),
      JSON.stringify(
        {
          version: 1,
          connections: [
            {
              id: "conn_mig",
              name: "Mig GH",
              provider: "github",
              baseUrl: "https://api.github.com",
              hasCredential: true,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(dir, "trigger-credentials.json"),
      JSON.stringify({ version: 1, credentials: { conn_mig: ghToken } }, null, 2),
      { mode: 0o600 },
    );
    writeFileSync(
      join(dir, "trigger-state.json"),
      JSON.stringify(
        {
          version: 1,
          states: {
            trg_legacy_1: {
              seededResources: ["issues"],
              seenFingerprints: { "issues:10": "open|0:2026-12-07T10:00:00Z" },
              etags: {},
              rateLimitResetAt: null,
            },
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(dir, "runs", "trg_legacy_1.jsonl"),
      JSON.stringify({
        id: "run_legacy_hist_1",
        jobId: "trg_legacy_1",
        jobName: "Legacy Migrated Watcher",
        sourceKind: "trigger",
        mode: "script",
        trigger: "trigger",
        scheduledFor: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:00.000Z",
        endedAt: "2026-12-07T10:00:01.000Z",
        durationMs: 1000,
        status: "success",
        summary: "historical run",
        notified: false,
        readAt: null,
      }) + "\n",
    );

    // jobs.json already has a duplicate ID (trg_dup_1) and a normal cron job
    writeFileSync(
      join(dir, "jobs.json"),
      JSON.stringify(
        {
          version: 1,
          jobs: [
            {
              id: "trg_dup_1",
              name: "Newer JobsJson Version",
              enabled: true,
              mode: "script",
              schedule: {
                kind: "event",
                provider: "github",
                connectionId: "conn_mig",
                repository: "acme/from-jobs-json",
                resources: ["issues"],
                pollIntervalMinutes: 10,
                filters: DEFAULT_TRIGGER_FILTERS,
              },
              script: { command: "echo new", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
              notifyPolicy: "history_only",
              createdAt: "2026-12-02T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        },
        null,
        2,
      ),
    );

    // Legacy triggers.json has: valid trg_legacy_1, duplicate trg_dup_1, and an invalid entry
    const invalidLegacyEntry = { id: "trg_broken_legacy", name: "", provider: "invalid_provider" };
    writeFileSync(
      join(dir, "triggers.json"),
      JSON.stringify(
        {
          version: 1,
          triggers: [
            {
              id: "trg_legacy_1",
              name: "Legacy Migrated Watcher",
              notes: "migrated note",
              enabled: true,
              provider: "github",
              connectionId: "conn_mig",
              repository: "acme/legacy-repo",
              resources: ["issues"],
              pollIntervalMinutes: 5,
              filters: DEFAULT_TRIGGER_FILTERS,
              mode: "script",
              script: { command: "echo legacy-fired", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
              notifyPolicy: "on_error",
              persistentAgentId: null,
              initializedAt: "2026-12-07T09:00:00.000Z",
              lastPolledAt: "2026-12-07T10:00:00.000Z",
              lastEventAt: "2026-12-07T10:00:00.000Z",
              lastPollError: "transient 502",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-07T10:00:00.000Z",
            },
            {
              id: "trg_dup_1",
              name: "Stale TriggersJson Version",
              enabled: false,
              provider: "github",
              connectionId: "conn_mig",
              repository: "acme/from-triggers-json",
              resources: ["issues"],
              pollIntervalMinutes: 5,
              filters: DEFAULT_TRIGGER_FILTERS,
              mode: "script",
              script: { command: "echo stale", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
              notifyPolicy: "history_only",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            invalidLegacyEntry,
          ],
        },
        null,
        2,
      ),
    );

    const storage = new AutomationStorage(dir);
    await storage.init();

    // 1. Valid legacy trigger migrated with exact trg_* ID, event schedule, and eventState
    const migrated = await storage.getJob("trg_legacy_1");
    assert.ok(migrated);
    assert.equal(migrated.id, "trg_legacy_1");
    assert.equal(migrated.name, "Legacy Migrated Watcher");
    assert.equal(migrated.notes, "migrated note");
    assert.equal(migrated.notifyPolicy, "on_result");
    assert.equal(migrated.schedule.kind, "event");
    if (migrated.schedule.kind === "event") {
      assert.equal(migrated.schedule.provider, "github");
      assert.equal(migrated.schedule.connectionId, "conn_mig");
      assert.equal(migrated.schedule.repository, "acme/legacy-repo");
    }
    assert.deepEqual(migrated.eventState, {
      initializedAt: "2026-12-07T09:00:00.000Z",
      lastPolledAt: "2026-12-07T10:00:00.000Z",
      lastEventAt: "2026-12-07T10:00:00.000Z",
      lastPollError: "transient 502",
    });

    // 2. Duplicate ID prefers jobs.json version
    const dup = await storage.getJob("trg_dup_1");
    assert.ok(dup);
    assert.equal(dup.name, "Newer JobsJson Version");
    assert.equal(dup.schedule.kind, "event");
    if (dup.schedule.kind === "event") {
      assert.equal(dup.schedule.repository, "acme/from-jobs-json");
    }

    // 3. triggers.json renamed to triggers.json.migrated
    assert.equal(existsSync(join(dir, "triggers.json")), false);
    assert.equal(existsSync(join(dir, "triggers.json.migrated")), true);

    // 4. Invalid legacy entry preserved in jobs.json AND retained across subsequent saveJob
    const rawJobsAfterMigrate = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")) as {
      jobs: Array<Record<string, unknown>>;
    };
    assert.ok(
      rawJobsAfterMigrate.jobs.some((j) => j.id === "trg_broken_legacy"),
      "invalid legacy trigger entry must be preserved in jobs.json",
    );
    await storage.saveJob({
      name: "Another Cron Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 30 },
      script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const rawJobsAfterSave = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")) as {
      jobs: Array<Record<string, unknown>>;
    };
    assert.ok(
      rawJobsAfterSave.jobs.some((j) => j.id === "trg_broken_legacy"),
      "invalid legacy trigger entry must remain preserved after subsequent saveJob",
    );

    // 5. Existing runs/trg_legacy_1.jsonl history & trigger-state.json baseline continue seamlessly (no re-seeding storm)
    const histRuns = await storage.queryRuns({ jobId: "trg_legacy_1", filter: "all", limit: 10 });
    assert.equal(histRuns.runs.length, 1);
    assert.equal(histRuns.runs[0]?.id, "run_legacy_hist_1");

    let issues: Array<Record<string, unknown>> = [
      {
        number: 10,
        title: "Already seeded legacy issue",
        state: "open",
        updated_at: "2026-12-07T10:00:00Z",
        comments: 0,
        user: { login: "alice", type: "User" },
      },
    ];
    const mockFetch: TriggerFetchFn = async () => makeJsonResponse(issues);
    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(
      storage,
      fakeConn,
      new AutomationAgentTools(),
      new DefaultNotificationDispatcher(),
      () => {},
    );
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });

    // Polling with existing issue #10 must NOT re-seed or fire
    const pollExisting = await poller.pollJobNow("trg_legacy_1");
    assert.equal(pollExisting.initialized, false);
    assert.equal(pollExisting.matchedCount, 0);
    assert.equal(pollExisting.run, null);

    // Polling with brand-new issue #11 immediately fires without needing another seed cycle
    issues = [
      {
        number: 11,
        title: "Post-migration new issue",
        state: "open",
        updated_at: "2026-12-08T01:00:00Z",
        comments: 0,
        user: { login: "bob", type: "User" },
      },
      ...issues,
    ];
    const pollNew = await poller.pollJobNow("trg_legacy_1");
    assert.equal(pollNew.initialized, false);
    assert.equal(pollNew.matchedCount, 1);
    assert.ok(pollNew.run);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const latest = await storage.getRun("trg_legacy_1", pollNew.run.id);
      if (latest && latest.status !== "running") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // 6. Existing triggers.json.migrated collision fallback creates timestamped .migrated-<ts> file
    writeFileSync(join(collisionDir, "triggers.json.migrated"), '{"sentinel":"previous-migration"}');
    writeFileSync(
      join(collisionDir, "triggers.json"),
      JSON.stringify({
        version: 1,
        triggers: [
          {
            id: "trg_col_1",
            name: "Collision Trigger",
            enabled: true,
            provider: "github",
            connectionId: "conn_mig",
            repository: "acme/col",
            resources: ["issues"],
            pollIntervalMinutes: 5,
            filters: DEFAULT_TRIGGER_FILTERS,
            mode: "script",
            script: { command: "echo col", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
            notifyPolicy: "history_only",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const colStorage = new AutomationStorage(collisionDir);
    await colStorage.init();
    assert.equal(existsSync(join(collisionDir, "triggers.json")), false);
    assert.equal(
      readFileSync(join(collisionDir, "triggers.json.migrated"), "utf8"),
      '{"sentinel":"previous-migration"}',
      "pre-existing triggers.json.migrated must not be overwritten",
    );
    const stampedFiles = readdirSync(collisionDir).filter((f) => f.startsWith("triggers.json.migrated-"));
    assert.equal(stampedFiles.length, 1, "collision must fall back to timestamped triggers.json.migrated-<ts>");
    assert.ok(await colStorage.getJob("trg_col_1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(collisionDir, { recursive: true, force: true });
  }
});

test("regression: cross-kind schedule transitions (cron/interval <-> event) via service and AI tools reset cursors/state while preserving ID, history, and reuse_own session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-cross-kind-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();

    let issues: Array<Record<string, unknown>> = [
      {
        number: 1,
        title: "Historical issue before conversion",
        state: "open",
        updated_at: "2026-12-08T01:00:00Z",
        user: { login: "alice", type: "User" },
      },
    ];
    const mockFetch: TriggerFetchFn = async () => makeJsonResponse(issues);

    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;

    const agentTools = new AutomationAgentTools();
    const runner = new AutomationRunner(storage, fakeConn, agentTools, new DefaultNotificationDispatcher(), () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
      triggerFetch: mockFetch,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH Cross",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "CrossKindSecretToken12345"].join(""),
    });

    // 1. Start with a cron reuse_own agent job that has lastScheduledAt, persistentAgentId, and run history
    const cronJob = await service.saveJob({
      name: "Convertible Job",
      group: "ops",
      enabled: true,
      mode: "agent",
      schedule: { kind: "cron", expression: "0 8 * * *", timeZone: "Asia/Shanghai" },
      agent: {
        prompt: "Inspect repo",
        cwd: dir,
        silentWhenIdle: false,
        timeoutMs: 30_000,
        sessionMode: "reuse_own",
      },
      notifyPolicy: "history_only",
    });
    await storage.updateJobFields(cronJob.id, (cur) => ({
      ...cur,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastScheduledAt: "2026-12-07T00:00:00.000Z",
      persistentAgentId: "agt_keep_me",
    }));
    await storage.upsertRun({
      id: "run_pre_convert_1",
      jobId: cronJob.id,
      jobName: cronJob.name,
      sourceKind: "job",
      mode: "agent",
      trigger: "schedule",
      scheduledFor: "2026-12-07T00:00:00.000Z",
      startedAt: "2026-12-07T00:00:00.000Z",
      endedAt: "2026-12-07T00:00:02.000Z",
      durationMs: 2000,
      status: "success",
      summary: "cron run",
      notified: false,
      readAt: null,
    });

    // 2. Convert cron -> event
    const asEvent = await service.saveJob({
      ...cronJob,
      schedule: makeEventSchedule("github", "acme/app", {
        connectionId: conn.id,
        resources: ["issues"],
      }),
    });
    assert.equal(asEvent.id, cronJob.id);
    assert.equal(asEvent.schedule.kind, "event");
    assert.equal(asEvent.lastScheduledAt, null, "cron -> event must reset lastScheduledAt to null");
    assert.equal(asEvent.eventState, undefined, "cron -> event must start with clean eventState");
    assert.equal(asEvent.persistentAgentId, "agt_keep_me", "cron -> event must preserve reuse_own persistentAgentId");
    assert.equal((await storage.queryRuns({ jobId: cronJob.id, filter: "all", limit: 10 })).runs.length, 1);

    // First poll seeds baseline without firing historical issue #1
    const firstPoll = await poller.pollJobNow(asEvent.id);
    assert.equal(firstPoll.initialized, true);
    assert.equal(firstPoll.matchedCount, 0);
    assert.equal(firstPoll.run, null);
    const seededState = await storage.getTriggerPollState(asEvent.id);
    assert.deepEqual(seededState.seededResources, ["issues"]);
    const afterSeedJob = await storage.getJob(asEvent.id);
    assert.ok(afterSeedJob?.eventState?.initializedAt);

    // 3. Convert event -> cron
    const beforeBackToCronMs = Date.now();
    const backToCron = await service.saveJob({
      ...afterSeedJob!,
      mode: "script",
      script: { command: "echo should-not-catch-up", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      agent: undefined,
      schedule: { kind: "cron", expression: "* * * * *", timeZone: "UTC" },
    });
    assert.equal(backToCron.id, cronJob.id);
    assert.equal(backToCron.schedule.kind, "cron");
    assert.equal(backToCron.eventState, undefined, "event -> cron must clear eventState");
    assert.ok(backToCron.lastScheduledAt, "event -> cron must reset lastScheduledAt to prevent catch-up");
    assert.ok(Date.parse(backToCron.lastScheduledAt!) >= beforeBackToCronMs - 1_000);
    const stateAfterCron = await storage.getTriggerPollState(cronJob.id);
    assert.deepEqual(stateAfterCron.seededResources, [], "event -> cron must delete trigger-state.json entry");
    assert.deepEqual(stateAfterCron.seenFingerprints, {});
    assert.equal((await storage.queryRuns({ jobId: cronJob.id, filter: "all", limit: 10 })).runs.length, 1);

    // Immediate scheduler.tick() must NOT retroactively catch up past slots
    await scheduler.tick(new Date());
    assert.equal(
      (await storage.queryRuns({ jobId: cronJob.id, filter: "all", limit: 10 })).runs.length,
      1,
      "event -> cron must not trigger retroactive catch-up runs",
    );

    // 4. Cross-kind conversion via AI tools: interval -> event via automations_triggers_update, then event -> cron via automations_update
    let hookHandler: ((p: unknown, c: unknown) => Promise<unknown>) | null = null;
    agentTools.install(
      {
        addHook(_name: string, fn: (p: unknown, c: unknown) => Promise<unknown>) {
          hookHandler = fn;
          return () => {};
        },
      } as unknown as PluginServerContext,
      { service },
    );
    const opened = (await hookHandler!(
      { request: { purpose: "interactive", background: false, labels: {}, tools: [] } },
      { paseo: {} as PaseoApi },
    )) as {
      tools: Array<{
        name: string;
        input: { parse: (v: unknown) => unknown };
        execute: (
          input: unknown,
          ctx: { agent: { cwd: string }; paseo: PaseoApi; signal: AbortSignal },
        ) => Promise<{ text: string; structuredContent?: Record<string, unknown>; isError?: boolean }>;
      }>;
    };
    const callTool = async (name: string, args: unknown) => {
      const tool = opened.tools.find((t) => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      return tool.execute(tool.input.parse(args), {
        agent: { cwd: dir },
        paseo: {} as PaseoApi,
        signal: new AbortController().signal,
      });
    };

    const createdTime = await callTool("automations_create", {
      name: "Tool Switchable Job",
      scheduleKind: "interval",
      intervalMinutes: 60,
      mode: "script",
      command: "echo hi",
    });
    assert.notEqual(createdTime.isError, true, createdTime.text);
    const toolJobId = (createdTime.structuredContent?.job as { id: string }).id;

    // Convert interval -> event via automations_triggers_update
    const convertedToEvent = await callTool("automations_triggers_update", {
      jobId: toolJobId,
      connectionId: conn.id,
      repository: "acme/tool-repo",
      resources: ["issues"],
    });
    assert.notEqual(convertedToEvent.isError, true, convertedToEvent.text);
    const eventToolJob = await storage.getJob(toolJobId);
    assert.equal(eventToolJob?.schedule.kind, "event");
    assert.equal(eventToolJob?.lastScheduledAt, null);

    // Seed baseline so trigger-state.json has an entry for toolJobId
    const toolSeed = await poller.pollJobNow(toolJobId);
    assert.equal(toolSeed.initialized, true);
    assert.deepEqual((await storage.getTriggerPollState(toolJobId)).seededResources, ["issues"]);

    // Updating cron without scheduleKind on an event job must be rejected
    const badCronPatch = await callTool("automations_update", {
      jobId: toolJobId,
      cron: "0 9 * * *",
    });
    assert.equal(badCronPatch.isError, true);

    // Convert event -> cron via automations_update with scheduleKind: "cron"
    const convertedToCron = await callTool("automations_update", {
      jobId: toolJobId,
      scheduleKind: "cron",
      cron: "0 9 * * *",
    });
    assert.notEqual(convertedToCron.isError, true, convertedToCron.text);
    const cronToolJob = await storage.getJob(toolJobId);
    assert.equal(cronToolJob?.id, toolJobId);
    assert.equal(cronToolJob?.schedule.kind, "cron");
    assert.equal(cronToolJob?.eventState, undefined);
    assert.ok(cronToolJob?.lastScheduledAt);
    assert.deepEqual((await storage.getTriggerPollState(toolJobId)).seededResources, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: status-summary.json tracks paused, resumed, and deleted event jobs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-status-event-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: async () => makeJsonResponse([]) });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH Status",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "StatusSummarySecret123456"].join(""),
    });
    const eventJob = await service.saveJob({
      name: "Release Watcher",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", { connectionId: conn.id, resources: ["releases"] }),
      mode: "script",
      script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    const readSummary = () =>
      JSON.parse(readFileSync(join(dir, "status-summary.json"), "utf8")) as { pausedJobs: string[] };

    assert.deepEqual(readSummary().pausedJobs, []);

    // Pause event job -> appears in status-summary.json pausedJobs
    await service.toggleJob(eventJob.id, false);
    assert.deepEqual(readSummary().pausedJobs, ["Release Watcher"]);
    assert.deepEqual((await storage.getStatusSummary()).pausedJobs, ["Release Watcher"]);

    // Resume event job -> removed from pausedJobs
    await service.toggleJob(eventJob.id, true);
    assert.deepEqual(readSummary().pausedJobs, []);

    // Pause again then delete -> removed from pausedJobs
    await service.toggleJob(eventJob.id, false);
    assert.deepEqual(readSummary().pausedJobs, ["Release Watcher"]);
    assert.equal(await service.deleteJob(eventJob.id), true);
    assert.deepEqual(readSummary().pausedJobs, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: deleteJob cleans up trigger-state.json while retaining runs/<id>.jsonl for audit retention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-delete-event-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    let issues: Array<Record<string, unknown>> = [
      { number: 1, title: "Seed", state: "open", updated_at: "2026-12-08T01:00:00Z", user: { login: "alice" } },
    ];
    const mockFetch: TriggerFetchFn = async () => makeJsonResponse(issues);
    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
    });

    const conn = await service.saveTriggerConnection({
      name: "GH Delete",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: ["ghp", "_", "DeleteCleanupSecret123456"].join(""),
    });
    const job = await service.saveJob({
      name: "Delete Cleanup Job",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", { connectionId: conn.id, resources: ["issues"] }),
      mode: "script",
      script: { command: "echo done", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Seed baseline then fire a run
    await poller.pollJobNow(job.id);
    issues = [
      { number: 2, title: "New issue", state: "open", updated_at: "2026-12-08T02:00:00Z", user: { login: "bob" } },
      ...issues,
    ];
    const fired = await poller.pollJobNow(job.id);
    assert.ok(fired.run);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const latest = await storage.getRun(job.id, fired.run.id);
      if (latest && latest.status !== "running") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const statesBefore = JSON.parse(readFileSync(join(dir, "trigger-state.json"), "utf8")) as {
      states: Record<string, unknown>;
    };
    assert.ok(statesBefore.states[job.id], "trigger-state.json must contain job state before deletion");
    assert.equal(existsSync(join(dir, "runs", `${job.id}.jsonl`)), true);

    // Delete job -> removes trigger-state.json entry, preserves runs/<id>.jsonl
    assert.equal(await service.deleteJob(job.id), true);
    const statesAfter = JSON.parse(readFileSync(join(dir, "trigger-state.json"), "utf8")) as {
      states: Record<string, unknown>;
    };
    assert.equal(statesAfter.states[job.id], undefined, "deleteJob must remove job entry from trigger-state.json");
    assert.deepEqual((await storage.getTriggerPollState(job.id)).seededResources, []);
    assert.equal(
      existsSync(join(dir, "runs", `${job.id}.jsonl`)),
      true,
      "deleteJob must keep runs/<id>.jsonl for history retention",
    );
    const retainedRuns = await storage.queryRuns({ jobId: job.id, filter: "all", limit: 10 });
    assert.equal(retainedRuns.runs.length, 1);
    assert.equal(retainedRuns.runs[0]?.id, fired.run.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: connection baseUrl change resets only linked event jobs, provider change and deletion in use are rejected until unlinked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-conn-constraints-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const mockFetch: TriggerFetchFn = async () =>
      makeJsonResponse([
        { number: 1, title: "Seed", state: "open", updated_at: "2026-12-08T01:00:00Z", user: { login: "alice" } },
      ]);
    const fakeConn = {
      connected: false,
      bootstrapError: null,
      async connectNow() {},
      acquirePaseo() {
        throw new Error("unused");
      },
    } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const poller = new TriggerPoller({ storage, runner, fetchImpl: mockFetch });
    const scheduler = new AutomationScheduler(storage, runner, () => {}, poller);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
      triggerPoller: poller,
    });

    const connA = await service.saveTriggerConnection({
      name: "GH Enterprise A",
      provider: "github",
      baseUrl: "https://ghe-a.corp",
      credential: ["ghp", "_", "ConnConstraintSecretA1234"].join(""),
    });
    const connB = await service.saveTriggerConnection({
      name: "GH Enterprise B",
      provider: "github",
      baseUrl: "https://ghe-b.corp",
      credential: ["ghp", "_", "ConnConstraintSecretB1234"].join(""),
    });

    const jobA = await service.saveJob({
      name: "Watcher A",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/a", { connectionId: connA.id, resources: ["issues"] }),
      mode: "script",
      script: { command: "echo a", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const jobB = await service.saveJob({
      name: "Watcher B",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/b", { connectionId: connB.id, resources: ["issues"] }),
      mode: "script",
      script: { command: "echo b", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Seed both event jobs
    assert.equal((await poller.pollJobNow(jobA.id)).initialized, true);
    assert.equal((await poller.pollJobNow(jobB.id)).initialized, true);
    assert.ok((await storage.getJob(jobA.id))?.eventState?.initializedAt);
    assert.ok((await storage.getJob(jobB.id))?.eventState?.initializedAt);

    // 1. Changing connA.baseUrl resets jobA's eventState & trigger-state.json while keeping jobB intact
    await service.saveTriggerConnection({
      id: connA.id,
      name: connA.name,
      provider: connA.provider,
      baseUrl: "https://ghe-a-v2.corp",
    });
    assert.equal((await storage.getJob(jobA.id))?.eventState, undefined);
    assert.deepEqual((await storage.getTriggerPollState(jobA.id)).seededResources, []);
    assert.ok((await storage.getJob(jobB.id))?.eventState?.initializedAt, "unrelated event jobB must keep its eventState");
    assert.deepEqual((await storage.getTriggerPollState(jobB.id)).seededResources, ["issues"]);

    // 2. Changing provider while linked to jobA is rejected
    await assert.rejects(
      () =>
        service.saveTriggerConnection({
          id: connA.id,
          name: connA.name,
          provider: "gitlab",
          baseUrl: "https://gitlab.corp",
        }),
      /不能更改平台类型/,
    );

    // 3. Deleting connA while linked to jobA is rejected
    await assert.rejects(() => service.deleteTriggerConnection(connA.id), /正被 1 个事件任务使用/);

    // 4. Converting jobA from event -> cron unlinks connA so deleting connA now succeeds
    await service.saveJob({
      ...jobA,
      schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
    });
    assert.equal(await service.deleteTriggerConnection(connA.id), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: re-running load after crash between jobs.json write and triggers.json rename does not duplicate invalidJobEntries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-migration-crash-"));
  try {
    const legacyTriggersPayload = {
      version: 1,
      triggers: [
        {
          id: "trg_crash_valid",
          name: "Crash Valid Watcher",
          enabled: true,
          provider: "github",
          connectionId: "conn_1",
          repository: "acme/app",
          resources: ["issues"],
          pollIntervalMinutes: 5,
          filters: DEFAULT_TRIGGER_FILTERS,
          mode: "script",
          script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
          notifyPolicy: "history_only",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        // Invalid entry WITH string id
        { id: "trg_corrupt_with_id", broken: true },
        // Invalid entry WITHOUT string id (falls back to JSON.stringify deduplication)
        { brokenNoId: 42 },
      ],
    };

    // First run migrates triggers.json -> jobs.json and renames triggers.json -> triggers.json.migrated
    writeFileSync(join(dir, "triggers.json"), JSON.stringify(legacyTriggersPayload, null, 2));
    const storage1 = new AutomationStorage(dir);
    await storage1.init();
    assert.equal((await storage1.listJobs()).length, 1);
    assert.equal(existsSync(join(dir, "triggers.json")), false);

    // Simulate a crash between write(jobs.json) and rename(triggers.json):
    // jobs.json already contains migrated valid + invalid entries, AND triggers.json is still on disk.
    writeFileSync(join(dir, "triggers.json"), JSON.stringify(legacyTriggersPayload, null, 2));

    const storage2 = new AutomationStorage(dir);
    await storage2.init();

    // Persist a new job so writeJobsUnlocked flushes jobs + invalidJobEntries to disk
    await storage2.saveJob({
      name: "Post-Crash Job",
      enabled: true,
      mode: "script",
      schedule: { kind: "interval", minutes: 30 },
      script: { command: "echo after", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    const rawJobsFile = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")) as {
      jobs: Array<Record<string, unknown>>;
    };
    const withIdMatches = rawJobsFile.jobs.filter((entry) => entry.id === "trg_corrupt_with_id");
    const noIdMatches = rawJobsFile.jobs.filter((entry) => entry.brokenNoId === 42);
    const validMatches = rawJobsFile.jobs.filter((entry) => entry.id === "trg_crash_valid");

    assert.equal(withIdMatches.length, 1, "invalid entry with string id must not be duplicated");
    assert.equal(noIdMatches.length, 1, "invalid entry without id must not be duplicated");
    assert.equal(validMatches.length, 1, "valid migrated job must not be duplicated");
    assert.equal(rawJobsFile.jobs.length, 4, "expected 2 valid jobs + 2 unique invalid entries");
    assert.equal(existsSync(join(dir, "triggers.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: re-enabling a paused event job via saveJob clears stale eventState.lastPollError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-reenable-clear-err-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const conn = await storage.saveTriggerConnection({
      name: "GitHub",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_test_token_1234",
    });

    const created = await storage.saveJob({
      name: "Flaky Watcher",
      enabled: false,
      schedule: makeEventSchedule("github", "acme/app", { connectionId: conn.id, resources: ["issues"] }),
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Seed stale eventState including lastPollError while paused
    const withError = await storage.updateJobFields(created.id, (cur) => ({
      ...cur,
      eventState: {
        initializedAt: "2026-12-08T01:00:00.000Z",
        lastPolledAt: "2026-12-08T02:00:00.000Z",
        lastEventAt: "2026-12-08T01:30:00.000Z",
        lastPollError: "HTTP 502 Bad Gateway",
      },
    }));
    assert.equal(withError?.eventState?.lastPollError, "HTTP 502 Bad Gateway");

    // Saving while still paused preserves eventState.lastPollError
    const stillPaused = await storage.saveJob({
      ...withError!,
      name: "Flaky Watcher Renamed",
      enabled: false,
    });
    assert.equal(stillPaused.eventState?.lastPollError, "HTTP 502 Bad Gateway");

    // Re-enabling via saveJob clears lastPollError while keeping other eventState timestamps intact
    const reEnabled = await storage.saveJob({
      ...stillPaused,
      enabled: true,
    });
    assert.deepEqual(reEnabled.eventState, {
      initializedAt: "2026-12-08T01:00:00.000Z",
      lastPolledAt: "2026-12-08T02:00:00.000Z",
      lastEventAt: "2026-12-08T01:30:00.000Z",
      lastPollError: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: atomic connection referential integrity across concurrent saveJob / updateEventJobFromFlat vs connection delete/provider change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-conn-ref-integrity-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const fakeConn = { connected: false, bootstrapError: null } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    // 1. Storage-level invariant rejects dangling connectionId and mismatched provider directly
    await assert.rejects(
      () =>
        storage.saveJob({
          name: "Dangling Storage Event",
          enabled: true,
          schedule: makeEventSchedule("github", "acme/app", { connectionId: "conn_missing" }),
          mode: "script",
          script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
          notifyPolicy: "history_only",
        }),
      /关联的平台连接不存在/,
    );

    const conn1 = await service.saveTriggerConnection({
      name: "GH 1",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_conn1_secret",
    });
    await assert.rejects(
      () =>
        storage.saveJob({
          name: "Mismatched Storage Event",
          enabled: true,
          schedule: makeEventSchedule("gitlab", "acme/app", { connectionId: conn1.id }),
          mode: "script",
          script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
          notifyPolicy: "history_only",
        }),
      /平台.*不一致/,
    );

    // 2. Concurrent deleteTriggerConnection vs service.saveJob (create): exactly one succeeds, no dangling ref
    const [del1, save1] = await Promise.allSettled([
      service.deleteTriggerConnection(conn1.id),
      service.saveJob({
        name: "Race Save Event",
        enabled: true,
        schedule: makeEventSchedule("github", "acme/app", { connectionId: conn1.id }),
        mode: "script",
        script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
        notifyPolicy: "history_only",
      }),
    ]);
    assert.equal(del1.status === "fulfilled" && save1.status === "fulfilled", false, "delete and save must never both succeed");
    assert.equal(del1.status === "fulfilled" || save1.status === "fulfilled", true, "exactly one operation should win");

    // 3. Concurrent deleteTriggerConnection vs updateEventJobFromFlat: never commits dangling connectionId
    const conn2 = await service.saveTriggerConnection({
      name: "GH 2",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_conn2_secret",
    });
    const cronJob = await service.saveJob({
      name: "Cron To Event Race",
      enabled: true,
      schedule: { kind: "interval", minutes: 30 },
      mode: "script",
      script: { command: "echo ok", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const [del2, upd2] = await Promise.allSettled([
      service.deleteTriggerConnection(conn2.id),
      service.updateEventJobFromFlat(cronJob.id, {
        connectionId: conn2.id,
        repository: "acme/app",
        resources: ["issues"],
      }),
    ]);
    assert.equal(del2.status === "fulfilled" && upd2.status === "fulfilled", false, "delete and updateEventJobFromFlat must never both succeed");
    assert.equal(del2.status === "fulfilled" || upd2.status === "fulfilled", true, "exactly one operation should win");

    // 4. Concurrent provider change on connection vs service.saveJob (create): never commits mismatched provider
    const conn3 = await service.saveTriggerConnection({
      name: "Switchable Conn",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_conn3_secret",
    });
    const [changeProvider, save3] = await Promise.allSettled([
      service.saveTriggerConnection({
        id: conn3.id,
        name: "Switchable Conn",
        provider: "gitlab",
        baseUrl: "https://gitlab.com/api/v4",
      }),
      service.saveJob({
        name: "Race Provider Event",
        enabled: true,
        schedule: makeEventSchedule("github", "acme/app", { connectionId: conn3.id }),
        mode: "script",
        script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
        notifyPolicy: "history_only",
      }),
    ]);
    assert.equal(
      changeProvider.status === "fulfilled" && save3.status === "fulfilled",
      false,
      "provider change and github event job save must never both succeed",
    );
    assert.equal(changeProvider.status === "fulfilled" || save3.status === "fulfilled", true);

    // Final invariant check across entire persisted state
    const connsById = new Map((await storage.listTriggerConnections()).map((c) => [c.id, c]));
    for (const job of await storage.listJobs()) {
      if (job.schedule.kind !== "event") continue;
      const conn = connsById.get(job.schedule.connectionId);
      assert.ok(conn, `event job ${job.id} must reference an existing connection`);
      assert.equal(conn.provider, job.schedule.provider, `event job ${job.id} provider must match its connection`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: runner.launchJob auto-disables manual run after event->once switch and skips trigger run after retargeting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-runner-resolve-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const fakeConn = { connected: false, bootstrapError: null } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    const connA = await service.saveTriggerConnection({
      name: "GitHub A",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_a_secret",
    });
    const connB = await service.saveTriggerConnection({
      name: "GitHub B",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_b_secret",
    });
    const connGitea = await service.saveTriggerConnection({
      name: "Gitea C",
      provider: "gitea",
      baseUrl: "https://git.example.com/api/v1",
      credential: "gitea_c_secret",
    });

    // Part 1: Stale event job snapshot passed to manual launch after concurrent switch to enabled `once` job
    const eventJob = await service.saveJob({
      name: "Switchable Job",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/app", { connectionId: connA.id }),
      mode: "script",
      script: { command: "echo manual-ran", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    await service.saveJob({
      ...eventJob,
      enabled: true,
      schedule: { kind: "once", at: futureIso },
    });

    const manualRun = await runner.launchJob(eventJob, "manual", new Date());
    assert.ok(manualRun);
    await runner.cancelAll();
    const afterManual = await storage.getJob(eventJob.id);
    assert.equal(afterManual?.schedule.kind, "once");
    assert.equal(afterManual?.enabled, false, "manual launch must auto-disable once job even when caller passed stale event snapshot");

    // Part 2: Trigger launch skips if repository, connectionId, or provider changed since poll committed
    const watchedJob = await service.saveJob({
      name: "Retargeted Watcher",
      enabled: true,
      schedule: makeEventSchedule("github", "acme/old-repo", { connectionId: connA.id }),
      mode: "script",
      script: { command: "echo trigger-ran", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // 2a. Repository retargeted
    await service.saveJob({
      ...watchedJob,
      schedule: makeEventSchedule("github", "acme/new-repo", { connectionId: connA.id }),
    });
    assert.equal(await runner.launchJob(watchedJob, "trigger", new Date()), null, "must skip trigger launch when repository changed");

    // 2b. Connection retargeted (same repo & provider, different connectionId)
    await service.saveJob({
      ...watchedJob,
      schedule: makeEventSchedule("github", "acme/old-repo", { connectionId: connB.id }),
    });
    assert.equal(await runner.launchJob(watchedJob, "trigger", new Date()), null, "must skip trigger launch when connectionId changed");

    // 2c. Provider retargeted (same repo, different provider/connection)
    await service.saveJob({
      ...watchedJob,
      schedule: makeEventSchedule("gitea", "acme/old-repo", { connectionId: connGitea.id }),
    });
    assert.equal(await runner.launchJob(watchedJob, "trigger", new Date()), null, "must skip trigger launch when provider changed");

    const runsBeforeRestore = await storage.queryRuns({ jobId: watchedJob.id, filter: "all", limit: 10 });
    assert.equal(runsBeforeRestore.runs.length, 0, "no runs should be recorded for retargeted trigger launches");

    // 2d. Restoring original target allows trigger launch to proceed
    await service.saveJob({
      ...watchedJob,
      schedule: makeEventSchedule("github", "acme/old-repo", { connectionId: connA.id }),
    });
    const launched = await runner.launchJob(watchedJob, "trigger", new Date());
    assert.ok(launched, "matching event target should launch normally");
    await runner.cancelAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: server saveJob & updateJobFromFlat reject switching paused event/cron jobs to past once timestamp while allowing paused once edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-past-once-parity-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const fakeConn = { connected: false, bootstrapError: null } as unknown as DaemonConnectionManager;
    const runner = new AutomationRunner(storage, fakeConn, new AutomationAgentTools(), new DefaultNotificationDispatcher(), () => {});
    const scheduler = new AutomationScheduler(storage, runner);
    const service = new AutomationService({
      storage,
      runner,
      scheduler,
      connection: fakeConn,
      notifier: new DefaultNotificationDispatcher(),
      notifySubscribers: () => {},
    });

    const pastIso = "2020-01-01T00:00:00Z";
    const conn = await service.saveTriggerConnection({
      name: "GitHub",
      provider: "github",
      baseUrl: "https://api.github.com",
      credential: "ghp_past_once_secret",
    });

    const pausedEvent = await service.saveJob({
      name: "Paused Event",
      enabled: false,
      schedule: makeEventSchedule("github", "acme/app", { connectionId: conn.id }),
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const pausedCron = await service.saveJob({
      name: "Paused Cron",
      enabled: false,
      schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "Asia/Shanghai" },
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });
    const pausedOnce = await service.saveJob({
      name: "Paused Once",
      enabled: false,
      schedule: { kind: "once", at: pastIso },
      mode: "script",
      script: { command: "echo hi", timeoutMs: 10_000, skipExitCodes: [2], skipOnEmptyOutput: true },
      notifyPolicy: "history_only",
    });

    // Converting paused event/cron jobs to a past once timestamp must be rejected via both saveJob and updateJobFromFlat
    await assert.rejects(
      () => service.saveJob({ ...pausedEvent, schedule: { kind: "once", at: pastIso } }),
      /未来/,
    );
    await assert.rejects(
      () => service.saveJob({ ...pausedCron, schedule: { kind: "once", at: pastIso } }),
      /未来/,
    );
    await assert.rejects(
      () => service.updateJobFromFlat(pausedEvent.id, { scheduleKind: "once", runAt: pastIso }),
      /未来/,
    );
    await assert.rejects(
      () => service.updateJobFromFlat(pausedCron.id, { scheduleKind: "once", runAt: pastIso }),
      /未来/,
    );

    // Editing an already-paused once job keeps working while paused, and re-enabling with past timestamp is still rejected
    const editedViaSave = await service.saveJob({ ...pausedOnce, name: "Paused Once Renamed" });
    assert.equal(editedViaSave.name, "Paused Once Renamed");
    assert.deepEqual(editedViaSave.schedule, { kind: "once", at: pastIso });

    const editedViaFlat = await service.updateJobFromFlat(pausedOnce.id, { name: "Paused Once Flat Renamed" });
    assert.equal(editedViaFlat.job.name, "Paused Once Flat Renamed");
    assert.deepEqual(editedViaFlat.job.schedule, { kind: "once", at: pastIso });

    await assert.rejects(
      () => service.saveJob({ ...editedViaFlat.job, enabled: true }),
      /未来/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
