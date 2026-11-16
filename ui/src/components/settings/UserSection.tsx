/**
 * Where the operator's own name, line and picture are edited: their contact
 * card, not here. Until 2026-09-23 this section edited `userName`, `userRole`
 * and an avatar in Branding; those moved onto the operator's card (operator
 * ruling), which the chat, the sidebar and connections all read. This is the
 * short line that sends the operator there from Admin > Branding; Admin > User
 * shows the card itself (`pages/admin/user/UserCardSection.tsx`).
 */
import { Link } from "react-router-dom";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";

export function OperatorCardLink() {
  const operator = useOperatorIdentity();
  return (
    <p className="text-sm text-muted-foreground" data-operator-card-link="true">
      <Link to={operator.cardPath} className="font-medium text-foreground underline underline-offset-4 hover:text-primary">
        Your name, picture and timezone are on your contact card
      </Link>
      {" "}in Contacts, with the notes your agents read about you. Your name and picture are how you appear in chats, in the sidebar and to your connections.
    </p>
  );
}
