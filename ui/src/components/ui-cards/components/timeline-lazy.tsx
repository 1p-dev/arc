/**
 * Timeline as the registry draws it (T-1204 / D-1204): loaded lazily the first time a card renders a
 * schedule so `Timeline.tsx` and `readTimeline` stay out of Gate 1's 75 KB `cards-chunk` ceiling
 * (`host/gates/measure-chunk.mjs`). While the chunk loads, a fixed-height placeholder holds vertical
 * space so surrounding chat content does not shift; empty row lists collapse immediately to null.
 */
import { Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { TimelineProps } from "./Timeline";
import type { ComponentProps } from "./types";

const TimelineView = lazyWithRetry(() => import("./Timeline"));

export default function Timeline(props: ComponentProps<TimelineProps>) {
  if (!Array.isArray(props.rows) || props.rows.length === 0) {
    return null;
  }
  return (
    <Suspense fallback={<div className="uc-timeline" data-loading="" aria-busy="true" />}>
      <TimelineView {...props} />
    </Suspense>
  );
}
