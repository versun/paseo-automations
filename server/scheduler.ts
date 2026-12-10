import {
  floorToMinute,
  getExpiredOnceTarget,
  getMostRecentDueAt,
} from "../shared/schedule-time";
import type { AutomationJob, AutomationRun } from "../shared/schema";
import type { AutomationRunner, TriggerRunContext } from "./runner";
import type { AutomationStorage } from "./storage";
import type { TriggerPoller } from "./trigger-poller";

export class AutomationScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private running = false;
  private activeTick: Promise<void> | null = null;

  private readonly storage: AutomationStorage;
  private readonly runner: AutomationRunner;
  private readonly onChanged: (reason: string) => void;
  private readonly triggerPoller?: TriggerPoller;

  constructor(
    storage: AutomationStorage,
    runner: AutomationRunner,
    onChanged: (reason: string) => void = () => {},
    triggerPoller?: TriggerPoller,
  ) {
    this.storage = storage;
    this.runner = runner;
    this.onChanged = onChanged;
    this.triggerPoller = triggerPoller;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.stopped || this.running) return;
    this.running = true;
    this.scheduleTick(1500);
  }

  /**
   * Re-aligns to the next minute boundary (+350 ms) after every tick, so timer drift can
   * never accumulate past a boundary and silently skip a minute (as `setInterval` could).
   */
  private scheduleTick(delayMs: number): void {
    if (this.stopped || !this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || !this.running) return;
      void this.tick().finally(() => {
        this.scheduleTick(Math.max(500, 60_000 - (Date.now() % 60_000) + 350));
      });
    }, delayMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await Promise.all([
      this.activeTick?.catch(() => {}),
      this.triggerPoller?.stop().catch(() => {}),
    ]);
  }

  tick(now = new Date()): Promise<void> {
    if (this.stopped || this.activeTick) {
      return this.activeTick ?? Promise.resolve();
    }
    const promise = this.runTick(now).finally(() => {
      this.activeTick = null;
    });
    this.activeTick = promise;
    return promise;
  }

  private async runTick(now: Date): Promise<void> {
    try {
      const [settings, jobs] = await Promise.all([
        this.storage.getSettings(),
        this.storage.listJobs(),
      ]);

      const nowMinMs = floorToMinute(now).getTime();

      for (const job of jobs) {
        if (this.stopped || !job.enabled || job.schedule.kind === "event") continue;

        try {
          const sinceDate =
            job.schedule.kind === "once" && !job.lastScheduledAt
              ? new Date(0)
              : new Date(job.lastScheduledAt || job.createdAt);
          if (!Number.isFinite(sinceDate.getTime())) continue;

          const due = getMostRecentDueAt(
            job.schedule,
            now,
            sinceDate,
            settings.catchUpWindowMinutes,
          );
          if (!due) {
            if (
              getExpiredOnceTarget(
                job.schedule,
                now,
                job.lastScheduledAt,
                settings.catchUpWindowMinutes,
              )
            ) {
              let expiredTarget: Date | null = null;
              const updated = await this.storage.updateJobFields(job.id, (current) => {
                if (!current.enabled || current.schedule.kind !== "once") return null;
                const freshTarget = getExpiredOnceTarget(
                  current.schedule,
                  now,
                  current.lastScheduledAt,
                  settings.catchUpWindowMinutes,
                );
                if (!freshTarget) return null;
                expiredTarget = freshTarget;
                return {
                  ...current,
                  enabled: false,
                };
              });
              if (updated && expiredTarget) {
                await this.runner.recordSkippedRun(
                  updated,
                  "catch_up",
                  expiredTarget,
                  "expired",
                  "一次性计划已超过补跑窗口，已自动停用",
                );
              }
            }
            continue;
          }

          const isCatchUp = nowMinMs - due.getTime() >= 2 * 60_000;
          await this.runner.launchJob(job, isCatchUp ? "catch_up" : "schedule", due);
        } catch (error) {
          console.error(
            `[paseo-automations] Failed to launch scheduled job ${job.id} (${job.name}):`,
            error,
          );
        }
      }

      if (!this.stopped && this.triggerPoller) {
        void this.triggerPoller.tick(now).catch((error) => {
          console.error("[paseo-automations] Trigger poller tick error:", error);
        });
      }

      if (!this.stopped) {
        await this.storage.refreshStatusSummaryIfStale(5 * 60_000, now);
        if ((await this.storage.pruneDeletedJobRuns(now)) > 0) {
          this.onChanged("runs_pruned");
        }
      }
    } catch (error) {
      console.error("[paseo-automations] Scheduler tick error:", error);
    }
  }

  async runJobNow(job: AutomationJob, triggerContext?: TriggerRunContext): Promise<AutomationRun> {
    return this.runner.launchJob(job, "manual", new Date(), triggerContext);
  }
}
