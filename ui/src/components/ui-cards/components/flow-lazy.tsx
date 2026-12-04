/**
 * Flow as the registry draws it: loaded the first time a card draws a flow or pipeline diagram, so `Flow.tsx` and its
 * layout engine ride in their own lazy chunk and stay out of `cards-chunk` Gate 1 (host/gates/measure-chunk.mjs).
 * While it loads, the card reserves a fixed-height frame so nothing beneath it shifts when the diagram arrives.
 */
import { Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { FlowProps } from "./Flow";
import type { ComponentProps } from "./types";

const LazyFlow = lazyWithRetry(() => import("./Flow"));

export default function Flow(props: ComponentProps<FlowProps>) {
  return (
    <Suspense fallback={<div className="uc-flow" data-loading="" aria-busy="true" />}>
      <LazyFlow {...props} />
    </Suspense>
  );
}
