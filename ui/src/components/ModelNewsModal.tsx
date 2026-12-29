// The model catalogue's news, once per revision, on whichever page the operator opens next.
//
// The words are the operator's, written into the catalogue's index with the
// revision they belong to, and rendered as Markdown by the renderer the chat
// uses for operator-authored text (raw HTML shown literally). Every item
// published since the operator last dismissed the news is shown, newest
// first, so an instance that jumped several revisions misses none; one "Got
// it" marks the current revision seen. The footer points at the one thing
// news about models usually asks for: "click here" beside the standard Update
// routing button. What has been seen is useUnseenModelNews's business, kept
// per operator on the gateway, so it shows once across every device.
//
// This file is the gate, mounted by the layout on every page, so it stays light: the dialog and the Markdown renderer
// it needs load from ModelNewsDialog.tsx only once there is news to show.

import { Suspense } from "react";
import { isHomeAnnouncementPending } from "@/components/HomeAnnouncementModal";
import { useBootstrapOnboarded } from "@/contexts/BootstrapOnboardedContext";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { useUnseenModelNews } from "@/lib/modelNews";

const ModelNewsDialog = lazyWithRetry(() => import("@/components/ModelNewsDialog"));

export default function ModelNewsModal() {
  // One modal at a time: while this browser still owes the home announcement,
  // or while a pre-onboarding bypass route renders before setup has finished
  // (and seeded modelNews.seenRevision), the news waits. It is recorded as seen
  // only when shown, so waiting loses nothing. Read at each render, not once:
  // the news box sits in the layout and outlives the home page where the
  // announcement is dismissed.
  const onboarded = useBootstrapOnboarded();
  const announcementPending = isHomeAnnouncementPending();
  const { news, markSeen } = useUnseenModelNews(onboarded);
  if (!onboarded || announcementPending || !news) return null;

  return (
    <Suspense fallback={null}>
      <ModelNewsDialog news={news} markSeen={markSeen} />
    </Suspense>
  );
}
