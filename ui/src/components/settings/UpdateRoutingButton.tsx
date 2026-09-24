import { SlidersHorizontal } from "lucide-react";
import { ASSIST_PILL_CLASS, AssistPromptButton } from "@/site-assist/AssistPrompt";

/**
 * The standard "update model routing" button: the assist pill that opens the
 * side panel already asking the assistant to walk the operator through a
 * routing change.
 *
 * One definition, used wherever the product asks the operator to review their
 * routing -- the Providers page header and the model news on the home page --
 * so it looks and behaves the same in each place.
 */
export function UpdateRoutingButton() {
  return (
    <AssistPromptButton
      prompt="Help me update my model routing. Show me what my agents use now, ask what I want to change, and make the change once I confirm."
      title="Update model routing with the assistant"
      icon={<SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
      className={ASSIST_PILL_CLASS}
    >
      Update routing
    </AssistPromptButton>
  );
}
