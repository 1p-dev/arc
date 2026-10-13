/**
 * The thread's rows, keyed by message identity (see `row-keys.ts`), in place
 * of assistant-ui's position-keyed `ThreadPrimitive.Messages`.
 *
 * Each row scopes the message client by id rather than by index, the way
 * `MessageByIndexProvider` scopes it by index: a row that moves when the
 * window slides or older history is prepended keeps its component, its DOM
 * and the state of every card, form and tool view inside it. The list itself
 * re-renders only when the ids, roles or newest transcript entries change,
 * never on a streamed chunk.
 */
import { memo, useMemo, useRef, type ComponentType } from "react";
import { AuiProvider, Derived, useAui, useAuiState } from "@assistant-ui/store";
import { newestSeqOf } from "./prepend-anchor";
import { assignRowKeys, EMPTY_ROW_KEYS, type RowIdentity, type RowKeyState } from "./row-keys";

export type ThreadRowComponents = {
  readonly UserMessage: ComponentType;
  readonly AssistantMessage: ComponentType;
  readonly SystemMessage: ComponentType;
};

// Role, newest transcript seq and id per row, rows apart; a role and a seq
// never hold a colon or the separator, and the id is everything after the
// second colon. The seq lets a reply that comes back under an older id, having
// taken in its own earlier entries, keep its row (row-keys.ts).
const ROW_SEPARATOR = "\u0000";

function parseRows(signature: string): RowIdentity[] {
  if (signature === "") return [];
  return signature.split(ROW_SEPARATOR).map((part) => {
    const at = part.indexOf(":");
    const seqEnd = part.indexOf(":", at + 1);
    const seq = part.slice(at + 1, seqEnd);
    return { role: part.slice(0, at), newestSeq: seq === "" ? null : Number(seq), id: part.slice(seqEnd + 1) };
  });
}

const RowByRole = ({ components }: { components: ThreadRowComponents }) => {
  const role = useAuiState((s) => s.message.role);
  const Component =
    role === "user" ? components.UserMessage : role === "assistant" ? components.AssistantMessage : components.SystemMessage;
  return <Component />;
};

const MessageRow = memo(function MessageRow({ id, components }: { id: string; components: ThreadRowComponents }) {
  // A row inherits its key when the running reply's id changes in place, so
  // the id it reads can change under the same row. The engine latches a
  // derived client's props in an effect, a commit late, by which time the old
  // id is gone from the thread and the lookup would throw; reading the id
  // through a ref written during render keeps every read on the current one.
  const idRef = useRef(id);
  idRef.current = id;
  const aui = useAui({
    message: Derived({
      source: "thread",
      query: { type: "id", id },
      get: (client) => client.thread().message({ id: idRef.current }),
    }),
    composer: Derived({
      source: "message",
      query: {},
      get: (client) => client.thread().message({ id: idRef.current }).composer(),
    }),
  });
  return (
    <AuiProvider value={aui}>
      <RowByRole components={components} />
    </AuiProvider>
  );
});

/** Pass a module-level `components` object: a fresh one each render re-renders every row. */
export const ThreadMessageList = memo(function ThreadMessageList({ components }: { components: ThreadRowComponents }) {
  const signature = useAuiState((s) =>
    s.thread.messages
      .map((message) => `${message.role}:${newestSeqOf(message) ?? ""}:${message.id}`)
      .join(ROW_SEPARATOR),
  );
  const keys = useRef<RowKeyState>(EMPTY_ROW_KEYS);
  const rows = useMemo(() => {
    keys.current = assignRowKeys(keys.current, parseRows(signature));
    return keys.current.rows;
  }, [signature]);
  return (
    <>
      {rows.map((row) => (
        <MessageRow key={row.key} id={row.id} components={components} />
      ))}
    </>
  );
});
