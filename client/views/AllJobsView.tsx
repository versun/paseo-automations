import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatScheduleHuman } from "../../shared/schedule-time";
import { isEventJob, matchesJobQuery, type AutomationJob, type AutomationRun } from "../../shared/schema";
import { formatPollIntervalHuman, getProviderDisplayName } from "../../shared/trigger";
import { ActionButton, JobListRow, SectionTitle } from "../components/primitives";
import { deriveJobVisualState } from "../components/status-dots";
import { useAppTranslation } from "../messages";

export function AllJobsView({
  jobs,
  recentRunsByJob,
  timeZone,
  selectedJobId,
  theme,
  compact,
  onSelectJob,
  onNewJob,
}: {
  jobs: AutomationJob[];
  recentRunsByJob: Record<string, AutomationRun[]>;
  timeZone: string;
  selectedJobId: string | null;
  theme: PluginTheme;
  compact: boolean;
  onSelectJob: (jobId: string) => void;
  onNewJob: () => void;
}) {
  const { t, locale } = useAppTranslation();
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const filtered = jobs.filter((j) => matchesJobQuery(j, query));
    return [
      { key: "script", title: t("all.group.script"), items: filtered.filter((j) => j.enabled && j.mode === "script") },
      { key: "agent", title: t("all.group.agent"), items: filtered.filter((j) => j.enabled && j.mode === "agent") },
      { key: "paused", title: t("all.group.paused"), items: filtered.filter((j) => !j.enabled) },
    ].filter((g) => g.items.length > 0);
  }, [jobs, query, t]);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 16 : 24, gap: 18 }}>
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: compact ? 20 : 24, fontWeight: "600" }}>
            {t("all.title")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("all.totalCount", { count: jobs.length })}
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            backgroundColor: theme.colors.surface1,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
          }}
        >
          <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("all.searchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{ flex: 1, color: theme.colors.foreground, fontSize: 13, padding: 0 }}
          />
          {query ? (
            <Pressable accessibilityRole="button" onPress={() => setQuery("")}>
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {groups.length === 0 ? (
        <View style={{ paddingVertical: 36, alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {query ? t("all.emptySearch") : t("all.empty")}
          </Text>
          {!query ? (
            <ActionButton label={t("all.createFirst")} variant="primary" size="md" onPress={onNewJob} theme={theme} />
          ) : null}
        </View>
      ) : (
        groups.map((group) => (
          <View key={group.key} style={{ gap: 2 }}>
            <SectionTitle theme={theme} style={{ marginBottom: 6 }}>
              {t("common.sectionCount", { label: group.title, count: group.items.length })}
            </SectionTitle>
            {group.items.map((job) => {
              const eventJob = isEventJob(job);
              const subtitle = eventJob
                ? `${job.schedule.repository} · ${job.schedule.resources.map((r) => t(`triggers.resource.${r}`)).join(", ")} · ${formatPollIntervalHuman(job.schedule.pollIntervalMinutes, locale)}`
                : formatScheduleHuman(job.schedule, timeZone, locale);
              return (
                <JobListRow
                  key={job.id}
                  job={job}
                  state={deriveJobVisualState(job, recentRunsByJob[job.id])}
                  selected={job.id === selectedJobId}
                  theme={theme}
                  badge={eventJob ? getProviderDisplayName(job.schedule.provider) : undefined}
                  subtitle={subtitle}
                  dimWhenDisabled
                  minHeight={50}
                  onPress={() => onSelectJob(job.id)}
                />
              );
            })}
          </View>
        ))
      )}
    </ScrollView>
  );
}
