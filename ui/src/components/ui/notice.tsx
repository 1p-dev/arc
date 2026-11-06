/* eslint-disable react-refresh/only-export-components */
import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * The notice surface (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 65): one look for every notice, warning, error and status message
 * in the chat and around the site, the cards' quiet row. The rules live once, in `src/index.css` (the "notice
 * surface" block); this file only names them.
 *
 *   <Notice tone="warning" accent>
 *     <TriangleAlert aria-hidden />
 *     <NoticeTitle>Storage nearly full</NoticeTitle>
 *     <NoticeText>92% of the workspace is used.</NoticeText>
 *   </Notice>
 *
 * An icon as the first child takes the icon column and the tone's shade; every other child sits in the words'
 * column, one under another; a child marked `NoticeEnd` sits at the right of the first line (a dismiss, an action).
 */
export type NoticeTone = "neutral" | "info" | "success" | "warning" | "danger";

/** The class names, written out so the stylesheet's purge sees every one. */
const TONE_CLASS: Record<NoticeTone, string | undefined> = {
  neutral: undefined,
  info: "notice-info",
  success: "notice-success",
  warning: "notice-warning",
  danger: "notice-danger",
};

export interface NoticeOptions {
  /** The tone colours the accent bar and the icon; neutral (the default) has no colour. */
  tone?: NoticeTone;
  /** The bar at the left in the tone's hue. */
  accent?: boolean;
  /** A one-line status that sizes to its words. */
  compact?: boolean;
  /** The floating tier, for a toast. */
  floating?: boolean;
  /** In the chat thread: the cards' 12 px above and below. */
  thread?: boolean;
}

/**
 * The class names for a box that wears the notice surface. `layout` false gives the surface alone (`notice-surface`),
 * for a widget that lays out its own parts; true (the default) the surface and the notice's layout (`notice`).
 */
export function noticeClassName(
  { tone = "neutral", accent = false, compact = false, floating = false, thread = false }: NoticeOptions = {},
  layout = true,
): string {
  return cn(
    layout ? "notice" : "notice-surface",
    TONE_CLASS[tone],
    accent && "notice-accent",
    compact && "notice-compact",
    floating && "notice-floating",
    thread && "notice-thread",
  );
}

export type NoticeProps = React.HTMLAttributes<HTMLDivElement> & NoticeOptions;

export const Notice = React.forwardRef<HTMLDivElement, NoticeProps>(
  ({ tone, accent, compact, floating, thread, className, ...props }, ref) => (
    <div
      ref={ref}
      data-notice={tone ?? "neutral"}
      className={cn(noticeClassName({ tone, accent, compact, floating, thread }), className)}
      {...props}
    />
  ),
);
Notice.displayName = "Notice";

/** The head line: the demo's row name. */
export const NoticeTitle = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("notice-title", className)} {...props} />,
);
NoticeTitle.displayName = "NoticeTitle";

/** A line of words: in the text colour alone, muted under a title (the demo's row line). */
export const NoticeText = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("notice-text", className)} {...props} />,
);
NoticeText.displayName = "NoticeText";

/** The slot at the right of the first line: a dismiss or a single action. */
export const NoticeEnd = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("notice-end", className)} {...props} />,
);
NoticeEnd.displayName = "NoticeEnd";
