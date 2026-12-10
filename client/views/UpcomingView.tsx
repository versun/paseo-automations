import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import {
  classifyUpcomingBucket,
  formatDateTimeShort,
  formatTimeHM,
  getLocalDateKey,
  getNextRunAt,
} from "../../shared/schedule-time";
import { isEventJob, type AutomationJob, type AutomationRun } from "../../shared/schema";
import { getNextTriggerPollAt, getProviderDisplayName } from "../../shared/trigger";
import { JobListRow, SectionTitle } from "../components/primitives";
import { deriveJobVisualState } from "../components/status-dots";
import { useAppTranslation } from "../messages";

interface UpcomingEntry {
  job: AutomationJob;
  nextAt: Date;
}

const BUCKET_META = [
  { key: "today", titleKey: "upcoming.bucket.today" },
  { key: "tomorrow", titleKey: "upcoming.bucket.tomorrow" },
  { key: "this_week", titleKey: "upcoming.bucket.thisWeek" },
  { key: "later", titleKey: "upcoming.bucket.later" },
] as const;

export function UpcomingView({
  jobs,
  recentRunsByJob,
  timeZone,
  nowIso,
  selectedJobId,
  theme,
  compact,
  onSelectJob,
}: {
  jobs: AutomationJob[];
  recentRunsByJob: Record<string, AutomationRun[]>;
  timeZone: string;
  nowIso: string;
  selectedJobId: string | null;
  theme: PluginTheme;
  compact: boolean;
  onSelectJob: (jobId: string) => void;
}) {
  const { t } = useAppTranslation();
  const { buckets, currentYear } = useMemo(() => {
    const now = new Date(nowIso);
    const map: Record<"today" | "tomorrow" | "this_week" | "later", UpcomingEntry[]> = {
      today: [],
      tomorrow: [],
      this_week: [],
      later: [],
    };
    for (const job of jobs) {
      const nextAt = job.enabled
        ? isEventJob(job)
          ? getNextTriggerPollAt(job, now)
          : getNextRunAt(job.schedule, now, job.lastScheduledAt, job.createdAt)
        : null;
      if (nextAt) map[classifyUpcomingBucket(nextAt, timeZone, now)].push({ job, nextAt });
    }
    for (const items of Object.values(map)) items.sort((a, b) => a.nextAt.getTime() - b.nextAt.getTime());
    return { buckets: map, currentYear: getLocalDateKey(now, timeZone).slice(0, 4) };
  }, [jobs, timeZone, nowIso]);

  const totalCount =
    buckets.today.length + buckets.tomorrow.length + buckets.this_week.length + buckets.later.length;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 16 : 24, gap: 22 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: compact ? 20 : 24, fontWeight: "600" }}>
          {t("upcoming.title")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {t("upcoming.subtitle", { count: totalCount })}
        </Text>
      </View>

      {totalCount === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 20 }}>
          {t("upcoming.empty")}
        </Text>
      ) : (
        BUCKET_META.map(({ key, titleKey }) => {
          const items = buckets[key];
          if (items.length === 0) return null;
          return (
            <View key={key} style={{ gap: 4 }}>
              <SectionTitle theme={theme} style={{ marginBottom: 4 }}>
                {t("common.sectionCount", { label: t(titleKey), count: items.length })}
              </SectionTitle>
              {items.map(({ job, nextAt }) => {
                const formatted = formatDateTimeShort(nextAt.toISOString(), timeZone);
                const timeLabel =
                  key === "today" || key === "tomorrow"
                    ? formatTimeHM(nextAt, timeZone)
                    : formatted.startsWith(`${currentYear}-`)
                      ? formatted.slice(5)
                      : formatted;
                const eventJob = isEventJob(job);
                return (
                  <JobListRow
                    key={job.id}
                    job={job}
                    state={deriveJobVisualState(job, recentRunsByJob[job.id])}
                    selected={job.id === selectedJobId}
                    theme={theme}
                    badge={
                      eventJob
                        ? getProviderDisplayName(job.schedule.provider)
                        : job.schedule.kind === "once"
                          ? t("upcoming.onceBadge")
                          : undefined
                    }
                    subtitle={eventJob ? job.schedule.repository : undefined}
                    trailingText={timeLabel}
                    onPress={() => onSelectJob(job.id)}
                  />
                );
              })}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}
