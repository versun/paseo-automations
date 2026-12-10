import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  getProviderDisplayName,
  TRIGGER_RESOURCES,
  type TriggerActionConclusion,
  type TriggerConnection,
  type TriggerItemState,
  type TriggerProvider,
} from "../../shared/trigger";
import { useAppTranslation } from "../messages";
import { getTriggerResourceFlags, type TriggerScheduleDraftFields } from "./draft-helpers";
import { ActionButton, ChipButton, CompactTextInput, createFormStyles, formatMinutePreset, FormSelect } from "./primitives";

export { getTriggerResourceFlags, type TriggerScheduleDraftFields };

const POLL_PRESETS = [1, 5, 15, 30, 60] as const;
const ITEM_STATES: readonly TriggerItemState[] = ["open", "closed", "merged"];
const ACTION_CONCLUSIONS: readonly TriggerActionConclusion[] = ["failure", "success", "cancelled", "running"];
const REPO_PLACEHOLDER_KEY = {
  github: "triggers.editor.repoPlaceholderGithub",
  gitea: "triggers.editor.repoPlaceholderGitea",
  gitlab: "triggers.editor.repoPlaceholderGitlab",
} as const;

const toggleItem = <T extends string>(list: T[], item: T): T[] =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

export function TriggerScheduleFields({
  values,
  connections,
  activeProvider,
  theme,
  onChange,
  onOpenSettings,
}: {
  values: TriggerScheduleDraftFields;
  connections: TriggerConnection[];
  activeProvider: TriggerProvider;
  theme: PluginTheme;
  onChange: (patch: Partial<TriggerScheduleDraftFields>) => void;
  onOpenSettings: () => void;
}) {
  const { t } = useAppTranslation();
  const [connSelectOpen, setConnSelectOpen] = useState(false);

  return (
    <View style={{ gap: 8 }}>
      {connections.length === 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backgroundColor: theme.colors.surface2,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}>
            {t("triggers.editor.noConnectionsHint")}
          </Text>
          <ActionButton
            label={t("triggers.editor.openSettingsForConnection")}
            variant="primary"
            onPress={onOpenSettings}
            theme={theme}
          />
        </View>
      ) : (
        <FormSelect
          compact
          value={values.triggerConnectionId}
          options={connections.map((c) => ({
            value: c.id,
            label: `${c.name} (${getProviderDisplayName(c.provider)}${c.accountLogin ? ` · @${c.accountLogin}` : ""})`,
          }))}
          expanded={connSelectOpen}
          onToggle={() => setConnSelectOpen((prev) => !prev)}
          onValueChange={(nextId) => {
            onChange({ triggerConnectionId: nextId });
            setConnSelectOpen(false);
          }}
          theme={theme}
        />
      )}

      <CompactTextInput
        code
        value={values.triggerRepository}
        onChangeText={(triggerRepository) => onChange({ triggerRepository })}
        placeholder={t(REPO_PLACEHOLDER_KEY[activeProvider])}
        theme={theme}
      />

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {TRIGGER_RESOURCES.map((res) => (
          <ChipButton
            key={res}
            label={t(`triggers.resource.${res}`)}
            active={values.triggerResources.includes(res)}
            onPress={() => onChange({ triggerResources: toggleItem(values.triggerResources, res) })}
            theme={theme}
          />
        ))}
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {POLL_PRESETS.map((min) => (
          <ChipButton
            key={min}
            size="sm"
            label={formatMinutePreset(min)}
            active={values.triggerPollMinutes.trim() === String(min)}
            onPress={() => onChange({ triggerPollMinutes: String(min) })}
            theme={theme}
          />
        ))}
        <CompactTextInput
          numeric
          value={values.triggerPollMinutes}
          onChangeText={(triggerPollMinutes) => onChange({ triggerPollMinutes })}
          placeholder={t("triggers.editor.pollMinutesCustom")}
          theme={theme}
          style={{ width: 56, paddingVertical: 4 }}
        />
      </View>
    </View>
  );
}

export function TriggerFilterFields({
  values,
  theme,
  onChange,
}: {
  values: TriggerScheduleDraftFields;
  theme: PluginTheme;
  onChange: (patch: Partial<TriggerScheduleDraftFields>) => void;
}) {
  const { t } = useAppTranslation();
  const form = createFormStyles(theme);
  const { hasIssueOrPr, hasActions, hasBranchResource } = getTriggerResourceFlags(values.triggerResources);

  const renderChipRow = <T extends string>(
    label: string,
    items: readonly T[],
    selected: readonly T[],
    getLabel: (item: T) => string,
    onToggle: (item: T) => void,
  ) => (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
      <Text style={form.inlineLabel}>{label}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {items.map((item) => (
          <ChipButton
            key={item}
            label={getLabel(item)}
            active={selected.includes(item)}
            onPress={() => onToggle(item)}
            theme={theme}
            style={{ paddingHorizontal: 8, paddingVertical: 4 }}
          />
        ))}
      </View>
    </View>
  );

  const booleanFilters: ReadonlyArray<
    readonly ["triggerIgnoreBots" | "triggerIgnoreDrafts" | "triggerIncludeComments", boolean, string]
  > = [
    ["triggerIgnoreBots", values.triggerIgnoreBots, t("triggers.editor.ignoreBots")],
    ["triggerIgnoreDrafts", values.triggerIgnoreDrafts, t("triggers.editor.ignoreDrafts")],
    ...(hasIssueOrPr
      ? ([["triggerIncludeComments", values.triggerIncludeComments, t("triggers.editor.includeComments")]] as const)
      : []),
  ];

  return (
    <View style={{ gap: 10 }}>
      {hasIssueOrPr
        ? renderChipRow(
            t("triggers.editor.statesLabel"),
            ITEM_STATES,
            values.triggerStates,
            (st) => t(`triggers.state.${st}`),
            (st) => onChange({ triggerStates: toggleItem(values.triggerStates, st) }),
          )
        : null}
      {hasActions
        ? renderChipRow(
            t("triggers.editor.conclusionsLabel"),
            ACTION_CONCLUSIONS,
            values.triggerActionConclusions,
            (con) => t(`triggers.conclusion.${con}`),
            (con) => onChange({ triggerActionConclusions: toggleItem(values.triggerActionConclusions, con) }),
          )
        : null}
      {hasIssueOrPr || hasBranchResource ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {hasIssueOrPr ? (
            <CompactTextInput
              value={values.triggerLabelsText}
              onChangeText={(triggerLabelsText) => onChange({ triggerLabelsText })}
              placeholder={t("triggers.editor.labelsPlaceholder")}
              theme={theme}
              style={{ flex: 1, minWidth: 140 }}
            />
          ) : null}
          {hasBranchResource ? (
            <CompactTextInput
              code
              value={values.triggerBranchesText}
              onChangeText={(triggerBranchesText) => onChange({ triggerBranchesText })}
              placeholder={t("triggers.editor.branchesPlaceholder")}
              theme={theme}
              style={{ flex: 1, minWidth: 140 }}
            />
          ) : null}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {booleanFilters.map(([key, active, label]) => (
          <ChipButton
            key={key}
            role="checkbox"
            label={label}
            active={active}
            onPress={() => onChange({ [key]: !active })}
            theme={theme}
          />
        ))}
      </View>
    </View>
  );
}
