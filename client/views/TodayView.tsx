import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { formatTimeHM, getLocalDateKey, getNextRunAt } from "../../shared/schedule-time";
import { isEventJob, type AutomationJob, type AutomationRun } from "../../shared/schema";
import { getNextTriggerPollAt, getProviderDisplayName } from "../../shared/trigger";
import { ActionButton, JobListRow, SectionTitle } from "../components/primitives";
import { deriveJobVisualState, RunStatusDot } from "../components/status-dots";
import { useAppTranslation } from "../messages";

interface UpcomingEntry {
  job: AutomationJob;
  nextAt: Date;
}

interface ExecutedEntry {
  job: AutomationJob;
  run: AutomationRun;
}

export function TodayView({
  jobs,
  recentRunsByJob,
  unreadFailureCount,
  timeZone,
  nowIso,
  selectedJobId,
  theme,
  compact,
  onSelectJob,
  onNewJob,
  onOpenFailedHistory,
}: {
  jobs: AutomationJob[];
  recentRunsByJob: Record<string, AutomationRun[]>;
  unreadFailureCount: number;
  timeZone: string;
  nowIso: string;
  selectedJobId: string | null;
  theme: PluginTheme;
  compact: boolean;
  onSelectJob: (jobId: string) => void;
  onNewJob: () => void;
  onOpenFailedHistory: () => void;
}) {
  const { t } = useAppTranslation();
  const { upcomingToday, ranToday } = useMemo(() => {
    const now = new Date(nowIso);
    const todayKey = getLocalDateKey(now, timeZone);
    const upcoming: UpcomingEntry[] = [];
    const executed: ExecutedEntry[] = [];
    const findTodayRun = (runs: AutomationRun[]) =>
      runs.find((r) => getLocalDateKey(new Date(r.startedAt), timeZone) === todayKey && r.status !== "skipped");

    for (const job of jobs) {
      const nextAt = job.enabled
        ? isEventJob(job)
          ? getNextTriggerPollAt(job, now)
          : getNextRunAt(job.schedule, now, job.lastScheduledAt, job.createdAt)
        : null;
      if (nextAt && getLocalDateKey(nextAt, timeZone) === todayKey) upcoming.push({ job, nextAt });
      const run = findTodayRun(recentRunsByJob[job.id] ?? []);
      if (run) executed.push({ job, run });
    }

    upcoming.sort((a, b) => a.nextAt.getTime() - b.nextAt.getTime());
    executed.sort((a, b) => Date.parse(b.run.startedAt) - Date.parse(a.run.startedAt));
    return { upcomingToday: upcoming, ranToday: executed };
  }, [jobs, recentRunsByJob, timeZone, nowIso]);

  const summaryText =
    unreadFailureCount > 0
      ? t("today.summaryAttention", { pending: upcomingToday.length, attention: unreadFailureCount })
      : t("today.summaryNormal", { pending: upcomingToday.length });

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 16 : 24, gap: 22 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: compact ? 20 : 24, fontWeight: "600" }}>
          {t("today.title")}
        </Text>
        {unreadFailureCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={onOpenFailedHistory}
            style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 4, paddingVertical: 2 }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{summaryText}</Text>
            <Icon name="ChevronRight" size={14} color={theme.colors.statusDanger} />
          </Pressable>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{summaryText}</Text>
        )}
      </View>

      {jobs.length === 0 ? (
        <View style={{ paddingVertical: 40, alignItems: "center", gap: 12 }}>
          <Icon name="Clock" size={28} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{t("today.emptyHint")}</Text>
          <ActionButton label={t("nav.newJob")} variant="primary" size="md" onPress={onNewJob} theme={theme} />
        </View>
      ) : (
        <>
          <View style={{ gap: 4 }}>
            <SectionTitle theme={theme} style={{ marginBottom: 4 }}>{t("today.upcomingSection")}</SectionTitle>
            {upcomingToday.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, paddingVertical: 10 }}>
                {t("today.noMoreToday")}
              </Text>
            ) : (
              upcomingToday.map(({ job, nextAt }) => {
                const eventJob = isEventJob(job);
                return (
                  <JobListRow
                    key={job.id}
                    job={job}
                    state={deriveJobVisualState(job, recentRunsByJob[job.id])}
                    selected={job.id === selectedJobId}
                    theme={theme}
                    badge={eventJob ? getProviderDisplayName(job.schedule.provider) : undefined}
                    subtitle={eventJob ? job.notes || job.schedule.repository : job.notes}
                    trailingText={formatTimeHM(nextAt, timeZone)}
                    onPress={() => onSelectJob(job.id)}
                  />
                );
              })
            )}
          </View>

          {ranToday.length > 0 ? (
            <View style={{ gap: 4 }}>
              <SectionTitle theme={theme} style={{ marginBottom: 4 }}>{t("today.ranSection")}</SectionTitle>
              {ranToday.map(({ job, run }) => {
                const badge = isEventJob(job) ? getProviderDisplayName(job.schedule.provider) : undefined;
                const selected = job.id === selectedJobId;
                return (
                  <Pressable
                    key={`${job.id}-${run.id}`}
                    accessibilityRole="button"
                    onPress={() => onSelectJob(job.id)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      minHeight: 50,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 8,
                      gap: 12,
                      backgroundColor: selected ? theme.colors.surface1 : "transparent",
                    }}
                  >
                    <View style={{ width: 14, alignItems: "center" }}>
                      <RunStatusDot status={run.status} theme={theme} size={8} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14, flexShrink: 1 }}>
                          {job.name}
                        </Text>
                        {badge ? <Text style={{ color: theme.colors.accent, fontSize: 11 }}>{badge}</Text> : null}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{
                          color: run.status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                          fontSize: 12,
                        }}
                      >
                        {run.summary}
                      </Text>
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {formatTimeHM(new Date(run.startedAt), timeZone)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}
