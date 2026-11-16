import type { ReactNode } from "react";
import { Info, TriangleAlert } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";

/**
 * A line under a setting that says why its value is not the one asked for
 * (`clamped`, in the warning tone) or why it does not apply (`info`). It sits
 * on the common notice surface, so the reason is in words and never only a
 * colour.
 */
export function SettingNote({ tone, children }: { tone: "warning" | "info"; children: ReactNode }) {
  const Icon = tone === "warning" ? TriangleAlert : Info;
  return (
    <Notice tone={tone} accent compact role="note" data-setting-note={tone}>
      <Icon aria-hidden="true" />
      <NoticeText>{children}</NoticeText>
    </Notice>
  );
}
