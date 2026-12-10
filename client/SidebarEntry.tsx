import {
  useSubscription,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { automationsWatchSub } from "../shared/rpc";
import { UnreadBadge } from "./components/primitives";
import { useAppTranslation } from "./messages";

export function SidebarEntry({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useAppTranslation();
  const [unreadFailures, setUnreadFailures] = useState(0);

  useEffect(() => {
    setUnreadFailures(0);
  }, [host.id]);

  useSubscription(automationsWatchSub, {}, (event) => {
    setUnreadFailures(event.unreadFailureCount);
  });

  return (
    <SidebarRow
      icon="Clock"
      label={t("nav.automations")}
      active={currentScreen?.screenId === "main"}
      onPress={() =>
        openScreen({
          screenId: "main",
          ...(unreadFailures > 0
            ? { params: { view: "history", filter: "failed", nonce: String(Date.now()) } }
            : {}),
        })
      }
      trailing={
        unreadFailures > 0 ? (
          <UnreadBadge count={unreadFailures} theme={theme} />
        ) : undefined
      }
    />
  );
}
