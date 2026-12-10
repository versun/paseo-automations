import type { AutomationJob, NotifierChannelInfo, PluginSettings } from "../shared/schema";

export type NotifiableTarget = Pick<AutomationJob, "notifyPolicy" | "notifyChannels">;

export type NotificationSeverity = "info" | "success" | "warning" | "error";

export interface AutomationNotificationEvent {
  runId: string;
  jobId: string;
  jobName: string;
  mode: "script" | "agent";
  status: "success" | "failed" | "skipped";
  severity: NotificationSeverity;
  title: string;
  body: string;
  occurredAt: string;
  explicit: boolean;
  meta?: Record<string, unknown>;
}

export interface AutomationNotifierChannel {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  isEnabled(settings: PluginSettings): boolean;
  shouldSend(event: AutomationNotificationEvent, job: NotifiableTarget): boolean;
  send(event: AutomationNotificationEvent, job: NotifiableTarget): Promise<void>;
}

export interface NotificationDispatcher {
  register(channel: AutomationNotifierChannel): void;
  listChannels(settings: PluginSettings): NotifierChannelInfo[];
  dispatch(
    event: AutomationNotificationEvent,
    job: NotifiableTarget,
    settings: PluginSettings,
  ): Promise<void>;
}

export class HistoryNotifierChannel implements AutomationNotifierChannel {
  readonly id = "history";
  readonly label = "历史面板（默认）";
  readonly description = "所有运行结果与失败记录保存在历史视图中，不触发外部桌面或消息弹窗。";

  isEnabled(): boolean {
    return true;
  }

  shouldSend(): boolean {
    return true;
  }

  async send(): Promise<void> {
    // History records are already persisted by AutomationStorage before dispatch.
  }
}

export class DefaultNotificationDispatcher implements NotificationDispatcher {
  private readonly channels = new Map<string, AutomationNotifierChannel>();

  constructor() {
    this.register(new HistoryNotifierChannel());
  }

  register(channel: AutomationNotifierChannel): void {
    this.channels.set(channel.id, channel);
  }

  listChannels(settings: PluginSettings): NotifierChannelInfo[] {
    return [...this.channels.values()].map((channel) => ({
      id: channel.id,
      label: channel.label,
      description: channel.description,
      enabled: channel.isEnabled(settings),
    }));
  }

  async dispatch(
    event: AutomationNotificationEvent,
    job: NotifiableTarget,
    settings: PluginSettings,
  ): Promise<void> {
    for (const channel of this.channels.values()) {
      if (!channel.isEnabled(settings)) continue;
      if (channel.id !== "history") {
        if (job.notifyChannels?.length && !job.notifyChannels.includes(channel.id)) continue;
        if (job.notifyPolicy === "history_only") continue;
        if (job.notifyPolicy === "on_error" && event.status !== "failed") continue;
        if (job.notifyPolicy === "on_result" && event.status === "skipped") continue;
        if (job.notifyPolicy === "explicit_only" && !event.explicit) continue;
      }
      if (!channel.shouldSend(event, job)) continue;

      try {
        await channel.send(event, job);
      } catch (error) {
        console.error(
          `[paseo-automations] Notifier channel "${channel.id}" failed for run ${event.runId}:`,
          error,
        );
      }
    }
  }
}
