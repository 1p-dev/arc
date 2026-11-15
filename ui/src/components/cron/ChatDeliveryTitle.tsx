import { Link } from "react-router-dom";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { useChatDeliveryTitle } from "./useChatDeliveryTitle";

/** The job page's Result row for a chat delivery: where the answers land, linked. */
export function ChatDeliveryWords({ sessionKey }: { sessionKey: string }) {
  const title = useChatDeliveryTitle(sessionKey);
  return (
    <span data-testid="cron-chat-delivery">
      Posted into its chat,{" "}
      <Link to={chatPathForSessionKey(sessionKey)} className="font-medium underline-offset-4 hover:underline">
        {title}
      </Link>
    </span>
  );
}
