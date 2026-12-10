import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({
  resources: {
    en,
    "zh-CN": zhCN,
  },
});

export function useAppTranslation() {
  return useTranslation(messages);
}

export type AppTranslate = ReturnType<typeof useAppTranslation>["t"];
