import type { PaseoApi } from "@getpaseo/client";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import { AutomationAgentTools } from "./server/agent-tools";
import { CleanLaunchManager } from "./server/clean-launch";
import { DaemonConnectionManager } from "./server/connection";
import { DefaultNotificationDispatcher, PaseoNotifierChannel } from "./server/notifier";
import { AutomationRunner } from "./server/runner";
import { AutomationScheduler } from "./server/scheduler";
import { AutomationService } from "./server/service";
import { AutomationStorage } from "./server/storage";
import { TriggerPoller } from "./server/trigger-poller";
import {
  automationsWatchSub,
  cancelRunRpc,
  deleteJobRpc,
  deleteTriggerConnectionRpc,
  getRunLogRpc,
  getSnapshotRpc,
  listRunsRpc,
  markRunsReadRpc,
  pollJobNowRpc,
  resetJobSessionRpc,
  runJobNowRpc,
  saveJobRpc,
  saveTriggerConnectionRpc,
  testNotificationRpc,
  testTriggerConnectionRpc,
  toggleJobRpc,
  updateSettingsRpc,
} from "./shared/rpc";
import type { AutomationWatchEvent } from "./shared/schema";

export default function contribute(server: PluginServerContext) {
  const storage = new AutomationStorage();
  const cleanLaunch = new CleanLaunchManager({ dataDir: storage.getDataDir() });
  const connection = new DaemonConnectionManager();
  const serverPaseo = (server as PluginServerContext & { paseo?: PaseoApi }).paseo ?? null;
  if (serverPaseo) {
    connection.attach(serverPaseo);
  }
  const attachLegacyPaseo = serverPaseo
    ? undefined
    : (paseo: PaseoApi) => connection.attach(paseo);
  const notifier = new DefaultNotificationDispatcher();
  const paseoNotifier = new PaseoNotifierChannel(server.notifications);
  notifier.register(paseoNotifier);
  const agentTools = new AutomationAgentTools();

  const subscribers = new Set<(event: AutomationWatchEvent) => void>();

  const buildWatchEvent = async (reason: string): Promise<AutomationWatchEvent> => ({
    type: "updated",
    reason,
    ...(await storage.getUnreadFailureAndRunningCounts()),
    timestamp: new Date().toISOString(),
  });

  const notifySubscribers = (reason: string) => {
    if (subscribers.size === 0) return;
    void buildWatchEvent(reason)
      .then((event) => {
        for (const push of subscribers) push(event);
      })
      .catch(() => {});
  };

  const runner = new AutomationRunner(
    storage,
    connection,
    agentTools,
    notifier,
    notifySubscribers,
  );
  const triggerPoller = new TriggerPoller({
    storage,
    runner,
    onChanged: notifySubscribers,
  });
  const scheduler = new AutomationScheduler(storage, runner, notifySubscribers, triggerPoller);
  const service = new AutomationService({
    storage,
    runner,
    scheduler,
    connection,
    notifier,
    paseoNotifier,
    notifySubscribers,
    triggerPoller,
  });

  const ready = storage.init().then(async () => {
    await cleanLaunch.ensureReady().catch((error) => {
      console.error("[paseo-automations] Failed to prepare clean-launch wrapper assets:", error);
    });
    connection.start();
    scheduler.start();
  });
  ready.catch((error) => {
    console.error("[paseo-automations] Initialization failed:", error);
  });

  const removeAgentToolsHook = agentTools.install(server, {
    onAttachPaseo: attachLegacyPaseo,
    service,
    ready,
    cleanLaunch,
  });

  const prepare = async (context: PluginHandlerContext) => {
    attachLegacyPaseo?.(context.paseo);
    await ready;
  };

  const handleRpc = <InputSchema extends ZodType, OutputSchema extends ZodType>(
    contract: PluginRpcContract<InputSchema, OutputSchema>,
    fn: (
      input: ZodOutput<InputSchema>,
      context: PluginHandlerContext,
    ) => Promise<ZodInput<OutputSchema> extends Uint8Array ? Uint8Array : ZodInput<OutputSchema>>,
  ) => {
    server.handle(contract, async (input, context) => {
      await prepare(context);
      return fn(input, context);
    });
  };

  handleRpc(getSnapshotRpc, () => service.getSnapshot());
  handleRpc(saveJobRpc, async ({ draft }) => ({ job: await service.saveJob(draft) }));
  handleRpc(deleteJobRpc, async ({ jobId }) => ({ ok: await service.deleteJob(jobId) }));
  handleRpc(toggleJobRpc, async ({ jobId, enabled }) => ({
    job: await service.toggleJob(jobId, enabled),
  }));
  handleRpc(resetJobSessionRpc, ({ jobId }) => service.resetJobSession(jobId));
  handleRpc(runJobNowRpc, async ({ jobId }) => ({ run: await service.runJobNow(jobId) }));
  handleRpc(cancelRunRpc, async ({ jobId, runId }) => ({
    run: await service.cancelRun(jobId, runId),
  }));
  handleRpc(listRunsRpc, ({ jobId, filter, limit }) =>
    service.listRuns({ jobId, filter, limit }),
  );
  handleRpc(getRunLogRpc, ({ runId }) => service.getRunLog(runId));
  handleRpc(markRunsReadRpc, ({ runId, jobId }) => service.markRunsRead({ runId, jobId }));
  handleRpc(updateSettingsRpc, async ({ settings }) => ({
    settings: await service.updateSettings(settings),
  }));
  handleRpc(testNotificationRpc, (input) => service.testNotification(input));
  handleRpc(saveTriggerConnectionRpc, async ({ draft }) => ({
    connection: await service.saveTriggerConnection(draft),
  }));
  handleRpc(deleteTriggerConnectionRpc, async ({ connectionId }) => ({
    ok: await service.deleteTriggerConnection(connectionId),
  }));
  handleRpc(testTriggerConnectionRpc, (input) => service.testTriggerConnection(input));
  handleRpc(pollJobNowRpc, ({ jobId }) => service.pollJobNow(jobId));

  server.handle(automationsWatchSub, (_input, { paseo, push, signal }) => {
    attachLegacyPaseo?.(paseo);
    if (signal.aborted) return;
    const listener = (event: AutomationWatchEvent) => {
      if (!signal.aborted) {
        void push(event).catch(() => {});
      }
    };
    subscribers.add(listener);

    void ready
      .then(() => buildWatchEvent("initial"))
      .then((event) => (signal.aborted ? undefined : push(event)))
      .catch(() => {});

    signal.addEventListener("abort", () => subscribers.delete(listener), {
      once: true,
    });
  });

  return async () => {
    removeAgentToolsHook();
    subscribers.clear();
    await scheduler.stop();
    await runner.cancelAll();
    await connection.stop();
    await storage.flush();
  };
}
