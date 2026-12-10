import { formatErrorMessage } from "../shared/error-kind";
import { isEventJob, type AutomationRun, type EventAutomationJob } from "../shared/schema";
import { redactTriggerCredentials } from "../shared/trigger";
import type { AutomationRunner } from "./runner";
import type { AutomationStorage, TriggerPollState } from "./storage";
import {
  buildPrimaryEventSummary,
  buildTriggerScriptEnv,
  evaluatePollDiff,
  formatTriggerPromptContext,
  getTriggerAdapter,
  TriggerApiError,
  type DetectedTriggerEvent,
  type TriggerFetchFn,
} from "./triggers/index";

export interface PollTriggerResult {
  initialized: boolean;
  matchedCount: number;
  run: AutomationRun | null;
  error: string | null;
}

const emptyPollResult = (error: string | null = null): PollTriggerResult => ({
  initialized: false,
  matchedCount: 0,
  run: null,
  error,
});

function mergeLaterIso(a: string | null, b: string | null | undefined): string | null {
  if (!b) return a;
  if (!a) return b;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  return !Number.isFinite(bMs) || aMs >= bMs ? a : b;
}

export class TriggerPoller {
  private readonly storage: AutomationStorage;
  private readonly runner: AutomationRunner;
  private readonly onChanged: (reason: string) => void;
  private readonly fetchImpl?: TriggerFetchFn;
  private readonly inFlightPolls = new Map<string, Promise<PollTriggerResult>>();
  private activeTick: Promise<void> | null = null;
  private stopped = false;

  constructor(deps: {
    storage: AutomationStorage;
    runner: AutomationRunner;
    onChanged?: (reason: string) => void;
    fetchImpl?: TriggerFetchFn;
  }) {
    this.storage = deps.storage;
    this.runner = deps.runner;
    this.onChanged = deps.onChanged ?? (() => {});
    this.fetchImpl = deps.fetchImpl;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    while (this.activeTick || this.inFlightPolls.size > 0) {
      await Promise.all([
        ...(this.activeTick ? [this.activeTick.catch(() => {})] : []),
        ...[...this.inFlightPolls.values()].map((p) => p.catch(() => {})),
      ]);
    }
  }

  tick(now = new Date()): Promise<void> {
    if (this.stopped || this.activeTick) return this.activeTick ?? Promise.resolve();
    const promise = this.runTick(now).finally(() => {
      this.activeTick = null;
    });
    this.activeTick = promise;
    return promise;
  }

  private async runTick(now: Date): Promise<void> {
    if (this.stopped) return;
    const jobs = (await this.storage.listJobs()).filter(isEventJob);
    const nowMs = now.getTime();

    for (const job of jobs) {
      if (this.stopped || !job.enabled || this.inFlightPolls.has(job.id)) continue;
      const intervalMs = Math.max(1, job.schedule.pollIntervalMinutes) * 60_000;
      const lastPolledAt = job.eventState?.lastPolledAt;
      const lastPolledMs = lastPolledAt ? Date.parse(lastPolledAt) : Number.NaN;
      // 5-second jitter tolerance around minute-boundary scheduler ticks.
      if (Number.isFinite(lastPolledMs) && nowMs - lastPolledMs < intervalMs - 5_000) continue;

      const state = await this.storage.getTriggerPollState(job.id);
      if (this.stopped) return;
      if (this.inFlightPolls.has(job.id)) continue;
      const resetMs = state.rateLimitResetAt ? Date.parse(state.rateLimitResetAt) : Number.NaN;
      if (Number.isFinite(resetMs) && nowMs < resetMs) continue;

      try {
        await this.pollEventJob(job, now, false);
      } catch (error) {
        console.error(`[paseo-automations] Unexpected poll error for job ${job.id} (${job.name}):`, error);
      }
    }
  }

  async pollJobNow(jobId: string, now = new Date()): Promise<PollTriggerResult> {
    if (this.stopped) return emptyPollResult();
    const job = await this.storage.getJob(jobId);
    if (!job) throw new Error(`任务不存在：${jobId}`);
    if (!isEventJob(job)) throw new Error(`该任务不是事件触发任务：${job.name}（${jobId}）`);
    if (this.stopped) return emptyPollResult();
    if (this.inFlightPolls.has(jobId)) return emptyPollResult("该任务正在检查事件中，请稍候再试。");
    return this.pollEventJob(job, now, true);
  }

  private pollEventJob(job: EventAutomationJob, now: Date, manual: boolean): Promise<PollTriggerResult> {
    if (this.inFlightPolls.has(job.id)) {
      return Promise.resolve(emptyPollResult(manual ? "该任务正在检查事件中，请稍候再试。" : null));
    }
    const promise = this.executePollEventJob(job, now, manual).finally(() => {
      if (this.inFlightPolls.get(job.id) === promise) this.inFlightPolls.delete(job.id);
    });
    this.inFlightPolls.set(job.id, promise);
    return promise;
  }

  private async executePollEventJob(
    job: EventAutomationJob,
    now: Date,
    manual: boolean,
  ): Promise<PollTriggerResult> {
    const nowIso = now.toISOString();
    const sched = job.schedule;
    const connection = await this.storage.getTriggerConnection(sched.connectionId);
    if (this.stopped) return emptyPollResult();
    if (!connection) return this.recordPollError(job, nowIso, `关联的平台连接不存在（${sched.connectionId}）。`);
    if (connection.provider !== sched.provider) {
      return this.recordPollError(
        job,
        nowIso,
        `关联连接的平台（${connection.provider}）与事件任务（${sched.provider}）不一致。`,
      );
    }
    const credential = await this.storage.getTriggerCredential(connection.id);
    if (this.stopped) return emptyPollResult();
    if (!credential) return this.recordPollError(job, nowIso, `平台连接「${connection.name}」未配置访问令牌（Token）。`);

    const adapter = getTriggerAdapter(sched.provider);
    const prevState = await this.storage.getTriggerPollState(job.id);
    const prevResetMs = prevState.rateLimitResetAt ? Date.parse(prevState.rateLimitResetAt) : Number.NaN;
    const unexpiredPrevResetAt =
      Number.isFinite(prevResetMs) && prevResetMs > now.getTime() ? prevState.rateLimitResetAt : null;
    const nextState: TriggerPollState = {
      seededResources: [...prevState.seededResources],
      seenFingerprints: { ...prevState.seenFingerprints },
      etags: { ...prevState.etags },
      rateLimitResetAt: unexpiredPrevResetAt,
    };

    const matchedEvents: DetectedTriggerEvent[] = [];
    let initializedAny = false;
    let succeededCount = 0;
    let freshRateLimitResetAt: string | null = null;
    let hitRateLimit = false;
    const errors: string[] = [];

    for (const resource of sched.resources) {
      if (this.stopped) break;
      const alreadySeeded = nextState.seededResources.includes(resource);
      try {
        const outcome = await adapter.pollResource({
          baseUrl: connection.baseUrl,
          credential,
          repository: sched.repository,
          resource,
          etag: manual || !alreadySeeded ? undefined : nextState.etags[resource],
          fetchImpl: this.fetchImpl,
        });
        succeededCount += 1;
        if (outcome.etag) nextState.etags[resource] = outcome.etag;
        if (outcome.rateLimitResetAt) {
          hitRateLimit = true;
          freshRateLimitResetAt = mergeLaterIso(freshRateLimitResetAt, outcome.rateLimitResetAt);
        }
        if (!outcome.notModified) {
          const diff = evaluatePollDiff({
            resource,
            seeded: alreadySeeded,
            prevSeen: nextState.seenFingerprints,
            observedItems: outcome.items,
            filters: sched.filters,
            nowIso,
          });
          nextState.seenFingerprints = diff.nextSeen;
          if (diff.initializedNow) {
            initializedAny = true;
            if (!nextState.seededResources.includes(resource)) nextState.seededResources.push(resource);
          }
          if (diff.events.length > 0) matchedEvents.push(...diff.events);
        }
        if (outcome.rateLimitResetAt) break;
      } catch (error) {
        errors.push(`${resource}: ${redactTriggerCredentials(formatErrorMessage(error), [credential])}`);
        if (error instanceof TriggerApiError && (error.rateLimitResetAt || error.status === 429)) {
          hitRateLimit = true;
          if (error.rateLimitResetAt) {
            freshRateLimitResetAt = mergeLaterIso(freshRateLimitResetAt, error.rateLimitResetAt);
          }
          break;
        }
      }
    }

    if (this.stopped) return emptyPollResult();

    nextState.rateLimitResetAt = freshRateLimitResetAt
      ? succeededCount === 0 || hitRateLimit
        ? mergeLaterIso(unexpiredPrevResetAt, freshRateLimitResetAt)
        : freshRateLimitResetAt
      : succeededCount > 0 && !hitRateLimit
        ? null
        : unexpiredPrevResetAt;

    const errorSummary = errors.length > 0 ? errors.join("; ") : null;
    const committedJob = await this.storage.commitTriggerPollResult({
      jobId: job.id,
      expectedTarget: {
        provider: sched.provider,
        connectionId: sched.connectionId,
        repository: sched.repository,
        baseUrl: connection.baseUrl,
        resources: sched.resources,
        filters: sched.filters,
      },
      nextState,
      nowIso,
      hasMatchedEvents: matchedEvents.length > 0,
      errorSummary,
      shouldAbort: () => this.stopped,
    });
    if (!committedJob || this.stopped) return emptyPollResult();

    this.onChanged("trigger_polled");

    let launchedRun: AutomationRun | null = null;
    if (matchedEvents.length > 0 && (manual || committedJob.enabled)) {
      const allCredentials = await this.storage.listAllTriggerCredentials();
      if (this.stopped) return emptyPollResult();
      const summary = buildPrimaryEventSummary(committedJob, matchedEvents, allCredentials);
      launchedRun = await this.runner.launchJob(committedJob, "trigger", now, {
        triggerEvent: summary,
        promptPrefix: formatTriggerPromptContext(committedJob, matchedEvents, allCredentials),
        extraEnv: buildTriggerScriptEnv(committedJob, matchedEvents, allCredentials),
        logHeaderLines: [
          `Provider: ${committedJob.schedule.provider}`,
          `Repository: ${committedJob.schedule.repository}`,
          `MatchedEvents: ${matchedEvents.length}`,
          ...(summary ? [`PrimaryEvent: [${summary.eventType}] ${summary.title}`] : []),
        ],
        allowWhenDisabled: manual,
      });
    }

    return {
      initialized: initializedAny && matchedEvents.length === 0,
      matchedCount: matchedEvents.length,
      run: launchedRun,
      error: errorSummary,
    };
  }

  private async recordPollError(
    job: EventAutomationJob,
    nowIso: string,
    message: string,
  ): Promise<PollTriggerResult> {
    const allCredentials = await this.storage.listAllTriggerCredentials();
    if (this.stopped) return emptyPollResult();
    const safeError = redactTriggerCredentials(message, allCredentials);
    const updated = await this.storage.updateJobFields(job.id, (current) =>
      this.stopped ||
      current.schedule.kind !== "event" ||
      current.schedule.provider !== job.schedule.provider ||
      current.schedule.connectionId !== job.schedule.connectionId ||
      current.schedule.repository !== job.schedule.repository
        ? null
        : {
            ...current,
            eventState: {
              ...current.eventState,
              lastPolledAt: nowIso,
              lastPollError: safeError,
            },
          },
    );
    if (!updated || this.stopped) return emptyPollResult();
    this.onChanged("trigger_poll_error");
    return emptyPollResult(safeError);
  }
}
