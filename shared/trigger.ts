import { z } from "zod";
import { floorToMinute, isZhLocale } from "./schedule-time";
import {
  DEFAULT_TRIGGER_FILTERS,
  EventScheduleSchema,
  EventTriggerStateSchema,
  TriggerActionConclusionSchema,
  TriggerEventSummarySchema,
  TriggerFiltersSchema,
  TriggerItemStateSchema,
  TriggerProviderSchema,
  TriggerResourceSchema,
  isEventJob,
  type AutomationJob,
  type EventAutomationJob,
  type EventSchedule,
  type EventTriggerState,
  type TriggerActionConclusion,
  type TriggerEventSummary,
  type TriggerFilters,
  type TriggerItemState,
  type TriggerProvider,
  type TriggerResource,
} from "./schema";

export {
  DEFAULT_TRIGGER_FILTERS,
  EventScheduleSchema,
  EventTriggerStateSchema,
  TriggerActionConclusionSchema,
  TriggerEventSummarySchema,
  TriggerFiltersSchema,
  TriggerItemStateSchema,
  TriggerProviderSchema,
  TriggerResourceSchema,
  isEventJob,
  type EventAutomationJob,
  type EventSchedule,
  type EventTriggerState,
  type TriggerActionConclusion,
  type TriggerEventSummary,
  type TriggerFilters,
  type TriggerItemState,
  type TriggerProvider,
  type TriggerResource,
};

export const TRIGGER_PROVIDERS: readonly TriggerProvider[] = ["github", "gitea", "gitlab"] as const;
export const TRIGGER_RESOURCES: readonly TriggerResource[] = ["issues", "pull_requests", "actions", "releases"] as const;

export const TriggerConnectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: TriggerProviderSchema,
  baseUrl: z.string().min(1),
  hasCredential: z.boolean().default(false),
  credentialPreview: z.string().optional(),
  accountLogin: z.string().nullable().optional(),
  lastTestedAt: z.string().nullable().optional(),
  lastTestOk: z.boolean().nullable().optional(),
  lastTestError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TriggerConnection = z.infer<typeof TriggerConnectionSchema>;

export const TriggerConnectionDraftSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  provider: TriggerProviderSchema,
  baseUrl: z.string().default(""),
  /** Plaintext API credential supplied on create/rotate; stored only in 0o600 credentials file. */
  credential: z.string().optional(),
});
export type TriggerConnectionDraft = z.infer<typeof TriggerConnectionDraftSchema>;

export const DEFAULT_PROVIDER_BASE_URLS: Record<TriggerProvider, string> = {
  github: "https://api.github.com",
  gitea: "https://gitea.com",
  gitlab: "https://gitlab.com",
};

const PROVIDER_DISPLAY_NAMES: Record<TriggerProvider, string> = { github: "GitHub", gitea: "Gitea", gitlab: "GitLab" };
export const getProviderDisplayName = (provider: TriggerProvider) => PROVIDER_DISPLAY_NAMES[provider];

export function normalizeTriggerBaseUrl(
  provider: TriggerProvider,
  rawUrl: string,
  locale?: string,
): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const zh = isZhLocale(locale);
  const fail = (zhMsg: string, enMsg: string) => ({ ok: false as const, error: zh ? zhMsg : enMsg });
  const effective = rawUrl.trim() || DEFAULT_PROVIDER_BASE_URLS[provider];
  if (!effective) return fail("实例地址不能为空。", "Instance base URL cannot be empty.");

  let parsed: URL;
  try {
    parsed = new URL(effective);
  } catch {
    return fail(`无效的实例地址：${effective}`, `Invalid instance base URL: ${effective}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return fail("实例地址必须使用 https:// 或 http:// 协议。", "Instance base URL must use https:// or http://.");
  }
  if (!parsed.hostname) return fail("实例地址缺少主机名。", "Instance base URL is missing a hostname.");
  if (parsed.username || parsed.password) {
    return fail(
      "实例地址不能包含内嵌凭据（username:password）。",
      "Instance base URL must not contain embedded credentials (username:password).",
    );
  }
  if (parsed.search || parsed.hash) {
    return fail("实例地址不能包含查询参数或锚点。", "Instance base URL must not contain query parameters or fragments.");
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (provider === "github") {
    const host = parsed.hostname.toLowerCase();
    if (host === "github.com" || host === "www.github.com" || host === "api.github.com") {
      return { ok: true, baseUrl: "https://api.github.com" };
    }
  } else if (provider === "gitea") {
    pathname = pathname.replace(/\/api\/v1$/i, "");
  } else if (provider === "gitlab") {
    pathname = pathname.replace(/\/api\/v4$/i, "");
  }
  return { ok: true, baseUrl: `${parsed.origin}${pathname}` };
}

const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function normalizeRepositoryPath(
  provider: TriggerProvider,
  rawRepo: string,
  locale?: string,
): { ok: true; repository: string } | { ok: false; error: string } {
  const zh = isZhLocale(locale);
  const fail = (zhMsg: string, enMsg: string) => ({ ok: false as const, error: zh ? zhMsg : enMsg });
  let cleaned = rawRepo.trim();
  if (!cleaned) return fail("仓库路径不能为空（例如 owner/repo）。", "Repository path cannot be empty (e.g. owner/repo).");

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      cleaned = new URL(cleaned).pathname;
    } catch {
      return fail(`无效的仓库路径：${rawRepo}`, `Invalid repository path: ${rawRepo}`);
    }
  }
  const segments = cleaned.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);

  if (provider === "gitlab") {
    if (segments.length < 2 || segments.length > 20) {
      return fail(
        "GitLab 项目路径格式应为 group/project（支持多级子组）。",
        "GitLab project path must be in group/project format (nested subgroups supported).",
      );
    }
  } else if (segments.length !== 2) {
    const name = getProviderDisplayName(provider);
    return fail(`${name} 仓库路径格式应为 owner/repo。`, `${name} repository path must be in owner/repo format.`);
  }
  for (const seg of segments) {
    if (seg === "." || seg === ".." || !REPO_SEGMENT_RE.test(seg)) {
      return fail(`仓库路径包含非法片段：${seg}`, `Repository path contains an invalid segment: ${seg}`);
    }
  }
  return { ok: true, repository: segments.join("/") };
}

const KNOWN_CREDENTIAL_PREFIXES = [
  "github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "glpat-", "gloas-", "glrt-", "gldt-",
] as const;

export function maskCredentialPreview(credential: string): string {
  const trimmed = credential.trim();
  if (!trimmed) return "";
  for (const prefix of KNOWN_CREDENTIAL_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return `${prefix}••••${trimmed.length >= prefix.length + 4 ? trimmed.slice(-4) : ""}`;
    }
  }
  if (trimmed.length >= 12) return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
  return trimmed.length >= 6 ? `••••${trimmed.slice(-2)}` : "••••";
}

const TOKEN_PATTERN_RE = /\b(?:github_pat_[A-Za-z0-9_]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|gl(?:pat|oas|rt|dt)-[A-Za-z0-9_-]{10,})\b/g;
const AUTH_HEADER_RE = /((?:authorization|private-token)\s*:\s*(?:(?:bearer|token)\s+)?)([^\s,;'"\\]+)/gi;

export function redactTriggerCredentials(input: string, knownCredentials: readonly string[] = []): string {
  if (!input) return input;
  let out = input;
  const uniqueKnown = [...new Set(knownCredentials.map((c) => c.trim()).filter((c) => c.length >= 6))].sort(
    (a, b) => b.length - a.length,
  );
  for (const cred of uniqueKnown) {
    if (out.includes(cred)) out = out.split(cred).join("[REDACTED]");
  }
  return out.replace(TOKEN_PATTERN_RE, "[REDACTED]").replace(AUTH_HEADER_RE, "$1[REDACTED]");
}

export function normalizeStringList(items: readonly string[] | undefined): string[] | undefined {
  if (!items) return undefined;
  const cleaned = [...new Set(items.map((item) => item.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
}

export function formatPollIntervalHuman(minutes: number, locale?: string): string {
  const zh = isZhLocale(locale);
  if (minutes % 60 === 0 && minutes >= 60) {
    const hours = minutes / 60;
    return zh ? `每 ${hours} 小时` : hours === 1 ? "Every hour" : `Every ${hours}h`;
  }
  return zh ? `每 ${minutes} 分钟` : minutes === 1 ? "Every 1m" : `Every ${minutes}m`;
}

export function getNextTriggerPollAt(
  target:
    | { enabled: boolean; pollIntervalMinutes: number; lastPolledAt?: string | null }
    | Pick<AutomationJob, "enabled" | "schedule" | "eventState">,
  after: Date,
): Date | null {
  if (!target.enabled) return null;
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) return null;

  let pollIntervalMinutes: number;
  let lastPolledAt: string | null | undefined;
  if ("schedule" in target) {
    if (target.schedule.kind !== "event") return null;
    pollIntervalMinutes = target.schedule.pollIntervalMinutes;
    lastPolledAt = target.eventState?.lastPolledAt;
  } else {
    pollIntervalMinutes = target.pollIntervalMinutes;
    lastPolledAt = target.lastPolledAt;
  }

  const nextTickMs = floorToMinute(after).getTime() + 60_000;
  const lastPolledMs = lastPolledAt ? Date.parse(lastPolledAt) : Number.NaN;
  if (!Number.isFinite(lastPolledMs)) return new Date(nextTickMs);
  const intervalMs = Math.max(1, pollIntervalMinutes) * 60_000;
  const alignedTickMs = Math.ceil((lastPolledMs + intervalMs - 5_000) / 60_000) * 60_000;
  return new Date(Math.max(alignedTickMs, nextTickMs));
}
