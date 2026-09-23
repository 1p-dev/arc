/**
 * Where the operator's own name, line and picture are edited: their contact
 * card, not here. Until 2026-09-23 this section edited `userName`, `userRole`
 * and an avatar in Branding; those moved onto the operator's card (operator
 * ruling), which the chat, the sidebar and connections all read. This is the
 * short line that sends the operator there, on Admin > User and Admin >
 * Branding alike.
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

export function UserSection() {
  return (
    <div className="space-y-3 sm:space-y-4">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">You</h2>
      </div>
      <OperatorCardLink />
    </div>
  );
}
