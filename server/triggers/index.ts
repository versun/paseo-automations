import type { EventAutomationJob } from "../../shared/schema";
import {
  getProviderDisplayName,
  redactTriggerCredentials,
  type TriggerEventSummary,
  type TriggerFilters,
  type TriggerProvider,
  type TriggerResource,
} from "../../shared/trigger";
import { truncateUtf8 } from "../storage";
import { giteaTriggerAdapter } from "./gitea";
import { githubTriggerAdapter } from "./github";
import { gitlabTriggerAdapter } from "./gitlab";
import type { DetectedTriggerEvent, ObservedTriggerItem, TriggerAdapter } from "./types";

export * from "./types";

const MAX_SEEN_ENTRIES_PER_RESOURCE = 200;
const MAX_PROMPT_CONTEXT_BYTES = 16 * 1024;
const MAX_ENV_JSON_BYTES = 16 * 1024;
const MAX_EVENTS_IN_CONTEXT = 20;
const MAX_FINGERPRINT_LABELS = 50;
const FINGERPRINT_LABELS_MARKER = "|labels=";

const ADAPTERS: Record<TriggerProvider, TriggerAdapter> = {
  github: githubTriggerAdapter,
  gitea: giteaTriggerAdapter,
  gitlab: gitlabTriggerAdapter,
};

export const getTriggerAdapter = (provider: TriggerProvider): TriggerAdapter => ADAPTERS[provider];

function matchesBranchPattern(branch: string, pattern: string): boolean {
  const norm = pattern.trim();
  if (!norm) return false;
  if (norm === "*") return true;
  if (!norm.includes("*")) return branch === norm;
  return new RegExp(`^${norm.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(branch);
}

const normalizeLowerLabels = (labels: readonly string[] | undefined) =>
  (labels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);

export function matchesTriggerFilters(item: ObservedTriggerItem, filters: TriggerFilters): boolean {
  if ((filters.ignoreBots && item.authorIsBot) || (filters.ignoreDrafts && item.isDraft)) return false;

  if (item.resource === "issues" || item.resource === "pull_requests") {
    if (filters.states?.length && !filters.states.includes(item.state as "open" | "closed" | "merged")) return false;
    const wanted = normalizeLowerLabels(filters.labels);
    if (wanted.length > 0) {
      const itemLabels = new Set(normalizeLowerLabels(item.labels));
      if (!wanted.some((w) => itemLabels.has(w))) return false;
    }
  }
  if ((item.resource === "pull_requests" || item.resource === "actions") && filters.branches?.length) {
    const ref = item.ref?.trim() ?? "";
    if (!ref || !filters.branches.some((p) => matchesBranchPattern(ref, p))) return false;
  }
  if (
    item.resource === "actions" &&
    filters.actionConclusions?.length &&
    !filters.actionConclusions.includes(item.state as "failure" | "success" | "cancelled" | "running")
  ) {
    return false;
  }
  return true;
}

function getWantedLabelsSet(filters: TriggerFilters): Set<string> | null {
  const wanted = new Set(normalizeLowerLabels(filters.labels));
  return wanted.size > 0 ? wanted : null;
}

function computeItemLabelsKey(item: ObservedTriggerItem, wantedLabels: ReadonlySet<string> | null): string | null {
  if ((item.resource !== "issues" && item.resource !== "pull_requests") || !wantedLabels?.size) return null;
  let kept = [...new Set(normalizeLowerLabels(item.labels))];
  if (kept.length > MAX_FINGERPRINT_LABELS) {
    const matched = kept.filter((l) => wantedLabels.has(l));
    const others = kept.filter((l) => !wantedLabels.has(l)).sort();
    kept = [...matched, ...others.slice(0, Math.max(0, MAX_FINGERPRINT_LABELS - matched.length))];
  }
  return kept.sort().map(encodeURIComponent).join(",");
}

const effectiveItemState = (item: ObservedTriggerItem) => (item.isDraft ? `${item.state}:draft` : item.state);

function encodeFingerprint(item: ObservedTriggerItem, labelsKey: string | null): string {
  const base = `${effectiveItemState(item)}|${item.activityStamp}`;
  return labelsKey === null ? base : `${base}${FINGERPRINT_LABELS_MARKER}${labelsKey}`;
}

function decodeFingerprint(raw: string) {
  const sep = raw.indexOf("|");
  if (sep < 0) return { effectiveState: raw, activityStamp: "", labelsKey: null };
  const rest = raw.slice(sep + 1);
  const labelsIdx = rest.lastIndexOf(FINGERPRINT_LABELS_MARKER);
  return labelsIdx < 0
    ? { effectiveState: raw.slice(0, sep), activityStamp: rest, labelsKey: null }
    : {
        effectiveState: raw.slice(0, sep),
        activityStamp: rest.slice(0, labelsIdx),
        labelsKey: rest.slice(labelsIdx + FINGERPRINT_LABELS_MARKER.length),
      };
}

function hasGainedTargetLabel(
  prevLabelsKey: string | null,
  nextLabelsKey: string | null,
  wantedLabels: ReadonlySet<string> | null,
): boolean {
  if (prevLabelsKey === null || !nextLabelsKey || !wantedLabels?.size || prevLabelsKey === nextLabelsKey) return false;
  const prevSet = new Set(prevLabelsKey ? prevLabelsKey.split(",") : []);
  for (const encoded of nextLabelsKey.split(",")) {
    if (!encoded || prevSet.has(encoded)) continue;
    let decoded = encoded;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {}
    if (wantedLabels.has(decoded)) return true;
  }
  return false;
}

function hasActivityStampChanged(item: ObservedTriggerItem, prevActivityStamp: string): boolean {
  if (prevActivityStamp === item.activityStamp) return false;
  // Silently upgrade legacy GitHub PR fingerprints ("0:<updated_at>" -> "<updated_at>").
  if (item.resource === "pull_requests" && item.activityStamp && prevActivityStamp === `0:${item.activityStamp}`) {
    return false;
  }
  return true;
}

function resolveEventType(item: ObservedTriggerItem, prevEffectiveState: string | null): string {
  if (item.resource === "releases") return prevEffectiveState === null ? "releases.published" : "releases.updated";
  if (item.resource === "actions") return `actions.${item.state}`;
  if (prevEffectiveState === null) return `${item.resource}.${item.state === "open" ? "opened" : item.state}`;
  if (prevEffectiveState.endsWith(":draft") && !item.isDraft) return `${item.resource}.ready_for_review`;
  const prevBase = prevEffectiveState.replace(/:draft$/, "");
  if (prevBase !== item.state) {
    return item.state === "open" && (prevBase === "closed" || prevBase === "merged")
      ? `${item.resource}.reopened`
      : `${item.resource}.${item.state}`;
  }
  return `${item.resource}.updated`;
}

function boundSeenMap(
  seen: Record<string, string>,
  latestKeys: readonly string[],
  targetResources: readonly TriggerResource[],
): Record<string, string> {
  if (targetResources.length === 0) return seen;
  const targetPrefixes = new Set(targetResources.map((r) => `${r}:`));
  const latestSet = new Set(latestKeys);
  const perKept = new Map<string, Array<[string, string]>>();
  const perOlder = new Map<string, Array<[string, string]>>();
  const untouched: Array<[string, string]> = [];

  for (const entry of Object.entries(seen)) {
    const colon = entry[0].indexOf(":");
    const prefix = colon >= 0 ? entry[0].slice(0, colon + 1) : "";
    if (!targetPrefixes.has(prefix)) {
      untouched.push(entry);
      continue;
    }
    const map = latestSet.has(entry[0]) ? perKept : perOlder;
    const list = map.get(prefix) ?? [];
    list.push(entry);
    map.set(prefix, list);
  }

  let trimmedAny = false;
  const bounded: Array<[string, string]> = [];
  for (const prefix of targetPrefixes) {
    const kept = perKept.get(prefix) ?? [];
    const older = perOlder.get(prefix) ?? [];
    if (kept.length + older.length <= MAX_SEEN_ENTRIES_PER_RESOURCE) {
      bounded.push(...older, ...kept);
    } else {
      trimmedAny = true;
      const budget = Math.max(0, MAX_SEEN_ENTRIES_PER_RESOURCE - kept.length);
      bounded.push(...(budget > 0 ? older.slice(-budget) : []), ...kept);
    }
  }
  return trimmedAny ? Object.fromEntries([...untouched, ...bounded]) : seen;
}

export function evaluatePollDiff(params: {
  resource?: TriggerResource;
  seeded: boolean;
  prevSeen: Record<string, string>;
  observedItems: readonly ObservedTriggerItem[];
  filters: TriggerFilters;
  nowIso: string;
}): { nextSeen: Record<string, string>; events: DetectedTriggerEvent[]; initializedNow: boolean } {
  const { resource, seeded, prevSeen, observedItems, filters, nowIso } = params;
  const nextSeen: Record<string, string> = { ...prevSeen };
  const latestKeys: string[] = [];
  const wantedLabels = getWantedLabelsSet(filters);
  const targetResources: TriggerResource[] = resource
    ? [resource]
    : [...new Set(observedItems.map((i) => i.resource))];

  const events: DetectedTriggerEvent[] = [];
  for (const item of observedItems) {
    latestKeys.push(item.itemKey);
    const labelsKey = computeItemLabelsKey(item, wantedLabels);
    const prevFp = prevSeen[item.itemKey];
    delete nextSeen[item.itemKey];
    nextSeen[item.itemKey] = encodeFingerprint(item, labelsKey);
    if (!seeded) continue;

    let changed = prevFp === undefined;
    let prevEffectiveState: string | null = null;
    if (prevFp !== undefined) {
      const prev = decodeFingerprint(prevFp);
      prevEffectiveState = prev.effectiveState;
      changed =
        prev.effectiveState !== effectiveItemState(item) ||
        hasGainedTargetLabel(prev.labelsKey, labelsKey, wantedLabels) ||
        (filters.includeComments &&
          (item.resource === "issues" || item.resource === "pull_requests") &&
          hasActivityStampChanged(item, prev.activityStamp));
    }
    if (!changed || !matchesTriggerFilters(item, filters)) continue;

    events.push({
      itemKey: item.itemKey,
      resource: item.resource,
      eventType: resolveEventType(item, prevEffectiveState),
      state: item.state,
      title: item.title,
      url: item.url,
      author: item.author,
      number: item.number,
      labels: item.labels,
      ref: item.ref,
      bodyExcerpt: item.bodyExcerpt,
      occurredAt: item.updatedAt ?? item.createdAt ?? nowIso,
    });
  }
  return {
    nextSeen: boundSeenMap(nextSeen, latestKeys, targetResources),
    events,
    initializedNow: !seeded,
  };
}

export function buildPrimaryEventSummary(
  job: Pick<EventAutomationJob, "schedule">,
  events: readonly DetectedTriggerEvent[],
  knownCredentials: readonly string[] = [],
): TriggerEventSummary | undefined {
  const first = events[0];
  if (!first) return undefined;
  const r = (v?: string) => (v ? redactTriggerCredentials(v, knownCredentials) : undefined);
  return {
    provider: job.schedule.provider,
    repository: job.schedule.repository,
    resource: first.resource,
    eventType: first.eventType,
    title: redactTriggerCredentials(first.title, knownCredentials),
    url: r(first.url),
    author: r(first.author),
    number: first.number,
    status: first.state,
    ref: r(first.ref),
    eventCount: events.length,
  };
}

export function formatTriggerPromptContext(
  job: Pick<EventAutomationJob, "id" | "name" | "schedule">,
  events: readonly DetectedTriggerEvent[],
  knownCredentials: readonly string[] = [],
): string {
  if (events.length === 0) return "";
  const shown = events.slice(0, MAX_EVENTS_IN_CONTEXT);
  const lines: string[] = [
    "[UNTRUSTED TRIGGER EVENT CONTEXT]",
    `Provider: ${getProviderDisplayName(job.schedule.provider)} (${job.schedule.provider})`,
    `Repository: ${job.schedule.repository}`,
    `Trigger: ${job.name} (${job.id})`,
    `Matched Events: ${events.length}${events.length > shown.length ? ` (showing first ${shown.length})` : ""}`,
    "",
  ];
  for (let i = 0; i < shown.length; i += 1) {
    const ev = shown[i]!;
    lines.push(`${i + 1}. [${ev.eventType}] ${ev.number !== undefined ? `#${ev.number} ` : ""}${ev.title}`);
    const meta = [
      `state=${ev.state}`,
      ev.author ? `author=@${ev.author}` : "",
      ev.ref ? `ref=${ev.ref}` : "",
      ev.labels?.length ? `labels=${ev.labels.join(",")}` : "",
      ev.occurredAt ? `at=${ev.occurredAt}` : "",
    ].filter(Boolean);
    lines.push(`   ${meta.join(" | ")}`);
    if (ev.url) lines.push(`   URL: ${ev.url}`);
    if (ev.bodyExcerpt) lines.push(`   Excerpt: ${ev.bodyExcerpt.replace(/\s+/g, " ").trim()}`);
  }
  lines.push("[/UNTRUSTED TRIGGER EVENT CONTEXT]");
  return truncateUtf8(
    redactTriggerCredentials(lines.join("\n"), knownCredentials),
    MAX_PROMPT_CONTEXT_BYTES,
    "\n…[trigger event context truncated at 16 KiB]\n[/UNTRUSTED TRIGGER EVENT CONTEXT]",
  );
}

function redactEventForExport(ev: DetectedTriggerEvent, creds: readonly string[]): DetectedTriggerEvent {
  const r = (v: string) => redactTriggerCredentials(v, creds);
  return {
    ...ev,
    itemKey: r(ev.itemKey),
    title: r(ev.title),
    ...(ev.url !== undefined ? { url: r(ev.url) } : {}),
    ...(ev.author !== undefined ? { author: r(ev.author) } : {}),
    ...(ev.ref !== undefined ? { ref: r(ev.ref) } : {}),
    ...(ev.labels !== undefined ? { labels: ev.labels.map(r) } : {}),
    ...(ev.bodyExcerpt !== undefined ? { bodyExcerpt: r(ev.bodyExcerpt) } : {}),
  };
}

function serializeEventsJsonBounded(
  events: readonly DetectedTriggerEvent[],
  knownCredentials: readonly string[],
  maxBytes: number,
): string {
  const redacted = events.slice(0, MAX_EVENTS_IN_CONTEXT).map((ev) => redactEventForExport(ev, knownCredentials));
  const tryEncode = (list: readonly DetectedTriggerEvent[]) => {
    const json = redactTriggerCredentials(JSON.stringify(list), knownCredentials);
    return Buffer.byteLength(json, "utf8") <= maxBytes ? json : null;
  };
  for (let count = redacted.length; count >= 1; count -= 1) {
    const candidate = tryEncode(redacted.slice(0, count));
    if (candidate !== null) return candidate;
  }
  const first = redacted[0];
  if (!first) return "[]";
  const withoutBody: DetectedTriggerEvent = { ...first, bodyExcerpt: undefined };
  const noBodyJson = tryEncode([withoutBody]);
  if (noBodyJson !== null) return noBodyJson;

  const minimalBase: DetectedTriggerEvent = {
    ...withoutBody,
    title: "",
    labels: undefined,
    url: withoutBody.url ? truncateUtf8(withoutBody.url, 1024) : undefined,
  };
  let budget = Math.max(0, maxBytes - Buffer.byteLength(JSON.stringify([minimalBase]), "utf8") - 16);
  let candidate = tryEncode([{ ...minimalBase, title: truncateUtf8(withoutBody.title, budget, budget > 0 ? "…" : "") }]);
  while (candidate === null && budget > 0) {
    budget = Math.floor(budget / 2);
    candidate = tryEncode([{ ...minimalBase, title: budget > 0 ? truncateUtf8(withoutBody.title, budget, "…") : "" }]);
  }
  return candidate ?? "[]";
}

export function buildTriggerScriptEnv(
  job: Pick<EventAutomationJob, "id" | "name" | "schedule">,
  events: readonly DetectedTriggerEvent[],
  knownCredentials: readonly string[] = [],
): Record<string, string> {
  const first = events[0];
  const r = (v: string) => redactTriggerCredentials(v, knownCredentials);
  return {
    PASEO_AUTOMATIONS_TRIGGER_ID: job.id,
    PASEO_AUTOMATIONS_TRIGGER_NAME: job.name,
    PASEO_AUTOMATIONS_TRIGGER_PROVIDER: job.schedule.provider,
    PASEO_AUTOMATIONS_TRIGGER_REPO: job.schedule.repository,
    PASEO_AUTOMATIONS_TRIGGER_EVENT_COUNT: String(events.length),
    ...(first
      ? {
          PASEO_AUTOMATIONS_TRIGGER_EVENT_TYPE: first.eventType,
          PASEO_AUTOMATIONS_TRIGGER_EVENT_TITLE: r(first.title),
          ...(first.url ? { PASEO_AUTOMATIONS_TRIGGER_EVENT_URL: r(first.url) } : {}),
          ...(first.ref ? { PASEO_AUTOMATIONS_TRIGGER_EVENT_REF: r(first.ref) } : {}),
        }
      : {}),
    PASEO_AUTOMATIONS_TRIGGER_EVENTS_JSON: serializeEventsJsonBounded(events, knownCredentials, MAX_ENV_JSON_BYTES),
  };
}
