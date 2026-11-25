import { Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";

/**
 * The pop-up's body is its own chunk: it carries Motion and the row
 * components, and the chat's entry graph must stay as the eager-graph test pins
 * it. `preloadOrgPopup` runs when the person's pointer or focus reaches the map
 * button, so the chunk is there by the time they press it. It loads through `lazyWithRetry`, as every lazy component
 * does (`lazy-with-retry.test.ts` fails a plain `lazy`): a chunk gone after a deploy reloads the page once.
 */
const Body = lazyWithRetry(() => import("./OrgPopupBody"));

/** Holds the pop-up's place while the chunk loads: its heading, at the height the body will take. */
function Skeleton() {
  return (
    <div className="min-h-[18rem] px-4 pt-3">
      <h2 className="text-[15px] font-semibold">Organisation</h2>
    </div>
  );
}

export function OrgPopupLazy(props: { sessionKey: string; onClose: () => void; sheet?: boolean }) {
  return (
    <Suspense fallback={<Skeleton />}>
      <Body {...props} />
    </Suspense>
  );
}
