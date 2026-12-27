import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import test from "node:test";
import vm from "node:vm";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginLaunchWrap, PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildFormState,
  composeValidatedDraft,
  snapshotDraft,
} from "../client/components/draft-helpers";
import { AutomationAgentTools } from "../server/agent-tools";
import { CleanLaunchManager, WINDOWS_CLEAN_LAUNCH_SCRIPT } from "../server/clean-launch";
import { validateJobDraft, type AutomationService } from "../server/service";
import { AutomationStorage } from "../server/storage";
import {
  buildCleanLaunchArgv,
  getCleanLaunchSupportLevel,
  resolveCleanLaunchProfile,
} from "../shared/clean-launch";
import {
  AUTOMATION_JOB_LABEL,
  AUTOMATION_RUN_LABEL,
  AUTOMATION_SESSION_MODE_LABEL,
  DEFAULT_PLUGIN_SETTINGS,
  hasPersistentSessionConfigChanged,
  resolveEffectiveCleanLaunch,
} from "../shared/schema";

test("buildCleanLaunchArgv rewrites pi, omp, antigravity, devin, and claude idempotently and skips probes", () => {
  const devinCfg = "/tmp/empty-devin-config.json";

  // Pi: injects all clean flags while keeping Paseo's explicit --extension bridge.
  const pi = buildCleanLaunchArgv({
    providerHint: "pi",
    command: "/usr/local/bin/pi",
    args: ["--mode", "rpc", "--extension", "/paseo/host-tools.ts"],
  });
  assert.equal(pi.matchedProfile, "pi");
  assert.deepEqual(pi.args, [
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--mode",
    "rpc",
    "--extension",
    "/paseo/host-tools.ts",
  ]);

  // Pi with --mcp-config omits --no-mcp and respects short aliases.
  const piExisting = buildCleanLaunchArgv({
    providerHint: "pi-fast",
    command: "pi",
    args: ["-ne", "-ns", "--mcp-config", "/tmp/mcp.json", "--mode", "rpc"],
  });
  assert.deepEqual(piExisting.appliedFlags, ["--no-prompt-templates", "--no-themes"]);

  // OMP
  const omp = buildCleanLaunchArgv({
    providerHint: "omp",
    command: "omp",
    args: ["--mode", "rpc"],
  });
  assert.deepEqual(omp.args, ["--no-skills", "--no-title", "--mode", "rpc"]);

  // Antigravity ACP
  const agy = buildCleanLaunchArgv({
    providerHint: "antigravity",
    command: "agy",
    args: ["acp", "--stdio"],
  });
  assert.deepEqual(agy.args, ["acp", "--include-default-customizations=false", "--stdio"]);

  // Devin ACP: --config before `acp`, --process-model after `acp`
  const devin = buildCleanLaunchArgv({
    providerHint: "devin",
    command: "devin",
    args: ["acp", "--model", "opus"],
    devinEmptyConfigPath: devinCfg,
  });
  assert.deepEqual(devin.args, [
    "--config",
    devinCfg,
    "acp",
    "--process-model",
    "in-process",
    "--model",
    "opus",
  ]);

  // Custom provider ID falls back to command basename
  const customDevin = buildCleanLaunchArgv({
    providerHint: "my-custom-acp",
    command: "/Users/me/.local/bin/devin",
    args: ["acp"],
    devinEmptyConfigPath: devinCfg,
  });
  assert.equal(customDevin.matchedProfile, "devin");
  assert.deepEqual(customDevin.args, ["--config", devinCfg, "acp", "--process-model", "in-process"]);

  // Claude
  const claude = buildCleanLaunchArgv({
    providerHint: "claude",
    command: "/opt/bin/claude",
    args: ["--output-format", "stream-json"],
  });
  assert.deepEqual(claude.args, ["--output-format", "stream-json", "--disable-slash-commands"]);

  // Version & help probes MUST pass through untouched
  for (const probe of [["--version"], ["-v"], ["-V"], ["--help"], ["acp", "--help"]]) {
    const res = buildCleanLaunchArgv({
      providerHint: "claude",
      command: "claude",
      args: probe,
      devinEmptyConfigPath: devinCfg,
    });
    assert.equal(res.skippedReason, "probe");
    assert.deepEqual(res.args, probe);
  }

  // Support levels
  assert.equal(getCleanLaunchSupportLevel("pi", true), "full");
  assert.equal(getCleanLaunchSupportLevel("antigravity", true), "partial");
  assert.equal(getCleanLaunchSupportLevel("devin", true), "partial");
  assert.equal(getCleanLaunchSupportLevel("pi", false), "passthrough");
  assert.equal(resolveCleanLaunchProfile("codex"), null);
});

test("CleanLaunchManager POSIX and Windows wrappers execute and preserve exact argv boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-clean-wrap-"));
  try {
    // Helper executable that prints its received argv as JSON.
    const echoScript = join(dir, "echo-argv.mjs");
    writeFileSync(
      echoScript,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(echoScript, 0o755);

    const trickyArg = `hello "world" 'a' * $HOME\nline2`;

    // 1. Test POSIX wrapper (when on macOS/Linux)
    if (process.platform !== "win32") {
      const posixMgr = new CleanLaunchManager({ dataDir: dir, platform: "darwin" });
      const assets = await posixMgr.ensureReady();
      assert.deepEqual(JSON.parse(readFileSync(assets.devinEmptyConfigPath, "utf8")), { hooks: {} });

      const runPosix = async (providerId: string, args: string[]) => {
        const built = await posixMgr.buildLaunchWrap(providerId);
        assert.ok(built.wrap, `expected POSIX wrap for ${providerId}`);
        const [exe, ...wrapArgs] = built.wrap;
        const out = execFileSync(exe, [...wrapArgs, echoScript, ...args], { encoding: "utf8" });
        return JSON.parse(out) as string[];
      };

      assert.deepEqual(
        await runPosix("pi", ["--mode", "rpc", "--extension", "/path/with space/ext.ts", trickyArg]),
        [
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-mcp",
          "--mode",
          "rpc",
          "--extension",
          "/path/with space/ext.ts",
          trickyArg,
        ],
      );

      assert.deepEqual(await runPosix("antigravity", ["acp", "--stdio", trickyArg]), [
        "acp",
        "--include-default-customizations=false",
        "--stdio",
        trickyArg,
      ]);

      assert.deepEqual(await runPosix("devin", ["acp", "--model", "opus", trickyArg]), [
        "--config",
        assets.devinEmptyConfigPath,
        "acp",
        "--process-model",
        "in-process",
        "--model",
        "opus",
        trickyArg,
      ]);

      assert.deepEqual(await runPosix("claude", ["--version"]), ["--version"]);
      assert.deepEqual(await runPosix("unknown-provider", ["run", trickyArg]), ["run", trickyArg]);
    }

    // 2. Test Windows wrapper script logic directly via current Node runtime
    const winMgr = new CleanLaunchManager({
      dataDir: join(dir, "win"),
      platform: "win32",
      resolveWindowsNode: () => process.execPath,
    });
    const winAssets = await winMgr.ensureReady();
    const winDevinWrap = await winMgr.buildLaunchWrap("devin");
    assert.ok(winDevinWrap.wrap);
    const [winExe, ...winWrapArgs] = winDevinWrap.wrap;
    const winOut = execFileSync(winExe, [...winWrapArgs, process.execPath, echoScript, "acp", "--model", "opus"], {
      encoding: "utf8",
    });
    // Note: when command is process.execPath, `echoScript` is args[0] and `acp` is args[1].
    const winParsed = JSON.parse(winOut) as string[];
    assert.deepEqual(winParsed, [
      "--config",
      winAssets.devinEmptyConfigPath,
      "acp",
      "--process-model",
      "in-process",
      "--model",
      "opus",
    ]);

    // 3. Verify Windows .cmd/.bat handling (direct path, PATH/PATHEXT lookup, .exe passthrough, newline rejection)
    const runWinScriptSimulated = (options: {
      argv: string[];
      env?: Record<string, string>;
      existingFiles?: ReadonlySet<string>;
    }) => {
      const spawns: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
      let exitCode: number | null = null;
      let stderr = "";
      const fakeProcess = {
        platform: "win32",
        argv: ["node.exe", "clean-launch.cjs", ...options.argv],
        env: options.env ?? { ComSpec: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        pid: 12345,
        on: () => {},
        kill: () => {},
        stderr: { write: (s: string) => { stderr += s; } },
        exit: (code: number) => {
          exitCode = code;
          throw new Error(`__EXIT_${code}__`);
        },
      };
      const fakeRequire = (id: string) => {
        if (id === "node:child_process") {
          return {
            spawn(cmd: string, args: string[], opts: Record<string, unknown>) {
              spawns.push({ cmd, args: Array.from(args), opts: { ...opts } });
              return { on: () => {}, kill: () => {} };
            },
          };
        }
        if (id === "node:fs") {
          return {
            statSync(p: string) {
              if (options.existingFiles?.has(p)) return { isFile: () => true };
              throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            },
          };
        }
        if (id === "node:path") return win32Path;
        throw new Error(`Unexpected require: ${id}`);
      };
      try {
        vm.runInNewContext(WINDOWS_CLEAN_LAUNCH_SCRIPT, { require: fakeRequire, process: fakeProcess });
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("__EXIT_"))) throw error;
      }
      return { spawns, exitCode, stderr };
    };

    // 3a. Explicit .cmd path with spaces & metacharacters runs through cmd.exe /d /s /c with windowsVerbatimArguments
    const cmdDirect = runWinScriptSimulated({
      argv: ["pi", "", "C:\\Program Files\\nodejs\\pi.cmd", "--mode", "rpc", "--extension", "C:\\My Tools\\host & ext.ts", 'say "hi" & calc'],
    });
    assert.equal(cmdDirect.exitCode, null);
    assert.equal(cmdDirect.spawns.length, 1);
    assert.equal(cmdDirect.spawns[0]!.cmd, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(cmdDirect.spawns[0]!.opts.shell, false);
    assert.equal(cmdDirect.spawns[0]!.opts.windowsVerbatimArguments, true);
    assert.deepEqual(cmdDirect.spawns[0]!.args.slice(0, 3), ["/d", "/s", "/c"]);
    const cmdLine = cmdDirect.spawns[0]!.args[3]!;
    assert.ok(cmdLine.startsWith('""C:\\Program Files\\nodejs\\pi.cmd" --no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp --mode rpc --extension '));
    assert.ok(cmdLine.includes('^"C:\\My^ Tools\\host^ ^&^ ext.ts^"'));
    assert.ok(cmdLine.includes('^^^"say^^^ \\^^^"hi\\^^^"^^^ ^^^&^^^ calc^^^"'));

    // 3b. Bare command resolved via PATH + PATHEXT to a .cmd shim runs through cmd.exe
    const cmdBare = runWinScriptSimulated({
      argv: ["claude", "", "claude", "--output-format", "stream-json"],
      env: {
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        PATH: "C:\\Users\\me\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      existingFiles: new Set(["C:\\Users\\me\\AppData\\Roaming\\npm\\claude.CMD"]),
    });
    assert.equal(cmdBare.exitCode, null);
    assert.equal(cmdBare.spawns.length, 1);
    assert.equal(cmdBare.spawns[0]!.cmd, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(cmdBare.spawns[0]!.opts.windowsVerbatimArguments, true);
    assert.equal(
      cmdBare.spawns[0]!.args[3],
      '"C:\\Users\\me\\AppData\\Roaming\\npm\\claude.CMD --output-format stream-json --disable-slash-commands"',
    );

    // 3c. Native .exe runs directly without cmd.exe
    const exeDirect = runWinScriptSimulated({
      argv: ["antigravity", "", "C:\\Tools\\agy.exe", "acp", "--stdio"],
    });
    assert.equal(exeDirect.exitCode, null);
    assert.equal(exeDirect.spawns.length, 1);
    assert.equal(exeDirect.spawns[0]!.cmd, "C:\\Tools\\agy.exe");
    assert.deepEqual(exeDirect.spawns[0]!.args, ["acp", "--include-default-customizations=false", "--stdio"]);
    assert.equal(exeDirect.spawns[0]!.opts.shell, false);
    assert.equal(exeDirect.spawns[0]!.opts.windowsVerbatimArguments, undefined);

    // 3d. Line break in batch arg exits cleanly with 127
    const cmdNewline = runWinScriptSimulated({
      argv: ["claude", "", "C:\\Tools\\claude.bat", "line1\nline2"],
    });
    assert.equal(cmdNewline.exitCode, 127);
    assert.equal(cmdNewline.spawns.length, 0);
    assert.match(cmdNewline.stderr, /line break/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AutomationAgentTools attaches deterministic launch wrap only for opted-in automation runs and never conflicts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-hook-wrap-"));
  try {
    type HookHandler = (
      payload: {
        request: {
          purpose: "interactive" | "history";
          provider: string;
          background?: boolean;
          agentId?: string;
          labels?: Record<string, string>;
          tools: unknown[];
          wrap?: PluginLaunchWrap;
        };
      },
      context: { paseo: PaseoApi },
    ) => Promise<
      | {
          tools?: Array<{ name: string }>;
          wrap?: PluginLaunchWrap;
        }
      | undefined
    >;

    let hook: HookHandler | null = null;
    const fakeServer = {
      addHook(name: string, handler: HookHandler) {
        assert.equal(name, "agent.open.before");
        hook = handler;
        return () => {};
      },
    } as unknown as PluginServerContext;

    const cleanLaunch = new CleanLaunchManager({
      dataDir: dir,
      platform: "darwin",
    });
    await cleanLaunch.ensureReady();

    const stubService = {
      async getSettings() {
        return { ...DEFAULT_PLUGIN_SETTINGS, exposeToAgents: true };
      },
      async getJobDetail(jobId: string) {
        if (jobId !== "job_reuse_clean") return null;
        return {
          job: {
            id: "job_reuse_clean",
            mode: "agent",
            notifyPolicy: "history_only",
            persistentAgentId: "agt_reuse_clean",
            agent: {
              prompt: "Check status",
              sessionMode: "reuse_own",
              silentWhenIdle: false,
              cleanLaunch: true,
              timeoutMs: 30_000,
            },
          },
        };
      },
    } as unknown as AutomationService;

    const fakePaseo = {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "pi", launchWrap: true },
              { provider: "mock", launchWrap: false },
            ],
          };
        },
      },
    } as unknown as PaseoApi;

    const tools = new AutomationAgentTools();
    tools.install(fakeServer, { service: stubService, cleanLaunch });
    assert.ok(hook);
    const invoke = hook as HookHandler;

    // 1. Fresh run with cleanLaunch + launchWrapSupported: true -> sets deterministic wrap
    tools.registerRun("run_clean_1", {
      silentWhenIdle: false,
      cleanLaunch: { enabled: true, launchWrapSupported: true },
    });
    const res1 = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "pi",
          labels: { [AUTOMATION_JOB_LABEL]: "job_1", [AUTOMATION_RUN_LABEL]: "run_clean_1" },
          tools: [],
        },
      },
      { paseo: fakePaseo },
    );
    const res2 = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "pi",
          labels: { [AUTOMATION_JOB_LABEL]: "job_1", [AUTOMATION_RUN_LABEL]: "run_clean_1" },
          tools: [],
        },
      },
      { paseo: fakePaseo },
    );
    assert.ok(res1?.wrap);
    assert.equal(res1.wrap[0], "/bin/sh");
    assert.deepEqual(res1.wrap, res2?.wrap, "wrap must stay deterministic across reopens");
    assert.match(tools.getCleanLaunchNote("run_clean_1") ?? "", /^enabled \(pi:/);

    // 2. Existing wrap from another plugin MUST NOT be overwritten
    const foreignWrap: PluginLaunchWrap = ["/usr/bin/env", "OTHER=1"];
    const resConflict = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "pi",
          labels: { [AUTOMATION_JOB_LABEL]: "job_1", [AUTOMATION_RUN_LABEL]: "run_clean_1" },
          tools: [],
          wrap: foreignWrap,
        },
      },
      { paseo: fakePaseo },
    );
    assert.deepEqual(resConflict?.wrap, foreignWrap);
    assert.match(tools.getCleanLaunchNote("run_clean_1") ?? "", /already set by another plugin/);
    tools.clearRun("run_clean_1");

    // 3. Provider without launchWrap support -> gracefully skips wrap
    tools.registerRun("run_no_wrap", {
      silentWhenIdle: false,
      cleanLaunch: { enabled: true, launchWrapSupported: false },
    });
    const resUnsupported = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "mock",
          labels: { [AUTOMATION_JOB_LABEL]: "job_2", [AUTOMATION_RUN_LABEL]: "run_no_wrap" },
          tools: [],
        },
      },
      { paseo: fakePaseo },
    );
    assert.equal(resUnsupported?.wrap, undefined);
    assert.match(tools.getCleanLaunchNote("run_no_wrap") ?? "", /does not advertise launchWrap/);
    tools.clearRun("run_no_wrap");

    // 4. Idle reopened persistent reuse_own session with cleanLaunch: true gets wrap from job lookup
    const resReuse = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "pi",
          agentId: "agt_reuse_clean",
          labels: {
            [AUTOMATION_JOB_LABEL]: "job_reuse_clean",
            [AUTOMATION_SESSION_MODE_LABEL]: "persistent",
          },
          tools: [],
        },
      },
      { paseo: fakePaseo },
    );
    assert.deepEqual(resReuse?.wrap, res1.wrap);

    // 5. Interactive foreground session NEVER gets clean-launch wrap
    const resInteractive = await invoke(
      {
        request: {
          purpose: "interactive",
          provider: "pi",
          background: false,
          labels: {},
          tools: [],
        },
      },
      { paseo: fakePaseo },
    );
    assert.equal(resInteractive?.wrap, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanLaunch validation, persistent session reset, and draft-helpers round-trip", async () => {
  // Rejects existing_agent + cleanLaunch
  assert.throws(
    () =>
      validateJobDraft({
        name: "Invalid Clean Existing",
        enabled: true,
        mode: "agent",
        schedule: { kind: "interval", minutes: 60 },
        notifyPolicy: "history_only",
        agent: {
          prompt: "Hi",
          sessionMode: "existing_agent",
          targetAgentId: "agt_123",
          silentWhenIdle: false,
          cleanLaunch: true,
          timeoutMs: 30_000,
        },
      }),
    /existing_agent.*cleanLaunch/,
  );

  // resolveEffectiveCleanLaunch defaults true for fresh/reuse_own, respects explicit false, and stays false for existing_agent
  assert.equal(
    resolveEffectiveCleanLaunch({
      mode: "agent",
      agent: { prompt: "x", silentWhenIdle: false, timeoutMs: 30_000 },
    }),
    true,
  );
  assert.equal(
    resolveEffectiveCleanLaunch({
      mode: "agent",
      agent: { prompt: "x", silentWhenIdle: false, timeoutMs: 30_000, cleanLaunch: false },
    }),
    false,
  );
  assert.equal(
    resolveEffectiveCleanLaunch({
      mode: "agent",
      agent: { prompt: "x", silentWhenIdle: false, timeoutMs: 30_000, cleanLaunch: true },
    }),
    true,
  );
  assert.equal(
    resolveEffectiveCleanLaunch({
      mode: "agent",
      agent: {
        prompt: "x",
        sessionMode: "existing_agent",
        targetAgentId: "agt_1",
        silentWhenIdle: false,
        timeoutMs: 30_000,
        cleanLaunch: true,
      },
    }),
    false,
  );

  // Toggling cleanLaunch invalidates reuse_own persistent session (undefined and true are both effectively enabled)
  assert.equal(
    hasPersistentSessionConfigChanged(
      { cwd: "/repo", provider: "pi", silentWhenIdle: false },
      { cwd: "/repo", provider: "pi", silentWhenIdle: false, cleanLaunch: true },
    ),
    false,
  );
  assert.equal(
    hasPersistentSessionConfigChanged(
      { cwd: "/repo", provider: "pi", silentWhenIdle: false },
      { cwd: "/repo", provider: "pi", silentWhenIdle: false, cleanLaunch: false },
    ),
    true,
  );
  assert.equal(
    hasPersistentSessionConfigChanged(
      { cwd: "/repo", provider: "pi", silentWhenIdle: false, cleanLaunch: false },
      { cwd: "/repo", provider: "pi", silentWhenIdle: false, cleanLaunch: true },
    ),
    true,
  );

  // Storage resets persistentAgentId when cleanLaunch toggles
  const dir = mkdtempSync(join(tmpdir(), "paseo-auto-clean-reset-"));
  try {
    const storage = new AutomationStorage(dir);
    await storage.init();
    const created = await storage.saveJob({
      name: "Persistent Clean Job",
      enabled: true,
      mode: "agent",
      schedule: { kind: "interval", minutes: 60 },
      notifyPolicy: "history_only",
      agent: {
        prompt: "Check",
        provider: "pi",
        sessionMode: "reuse_own",
        silentWhenIdle: false,
        cleanLaunch: false,
        timeoutMs: 30_000,
      },
    });
    await storage.updateJobFields(created.id, (cur) => ({ ...cur, persistentAgentId: "agt_bound_1" }));
    const updated = await storage.saveJob({
      ...created,
      agent: { ...created.agent!, cleanLaunch: true },
    });
    assert.equal(updated.persistentAgentId, null);
    assert.equal(updated.agent?.cleanLaunch, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // draft-helpers round-trip & masking
  const baseValues = buildFormState(null, "Asia/Shanghai", []);
  assert.equal(baseValues.agentCleanLaunch, true);
  const existingA = { ...baseValues, mode: "agent" as const, agentSessionMode: "existing_agent" as const, agentCleanLaunch: false };
  const existingB = { ...existingA, agentCleanLaunch: true };
  assert.equal(
    snapshotDraft(existingA),
    snapshotDraft(existingB),
    "agentCleanLaunch must be masked in existing_agent mode to avoid false dirty state",
  );

  const composed = composeValidatedDraft(
    {
      ...baseValues,
      name: "Clean Pi Job",
      mode: "agent",
      agentPrompt: "Run checks",
      agentProvider: "pi",
      agentSessionMode: "fresh",
      agentCleanLaunch: true,
    },
    null,
    {
      connections: [],
      defaultTimeZone: "Asia/Shanghai",
      t: ((k: string) => k) as Parameters<typeof composeValidatedDraft>[2]["t"],
      locale: "en",
    },
  );
  assert.equal(composed.ok, true);
  if (composed.ok) {
    assert.equal(composed.draft.agent?.cleanLaunch, true);
  }

  const composedOff = composeValidatedDraft(
    {
      ...baseValues,
      name: "Non-Clean Pi Job",
      mode: "agent",
      agentPrompt: "Run checks",
      agentProvider: "pi",
      agentSessionMode: "fresh",
      agentCleanLaunch: false,
    },
    null,
    {
      connections: [],
      defaultTimeZone: "Asia/Shanghai",
      t: ((k: string) => k) as Parameters<typeof composeValidatedDraft>[2]["t"],
      locale: "en",
    },
  );
  assert.equal(composedOff.ok, true);
  if (composedOff.ok) {
    assert.equal(composedOff.draft.agent?.cleanLaunch, false);
  }
});
