import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useRef } from "react";
import { Animated, Easing, Platform, View } from "react-native";
import type { AutomationJob, AutomationRun, RunStatus } from "../../shared/schema";

export type JobVisualState = "active" | "running" | "failed" | "paused";

export function deriveJobVisualState(
  job: Pick<AutomationJob, "enabled" | "eventState">,
  recentRuns: readonly AutomationRun[] | undefined,
): JobVisualState {
  if (recentRuns?.some((r) => r.status === "running")) return "running";
  if (!job.enabled) return "paused";
  const latest = recentRuns?.[0];
  if (latest?.status === "failed" || job.eventState?.lastPollError) return "failed";
  return "active";
}

// 参考 Paseo 运行指示器的几何预算：中心实心点 + 旋转细环。环外径 14px 与列表槽位同宽，
// 中心点 8px 与静态状态点一致，间隙 1.5px、描边 1.5px；旋转一周 900ms。
const RING_SIZE = 14;
const RING_STROKE = 1.5;
const RING_CENTER_DOT = 8;
const RING_PERIOD_MS = 900;

function JobRunningRing({ color }: { color: string }) {
  const rotation = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.loop(
      Animated.timing(rotation, {
        toValue: 1,
        duration: RING_PERIOD_MS,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    animation.start();
    return () => animation.stop();
  }, [rotation]);

  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  const circle = {
    width: RING_SIZE,
    height: RING_SIZE,
    borderRadius: RING_SIZE / 2,
    borderWidth: RING_STROKE,
  } as const;

  return (
    <View style={{ width: RING_SIZE, height: RING_SIZE, alignItems: "center", justifyContent: "center" }}>
      <View
        style={{
          ...circle,
          position: "absolute",
          borderColor: color,
          opacity: 0.3,
        }}
      />
      <Animated.View style={{ position: "absolute", transform: [{ rotate }] }}>
        <View
          style={{
            ...circle,
            borderColor: "transparent",
            borderTopColor: color,
            opacity: 0.9,
          }}
        />
      </Animated.View>
      <View
        style={{
          width: RING_CENTER_DOT,
          height: RING_CENTER_DOT,
          borderRadius: RING_CENTER_DOT / 2,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

export function JobStatusDot({
  state,
  theme,
}: {
  state: JobVisualState;
  theme: PluginTheme;
}) {
  if (state === "running") {
    return <JobRunningRing color={theme.colors.statusSuccess} />;
  }

  const color =
    state === "failed"
      ? theme.colors.statusDanger
      : state === "paused"
        ? theme.colors.foregroundMuted
        : theme.colors.statusSuccess;

  return (
    <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: color,
          opacity: state === "paused" ? 0.5 : 0.9,
        }}
      />
    </View>
  );
}

export function RunStatusDot({
  status,
  theme,
  size = 7,
}: {
  status: RunStatus;
  theme: PluginTheme;
  size?: number;
}) {
  const palette: Record<RunStatus, { color: string; opacity: number }> = {
    success: { color: theme.colors.statusSuccess, opacity: 0.85 },
    failed: { color: theme.colors.statusDanger, opacity: 0.95 },
    running: { color: theme.colors.accent, opacity: 1 },
    skipped: { color: theme.colors.foregroundMuted, opacity: 0.28 },
    cancelled: { color: theme.colors.statusWarning, opacity: 0.7 },
  };
  const { color, opacity } = palette[status];

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
        opacity,
      }}
    />
  );
}
