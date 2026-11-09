import { useState } from "react";
import { Scale, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { useStartChat } from "@/hooks/useStartChat";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { decisionModelReadiness } from "./decision-model-readiness";
import {
  readDecisionModelNoticeHidden,
  writeDecisionModelNoticeDismissed,
  writeDecisionModelNoticeSnoozed,
} from "./decision-model-notice-dismissal";
import { DECISION_MODEL_SETUP_PROMPT, DECISION_MODEL_SETUP_SKILL } from "./decision-model-setup";

/**
 * A one-line notice on the new-chat landing while Player One has no decision
 * model it can use (a decision model provider: TypeSafe's Jev, OpenAI's Decisions
 * API, Vercel AI Gateway or a decisions endpoint). Parts of the platform run on one, and without it they fall
 * back to a chat model that is far slower and costlier.
 *
 * "Set one up" opens a chat with main in Default Project that asks for help,
 * with the decision-provider-setup skill pinned silently (useStartChat). The
 * notice shows nothing until the runtime has answered, and nothing to a viewer
 * the runtime refuses the model lists to. Closing it hides it on this device
 * for good; starting the setup chat hides it for two weeks, so it comes back
 * if the setup was never finished.
 */
export function DecisionModelNotice() {
  const { purposes } = useModelPurposes();
  const startChat = useStartChat();
  const [hidden, setHidden] = useState(() => readDecisionModelNoticeHidden(Date.now()));
  const [starting, setStarting] = useState(false);

  if (hidden || decisionModelReadiness(purposes?.purposes.judgement) !== "missing") return null;

  const setUp = async () => {
    setStarting(true);
    try {
      await startChat({
        prompt: DECISION_MODEL_SETUP_PROMPT,
        agentId: "main",
        projectId: DEFAULT_PROJECT_ID,
        skills: [DECISION_MODEL_SETUP_SKILL],
      });
      writeDecisionModelNoticeSnoozed(Date.now());
      setHidden(true);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Could not open the setup chat.");
      setStarting(false);
    }
  };
  const dismiss = () => {
    writeDecisionModelNoticeDismissed();
    setHidden(true);
  };

  return (
    <Notice
      tone="warning"
      compact
      role="status"
      data-decision-model-notice=""
      className="items-center text-left [&>svg:first-child]:mt-0"
    >
      <Scale aria-hidden="true" />
      <NoticeText>
        <span className="sm:hidden">No decision model connected.</span>
        <span className="hidden sm:inline">
          Player One needs a decision model to work properly. It makes quick decisions many times faster and cheaper
          than a chat model.
        </span>
      </NoticeText>
      <NoticeEnd className="flex items-center gap-1">
        <Button size="sm" variant="outline" className="h-7 px-3 text-xs" onClick={() => void setUp()} disabled={starting}>
          {starting ? "Opening..." : "Set one up"}
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
          aria-label="Hide this notice"
          title="Hide this notice"
          onClick={dismiss}
        >
          <X aria-hidden="true" />
        </Button>
      </NoticeEnd>
    </Notice>
  );
}
