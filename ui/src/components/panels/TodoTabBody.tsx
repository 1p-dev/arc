import { useAuiState } from "@assistant-ui/store";
import { todoListTitle, type ChatItem } from "@/components/chat-items/chat-item";
import { ItemTabMenu } from "@/components/chat-items/ItemPlaceMenu";
import { TodoCard, type TodoListRead } from "@/components/chat/TodoCard";
import { findLatestTodoCall } from "@/components/chat/todo-visibility";
import { TabColumn } from "./TabColumn";

/**
 * A to-do list's tab: the chat's own list in a column of the tab's width. It is given the newest result of that list
 * from the chat's messages, so it moves with each of the agent's changes as the list in a reply does. The list's own
 * window draws it with this same body.
 */
export function TodoTabBody({ list, onRead }: { list?: string; onRead?: (read: TodoListRead) => void }) {
  const call = useAuiState((s) => findLatestTodoCall(s.thread.messages, list ?? ""));
  const working = useAuiState((s) => s.thread.isRunning) === true;
  const item: ChatItem = list === undefined ? { kind: "todo" } : { kind: "todo", list };
  return (
    <>
      <ItemTabMenu movable={{ item, title: todoListTitle(list) }} />
      <TabColumn data-todo-tab={list ?? ""}>
        <TodoCard
          // Another list in the tab is another list, never the old one's rows under a new title.
          key={list ?? ""}
          list={list}
          result={call?.result}
          isRunning={working && call !== null && call.result === undefined && !call.isError}
          live={working}
          standalone
          onRead={onRead}
        />
      </TabColumn>
    </>
  );
}
