import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  deleteTriggerConnectionRpc,
  saveTriggerConnectionRpc,
  testTriggerConnectionRpc,
} from "../../shared/rpc";
import {
  DEFAULT_PROVIDER_BASE_URLS,
  getProviderDisplayName,
  normalizeTriggerBaseUrl,
  TRIGGER_PROVIDERS,
  type TriggerConnection,
  type TriggerProvider,
} from "../../shared/trigger";
import { useAppTranslation } from "../messages";
import { ActionButton, createFormStyles, errorMessage } from "./primitives";

interface ConnectionFormState {
  id: string | null;
  provider: TriggerProvider;
  name: string;
  baseUrl: string;
  credential: string;
  showCredential: boolean;
  showBaseUrl: boolean;
}

const PROVIDER_MONOGRAM: Record<TriggerProvider, string> = { github: "GH", gitea: "GT", gitlab: "GL" };

const createEmptyForm = (provider: TriggerProvider = "github"): ConnectionFormState => ({
  id: null,
  provider,
  name: "",
  baseUrl: DEFAULT_PROVIDER_BASE_URLS[provider],
  credential: "",
  showCredential: false,
  showBaseUrl: provider === "gitea",
});

const buildEditForm = (conn: TriggerConnection): ConnectionFormState => ({
  id: conn.id,
  provider: conn.provider,
  name: conn.name,
  baseUrl: conn.baseUrl,
  credential: "",
  showCredential: false,
  showBaseUrl: conn.provider === "gitea" || conn.baseUrl.trim() !== DEFAULT_PROVIDER_BASE_URLS[conn.provider],
});

function formatCustomBaseUrl(conn: TriggerConnection): string | null {
  const trimmed = conn.baseUrl.trim();
  if (!trimmed || (conn.provider !== "gitea" && trimmed === DEFAULT_PROVIDER_BASE_URLS[conn.provider])) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return pathname ? `${parsed.host}${pathname}` : parsed.host;
  } catch {
    return trimmed;
  }
}

export function TriggerConnectionsCard({
  open,
  hostId,
  connections,
  theme,
  onMutated,
  onEditingChange,
}: {
  open: boolean;
  hostId: string;
  connections: TriggerConnection[];
  theme: PluginTheme;
  onMutated: () => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const { t, locale } = useAppTranslation();
  const toast = useToast();
  const saveConnection = useRpc(saveTriggerConnectionRpc);
  const deleteConnection = useRpc(deleteTriggerConnectionRpc);
  const testConnection = useRpc(testTriggerConnectionRpc);

  const [editing, setEditing] = useState<ConnectionFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const prevHostRef = useRef(hostId);
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;

  const isEditing = editing !== null;
  useEffect(() => {
    onEditingChangeRef.current?.(isEditing);
  }, [isEditing]);

  useEffect(() => {
    if (!open || prevHostRef.current !== hostId) {
      prevHostRef.current = hostId;
      setEditing(null);
      setConfirmDeleteId(null);
      setTestingId(null);
    }
  }, [open, hostId]);

  const form = createFormStyles(theme);
  const patchEditing = (patch: Partial<ConnectionFormState>) =>
    setEditing((prev) => (prev ? { ...prev, ...patch } : prev));

  const selectProvider = (nextProvider: TriggerProvider) => {
    setEditing((prev) => {
      if (!prev) return prev;
      const prevDefault = DEFAULT_PROVIDER_BASE_URLS[prev.provider];
      const nextBaseUrl =
        !prev.baseUrl.trim() || prev.baseUrl.trim() === prevDefault
          ? DEFAULT_PROVIDER_BASE_URLS[nextProvider]
          : prev.baseUrl;
      return {
        ...prev,
        provider: nextProvider,
        baseUrl: nextBaseUrl,
        showBaseUrl: nextProvider === "gitea" || nextBaseUrl.trim() !== DEFAULT_PROVIDER_BASE_URLS[nextProvider],
      };
    });
  };

  const runTest = async (
    id: string,
    params: Parameters<typeof testConnection>[0],
    shouldMutate: boolean,
  ) => {
    if (testingId) return;
    setTestingId(id);
    try {
      const res = await testConnection(params);
      if (res.ok) toast.show(t("triggers.connections.testOkToast", { message: res.message }), { variant: "success" });
      else toast.error(t("triggers.connections.testFailToast", { message: res.message }));
      if (shouldMutate) onMutated();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTestingId(null);
    }
  };

  const validateDraftBaseAndToken = (draft: ConnectionFormState) => {
    const baseCheck = normalizeTriggerBaseUrl(draft.provider, draft.baseUrl, locale);
    if (!baseCheck.ok) {
      toast.error(baseCheck.error);
      return null;
    }
    if (!draft.id && !draft.credential.trim()) {
      toast.error(t("triggers.connections.errorTokenRequired"));
      return null;
    }
    return baseCheck.baseUrl;
  };

  const handleTestDraft = async () => {
    if (!editing || testingId) return;
    const baseUrl = validateDraftBaseAndToken(editing);
    if (!baseUrl) return;
    await runTest(
      "__draft__",
      {
        connectionId: editing.id ?? undefined,
        provider: editing.provider,
        baseUrl,
        credential: editing.credential.trim() || undefined,
      },
      Boolean(editing.id),
    );
  };

  const handleSave = async () => {
    if (!editing || saving) return;
    if (!editing.name.trim()) return toast.error(t("triggers.connections.errorNameRequired"));
    const baseUrl = validateDraftBaseAndToken(editing);
    if (!baseUrl) return;
    setSaving(true);
    try {
      await saveConnection({
        draft: {
          id: editing.id ?? undefined,
          name: editing.name.trim(),
          provider: editing.provider,
          baseUrl,
          credential: editing.credential.trim() || undefined,
        },
      });
      toast.show(t("triggers.connections.savedToast"), { variant: "success" });
      setEditing(null);
      onMutated();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (conn: TriggerConnection) => {
    if (confirmDeleteId !== conn.id) return setConfirmDeleteId(conn.id);
    setSaving(true);
    try {
      await deleteConnection({ connectionId: conn.id });
      toast.show(t("triggers.connections.deletedToast", { name: conn.name }), { variant: "success" });
      setConfirmDeleteId(null);
      if (editing?.id === conn.id) setEditing(null);
      onMutated();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const iconBtnStyle = {
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    backgroundColor: theme.colors.surface2,
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", paddingLeft: 2 }}>
          {t("triggers.connections.title")}
        </Text>
        {!editing ? (
          <ActionButton
            label={t("triggers.connections.addNew")}
            icon="Plus"
            variant="primary"
            onPress={() => {
              setConfirmDeleteId(null);
              setEditing(createEmptyForm());
            }}
            theme={theme}
          />
        ) : null}
      </View>

      <View style={{ ...form.card, overflow: "hidden" }}>
        {!editing ? (
          connections.length === 0 ? (
            <View style={{ paddingVertical: 24, paddingHorizontal: 14, alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("triggers.connections.empty")}
              </Text>
            </View>
          ) : (
            <View>
              {connections.map((conn, idx) => {
                const isTesting = testingId === conn.id;
                const confirming = confirmDeleteId === conn.id;
                const subtitle = [getProviderDisplayName(conn.provider), formatCustomBaseUrl(conn), conn.credentialPreview]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <View
                    key={conn.id}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      gap: 6,
                      borderTopWidth: idx > 0 ? 1 : 0,
                      borderTopColor: theme.colors.border,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
                        <View
                          style={{
                            width: 30,
                            height: 30,
                            borderRadius: 8,
                            backgroundColor: theme.colors.surface2,
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "700" }}>
                            {PROVIDER_MONOGRAM[conn.provider]}
                          </Text>
                        </View>

                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                            <Text
                              numberOfLines={1}
                              style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}
                            >
                              {conn.name}
                            </Text>
                            {conn.lastTestOk === true ? (
                              <Text numberOfLines={1} style={{ color: theme.colors.statusSuccess, fontSize: 11, fontWeight: "500" }}>
                                {conn.accountLogin
                                  ? t("triggers.connections.testedOkAs", { login: conn.accountLogin })
                                  : t("triggers.connections.testedOk")}
                              </Text>
                            ) : conn.lastTestOk === false ? (
                              <Text style={{ color: theme.colors.statusDanger, fontSize: 11, fontWeight: "500" }}>
                                {t("triggers.connections.testedFailed")}
                              </Text>
                            ) : null}
                          </View>
                          <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {subtitle}
                          </Text>
                        </View>
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("triggers.connections.testButton")}
                          hitSlop={4}
                          disabled={Boolean(testingId)}
                          onPress={() => void runTest(conn.id, { connectionId: conn.id }, true)}
                          style={{ ...iconBtnStyle, opacity: testingId ? 0.45 : 1 }}
                        >
                          <Icon name={isTesting ? "Loader" : "RefreshCw"} size={13} color={theme.colors.foregroundMuted} />
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("common.edit")}
                          hitSlop={4}
                          onPress={() => {
                            setConfirmDeleteId(null);
                            setEditing(buildEditForm(conn));
                          }}
                          style={iconBtnStyle}
                        >
                          <Icon name="Pencil" size={13} color={theme.colors.foregroundMuted} />
                        </Pressable>

                        {confirming ? (
                          <Pressable
                            accessibilityRole="button"
                            disabled={saving}
                            onPress={() => void handleDelete(conn)}
                            style={{
                              paddingHorizontal: 8,
                              height: 28,
                              borderRadius: 6,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: theme.colors.statusDanger,
                            }}
                          >
                            <Text style={{ color: theme.colors.accentForeground, fontSize: 11, fontWeight: "600" }}>
                              {t("triggers.connections.confirmDelete")}
                            </Text>
                          </Pressable>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("triggers.connections.deleteButton")}
                            hitSlop={4}
                            disabled={saving}
                            onPress={() => void handleDelete(conn)}
                            style={iconBtnStyle}
                          >
                            <Icon name="Trash2" size={13} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        )}
                      </View>
                    </View>

                    {conn.lastTestOk === false && conn.lastTestError ? (
                      <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{conn.lastTestError}</Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )
        ) : (
          <View style={{ padding: 12, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {editing.id ? t("triggers.connections.editTitle") : t("triggers.connections.newTitle")}
              </Text>
              <Pressable accessibilityRole="button" onPress={() => setEditing(null)}>
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                  {t("common.cancel")}
                </Text>
              </Pressable>
            </View>

            <View style={{ flexDirection: "row", gap: 6 }}>
              {TRIGGER_PROVIDERS.map((p) => {
                const active = editing.provider === p;
                return (
                  <Pressable
                    key={p}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    disabled={Boolean(editing.id)}
                    onPress={() => selectProvider(p)}
                    style={{ ...form.chip(active), flex: 1, alignItems: "center", opacity: editing.id && !active ? 0.45 : 1 }}
                  >
                    <Text style={form.chipText(active)}>{getProviderDisplayName(p)}</Text>
                  </Pressable>
                );
              })}
            </View>

            <TextInput
              value={editing.name}
              onChangeText={(name) => patchEditing({ name })}
              placeholder={t("triggers.connections.namePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel={t("triggers.connections.nameLabel")}
              style={form.input}
            />

            <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: theme.colors.surface2, borderRadius: 8, paddingRight: 8 }}>
              <TextInput
                value={editing.credential}
                onChangeText={(credential) => patchEditing({ credential })}
                placeholder={
                  editing.id ? t("triggers.connections.tokenPlaceholderEdit") : t("triggers.connections.tokenPlaceholderNew")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel={t("triggers.connections.tokenLabel")}
                secureTextEntry={!editing.showCredential}
                autoCapitalize="none"
                autoCorrect={false}
                style={{ ...form.input, flex: 1, minWidth: 0, backgroundColor: "transparent" }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  editing.showCredential ? t("triggers.connections.hideToken") : t("triggers.connections.showToken")
                }
                hitSlop={6}
                onPress={() => patchEditing({ showCredential: !editing.showCredential })}
                style={{ padding: 4 }}
              >
                <Icon name={editing.showCredential ? "EyeOff" : "Eye"} size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>

            {editing.showBaseUrl ? (
              <TextInput
                value={editing.baseUrl}
                onChangeText={(baseUrl) => patchEditing({ baseUrl })}
                placeholder={DEFAULT_PROVIDER_BASE_URLS[editing.provider]}
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel={t("triggers.connections.baseUrlLabel")}
                autoCapitalize="none"
                autoCorrect={false}
                style={form.input}
              />
            ) : (
              <Pressable
                accessibilityRole="button"
                onPress={() => patchEditing({ showBaseUrl: true })}
                style={{ alignSelf: "flex-start", paddingVertical: 2 }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                  {t("triggers.connections.selfHostedToggle")}
                </Text>
              </Pressable>
            )}

            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 2 }}>
              <ActionButton
                label={testingId === "__draft__" ? t("triggers.connections.testing") : t("triggers.connections.testButton")}
                disabled={testingId === "__draft__" || saving}
                onPress={() => void handleTestDraft()}
                theme={theme}
                style={{ paddingVertical: 7, borderRadius: 7 }}
              />
              <ActionButton
                label={saving ? t("common.saving") : t("triggers.connections.saveButton")}
                variant="primary"
                disabled={saving}
                onPress={() => void handleSave()}
                theme={theme}
                style={{ paddingHorizontal: 13, paddingVertical: 7, borderRadius: 7 }}
              />
            </View>
          </View>
        )}
      </View>
    </View>
  );
}
