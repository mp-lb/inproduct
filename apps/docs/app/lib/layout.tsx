import { baseOptions as presetBaseOptions } from "@mp-lb/fumadocs-preset";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { appName, gitConfig } from "./shared";

export function baseOptions(): BaseLayoutProps {
  return {
    ...presetBaseOptions({ appName, gitConfig }),
    links: [{ text: "Raw docs", url: "/llms-full.txt" }],
  };
}
