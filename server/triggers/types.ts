import { redactTriggerCredentials, type TriggerProvider, type TriggerResource } from "../../shared/trigger";

export type TriggerFetchFn = typeof fetch;

export interface TriggerRequestOptions {
  baseUrl: string;
  credential: string;
  fetchImpl?: TriggerFetchFn;
  timeoutMs?: number;
}

export interface PollResourceRequest extends TriggerRequestOptions {
  repository: string;
  resource: TriggerResource;
  etag?: string;
}

export interface ObservedTriggerItem {
  itemKey: string;
  resource: TriggerResource;
  state: string;
  activityStamp: string;
  title: string;
  url?: string;
  author?: string;
  authorIsBot?: boolean;
  isDraft?: boolean;
  number?: number;
  labels?: string[];
  ref?: string;
  bodyExcerpt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PollResourceOutcome {
  notModified: boolean;
  items: ObservedTriggerItem[];
  etag?: string;
  rateLimitResetAt?: string | null;
}

export interface DetectedTriggerEvent {
  itemKey: string;
  resource: TriggerResource;
  eventType: string;
  state: string;
  title: string;
  url?: string;
  author?: string;
  number?: number;
  labels?: string[];
  ref?: string;
  bodyExcerpt?: string;
  occurredAt: string;
}

export interface ConnectionTestOutcome {
  ok: boolean;
  accountLogin: string | null;
  message: string;
}

export interface TriggerAdapter {
  readonly provider: TriggerProvider;
  testConnection(options: TriggerRequestOptions): Promise<ConnectionTestOutcome>;
  pollResource(request: PollResourceRequest): Promise<PollResourceOutcome>;
}

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_BODY_EXCERPT_CHARS = 500;
const BOT_SUFFIX_RE = /(?:\[bot\]|-bot|_bot)$/i;
const BOT_PREFIX_RE = /^(?:dependabot|renovate|github-actions|gitlab-bot)(?:$|[-_[])/i;
const MAX_RATE_LIMIT_RESET_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export const encodeRepoPath = (repo: string) => repo.split("/").map(encodeURIComponent).join("/");

export function isBotAccount(login: string | undefined, type?: string): boolean {
  if (type?.toLowerCase() === "bot") return true;
  if (!login) return false;
  const n = login.trim();
  return BOT_SUFFIX_RE.test(n) || BOT_PREFIX_RE.test(n);
}

export function excerptBody(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const n = raw.replace(/\r\n/g, "\n").trim();
  return !n ? undefined : n.length <= MAX_BODY_EXCERPT_CHARS ? n : `${n.slice(0, MAX_BODY_EXCERPT_CHARS - 1)}…`;
}

function formatSafeRateLimitResetIso(targetMs: number): string | null {
  if (!Number.isFinite(targetMs) || targetMs <= 0 || targetMs > MAX_RATE_LIMIT_RESET_MS) return null;
  const date = new Date(targetMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseRateLimitReset(headers: Headers): string | null {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      const sec = Number.parseInt(retryAfter, 10);
      const iso = Number.isFinite(sec) && sec > 0 ? formatSafeRateLimitResetIso(Date.now() + sec * 1000) : null;
      if (iso) return iso;
    } else {
      const parsedDate = Date.parse(retryAfter);
      const iso = Number.isFinite(parsedDate) && parsedDate > Date.now() ? formatSafeRateLimitResetIso(parsedDate) : null;
      if (iso) return iso;
    }
  }
  const remaining = (headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining"))?.trim();
  const reset = (headers.get("x-ratelimit-reset") ?? headers.get("ratelimit-reset"))?.trim();
  if (remaining === "0" && reset && /^\d+$/.test(reset)) {
    const epochSec = Number.parseInt(reset, 10);
    if (Number.isFinite(epochSec) && epochSec > 0) return formatSafeRateLimitResetIso(epochSec * 1000);
  }
  return null;
}

export class TriggerApiError extends Error {
  readonly status: number;
  readonly rateLimitResetAt: string | null;
  constructor(message: string, status: number, rateLimitResetAt: string | null = null) {
    super(message);
    this.name = "TriggerApiError";
    this.status = status;
    this.rateLimitResetAt = rateLimitResetAt;
  }
}

export function assertJsonArray<T = Record<string, unknown>>(value: unknown, context: string): T[] {
  if (!Array.isArray(value)) throw new Error(`Invalid ${context} response: expected JSON array.`);
  return value as T[];
}

export function assertJsonObject<T extends object = Record<string, unknown>>(value: unknown, context: string): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${context} response: expected JSON object.`);
  }
  return value as T;
}

const isAbortError = (error: unknown) =>
  Boolean(error && typeof error === "object" && ((error as { name?: unknown }).name === "AbortError" || (error as { name?: unknown }).name === "TimeoutError"));

export async function fetchTriggerJson<T>(options: {
  url: string;
  headers: Record<string, string>;
  credential: string;
  etag?: string;
  fetchImpl?: TriggerFetchFn;
  timeoutMs?: number;
}): Promise<{ notModified: boolean; data: T | null; etag?: string; rateLimitResetAt: string | null }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "User-Agent": "paseo-automations",
    ...options.headers,
    ...(options.etag ? { "If-None-Match": options.etag } : {}),
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((err: Error) => void) | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  timeoutPromise.catch(() => {});

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timeoutId.unref?.();

  const withTimeout = <R>(p: Promise<R>) => Promise.race([p, timeoutPromise]);

  try {
    const res = await withTimeout(fetchFn(options.url, { method: "GET", headers, signal: controller.signal }));
    const etag = res.headers.get("etag") ?? undefined;
    const rateLimitResetAt = parseRateLimitReset(res.headers);
    if (res.status === 304) {
      return { notModified: true, data: null, etag: etag ?? options.etag, rateLimitResetAt };
    }
    if (!res.ok) {
      let detail = "";
      try {
        const bodyText = await withTimeout(res.text());
        if (bodyText) {
          try {
            const parsed = JSON.parse(bodyText) as { message?: unknown; error?: unknown };
            detail = (
              typeof parsed.message === "string"
                ? parsed.message
                : typeof parsed.error === "string"
                  ? parsed.error
                  : bodyText.slice(0, 240)
            ).trim();
          } catch {
            detail = bodyText.slice(0, 240).trim();
          }
        }
      } catch (bodyErr) {
        if (timedOut || controller.signal.aborted || isAbortError(bodyErr)) throw bodyErr;
      }
      const safeDetail = redactTriggerCredentials(detail, [options.credential]);
      throw new TriggerApiError(
        `HTTP ${res.status}${safeDetail ? `: ${safeDetail}` : ""}`,
        res.status,
        res.status === 403 || res.status === 429 ? rateLimitResetAt : null,
      );
    }
    return { notModified: false, data: (await withTimeout(res.json())) as T, etag, rateLimitResetAt };
  } catch (error) {
    if (error instanceof TriggerApiError) throw error;
    if (timedOut || controller.signal.aborted || isAbortError(error)) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw new Error(redactTriggerCredentials(error instanceof Error ? error.message : String(error), [options.credential]));
  } finally {
    clearTimeout(timeoutId);
  }
}

export function pickRequestOptions(options: TriggerRequestOptions) {
  return {
    credential: options.credential,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  };
}

export async function pollJsonEndpoint<T>(
  request: PollResourceRequest,
  url: string,
  headers: Record<string, string>,
  parseItems: (data: T | null) => ObservedTriggerItem[],
): Promise<PollResourceOutcome> {
  const res = await fetchTriggerJson<T>({
    url,
    headers,
    etag: request.etag,
    ...pickRequestOptions(request),
  });
  if (res.notModified) {
    return { notModified: true, items: [], etag: res.etag, rateLimitResetAt: res.rateLimitResetAt };
  }
  return { notModified: false, items: parseItems(res.data), etag: res.etag, rateLimitResetAt: res.rateLimitResetAt };
}

const FAILURE_CONCLUSIONS = new Set(["failure", "failed", "timed_out", "action_required", "startup_failure"]);
const SUCCESS_CONCLUSIONS = new Set(["success", "succeeded", "passed", "neutral"]);
const CANCELLED_CONCLUSIONS = new Set(["cancelled", "canceled", "skipped", "stale"]);

export function normalizeActionConclusion(
  rawStatus: string | undefined,
  rawConclusion?: string | undefined,
): "failure" | "success" | "cancelled" | "running" {
  const value = (rawConclusion ?? "").trim().toLowerCase() || (rawStatus ?? "").trim().toLowerCase();
  if (FAILURE_CONCLUSIONS.has(value)) return "failure";
  if (SUCCESS_CONCLUSIONS.has(value)) return "success";
  if (CANCELLED_CONCLUSIONS.has(value)) return "cancelled";
  return "running";
}

export function extractStringLabels(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const out: string[] = [];
  for (const item of rawLabels) {
    const raw =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
          ? (item as { name: string }).name
          : "";
    if (raw.trim()) out.push(raw.trim());
  }
  return out;
}
