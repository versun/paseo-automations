import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AutomationJobDraftSchema,
  AutomationJobSchema,
  AutomationRunSchema,
  AutomationWatchEventSchema,
  NotifierChannelInfoSchema,
  PluginSettingsSchema,
} from "./schema";
import {
  TriggerConnectionDraftSchema,
  TriggerConnectionSchema,
  TriggerProviderSchema,
} from "./trigger";

export const getSnapshotRpc = defineRpc({
  name: "automations.snapshot",
  input: z.object({}),
  output: z.object({
    jobs: z.array(AutomationJobSchema),
    triggerConnections: z.array(TriggerConnectionSchema),
    settings: PluginSettingsSchema,
    recentRunsByJob: z.record(z.string(), z.array(AutomationRunSchema)),
    unreadFailureCount: z.number().int().min(0),
    runningCount: z.number().int().min(0),
    schedulerRunning: z.boolean(),
    daemonConnected: z.boolean(),
    daemonError: z.string().nullable(),
    channels: z.array(NotifierChannelInfoSchema),
    now: z.string(),
  }),
});

export const saveJobRpc = defineRpc({
  name: "automations.job.save",
  input: z.object({
    draft: AutomationJobDraftSchema,
  }),
  output: z.object({
    job: AutomationJobSchema,
  }),
});

export const deleteJobRpc = defineRpc({
  name: "automations.job.delete",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const toggleJobRpc = defineRpc({
  name: "automations.job.toggle",
  input: z.object({
    jobId: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({
    job: AutomationJobSchema,
  }),
});

export const resetJobSessionRpc = defineRpc({
  name: "automations.job.reset_session",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: z.object({
    job: AutomationJobSchema,
    previousAgentId: z.string().nullable(),
  }),
});

export const runJobNowRpc = defineRpc({
  name: "automations.job.run_now",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: z.object({
    run: AutomationRunSchema,
  }),
});

export const cancelRunRpc = defineRpc({
  name: "automations.run.cancel",
  input: z.object({
    jobId: z.string().min(1),
    runId: z.string().min(1),
  }),
  output: z.object({
    run: AutomationRunSchema,
  }),
});

export const listRunsRpc = defineRpc({
  name: "automations.runs.list",
  input: z.object({
    jobId: z.string().optional(),
    filter: z.enum(["meaningful", "failed", "all"]).default("meaningful"),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({
    runs: z.array(AutomationRunSchema),
    unreadFailureCount: z.number().int().min(0),
  }),
});

export const getRunLogRpc = defineRpc({
  name: "automations.run.log",
  input: z.object({
    runId: z.string().min(1),
  }),
  output: z.object({
    runId: z.string(),
    content: z.string(),
    truncated: z.boolean(),
  }),
});

export const markRunsReadRpc = defineRpc({
  name: "automations.runs.mark_read",
  input: z.object({
    runId: z.string().optional(),
    jobId: z.string().optional(),
  }),
  output: z.object({
    markedCount: z.number().int().min(0),
    unreadFailureCount: z.number().int().min(0),
  }),
});

export const updateSettingsRpc = defineRpc({
  name: "automations.settings.update",
  input: z.object({
    settings: PluginSettingsSchema,
  }),
  output: z.object({
    settings: PluginSettingsSchema,
  }),
});

export const saveTriggerConnectionRpc = defineRpc({
  name: "automations.trigger_connection.save",
  input: z.object({
    draft: TriggerConnectionDraftSchema,
  }),
  output: z.object({
    connection: TriggerConnectionSchema,
  }),
});

export const deleteTriggerConnectionRpc = defineRpc({
  name: "automations.trigger_connection.delete",
  input: z.object({
    connectionId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const testTriggerConnectionRpc = defineRpc({
  name: "automations.trigger_connection.test",
  input: z.object({
    connectionId: z.string().min(1).optional(),
    provider: TriggerProviderSchema.optional(),
    baseUrl: z.string().optional(),
    credential: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    accountLogin: z.string().nullable(),
    message: z.string(),
    connection: TriggerConnectionSchema.nullable(),
  }),
});

export const pollJobNowRpc = defineRpc({
  name: "automations.job.poll_now",
  input: z.object({
    jobId: z.string().min(1),
  }),
  output: z.object({
    initialized: z.boolean(),
    matchedCount: z.number().int().min(0),
    run: AutomationRunSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const NotificationSendStatusSchema = z.enum([
  "sent",
  "suppressed",
  "deduplicated",
  "rate_limited",
  "unavailable",
]);

export type NotificationSendStatus = z.infer<typeof NotificationSendStatusSchema>;

export const testNotificationRpc = defineRpc({
  name: "automations.notifications.test",
  input: z.object({
    title: z.string().max(160).optional(),
    body: z.string().max(500).optional(),
  }),
  output: z.object({
    status: NotificationSendStatusSchema,
    notificationId: z.string().optional(),
    reason: z.string().optional(),
  }),
});

export const automationsWatchSub = defineSubscription({
  name: "automations.watch",
  input: z.object({}),
  event: AutomationWatchEventSchema,
});
