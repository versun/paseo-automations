import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pressable, Text, View, type FlatList as NativeFlatList, type TextStyle, type ViewStyle } from "react-native";
import { formatErrorMessage } from "../../shared/error-kind";
import { getRunLogRpc, markRunsReadRpc } from "../../shared/rpc";
import {
  filterTimeZoneMeta,
  formatCompactUtcOffset,
  formatTimeHM,
  getCommonTimeZones,
  getSystemTimeZone,
  getTimeZoneOffsetLabel,
  isValidTimeZone,
  resolveTimeZoneMeta,
  resolveTimeZoneOptions,
  TIME_ZONE_REGION_KEYS,
  type TimeZoneOptionMeta,
  type TimeZoneRegionKey,
} from "../../shared/schedule-time";
import type {
  AgentSessionMode,
  AutomationJob,
  AutomationRun,
  RunArchiveStatus,
  RunErrorKind,
  RunStatus,
  RunTrigger,
} from "../../shared/schema";
import type { AppTranslate } from "../messages";
import { parseStrictInt } from "./draft-helpers";
import { JobStatusDot, type JobVisualState } from "./status-dots";

export { parseStrictInt };

export const getStatusLabel = (t: AppTranslate, status: RunStatus) => t(`status.${status}`);
export const getTriggerLabel = (t: AppTranslate, trigger: RunTrigger) => t(`trigger.${trigger}`);
export const getErrorKindLabel = (t: AppTranslate, kind: RunErrorKind) => t(`errorKind.${kind}`);
export const getSessionModeLabel = (t: AppTranslate, mode: AgentSessionMode) => t(`sessionMode.${mode}`);
export const getArchiveStatusLabel = (t: AppTranslate, status: RunArchiveStatus) => t(`archiveStatus.${status}`);
export const errorMessage = formatErrorMessage;
export const formatMinutePreset = (minutes: number) =>
  minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;

export function useAutoMarkRunsRead(
  runs: readonly Pick<AutomationRun, "id" | "status" | "readAt">[],
  onMarked: () => void,
): void {
  const markRunsRead = useRpc(markRunsReadRpc);
  const markedRef = useRef<Set<string>>(new Set());
  const onMarkedRef = useRef(onMarked);
  onMarkedRef.current = onMarked;

  const unreadKey = runs
    .filter((r) => r.status === "failed" && r.readAt === null)
    .map((r) => r.id)
    .join(",");

  useEffect(() => {
    if (!unreadKey) return;
    const pendingIds = unreadKey.split(",").filter((id) => id && !markedRef.current.has(id));
    if (pendingIds.length === 0) return;
    for (const id of pendingIds) markedRef.current.add(id);

    void Promise.allSettled(
      pendingIds.map((runId) =>
        markRunsRead({ runId }).catch((err) => {
          markedRef.current.delete(runId);
          throw err;
        }),
      ),
    ).then((results) => {
      if (results.some((res) => res.status === "fulfilled")) onMarkedRef.current();
    });
  }, [unreadKey, markRunsRead]);
}

export function useLiveNow(serverNowIso?: string, syncedAtMs?: number, intervalMs = 30_000): Date {
  const offsetMs = useMemo(() => {
    if (!serverNowIso || !syncedAtMs) return 0;
    const serverMs = Date.parse(serverNowIso);
    return Number.isFinite(serverMs) ? serverMs - syncedAtMs : 0;
  }, [serverNowIso, syncedAtMs]);

  const [nowMs, setNowMs] = useState(() => Date.now() + offsetMs);
  useEffect(() => {
    setNowMs(Date.now() + offsetMs);
    const timer = setInterval(() => setNowMs(Date.now() + offsetMs), intervalMs);
    return () => clearInterval(timer);
  }, [offsetMs, intervalMs]);
  return useMemo(() => new Date(nowMs), [nowMs]);
}

export function useRunLogViewer(
  runs: readonly AutomationRun[],
  resetKey: string,
  emptyLogText: string,
): {
  getLog: (runId: string) => string | undefined;
  isLoadingLog: (runId: string) => boolean;
  toggleLog: (run: Pick<AutomationRun, "id" | "status">) => Promise<void>;
} {
  const getRunLog = useRpc(getRunLogRpc);
  const toast = useToast();
  const [logs, setLogs] = useState<Record<string, { content: string; whileRunning: boolean }>>({});
  const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
  const sessionRef = useRef(0);
  const loadingRef = useRef<Set<string>>(new Set());
  const emptyRef = useRef(emptyLogText);
  emptyRef.current = emptyLogText;

  useEffect(() => {
    sessionRef.current += 1;
    loadingRef.current.clear();
    setLogs({});
    setLoadingIds({});
  }, [resetKey]);

  const fetchLog = useCallback(
    async (runId: string, whileRunning: boolean) => {
      if (loadingRef.current.has(runId)) return;
      loadingRef.current.add(runId);
      const session = sessionRef.current;
      setLoadingIds((prev) => ({ ...prev, [runId]: true }));
      try {
        const res = await getRunLog({ runId });
        if (session !== sessionRef.current) return;
        setLogs((prev) => ({
          ...prev,
          [runId]: { content: res.content || emptyRef.current, whileRunning },
        }));
      } catch (error) {
        if (session === sessionRef.current) toast.error(errorMessage(error));
      } finally {
        if (session === sessionRef.current) {
          loadingRef.current.delete(runId);
          setLoadingIds(({ [runId]: _, ...rest }) => rest);
        }
      }
    },
    [getRunLog, toast],
  );

  // Refresh any open log that was loaded while the run was still executing.
  useEffect(() => {
    const staleIds = runs
      .filter((r) => r.status !== "running" && logs[r.id]?.whileRunning && !loadingRef.current.has(r.id))
      .map((r) => r.id);
    if (staleIds.length === 0) return;
    setLogs((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of staleIds) {
        if (next[id]?.whileRunning) {
          next[id] = { ...next[id], whileRunning: false };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const id of staleIds) void fetchLog(id, false);
  }, [runs, logs, fetchLog]);

  const toggleLog = useCallback(
    async (run: Pick<AutomationRun, "id" | "status">) => {
      if (loadingRef.current.has(run.id)) return;
      if (logs[run.id] !== undefined) {
        setLogs(({ [run.id]: _, ...rest }) => rest);
        return;
      }
      await fetchLog(run.id, run.status === "running");
    },
    [logs, fetchLog],
  );

  return {
    getLog: (runId: string) => logs[runId]?.content,
    isLoadingLog: (runId: string) => Boolean(loadingIds[runId]),
    toggleLog,
  };
}

export function OpenAgentSessionButton({
  navigation,
  hostId,
  agentId,
  label,
  theme,
  iconSize = 12,
}: {
  navigation: PluginScreenProps["navigation"];
  hostId: string;
  agentId: string | null | undefined;
  label: string;
  theme: PluginTheme;
  iconSize?: number;
}) {
  if (!agentId || !navigation?.openAgent) return null;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() =>
        navigation.openAgent!({
          agentId,
          serverId: hostId,
          ...(navigation.supportsFocusHost ? { focusHost: true } : {}),
        })
      }
      style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
    >
      <Icon name="ExternalLink" size={iconSize} color={theme.colors.accent} />
      <Text style={{ color: theme.colors.accent, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}

export function createFormStyles(theme: PluginTheme) {
  const input = {
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
  };
  return {
    input,
    compactInput: { ...input, paddingHorizontal: 10, paddingVertical: 7, fontSize: 12 },
    label: { color: theme.colors.foregroundMuted, fontSize: 12, marginBottom: 4 },
    inlineLabel: { color: theme.colors.foregroundMuted, fontSize: 12 },
    card: {
      backgroundColor: theme.colors.surface1,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    chip: (active: boolean) => ({
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 7,
      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
    }),
    chipText: (active: boolean) => ({
      color: active ? theme.colors.accentForeground : theme.colors.foreground,
      fontSize: 12,
      fontWeight: active ? ("600" as const) : ("400" as const),
    }),
  };
}

export function SectionTitle({
  children,
  theme,
  style,
}: {
  children: ReactNode;
  theme: PluginTheme;
  style?: TextStyle;
}) {
  return (
    <Text style={[{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }, style]}>
      {children}
    </Text>
  );
}

export function ActionButton({
  label,
  onPress,
  theme,
  variant = "secondary",
  icon,
  disabled = false,
  accessibilityLabel,
  size = "sm",
  style,
}: {
  label: string;
  onPress: () => void;
  theme: PluginTheme;
  variant?: "primary" | "secondary" | "danger";
  icon?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  size?: "sm" | "md";
  style?: ViewStyle;
}) {
  const bg =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? theme.colors.statusDanger
        : theme.colors.surface2;
  const fg = variant === "secondary" ? theme.colors.foreground : theme.colors.accentForeground;
  const md = size === "md";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: md ? 14 : 10,
          paddingVertical: md ? 8 : 5,
          borderRadius: md ? 8 : 6,
          backgroundColor: bg,
          opacity: disabled ? 0.5 : 1,
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={md ? 14 : 12} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: md ? 13 : 12, fontWeight: variant === "secondary" ? "400" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function ChipButton({
  label,
  active,
  onPress,
  theme,
  size = "md",
  role = "button",
  disabled = false,
  style,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  theme: PluginTheme;
  size?: "sm" | "md";
  role?: "button" | "checkbox";
  disabled?: boolean;
  style?: ViewStyle;
}) {
  const form = createFormStyles(theme);
  const small = size === "sm";
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityState={
        role === "checkbox" ? { checked: active, disabled } : { selected: active, disabled }
      }
      disabled={disabled}
      onPress={onPress}
      style={[
        form.chip(active && !disabled),
        small ? { paddingHorizontal: 8, paddingVertical: 4 } : { paddingHorizontal: 9, paddingVertical: 5 },
        disabled ? { opacity: 0.45 } : undefined,
        style,
      ]}
    >
      <Text style={small ? { ...form.chipText(active && !disabled), fontSize: 11 } : form.chipText(active && !disabled)}>
        {label}
      </Text>
    </Pressable>
  );
}

export function CompactTextInput({
  value,
  onChangeText,
  placeholder,
  accessibilityLabel,
  theme,
  code,
  numeric,
  multiline,
  style,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  accessibilityLabel?: string;
  theme: PluginTheme;
  code?: boolean;
  numeric?: boolean;
  multiline?: boolean;
  style?: TextStyle;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      accessibilityLabel={accessibilityLabel}
      keyboardType={numeric ? "numeric" : "default"}
      multiline={multiline}
      autoCapitalize={code ? "none" : "sentences"}
      autoCorrect={!code}
      style={[
        createFormStyles(theme).compactInput,
        { minWidth: 0 },
        numeric ? { textAlign: "center" } : undefined,
        multiline ? { textAlignVertical: "top" } : undefined,
        style,
      ]}
    />
  );
}

export function UnreadBadge({ count, theme }: { count: number; theme: PluginTheme }) {
  if (count <= 0) return null;
  return (
    <View
      style={{
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9,
        backgroundColor: theme.colors.statusDanger,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ color: theme.colors.accentForeground, fontSize: 10, fontWeight: "600" }}>
        {count > 99 ? "99+" : count}
      </Text>
    </View>
  );
}

export function CheckboxRow({
  checked,
  label,
  onToggle,
  theme,
  style,
  disabled = false,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
  theme: PluginTheme;
  style?: ViewStyle;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onToggle}
      style={[{ flexDirection: "row", alignItems: "center", gap: 8, opacity: disabled ? 0.45 : 1 }, style]}
    >
      <Icon
        name={checked ? "CheckSquare" : "Square"}
        size={16}
        color={checked && !disabled ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

export function ToggleSwitch({
  value,
  onToggle,
  theme,
  disabled = false,
  accessibilityLabel,
}: {
  value: boolean;
  onToggle: () => void;
  theme: PluginTheme;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const on = value && !disabled;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={onToggle}
      style={{
        width: 36,
        height: 20,
        borderRadius: 10,
        padding: 2,
        justifyContent: "center",
        backgroundColor: on ? theme.colors.accent : theme.colors.surface2,
        borderWidth: 1,
        borderColor: on ? theme.colors.accent : theme.colors.border,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 7,
          alignSelf: value ? "flex-end" : "flex-start",
          backgroundColor: on ? theme.colors.accentForeground : theme.colors.foregroundMuted,
        }}
      />
    </Pressable>
  );
}

export interface FormSelectOption {
  value: string;
  label: string;
}

export function FormSelect({
  label,
  inlineLabel,
  value,
  options,
  expanded,
  onToggle,
  onValueChange,
  theme,
  compact = false,
}: {
  label?: string;
  inlineLabel?: string;
  value: string;
  options: readonly FormSelectOption[];
  expanded: boolean;
  onToggle: () => void;
  onValueChange: (nextValue: string) => void;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const form = createFormStyles(theme);
  const selectedOption = options.find((opt) => opt.value === value) ?? (!value ? options[0] : undefined);

  const renderOptions = () => (
    <View style={{ gap: 2 }}>
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onValueChange(opt.value)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 6,
              backgroundColor: selected || pressed ? theme.colors.surface1 : "transparent",
            })}
          >
            <Text
              style={{
                flex: 1,
                color: selected ? theme.colors.accent : theme.colors.foreground,
                fontSize: compact ? 12 : 13,
                fontWeight: selected ? "600" : "400",
              }}
            >
              {opt.label}
            </Text>
            {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View>
      {label ? <Text style={form.label}>{label}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label ?? inlineLabel}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{
          ...(compact ? form.compactInput : form.input),
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        {inlineLabel ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500", minWidth: 52, flexShrink: 0 }}
          >
            {inlineLabel}
          </Text>
        ) : null}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: compact ? 12 : 13 }}
        >
          {selectedOption?.label ?? value}
        </Text>
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={compact ? 13 : 14} color={theme.colors.foregroundMuted} />
      </Pressable>

      {expanded ? (
        <View
          style={{
            marginTop: 4,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            padding: 4,
            overflow: "hidden",
          }}
        >
          {options.length > 6 ? (
            <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }}>{renderOptions()}</ScrollView>
          ) : (
            renderOptions()
          )}
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Modal overlay portal
//
// Focused pickers (such as TimeZoneSelect) publish their overlay node into the
// nearest OverlayHost inside Modal.Content. Rendering the overlay as the last
// absolute-fill child of the host guarantees it paints above every tab, scroll
// view, input, and footer on both Electron/Web and native mobile by tree order.
// ---------------------------------------------------------------------------

interface OverlayEntry {
  id: string;
  node: ReactNode;
}

interface OverlayPortalApi {
  setOverlay(id: string, node: ReactNode): void;
  clearOverlay(id: string): void;
}

const OverlayPortalContext = createContext<OverlayPortalApi | null>(null);

/**
 * Host for modal-scoped overlay portals. Render INSIDE Modal.Content, wrapping
 * the modal's children so overlay pickers can cover the full modal cleanly.
 */
export function OverlayHost({ children }: { children: ReactNode }) {
  const [overlay, setOverlayState] = useState<OverlayEntry | null>(null);
  const setOverlay = useCallback((id: string, node: ReactNode) => {
    setOverlayState({ id, node });
  }, []);
  const clearOverlay = useCallback((id: string) => {
    setOverlayState((current) => (current?.id === id ? null : current));
  }, []);
  const api = useMemo<OverlayPortalApi>(() => ({ setOverlay, clearOverlay }), [setOverlay, clearOverlay]);
  return (
    <OverlayPortalContext.Provider value={api}>
      <View style={{ flex: 1, width: "100%", position: "relative" }}>
        {children}
        {overlay ? (
          <View
            pointerEvents="box-none"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          >
            {overlay.node}
          </View>
        ) : null}
      </View>
    </OverlayPortalContext.Provider>
  );
}

function useOverlayPortal(): OverlayPortalApi | null {
  return useContext(OverlayPortalContext);
}

function getRegionLabel(t: AppTranslate, key: TimeZoneRegionKey): string {
  switch (key) {
    case "common":
      return t("settings.timeZoneRegion.common");
    case "all":
      return t("settings.timeZoneRegion.all");
    case "Asia":
      return t("settings.timeZoneRegion.Asia");
    case "America":
      return t("settings.timeZoneRegion.America");
    case "Europe":
      return t("settings.timeZoneRegion.Europe");
    case "Oceania":
      return t("settings.timeZoneRegion.Oceania");
    case "Africa":
      return t("settings.timeZoneRegion.Africa");
    case "UTC":
      return t("settings.timeZoneRegion.UTC");
  }
}

function TimeZonePickerSheet({
  selectedValue,
  options,
  systemTimeZone,
  commonIds,
  onSelect,
  onClose,
  theme,
  t,
  style,
}: {
  selectedValue: string;
  options: readonly string[];
  systemTimeZone: string;
  commonIds: readonly string[];
  onSelect: (nextValue: string) => void;
  onClose: () => void;
  theme: PluginTheme;
  t: AppTranslate;
  style?: ViewStyle;
}) {
  const [filter, setFilter] = useState("");
  const [region, setRegion] = useState<TimeZoneRegionKey>("common");
  const [openedAt] = useState(() => new Date());
  const [liveNow, setLiveNow] = useState(openedAt);
  const listRef = useRef<NativeFlatList<TimeZoneOptionMeta> | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setLiveNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const metaItems = useMemo(() => resolveTimeZoneMeta(options, openedAt), [options, openedAt]);
  const filteredItems = useMemo(
    () => filterTimeZoneMeta(metaItems, filter, region, commonIds),
    [metaItems, filter, region, commonIds],
  );

  const isSearching = filter.trim().length > 0;
  const isUsingLocal = selectedValue === systemTimeZone;
  const countLabel = isSearching
    ? t("settings.timeZoneMatchCount", { count: filteredItems.length })
    : t("settings.timeZoneCount", { count: filteredItems.length });

  const renderRow = useCallback(
    ({ item }: { item: TimeZoneOptionMeta }) => {
      const selected = item.id === selectedValue;
      const isLocal = item.id === systemTimeZone;
      const localClock = isValidTimeZone(item.id) ? formatTimeHM(liveNow, item.id) : "--:--";
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected }}
          onPress={() => onSelect(item.id)}
          style={({ pressed }) => ({
            position: "relative",
            overflow: "hidden",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 9,
            backgroundColor: !selected && pressed ? theme.colors.surface2 : "transparent",
          })}
        >
          {selected ? (
            <>
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  bottom: 0,
                  left: 0,
                  backgroundColor: theme.colors.accent,
                  opacity: 0.13,
                }}
              />
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: 3,
                  top: 8,
                  bottom: 8,
                  width: 3,
                  borderRadius: 2,
                  backgroundColor: theme.colors.accent,
                }}
              />
            </>
          ) : null}

          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: selected ? theme.colors.accent : theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: selected ? "600" : "500",
                  flexShrink: 1,
                }}
              >
                {item.city}
              </Text>
              {isLocal ? (
                <View
                  style={{
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 4,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                    {t("settings.timeZoneLocalBadge")}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                fontFamily: "monospace",
              }}
            >
              {item.id}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 0 }}>
            <View style={{ alignItems: "flex-end", gap: 1 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "500",
                  fontFamily: "monospace",
                }}
              >
                {localClock}
              </Text>
              {item.offsetLabel ? (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontFamily: "monospace",
                  }}
                >
                  {item.offsetLabel}
                </Text>
              ) : null}
            </View>
            <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
              {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
            </View>
          </View>
        </Pressable>
      );
    },
    [selectedValue, systemTimeZone, liveNow, onSelect, theme, t],
  );

  return (
    <View
      style={[
        {
          width: "100%",
          height: "100%",
          borderRadius: 14,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          overflow: "hidden",
        },
        style,
      ]}
    >
      {/* Top Search Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 14,
          paddingVertical: 11,
        }}
      >
        <Icon name="Search" size={15} color={theme.colors.accent} />
        <TextInput
          value={filter}
          onChangeText={(text) => {
            setFilter(text);
            listRef.current?.scrollToOffset({ offset: 0, animated: false });
          }}
          onKeyPress={(e) => {
            if (e.nativeEvent.key === "Escape") {
              if (typeof e.stopPropagation === "function") e.stopPropagation();
              onClose();
            }
          }}
          placeholder={t("settings.timeZoneFilterPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={() => {
            const first = filteredItems[0];
            if (first) onSelect(first.id);
          }}
          style={{
            flex: 1,
            minWidth: 0,
            color: theme.colors.foreground,
            fontSize: 13,
            paddingVertical: 2,
          }}
        />
        {isSearching ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("settings.timeZoneClearFilter")}
            onPress={() => {
              setFilter("");
              listRef.current?.scrollToOffset({ offset: 0, animated: false });
            }}
            style={{
              width: 20,
              height: 20,
              borderRadius: 10,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("common.cancel")}
          onPress={onClose}
          style={({ pressed }) => ({
            width: 24,
            height: 24,
            borderRadius: 6,
            backgroundColor: pressed ? theme.colors.surface0 : theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {/* Region Filter Strip */}
      <View
        style={{
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 14,
            paddingBottom: 10,
          }}
        >
          {TIME_ZONE_REGION_KEYS.map((key) => {
            const active = !isSearching && region === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  setRegion(key);
                  setFilter("");
                  listRef.current?.scrollToOffset({ offset: 0, animated: false });
                }}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {getRegionLabel(t, key)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* TimeZone List */}
      <FlatList
        ref={listRef}
        data={filteredItems}
        keyExtractor={(item) => item.id}
        renderItem={renderRow}
        extraData={liveNow}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 8, paddingVertical: 6, gap: 2, flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        initialNumToRender={20}
        maxToRenderPerBatch={24}
        windowSize={7}
        ListEmptyComponent={
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 36, gap: 8 }}>
            <Icon name="Search" size={18} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("settings.timeZoneNoMatch")}
            </Text>
          </View>
        }
      />

      {/* Bottom Utility Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 9,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        {isUsingLocal ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
            <Icon name="Check" size={12} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}>
              {t("settings.timeZoneUsingLocal", { tz: systemTimeZone })}
            </Text>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => onSelect(systemTimeZone)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              flex: 1,
              minWidth: 0,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Icon name="LocateFixed" size={13} color={theme.colors.accent} />
            <Text numberOfLines={1} style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500", flexShrink: 1 }}>
              {t("settings.timeZoneUseLocal", { tz: systemTimeZone })}
            </Text>
          </Pressable>
        )}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace", flexShrink: 0 }}>
          {countLabel}
        </Text>
      </View>
    </View>
  );
}

export function TimeZoneSelect({
  value,
  options: optionsProp,
  onValueChange,
  theme,
  t,
  active = true,
  compact = false,
  invalid = false,
  style,
  accessibilityLabel,
}: {
  value: string;
  options?: readonly string[];
  onValueChange: (nextValue: string) => void;
  theme: PluginTheme;
  t: AppTranslate;
  active?: boolean;
  compact?: boolean;
  invalid?: boolean;
  style?: ViewStyle;
  accessibilityLabel?: string;
}) {
  const overlayId = useId();
  const [expanded, setExpanded] = useState(false);
  const wasOpenRef = useRef(false);
  const portal = useOverlayPortal();

  const normalizedValue = value.trim();
  const systemTimeZone = useMemo(() => getSystemTimeZone(), []);
  const options = useMemo(
    () => optionsProp ?? resolveTimeZoneOptions(normalizedValue, [systemTimeZone]),
    [optionsProp, normalizedValue, systemTimeZone],
  );
  const optionSet = useMemo(() => new Set(options), [options]);
  const commonIds = useMemo(() => getCommonTimeZones(systemTimeZone, optionSet), [systemTimeZone, optionSet]);
  const triggerCompactOffset = useMemo(
    () => formatCompactUtcOffset(getTimeZoneOffsetLabel(normalizedValue)),
    [normalizedValue],
  );

  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  const closeMenu = useCallback(() => {
    setExpanded(false);
  }, []);

  const closeMenuRef = useRef(closeMenu);
  closeMenuRef.current = closeMenu;

  const handleClose = useCallback(() => {
    closeMenuRef.current();
  }, []);

  const handleSelect = useCallback((nextValue: string) => {
    onValueChangeRef.current(nextValue);
    closeMenuRef.current();
  }, []);

  useEffect(() => {
    if (!active && expanded) closeMenu();
  }, [active, expanded, closeMenu]);

  const openMenu = useCallback(() => {
    setExpanded(true);
  }, []);

  // Sync the overlay portal only when open state or sheet props change, keeping
  // interactive search/filter state synchronous inside TimeZonePickerSheet.
  useLayoutEffect(() => {
    if (!portal) return;
    if (!expanded) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        portal.clearOverlay(overlayId);
      }
      return;
    }
    wasOpenRef.current = true;
    portal.setOverlay(
      overlayId,
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
        }}
      >
        {/* Dimmed backdrop scrim: swallows taps outside the picker sheet. */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("common.cancel")}
          onPress={handleClose}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: "black",
            opacity: 0.48,
          }}
        />
        <TimeZonePickerSheet
          selectedValue={normalizedValue}
          options={options}
          systemTimeZone={systemTimeZone}
          commonIds={commonIds}
          onSelect={handleSelect}
          onClose={handleClose}
          theme={theme}
          t={t}
          style={{
            maxWidth: 448,
            maxHeight: 432,
            shadowColor: "black",
            shadowOpacity: 0.42,
            shadowRadius: 24,
            shadowOffset: { width: 0, height: 12 },
            elevation: 16,
          }}
        />
      </View>,
    );
  }, [portal, overlayId, expanded, normalizedValue, options, systemTimeZone, commonIds, handleSelect, handleClose, theme, t]);

  useLayoutEffect(() => {
    return () => {
      if (portal && wasOpenRef.current) {
        wasOpenRef.current = false;
        portal.clearOverlay(overlayId);
      }
    };
  }, [portal, overlayId]);

  const triggerBorderColor = invalid ? theme.colors.statusDanger : expanded ? theme.colors.accent : theme.colors.border;
  const triggerIconColor = invalid ? theme.colors.statusDanger : theme.colors.accent;
  const triggerValueColor = invalid ? theme.colors.statusDanger : theme.colors.foreground;

  return (
    <View style={style}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded }}
        onPress={() => (expanded ? closeMenu() : openMenu())}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: compact ? 5 : 8,
          paddingHorizontal: compact ? 8 : 9,
          paddingVertical: compact ? 4 : 6,
          borderRadius: compact ? 7 : 8,
          backgroundColor: pressed ? theme.colors.surface1 : theme.colors.surface2,
          borderWidth: 1,
          borderColor: triggerBorderColor,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 5 : 7, flex: compact ? undefined : 1, flexShrink: 1, minWidth: 0 }}>
          {compact ? (
            <Icon name="Globe" size={11} color={triggerIconColor} />
          ) : (
            <View
              style={{
                width: 20,
                height: 20,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
                flexShrink: 0,
              }}
            >
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  bottom: 0,
                  left: 0,
                  backgroundColor: triggerIconColor,
                  opacity: 0.14,
                }}
              />
              <Icon name="Globe" size={12} color={triggerIconColor} />
            </View>
          )}
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              flex: compact ? undefined : 1,
              flexShrink: 1,
              minWidth: 0,
              color: triggerValueColor,
              fontSize: compact ? 11 : 12,
              fontWeight: "500",
            }}
          >
            {normalizedValue || t("settings.error.emptyValue")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
          {!compact && triggerCompactOffset ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
              {triggerCompactOffset}
            </Text>
          ) : null}
          <Icon name="ChevronsUpDown" size={compact ? 11 : 13} color={theme.colors.foregroundMuted} />
        </View>
      </Pressable>

      {/* Fallback when rendered outside an OverlayHost */}
      {!portal && expanded ? (
        <View style={{ marginTop: 6, height: 340 }}>
          <TimeZonePickerSheet
            selectedValue={normalizedValue}
            options={options}
            systemTimeZone={systemTimeZone}
            commonIds={commonIds}
            onSelect={handleSelect}
            onClose={handleClose}
            theme={theme}
            t={t}
          />
        </View>
      ) : null}
    </View>
  );
}

export function ModalFooterActions({
  cancelLabel,
  submitLabel,
  saving = false,
  onCancel,
  onSubmit,
  theme,
  leading,
  style,
}: {
  cancelLabel: string;
  submitLabel?: string;
  saving?: boolean;
  onCancel: () => void;
  onSubmit?: () => void;
  theme: PluginTheme;
  leading?: ReactNode;
  style?: ViewStyle;
}) {
  const buttons = (
    <>
      <ActionButton label={cancelLabel} onPress={onCancel} theme={theme} size="md" />
      {submitLabel && onSubmit ? (
        <ActionButton
          label={submitLabel}
          onPress={onSubmit}
          theme={theme}
          variant="primary"
          disabled={saving}
          size="md"
          style={{ paddingHorizontal: 16 }}
        />
      ) : null}
    </>
  );

  return (
    <View
      style={[
        leading
          ? { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }
          : { flexDirection: "row", justifyContent: "flex-end", gap: 10, marginTop: 4 },
        style,
      ]}
    >
      {leading ? (
        <>
          {leading}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>{buttons}</View>
        </>
      ) : (
        buttons
      )}
    </View>
  );
}

export function RunErrorBox({
  error,
  theme,
  borderRadius = 8,
}: {
  error: string;
  theme: PluginTheme;
  borderRadius?: number;
}) {
  return (
    <View style={{ backgroundColor: theme.colors.surface2, borderRadius, padding: 10 }}>
      <Text selectable style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}>
        {error}
      </Text>
    </View>
  );
}

export function JobListRow({
  job,
  state,
  selected,
  theme,
  onPress,
  subtitle,
  badge,
  trailingText,
  dimWhenDisabled = false,
  minHeight = 48,
}: {
  job: Pick<AutomationJob, "name" | "mode" | "enabled">;
  state: JobVisualState;
  selected: boolean;
  theme: PluginTheme;
  onPress: () => void;
  subtitle?: string;
  badge?: string;
  trailingText?: string;
  dimWhenDisabled?: boolean;
  minHeight?: number;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        gap: 12,
        backgroundColor: selected ? theme.colors.surface1 : "transparent",
      }}
    >
      <JobStatusDot state={state} theme={theme} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            numberOfLines={1}
            style={{
              color: theme.colors.foreground,
              fontSize: 14,
              flexShrink: 1,
              opacity: dimWhenDisabled && !job.enabled ? 0.55 : 1,
            }}
          >
            {job.name}
          </Text>
          {badge ? <Text style={{ color: theme.colors.accent, fontSize: 11 }}>{badge}</Text> : null}
        </View>
        {subtitle ? (
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name={job.mode === "script" ? "Terminal" : "Sparkles"} size={13} color={theme.colors.foregroundMuted} />
        {trailingText ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{trailingText}</Text> : null}
      </View>
    </Pressable>
  );
}

export function RunArchiveNotice({
  archiveStatus,
  archiveNote,
  t,
  theme,
  borderRadius = 8,
}: {
  archiveStatus: RunArchiveStatus | null | undefined;
  archiveNote: string | null | undefined;
  t: AppTranslate;
  theme: PluginTheme;
  borderRadius?: number;
}) {
  if (!archiveStatus) return null;
  if (archiveStatus === "blocked" || archiveStatus === "failed") {
    const toneColor = archiveStatus === "failed" ? theme.colors.statusDanger : theme.colors.statusWarning;
    const title =
      archiveStatus === "blocked"
        ? t("history.archiveBlockedTitle")
        : t("history.archiveFailedTitle");
    return (
      <View
        style={{
          backgroundColor: theme.colors.surface2,
          borderRadius,
          borderLeftWidth: 3,
          borderLeftColor: toneColor,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 3,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="AlertTriangle" size={12} color={toneColor} />
          <Text style={{ color: toneColor, fontSize: 11, fontWeight: "600", flexShrink: 1 }}>
            {title}
          </Text>
        </View>
        {archiveNote ? (
          <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
            {archiveNote}
          </Text>
        ) : null}
      </View>
    );
  }
  if (archiveStatus === "archived" && archiveNote) {
    return (
      <View
        style={{
          backgroundColor: theme.colors.surface2,
          borderRadius,
          paddingHorizontal: 10,
          paddingVertical: 7,
        }}
      >
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
          {archiveNote}
        </Text>
      </View>
    );
  }
  return null;
}

export function RunRawLogBox({
  content,
  theme,
  borderRadius = 8,
}: {
  content: string;
  theme: PluginTheme;
  borderRadius?: number;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface0,
        borderRadius,
        padding: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
        {content}
      </Text>
    </View>
  );
}
