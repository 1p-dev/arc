/**
 * Every state of a chat's two-line row, close up: the real `ChatRowBody` in the row's own classes, with invented chats.
 * Served by vite from `ui/` at `/dev-cards/gallery-chat-rows.html`; `gallery-chat-rows.shoot.mjs` shoots it. Nothing here
 * ships. Query: `theme=dark`, and `width=<px>` for the list's width (320, the list's default).
 */
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { chatRowButtonClassName, chatRowClassName } from "../src/components/sidebar/recent-chats/ChatRow";
import { ChatRowBody, type ChatRowBodyProps } from "../src/components/sidebar/recent-chats/ChatRowBody";
import { HarnessBadge, HiddenHelpersBadge } from "../src/components/sidebar/recent-chats/row-parts";
import { LiveCallBadge } from "../src/components/chat/LiveCallBadge";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const width = Number(params.get("width")) || 320;

const HOUR = 3_600_000;
const ago = (hours: number) => Date.now() - hours * HOUR;
type Row = Omit<ChatRowBodyProps, "sessionKey"> & { active?: boolean };

const BOAT = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#9cc4d6"/><path d="M8 25h24l-4 7H12z" fill="#7a4a2b"/><path d="M20 7v16h11z" fill="#fff"/></svg>')}`;

const ROWS: Row[] = [
  { title: "Harbour festival", agentName: "Nova", lastReply: "Two stalls still need a place on the map.", at: ago(1), pinned: true, needsYou: true, unreadCount: 3 },
  { title: "Tide tables", agentName: "Wren", lastReply: "High water on Saturday is at nine.", at: ago(2), unreadCount: 6 },
  { title: "Community garden rota", agentName: "Nova", lastReply: "Done. The rota is in the shared folder.", at: ago(26), active: true },
  { title: "Planning the winter lantern walk with the school", agentName: "Marlow - Events and bookings", lastReply: "The route is settled.", at: ago(50) },
  { title: "A chat with no reply yet", agentName: "Wren", lastReply: null, at: ago(74) },
  { title: "A chat whose agent is gone", lastReply: "The last figures are in the sheet.", at: ago(98) },
  { title: "New Chat", agentName: "Marlow", at: ago(122) },
  { title: "\u{1F680}", agentName: "Nova", lastReply: "A title with no letters has the chat icon.", at: ago(146) },
  { title: "Port the parser", agentName: "Codex", lastReply: "All green.", at: ago(400), marks: <HarnessBadge name="Codex" /> },
  { title: "River boat trip", agentName: "Wren", lastReply: "The boat has room for eight.", at: ago(430), picture: { kind: "image", src: BOAT } },
  { title: "Check the kiln", agentName: "Nova", lastReply: "It holds its heat.", at: ago(436), picture: { kind: "icon-ref", value: "lucide:brain" } },
  { title: "An image that is gone", agentName: "Nova", lastReply: "The letters stand in.", at: ago(442), picture: { kind: "image", src: "data:image/webp;base64,AAAA" } },
  { title: "Spring fair", agentName: "Marlow", lastReply: "Three of us are on it: stalls, music and food.", at: ago(448), agentCount: 3 },
  { title: "Spring fair, waiting", agentName: "Marlow", lastReply: "Which day suits you?", at: ago(454), agentCount: 3, needsYou: true },
  { title: "Spring fair, unread", agentName: "Marlow", lastReply: "The stalls are booked.", at: ago(460), agentCount: 3, unreadCount: 2 },
  { title: "Clinic call", agentName: "Nova", lastReply: "I'm on the line now.", at: ago(424), marks: <><LiveCallBadge /><HiddenHelpersBadge count={4} /></> },
];

createRoot(document.getElementById("root")!).render(
  <div data-chat-rows className="bg-sidebar text-sidebar-foreground" style={{ width, padding: 8 }}>
    {ROWS.map(({ active = false, ...row }, index) => (
      <div
        key={row.title}
        data-sidebar-navigation-row
        className={chatRowClassName({ selectionMode: false, selectionDisabled: false, isSelected: false, isActive: active, isParent: false, isDragged: false })}
      >
        <button type="button" title={row.title} className={chatRowButtonClassName({ selectionMode: false, selectionDisabled: false, isActive: active, isUnread: Boolean(row.unreadCount) })}>
          <ChatRowBody sessionKey={`agent:nova:aa:row-${index}`} {...row} />
        </button>
      </div>
    ))}
  </div>,
);
