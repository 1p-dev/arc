import { EasedChange } from "@/components/chat/EasedChange";
import { TodoCard } from "@/components/chat/TodoCard";
import { todoListTitle, type ChatItem } from "./chat-item";
import { useItemPlace } from "./chat-items-context";
import { ItemPlaceIcon } from "./ItemPlaceMenu";
import { MovedItemLine } from "./MovedItemLine";

/** A to-do list in a reply: the list with its icon, or its line while it is shown somewhere else. */
export function TodoInChat({
  list,
  callId,
  result,
  isRunning,
  live,
  onConfirmedEmpty,
}: {
  list?: string;
  /** The call it is drawn at: its line stays here when it is moved. */
  callId?: string;
  result: unknown;
  isRunning: boolean;
  live: boolean;
  onConfirmedEmpty: () => void;
}) {
  const item: ChatItem = list === undefined ? { kind: "todo" } : { kind: "todo", list };
  const place = useItemPlace(item);
  const title = todoListTitle(list);
  return (
    // Of each list only the newest call draws, so this one leaves when its own list's next call comes.
    <EasedChange on={place === "chat" ? "todo" : "line"} className="todo-place">
      {place === "chat" ? (
        <TodoCard
          result={result}
          isRunning={isRunning}
          live={live}
          list={list}
          onConfirmedEmpty={onConfirmedEmpty}
          action={<ItemPlaceIcon movable={{ item, title, from: callId }} />}
        />
      ) : (
        <MovedItemLine item={item} title={title} />
      )}
    </EasedChange>
  );
}
