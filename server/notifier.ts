import type {
  PluginNotificationOpenTarget,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
} from "@getpaseo/plugin/server";
import type { NotificationSendStatus } from "../shared/rpc";
import {
  HISTORY_NOTIFIER_CHANNEL_ID,
  PASEO_NOTIFIER_CHANNEL_ID,
  isPaseoNotificationsEnabled,
  type AutomationJob,
  type NotifierChannelInfo,
  type PluginSettings,
} from "../shared/schema";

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
  isAvailable?(): boolean;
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

export interface TestNotificationResult {
  status: NotificationSendStatus;
  notificationId?: string;
  reason?: string;
}

const MAX_NOTIFICATION_TITLE_CHARS = 160;
const MAX_NOTIFICATION_BODY_CHARS = 500;
const MAX_NOTIFICATION_KEY_CHARS = 128;
const MAX_NOTIFICATION_ID_CHARS = 256;
const MAX_NOTIFICATION_JSON_BYTES = 1024;

/** Surrogate-safe UTF-16 truncation with ellipsis when exceeding `maxChars`. */
function truncateUtf16(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  if (maxChars <= 1) return raw.slice(0, maxChars);
  let end = maxChars - 1;
  const code = raw.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${raw.slice(0, end)}…`;
}

function clampUtf16(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  const code = raw.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return raw.slice(0, end);
}

function fitsUtf8JsonLimit(value: unknown, maxBytes = MAX_NOTIFICATION_JSON_BYTES): boolean {
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxBytes;
}

export function buildPaseoNotificationPayload(
  event: AutomationNotificationEvent,
): PluginNotificationSendInput {
  const jobName = event.jobName.trim() || "Automation";
  const rawTitle = event.title.trim();
  const rawBody = event.body.trim();

  let title: string;
  let body = rawBody;

  if (event.status === "failed") {
    title = rawTitle || `${jobName} 执行失败`;
  } else if (!rawTitle || rawTitle === jobName || rawBody.startsWith(rawTitle)) {
    title = jobName;
  } else {
    title = rawTitle.startsWith(jobName) ? rawTitle : `${jobName}: ${rawTitle}`;
    const explicitPrefix = `**${rawTitle}**\n`;
    if (body.startsWith(explicitPrefix)) {
      body = body.slice(explicitPrefix.length).trim();
    }
  }

  const finalTitle = truncateUtf16(title.trim() || jobName, MAX_NOTIFICATION_TITLE_CHARS);
  const finalBody = truncateUtf16(
    (body || rawTitle || jobName).trim(),
    MAX_NOTIFICATION_BODY_CHARS,
  );

  const keyRaw =
    event.status === "failed"
      ? `job:${event.jobId}:failed`
      : `run:${event.runId}`;
  const key = clampUtf16(keyRaw.trim(), MAX_NOTIFICATION_KEY_CHARS) || undefined;

  const detailedOpen: PluginNotificationOpenTarget = {
    type: "screen",
    screenId: "main",
    params: {
      jobId: event.jobId,
      runId: event.runId,
    },
  };
  const open: PluginNotificationOpenTarget =
    event.jobId.length <= MAX_NOTIFICATION_ID_CHARS &&
    event.runId.length <= MAX_NOTIFICATION_ID_CHARS &&
    fitsUtf8JsonLimit(detailedOpen)
      ? detailedOpen
      : { type: "screen", screenId: "main" };

  const candidateData = {
    jobId: event.jobId,
    runId: event.runId,
    status: event.status,
  };
  const data = fitsUtf8JsonLimit(candidateData) ? candidateData : undefined;

  return {
    title: finalTitle,
    body: finalBody,
    ...(key ? { key } : {}),
    open,
    ...(data ? { data } : {}),
  };
}

function mapSendResult(result: PluginNotificationSendResult): TestNotificationResult {
  switch (result.status) {
    case "sent":
      return { status: "sent", notificationId: result.notificationId };
    case "suppressed":
      return { status: "suppressed", reason: result.reason };
    case "deduplicated":
      return { status: "deduplicated" };
    case "rate_limited":
      return { status: "rate_limited" };
  }
}

export class HistoryNotifierChannel implements AutomationNotifierChannel {
  readonly id = HISTORY_NOTIFIER_CHANNEL_ID;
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

export class PaseoNotifierChannel implements AutomationNotifierChannel {
  readonly id = PASEO_NOTIFIER_CHANNEL_ID;
  readonly label = "Paseo 推送";
  readonly description = "通过 Paseo 推送通知至桌面端、网页端和手机端。";

  private readonly notifications?: PluginNotifications;

  constructor(notifications?: PluginNotifications) {
    this.notifications = notifications;
  }

  isAvailable(): boolean {
    return Boolean(this.notifications && typeof this.notifications.send === "function");
  }

  isEnabled(settings: PluginSettings): boolean {
    return this.isAvailable() && isPaseoNotificationsEnabled(settings);
  }

  shouldSend(): boolean {
    return true;
  }

  async send(event: AutomationNotificationEvent): Promise<void> {
    if (!this.notifications || typeof this.notifications.send !== "function") return;
    const result = await this.notifications.send(buildPaseoNotificationPayload(event));
    switch (result.status) {
      case "sent":
      case "suppressed":
      case "deduplicated":
        return;
      case "rate_limited":
        console.warn(
          `[paseo-automations] Paseo notification rate-limited for job ${event.jobId} (run ${event.runId}).`,
        );
        return;
    }
  }

  async sendTest(input?: { title?: string; body?: string }): Promise<TestNotificationResult> {
    if (!this.notifications || typeof this.notifications.send !== "function") {
      return { status: "unavailable" };
    }
    const title = truncateUtf16(
      input?.title?.trim() || "Paseo Automations",
      MAX_NOTIFICATION_TITLE_CHARS,
    );
    const body = truncateUtf16(
      input?.body?.trim() || "Test notification from Paseo Automations.",
      MAX_NOTIFICATION_BODY_CHARS,
    );
    const result = await this.notifications.send({
      title,
      body,
      open: { type: "screen", screenId: "main" },
      data: { test: true },
    });
    return mapSendResult(result);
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
      available: channel.isAvailable ? channel.isAvailable() : true,
    }));
  }

  async dispatch(
    event: AutomationNotificationEvent,
    job: NotifiableTarget,
    settings: PluginSettings,
  ): Promise<void> {
    for (const channel of this.channels.values()) {
      if (!channel.isEnabled(settings)) continue;
      if (channel.id !== HISTORY_NOTIFIER_CHANNEL_ID) {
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
