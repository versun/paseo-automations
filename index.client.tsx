import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AutomationsScreen } from "./client/AutomationsScreen";
import { messages } from "./client/messages";
import { SidebarEntry } from "./client/SidebarEntry";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "main",
    title: messages.message("nav.automations"),
    Component: AutomationsScreen,
  });

  const removeSidebar = client.addSidebarHeaderItem({
    id: "main",
    title: messages.message("nav.automations"),
    Component: SidebarEntry,
  });

  const removeOpenCmd = client.addCommandCenterItem({
    id: "open-automations",
    title: messages.message("cmd.openAutomations"),
    icon: "Clock",
    context: "global",
    keywords: ["automations", "schedules", "cron", "定时任务"],
    onSelect({ openScreen }) {
      openScreen({ screenId: "main" });
    },
  });

  const removeNewCmd = client.addCommandCenterItem({
    id: "new-automation",
    title: messages.message("cmd.newAutomation"),
    icon: "Plus",
    context: "global",
    keywords: ["automations", "new", "schedule", "新建定时任务"],
    onSelect({ openScreen }) {
      openScreen({
        screenId: "main",
        params: { action: "new", nonce: String(Date.now()) },
      });
    },
  });

  const removeNewTriggerCmd = client.addCommandCenterItem({
    id: "new-trigger",
    title: messages.message("cmd.newTrigger"),
    icon: "Zap",
    context: "global",
    keywords: ["triggers", "new", "github", "gitea", "gitlab", "新建触发器"],
    onSelect({ openScreen }) {
      openScreen({
        screenId: "main",
        params: { action: "new-trigger", nonce: String(Date.now()) },
      });
    },
  });

  return () => {
    removeScreen();
    removeSidebar();
    removeOpenCmd();
    removeNewCmd();
    removeNewTriggerCmd();
  };
}
