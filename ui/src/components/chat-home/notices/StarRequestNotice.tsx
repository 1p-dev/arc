import { Check, Star, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { getCachedUiPrefs, loadUiPrefs, patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import { useActiveSessionKeys } from "@/hooks/useActiveSessionKeys";

const KEY = "home.starRequest";
const starOf = (v: unknown) => (v && typeof v === "object" ? (v as { dismissed?: unknown; done?: unknown }) : {});
const closeCls = "h-7 w-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5";
const skipCls = "h-8 rounded-lg px-2.5 text-xs text-muted-foreground";
export function StarRequestNotice() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const inbox = useInboxSourcesOptional();
  const cached = getCachedUiPrefs(gateway)[KEY];
  const [pref, setPref] = useState<unknown>(() => (starOf(cached).dismissed === true ? cached : undefined));
  const [thanks, setThanks] = useState(false);
  const eligible = status === "connected" && gateway.snapshot?.starRequestEligible === true;
  const { dismissed, done } = starOf(pref);
  const ready = eligible && dismissed !== true && typeof done === "number" && done >= 3;
  const canShow = ready && inbox?.needsYouCount === 0;
  const { activeSessionKeys, checked } = useActiveSessionKeys(canShow && !thanks);
  useEffect(() => {
    if (!eligible || dismissed === true) return;
    void loadUiPrefs(gateway, { force: true }).then(
      (p) => setPref(p[KEY]),
      () => {},
    );
    return gateway.on("ui.prefs.updated", (r: unknown) => {
      const p = (r as { prefs?: Record<string, unknown> } | null)?.prefs;
      if (p && KEY in p) {
        patchCachedUiPrefs(gateway, { [KEY]: p[KEY] });
        setPref(p[KEY]);
      }
    });
  }, [eligible, dismissed, gateway]);
  useEffect(() => {
    if (!thanks) return;
    const id = setTimeout(() => setThanks(false), 5_000);
    return () => clearTimeout(id);
  }, [thanks]);
  if (thanks)
    return (
      <Notice tone="success" compact role="status" data-star-thanks className="items-center [&>svg:first-child]:mt-0">
        <Check aria-hidden="true" />
        <NoticeText>Thank you! GitHub is open in a new tab.</NoticeText>
      </Notice>
    );
  if (!canShow || !checked || activeSessionKeys.size > 0) return null;
  const dismiss = () => {
    setPref({ dismissed: true });
    patchCachedUiPrefs(gateway, { [KEY]: { dismissed: true } });
    void gateway.request("ui.prefs.set", { prefs: { [KEY]: { dismissed: true } } }).catch(() => {});
  };
  const star = () => {
    window.open("https://github.com/1p-dev/arc", "_blank", "noopener,noreferrer");
    setThanks(true);
    dismiss();
  };
  return (
    <Notice role="status" data-star-request-notice className="w-full max-w-[420px] text-left">
      <Star aria-hidden="true" />
      <NoticeTitle>Is Arc useful so far?</NoticeTitle>
      <NoticeEnd>
        <Button size="icon" variant="ghost" className={closeCls} aria-label="Close" title="Close" onClick={dismiss}>
          <X aria-hidden="true" />
        </Button>
      </NoticeEnd>
      <NoticeText>A star on GitHub helps more people find it.</NoticeText>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" className="h-8 rounded-lg px-3.5 text-xs font-semibold" onClick={star}>
          Star on GitHub
        </Button>
        <Button size="sm" variant="ghost" className={skipCls} onClick={dismiss}>
          No thanks
        </Button>
      </div>
    </Notice>
  );
}
