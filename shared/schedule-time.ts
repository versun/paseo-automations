import type { ScheduleRule, TriggerFilters } from "./schema";

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DOW_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAY_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const isZhLocale = (locale?: string) => !locale || locale.toLowerCase().startsWith("zh");

function parseCronField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  normalizeSevenToZero = false,
): { values: Set<number>; wildcard: boolean } {
  const field = raw.trim().toLowerCase();
  if (!field) throw new Error("Empty cron field.");
  const wildcard = field === "*" || field === "?";
  const values = new Set<number>();
  const effectiveMax = normalizeSevenToZero ? 7 : max;

  const parseRawAtom = (token: string): number => {
    if (names && Object.hasOwn(names, token)) return names[token]!;
    if (!/^\d+$/.test(token)) throw new Error(`Invalid cron token "${token}".`);
    const num = Number.parseInt(token, 10);
    if (num < min || num > effectiveMax) throw new Error(`Cron value ${num} out of range [${min}, ${effectiveMax}].`);
    return num;
  };
  const addRange = (start: number, end: number, step: number) => {
    for (let v = start; v <= end; v += step) values.add(normalizeSevenToZero && v === 7 ? 0 : v);
  };

  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty list element in "${raw}".`);
    const [rangePart, stepPart, extra] = trimmed.split("/");
    if (extra !== undefined) throw new Error(`Invalid step syntax "${trimmed}".`);

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) throw new Error(`Invalid step "${stepPart}".`);
      step = Number.parseInt(stepPart, 10);
      if (step < 1) throw new Error("Cron step must be >= 1.");
    }

    if (rangePart === "*" || rangePart === "?") {
      addRange(min, max, step);
    } else if (rangePart.includes("-")) {
      const [startRaw, endRaw, extraDash] = rangePart.split("-");
      if (extraDash !== undefined || !startRaw || !endRaw) throw new Error(`Invalid range "${rangePart}".`);
      const start = parseRawAtom(startRaw);
      let end = parseRawAtom(endRaw);
      if (normalizeSevenToZero && endRaw === "sun" && start > 0 && start <= 7) end = 7;
      if (start > end) throw new Error(`Range start ${start} > end ${end} in "${rangePart}".`);
      addRange(start, end, step);
    } else {
      const rawSingle = parseRawAtom(rangePart);
      const single = normalizeSevenToZero && rawSingle === 7 ? 0 : rawSingle;
      if (stepPart !== undefined) addRange(single, max, step);
      else values.add(single);
    }
  }
  if (values.size === 0) throw new Error(`Cron field "${raw}" matched no values.`);
  return { values, wildcard };
}

export function parseCronExpression(expression: string, locale = "zh-CN"): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      isZhLocale(locale)
        ? "Cron 表达式必须包含 5 段（分 时 日 月 周）。"
        : "Cron expression must have 5 fields (minute hour day month weekday).",
    );
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts as [string, string, string, string, string];
  const minutes = parseCronField(minRaw, 0, 59);
  const hours = parseCronField(hourRaw, 0, 23);
  const daysOfMonth = parseCronField(domRaw, 1, 31);
  const months = parseCronField(monthRaw, 1, 12, MONTH_NAMES);
  const daysOfWeek = parseCronField(dowRaw, 0, 6, DOW_NAMES, true);

  if (!daysOfMonth.wildcard && daysOfWeek.wildcard) {
    const possible = [...months.values].some((m) =>
      [...daysOfMonth.values].some((d) => d <= (MAX_DAYS_IN_MONTH[m] ?? 31)),
    );
    if (!possible) {
      throw new Error(
        isZhLocale(locale)
          ? "Cron 日期与月份组合无效（所选月份不存在该日期）。"
          : "Cron day-of-month never occurs in the selected month(s).",
      );
    }
  }
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard,
  };
}

export function validateCronExpression(expression: string, locale = "zh-CN"): { ok: true } | { ok: false; error: string } {
  try {
    parseCronExpression(expression, locale);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const TIME_ZONE_CACHE_LIMIT = 1024;
const validTimeZoneCache = new Map<string, boolean>();
const offsetFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getOffsetFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = offsetFormatterCache.get(timeZone);
  if (cached) return cached;
  if (validTimeZoneCache.get(timeZone) === false) return null;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    if (offsetFormatterCache.size >= TIME_ZONE_CACHE_LIMIT) offsetFormatterCache.clear();
    offsetFormatterCache.set(timeZone, fmt);
    if (validTimeZoneCache.size >= TIME_ZONE_CACHE_LIMIT) validTimeZoneCache.clear();
    validTimeZoneCache.set(timeZone, true);
    return fmt;
  } catch {
    if (validTimeZoneCache.size >= TIME_ZONE_CACHE_LIMIT) validTimeZoneCache.clear();
    validTimeZoneCache.set(timeZone, false);
    return null;
  }
}

export function isValidTimeZone(timeZone: string): boolean {
  const trimmed = timeZone?.trim();
  if (!trimmed) return false;
  const cached = validTimeZoneCache.get(trimmed);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    valid = true;
  } catch {}
  if (validTimeZoneCache.size >= TIME_ZONE_CACHE_LIMIT) validTimeZoneCache.clear();
  validTimeZoneCache.set(trimmed, valid);
  return valid;
}

// Common fallback zones when Intl.supportedValuesOf("timeZone") is unavailable (e.g. some Hermes builds).
const FALLBACK_TIME_ZONES = [
  "UTC",
  "Africa/Cairo",
  "Africa/Johannesburg",
  "America/Anchorage",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Mexico_City",
  "America/New_York",
  "America/Sao_Paulo",
  "America/Toronto",
  "Asia/Bangkok",
  "Asia/Dubai",
  "Asia/Hong_Kong",
  "Asia/Jakarta",
  "Asia/Kolkata",
  "Asia/Seoul",
  "Asia/Shanghai",
  "Asia/Singapore",
  "Asia/Taipei",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Europe/Berlin",
  "Europe/London",
  "Europe/Moscow",
  "Europe/Paris",
  "Pacific/Auckland",
  "Pacific/Honolulu",
];

let baseTimeZoneCache: string[] | null = null;

function getBaseTimeZones(): string[] {
  if (baseTimeZoneCache) return baseTimeZoneCache;
  let zones: string[];
  try {
    zones =
      typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("timeZone")
        : [];
  } catch {
    zones = [];
  }
  if (zones.length === 0) zones = [...FALLBACK_TIME_ZONES];
  // Intl.supportedValuesOf("timeZone") excludes UTC; add it explicitly.
  if (!zones.includes("UTC")) zones = ["UTC", ...zones];
  baseTimeZoneCache = zones;
  return zones;
}

/**
 * Builds the sorted list of selectable IANA time zones for the picker.
 * Keeps the current value selectable even when it is an alias or invalid
 * (e.g. loaded from settings written before validation existed).
 */
export function resolveTimeZoneOptions(
  currentTimeZone?: string,
  extraTimeZones?: readonly string[],
): string[] {
  const zones = new Set(getBaseTimeZones());
  const current = currentTimeZone?.trim();
  if (current) zones.add(current);
  if (extraTimeZones) {
    for (const tz of extraTimeZones) {
      const trimmed = tz?.trim();
      if (trimmed) zones.add(trimmed);
    }
  }
  return [...zones].sort((a, b) => a.localeCompare(b));
}

export type TimeZoneRegionKey = "common" | "all" | "Asia" | "America" | "Europe" | "Oceania" | "Africa" | "UTC";

export const TIME_ZONE_REGION_KEYS: readonly TimeZoneRegionKey[] = [
  "common",
  "all",
  "Asia",
  "America",
  "Europe",
  "Oceania",
  "Africa",
  "UTC",
];

const CURATED_COMMON_TIME_ZONES: readonly string[] = [
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
];

export interface TimeZoneOptionMeta {
  id: string;
  region: string;
  city: string;
  offsetLabel: string;
  compactOffset: string;
  searchText: string;
}

export function getSystemTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    if (resolved && isValidTimeZone(resolved)) return resolved;
  } catch {}
  return "UTC";
}

export function getTimeZoneOffsetLabel(timeZone: string, date = new Date()): string {
  const trimmed = timeZone?.trim();
  if (!trimmed) return "";
  if (trimmed === "UTC") return "UTC+00:00";
  const fmt = getOffsetFormatter(trimmed);
  if (!fmt) return "";
  try {
    const part = fmt.formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? "";
    if (part === "GMT" || part === "UTC" || part === "GMT+00:00" || part === "GMT-00:00") return "UTC+00:00";
    if (/^GMT[+-]\d{2}:\d{2}$/.test(part)) return `UTC${part.slice(3)}`;
  } catch {}
  return "";
}

export function formatCompactUtcOffset(offsetLabel: string): string {
  if (!offsetLabel) return "";
  if (offsetLabel === "UTC+00:00") return "UTC";
  const match = /^UTC([+-])(\d{2}):(\d{2})$/.exec(offsetLabel);
  if (!match) return offsetLabel;
  const hours = Number.parseInt(match[2]!, 10);
  return match[3] === "00" ? `UTC${match[1]}${hours}` : `UTC${match[1]}${hours}:${match[3]}`;
}

export function getCommonTimeZones(systemTimeZone?: string, available?: ReadonlySet<string>): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (tz?: string) => {
    const trimmed = tz?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    if (available && !available.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  add(systemTimeZone);
  for (const tz of CURATED_COMMON_TIME_ZONES) add(tz);
  return ordered;
}

function buildOffsetSearchText(offsetLabel: string, compactOffset: string): string {
  if (!offsetLabel) return "";
  const match = /^UTC([+-])(\d{2}):(\d{2})$/.exec(offsetLabel);
  if (!match) return `${offsetLabel} ${compactOffset}`.trim();
  const sign = match[1]!;
  const hh = match[2]!;
  const mm = match[3]!;
  const hours = Number.parseInt(hh, 10);
  const tokens = new Set<string>([
    offsetLabel,
    compactOffset,
    `UTC${sign}${hours}:${mm}`,
    `GMT${sign}${hh}:${mm}`,
    `GMT${sign}${hours}:${mm}`,
  ]);
  if (mm === "00") tokens.add(`GMT${sign}${hours}`);
  if (offsetLabel === "UTC+00:00") {
    tokens.add("UTC+0");
    tokens.add("GMT");
  }
  return [...tokens].filter(Boolean).join(" ");
}

export function resolveTimeZoneMeta(options: readonly string[], date = new Date()): TimeZoneOptionMeta[] {
  return options.map((id) => {
    const parts = id.split("/");
    const region = parts.length > 1 ? parts[0]! : "UTC";
    const city = parts.length > 1 ? parts.slice(1).join(" / ").replace(/_/g, " ") : id;
    const offsetLabel = getTimeZoneOffsetLabel(id, date);
    const compactOffset = formatCompactUtcOffset(offsetLabel);
    const offsetSearch = buildOffsetSearchText(offsetLabel, compactOffset);
    return {
      id,
      region,
      city,
      offsetLabel,
      compactOffset,
      searchText: `${id} ${city}${offsetSearch ? ` ${offsetSearch}` : ""}`.toLowerCase(),
    };
  });
}

export function filterTimeZoneMeta(
  items: readonly TimeZoneOptionMeta[],
  query: string,
  region: TimeZoneRegionKey,
  commonIds: readonly string[],
): TimeZoneOptionMeta[] {
  const needle = query.trim().toLowerCase();
  if (needle) {
    return items.filter((item) => item.searchText.includes(needle));
  }
  if (region === "common") {
    const byId = new Map(items.map((item) => [item.id, item]));
    const out: TimeZoneOptionMeta[] = [];
    for (const id of commonIds) {
      const hit = byId.get(id);
      if (hit) out.push(hit);
    }
    return out;
  }
  if (region === "all") return [...items];
  if (region === "Oceania") return items.filter((item) => item.region === "Australia" || item.region === "Pacific");
  if (region === "UTC") return items.filter((item) => item.id === "UTC" || item.region === "Etc");
  return items.filter((item) => item.region === region);
}

const STRICT_ISO_ONCE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/;

export function validateOnceTimestamp(
  at: string,
  options?: { allowPast?: boolean; nowMs?: number; locale?: string },
): { ok: true; ms: number } | { ok: false; error: string } {
  const zh = isZhLocale(options?.locale);
  const fail = (zhMsg: string, enMsg: string) => ({ ok: false as const, error: zh ? zhMsg : enMsg });
  const trimmed = at.trim();
  const match = STRICT_ISO_ONCE_RE.exec(trimmed);
  if (!match) {
    return fail(
      "请输入带时区的 ISO 8601 时间（例如 2026-12-15T09:00:00+08:00 或 2026-12-15T01:00:00Z）",
      "Enter an ISO 8601 timestamp with timezone (e.g. 2026-12-15T09:00:00+08:00 or 2026-12-15T01:00:00Z)",
    );
  }
  const [year, month, day, hour, minute, second] = [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
    Number.parseInt(match[4]!, 10),
    Number.parseInt(match[5]!, 10),
    match[6] ? Number.parseInt(match[6], 10) : 0,
  ];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || day < 1 || day > 31 || check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return fail(`日期无效：${match[1]}-${match[2]}-${match[3]}`, `Invalid date: ${match[1]}-${match[2]}-${match[3]}`);
  }
  if (hour > 23 || minute > 59 || second > 59) return fail("时分秒超出有效范围。", "Time (HH:MM:SS) is out of range.");
  if (match[7] !== "Z" && (Number.parseInt(match[8]!, 10) > 14 || Number.parseInt(match[9]!, 10) > 59)) {
    return fail("时区偏移超出有效范围。", "Timezone offset is out of range.");
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return fail("一次性任务时间格式无效。", "Invalid one-shot timestamp format.");
  if (!options?.allowPast && ms <= (options?.nowMs ?? Date.now())) {
    return fail("一次性任务的触发时间必须在未来。", "One-shot trigger time must be in the future.");
  }
  return { ok: true, ms };
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    if (formatterCache.size >= TIME_ZONE_CACHE_LIMIT) formatterCache.clear();
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export interface ZonedDateParts { year: number; month: number; day: number; hour: number; minute: number; dayOfWeek: number }

export function getZonedParts(date: Date, timeZone: string): ZonedDateParts {
  const trimmed = timeZone?.trim();
  const safeTz = trimmed && isValidTimeZone(trimmed) ? trimmed : "UTC";
  const parts = getPartsFormatter(safeTz).formatToParts(Number.isFinite(date.getTime()) ? date : new Date(0));
  const out: ZonedDateParts = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, dayOfWeek: 0 };
  for (const p of parts) {
    if (p.type === "year") out.year = Number.parseInt(p.value, 10);
    else if (p.type === "month") out.month = Number.parseInt(p.value, 10);
    else if (p.type === "day") out.day = Number.parseInt(p.value, 10);
    else if (p.type === "hour") out.hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") out.minute = Number.parseInt(p.value, 10);
    else if (p.type === "weekday") out.dayOfWeek = DOW_NAMES[p.value.slice(0, 3).toLowerCase()] ?? 0;
  }
  return out;
}

const sameDay = (a: ZonedDateParts, b: ZonedDateParts) => a.year === b.year && a.month === b.month && a.day === b.day;

function matchesCronDay(parsed: ParsedCron, parts: ZonedDateParts): boolean {
  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
  return parsed.domWildcard && parsed.dowWildcard ? true : parsed.domWildcard ? dowMatch : parsed.dowWildcard ? domMatch : domMatch || dowMatch;
}

export function matchesCronAt(expression: string, timeZone: string, date: Date): boolean {
  if (!isValidTimeZone(timeZone)) return false;
  const parsed = parseCronExpression(expression);
  const parts = getZonedParts(date, timeZone);
  return parsed.minutes.has(parts.minute) && parsed.hours.has(parts.hour) && parsed.months.has(parts.month) && matchesCronDay(parsed, parts);
}

export const floorToMinute = (date: Date) => new Date(Math.floor(date.getTime() / 60_000) * 60_000);
const getOnceCatchUpFloorMs = (now: Date, catchUpWindowMinutes: number) =>
  floorToMinute(now).getTime() - Math.max(1, catchUpWindowMinutes) * 60_000;

export function getExpiredOnceTarget(
  rule: ScheduleRule,
  now: Date,
  lastScheduledAt: string | null | undefined,
  catchUpWindowMinutes: number,
): Date | null {
  if (rule.kind !== "once") return null;
  const targetMs = Date.parse(rule.at);
  if (!Number.isFinite(targetMs)) return null;
  const lastMs = lastScheduledAt ? Date.parse(lastScheduledAt) : Number.NaN;
  if (Number.isFinite(lastMs) && lastMs >= targetMs) return null;
  return targetMs < getOnceCatchUpFloorMs(now, catchUpWindowMinutes) ? new Date(targetMs) : null;
}

function tryParseCron(rule: Extract<ScheduleRule, { kind: "cron" }>): ParsedCron | null {
  if (!isValidTimeZone(rule.timeZone)) return null;
  try {
    return parseCronExpression(rule.expression);
  } catch {
    return null;
  }
}

export function getNextRunAt(
  rule: ScheduleRule,
  after: Date,
  lastScheduledAt?: string | null,
  createdAt?: string | null,
): Date | null {
  if (rule.kind === "event") return null;
  if (rule.kind === "once") {
    const targetMs = Date.parse(rule.at);
    if (!Number.isFinite(targetMs) || (lastScheduledAt && Date.parse(lastScheduledAt) >= targetMs)) return null;
    return targetMs > after.getTime() ? new Date(targetMs) : null;
  }
  if (rule.kind === "interval") {
    const stepMs = Math.max(1, rule.minutes) * 60_000;
    const parsedAnchor = lastScheduledAt || createdAt ? Date.parse((lastScheduledAt || createdAt)!) : Number.NaN;
    const anchorMs = Number.isFinite(parsedAnchor) ? floorToMinute(new Date(parsedAnchor)).getTime() : floorToMinute(after).getTime();
    let candidate = anchorMs + stepMs;
    if (candidate <= after.getTime()) candidate += (Math.floor((after.getTime() - candidate) / stepMs) + 1) * stepMs;
    return new Date(candidate);
  }
  const parsed = tryParseCron(rule);
  if (!parsed) return null;

  const startMs = floorToMinute(after).getTime() + 60_000;
  const limitMs = startMs + 4 * 366 * 24 * 60 * 60_000;
  for (let cursorMs = startMs; cursorMs <= limitMs; ) {
    const date = new Date(cursorMs);
    const parts = getZonedParts(date, rule.timeZone);
    if (!parsed.months.has(parts.month) || !matchesCronDay(parsed, parts)) {
      const rem = (23 - parts.hour) * 60 + (59 - parts.minute);
      let stepMin = 1;
      for (const slack of [0, 60, 120]) {
        const jumpMin = rem - slack;
        if (jumpMin > 0 && sameDay(getZonedParts(new Date(cursorMs + jumpMin * 60_000), rule.timeZone), parts)) {
          stepMin = jumpMin + 1;
          break;
        }
      }
      cursorMs += stepMin * 60_000;
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      const jumpMin = Math.max(1, 60 - parts.minute);
      const probe = getZonedParts(new Date(cursorMs + jumpMin * 60_000), rule.timeZone);
      const safeHourJump = probe.minute === 0 && probe.hour === (parts.hour + 1) % 24 && (parts.hour === 23 || sameDay(probe, parts));
      cursorMs += (safeHourJump ? jumpMin : 1) * 60_000;
      continue;
    }
    if (parsed.minutes.has(parts.minute)) return date;
    cursorMs += 60_000;
  }
  return null;
}

export function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  return la.length === lb.length && la.every((v, i) => v === lb[i]);
}

export function areTriggerFiltersEqual(a: TriggerFilters, b: TriggerFilters): boolean {
  return (
    a.ignoreBots === b.ignoreBots &&
    a.ignoreDrafts === b.ignoreDrafts &&
    a.includeComments === b.includeComments &&
    areStringArraysEqual(a.states, b.states) &&
    areStringArraysEqual(a.labels, b.labels) &&
    areStringArraysEqual(a.branches, b.branches) &&
    areStringArraysEqual(a.actionConclusions, b.actionConclusions)
  );
}

export function isSameScheduleRule(a: ScheduleRule, b: ScheduleRule): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "cron" && b.kind === "cron") return a.expression === b.expression && a.timeZone === b.timeZone;
  if (a.kind === "interval" && b.kind === "interval") return a.minutes === b.minutes;
  if (a.kind === "once" && b.kind === "once") return a.at === b.at;
  if (a.kind === "event" && b.kind === "event") {
    return (
      a.provider === b.provider &&
      a.connectionId === b.connectionId &&
      a.repository === b.repository &&
      a.pollIntervalMinutes === b.pollIntervalMinutes &&
      areStringArraysEqual(a.resources, b.resources) &&
      areTriggerFiltersEqual(a.filters, b.filters)
    );
  }
  return false;
}

export function getMostRecentDueAt(rule: ScheduleRule, now: Date, since: Date, catchUpWindowMinutes: number): Date | null {
  if (rule.kind === "event") return null;
  const nowMinMs = floorToMinute(now).getTime();
  const windowFloorMs = nowMinMs - Math.max(0, catchUpWindowMinutes) * 60_000;

  if (rule.kind === "once") {
    const targetMs = Date.parse(rule.at);
    if (!Number.isFinite(targetMs) || targetMs > now.getTime() || since.getTime() >= targetMs || targetMs < getOnceCatchUpFloorMs(now, catchUpWindowMinutes)) {
      return null;
    }
    return new Date(targetMs);
  }
  if (rule.kind === "interval") {
    const stepMs = Math.max(1, rule.minutes) * 60_000;
    const anchorMs = floorToMinute(since).getTime();
    const elapsed = nowMinMs - anchorMs;
    if (elapsed < stepMs) return null;
    const latestDueMs = anchorMs + Math.floor(elapsed / stepMs) * stepMs;
    return latestDueMs >= windowFloorMs ? new Date(latestDueMs) : null;
  }
  const parsed = tryParseCron(rule);
  if (!parsed) return null;

  const minScanMs = Math.max(windowFloorMs, floorToMinute(since).getTime() + 60_000);
  for (let cursorMs = nowMinMs; cursorMs >= minScanMs; ) {
    const candidate = new Date(cursorMs);
    const parts = getZonedParts(candidate, rule.timeZone);
    if (!parsed.months.has(parts.month) || !matchesCronDay(parsed, parts)) {
      const jumpMin = parts.hour * 60 + parts.minute;
      if (jumpMin > 0) {
        const probe = getZonedParts(new Date(cursorMs - jumpMin * 60_000), rule.timeZone);
        if (sameDay(probe, parts)) {
          cursorMs -= (jumpMin + (probe.hour === 0 && probe.minute === 0 ? 1 : 0)) * 60_000;
          continue;
        }
        if (parts.hour >= 2) {
          cursorMs -= Math.max(1, (parts.hour - 2) * 60 + parts.minute) * 60_000;
          continue;
        }
      }
      cursorMs -= 60_000;
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      if (parts.minute > 0) {
        const probe = getZonedParts(new Date(cursorMs - parts.minute * 60_000), rule.timeZone);
        if (sameDay(probe, parts) && probe.hour === parts.hour && probe.minute === 0) {
          cursorMs -= (parts.minute + 1) * 60_000;
          continue;
        }
      }
      cursorMs -= 60_000;
      continue;
    }
    if (parsed.minutes.has(parts.minute)) return candidate;
    cursorMs -= 60_000;
  }
  return null;
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);

export function getLocalDateKey(date: Date, timeZone = "Asia/Shanghai"): string {
  const p = getZonedParts(date, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function formatTimeHM(date: Date, timeZone = "Asia/Shanghai"): string {
  const p = getZonedParts(date, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function formatDateTimeShort(iso: string, timeZone = "Asia/Shanghai"): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const p = getZonedParts(d, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function formatIsoInTimeZone(date: Date, timeZone = "Asia/Shanghai"): string {
  const trimmed = timeZone?.trim();
  if (!trimmed) return date.toISOString();
  const fmt = getOffsetFormatter(trimmed);
  if (!fmt) return date.toISOString();
  let offsetSuffix: string | null = null;
  try {
    const tzName = fmt.formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? "";
    if (tzName === "GMT" || tzName === "UTC" || tzName === "GMT+00:00" || tzName === "GMT-00:00") offsetSuffix = "Z";
    else offsetSuffix = /^GMT([+-]\d{2}:\d{2})$/.exec(tzName)?.[1] ?? null;
  } catch {}
  if (!offsetSuffix) return date.toISOString();
  const p = getZonedParts(date, trimmed);
  return `${String(p.year).padStart(4, "0")}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(date.getUTCSeconds())}${offsetSuffix}`;
}

export function formatScheduleHuman(rule: ScheduleRule, defaultTimeZone = "Asia/Shanghai", locale = "zh-CN"): string {
  const zh = isZhLocale(locale);
  if (rule.kind === "interval") {
    if (rule.minutes % 60 === 0 && rule.minutes >= 60) {
      const h = rule.minutes / 60;
      return zh ? `每 ${h} 小时` : h === 1 ? "Every 1 hour" : `Every ${h} hours`;
    }
    return zh ? `每 ${rule.minutes} 分钟` : rule.minutes === 1 ? "Every 1 min" : `Every ${rule.minutes} min`;
  }
  if (rule.kind === "once") {
    if (!Number.isFinite(Date.parse(rule.at))) return zh ? "时间待人工确认 · 一次性" : "Needs confirmation · Once";
    return `${formatDateTimeShort(rule.at, defaultTimeZone)} · ${zh ? "一次性" : "Once"}`;
  }
  if (rule.kind === "event") {
    const pollLabel =
      rule.pollIntervalMinutes % 60 === 0 && rule.pollIntervalMinutes >= 60
        ? (() => {
            const h = rule.pollIntervalMinutes / 60;
            return zh ? `每 ${h} 小时` : h === 1 ? "Every hour" : `Every ${h}h`;
          })()
        : zh
          ? `每 ${rule.pollIntervalMinutes} 分钟`
          : rule.pollIntervalMinutes === 1
            ? "Every 1m"
            : `Every ${rule.pollIntervalMinutes}m`;
    return `${rule.repository} · ${pollLabel}`;
  }

  const parts = rule.expression.trim().split(/\s+/);
  const tz = rule.timeZone || defaultTimeZone;
  if (parts.length !== 5) return `${rule.expression} · ${tz}`;
  const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const isWild = (v: string) => v === "*" || v === "?";
  const timeStr = /^\d+$/.test(min) && /^\d+$/.test(hour) && Number(hour) <= 23 && Number(min) <= 59
    ? `${pad2(Number(hour))}:${pad2(Number(min))}`
    : null;
  const isValidDom = /^\d+$/.test(dom) && Number(dom) >= 1 && Number(dom) <= 31;
  const isValidMonth = /^\d+$/.test(month) && Number(month) >= 1 && Number(month) <= 12;

  if (timeStr && isWild(dom) && isWild(month) && isWild(dow)) return `${zh ? "每天" : "Daily"} ${timeStr} · ${tz}`;
  if (timeStr && isWild(dom) && isWild(month) && /^\d+$/.test(dow) && Number(dow) <= 7) {
    const idx = Number(dow) % 7;
    return zh ? `每${WEEKDAY_ZH[idx] ?? `周${dow}`} ${timeStr} · ${tz}` : `Every ${WEEKDAY_EN[idx] ?? dow} ${timeStr} · ${tz}`;
  }
  if (timeStr && isValidDom && isWild(month) && isWild(dow)) {
    const d = Number(dom);
    return zh ? `每月 ${d} 日 ${timeStr} · ${tz}` : `Monthly day ${d} ${timeStr} · ${tz}`;
  }
  if (timeStr && isValidDom && isValidMonth && isWild(dow)) {
    const m = Number(month);
    const d = Number(dom);
    return zh ? `每年 ${m} 月 ${d} 日 ${timeStr} · ${tz}` : `Yearly ${MONTH_EN[m - 1] ?? m} ${d} ${timeStr} · ${tz}`;
  }
  if (isWild(dom) && isWild(month) && isWild(dow)) {
    if (/^\d+(,\d+)+$/.test(min) && isWild(hour)) {
      const parsedMins = min.split(",").map(Number);
      if (parsedMins.every((m) => m <= 59)) {
        const mins = parsedMins.map((m) => `:${pad2(m)}`).join(" / ");
        return zh ? `每小时 ${mins} · ${tz}` : `Hourly ${mins} · ${tz}`;
      }
    }
    if (/^\*\/(\d+)$/.test(min) && isWild(hour)) {
      const step = Number(min.slice(2));
      if (step >= 1 && step <= 59) return zh ? `每 ${step} 分钟 · ${tz}` : `Every ${step} min · ${tz}`;
    }
    if (/^\d+$/.test(min) && Number(min) === 0 && /^(\d+)-(\d+)$/.test(hour)) {
      const [startH, endH] = hour.split("-").map(Number);
      if (startH! <= 23 && endH! <= 23 && startH! <= endH!) {
        return zh ? `每天 ${startH}-${endH} 点整点 · ${tz}` : `Daily ${startH}-${endH}:00 · ${tz}`;
      }
    }
  }
  return `${rule.expression} · ${tz}`;
}

export function formatRelativeTime(iso: string, now = new Date(), timeZone = "Asia/Shanghai", locale = "zh-CN"): string {
  const zh = isZhLocale(locale);
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return iso;
  const diffSec = Math.round((targetMs - now.getTime()) / 1000);
  const absSec = Math.abs(diffSec);
  const future = diffSec >= 0;

  if (absSec < 45) return zh ? (future ? "即将" : "刚刚") : future ? "in a moment" : "just now";
  const absMin = Math.round(absSec / 60);
  if (absMin < 60) return zh ? `${absMin} 分钟${future ? "后" : "前"}` : future ? `in ${absMin} min` : `${absMin} min ago`;
  const absHour = Math.round(absMin / 60);
  if (absHour < 24) return zh ? `${absHour} 小时${future ? "后" : "前"}` : future ? `in ${absHour} hr` : `${absHour} hr ago`;

  const targetDate = new Date(targetMs);
  const targetKey = getLocalDateKey(targetDate, timeZone);
  const todayKey = getLocalDateKey(now, timeZone);
  const hm = formatTimeHM(targetDate, timeZone);

  if (targetKey === todayKey) return `${zh ? "今天" : "Today"} ${hm}`;
  if (targetKey === shiftDateKey(todayKey, 1)) return `${zh ? "明天" : "Tomorrow"} ${hm}`;
  if (targetKey === shiftDateKey(todayKey, -1)) return `${zh ? "昨天" : "Yesterday"} ${hm}`;

  const p = getZonedParts(targetDate, timeZone);
  const sameYear = p.year === getZonedParts(now, timeZone).year;
  if (zh) return `${sameYear ? "" : `${p.year}年`}${p.month}月${p.day}日 ${hm}`;
  const mLabel = MONTH_EN[p.month - 1] ?? String(p.month);
  return sameYear ? `${mLabel} ${p.day} ${hm}` : `${mLabel} ${p.day}, ${p.year} ${hm}`;
}

export function classifyUpcomingBucket(
  nextDate: Date,
  timeZone = "Asia/Shanghai",
  now = new Date(),
): "today" | "tomorrow" | "this_week" | "later" {
  const targetKey = getLocalDateKey(nextDate, timeZone);
  const todayKey = getLocalDateKey(now, timeZone);
  if (targetKey <= todayKey) return "today";
  if (targetKey === shiftDateKey(todayKey, 1)) return "tomorrow";
  return targetKey <= shiftDateKey(todayKey, 7) ? "this_week" : "later";
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs)) return "—";
  const clamped = Math.max(0, durationMs);
  const ms = Math.round(clamped);
  if (ms < 1000) return `${ms}ms`;
  if (clamped < 9950) return `${(clamped / 1000).toFixed(1)}s`;
  const totalSec = Math.round(clamped / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const remSec = totalSec % 60;
    return remSec > 0 ? `${Math.floor(totalSec / 60)}m ${remSec}s` : `${Math.floor(totalSec / 60)}m`;
  }
  const hours = Math.floor(totalSec / 3600);
  const remMin = Math.floor((totalSec % 3600) / 60);
  const remSec = totalSec % 60;
  const parts = [`${hours}h`];
  if (remMin > 0) parts.push(`${remMin}m`);
  if (remSec > 0) parts.push(`${remSec}s`);
  return parts.join(" ");
}
