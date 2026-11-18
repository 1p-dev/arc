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
import { memo, useMemo, useRef, type ComponentType, type MutableRefObject } from "react";
import { AuiProvider, Derived, useAui, useAuiState, type AssistantClient } from "@assistant-ui/store";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Notice, NoticeText } from "@/components/ui/notice";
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

type RowMessageClient = ReturnType<ReturnType<AssistantClient["thread"]>["message"]>;

/**
 * The row's message client for `id`; once the thread has dropped `id`, the last client this row found.
 *
 * The thread's store moves first and React follows: for a moment the thread no longer holds an id the row was
 * rendered with, and anything that reads through the row in that moment (a descendant drawing for its own reason,
 * a subscriber of the store) used to hit assistant-ui's `tapClientLookup: Key "..." not found`. The running
 * reply is the usual case: its "Thinking" placeholder takes a fresh `__optimistic__<random>` id on every store
 * update, so a reconnect that reloads history while a reply is pending swaps it under the row. A dropped
 * message's client still answers with the state it last had, so the row keeps drawing that until the list
 * hands it the new id (or unmounts it); the first lookup of a row has nothing to fall back on and throws.
 */
function rowMessageClient(
  client: AssistantClient,
  id: string,
  last: MutableRefObject<RowMessageClient | null>,
): RowMessageClient {
  try {
    const found = client.thread().message({ id });
    last.current = found;
    return found;
  } catch (error) {
    if (last.current) return last.current;
    throw error;
  }
}

function RowCouldNotDraw() {
  return (
    <Notice role="status" thread>
      <NoticeText className="text-muted-foreground">This message could not be displayed.</NoticeText>
    </Notice>
  );
}

const MessageRow = memo(function MessageRow({ id, components }: { id: string; components: ThreadRowComponents }) {
  // A row inherits its key when the running reply's id changes in place, so
  // the id it reads can change under the same row. The engine latches a
  // derived client's props in an effect, a commit late, by which time the old
  // id is gone from the thread and the lookup would throw; reading the id
  // through a ref written during render keeps every read on the current one.
  const idRef = useRef(id);
  idRef.current = id;
  const lastClient = useRef<RowMessageClient | null>(null);
  const aui = useAui({
    message: Derived({
      source: "thread",
      query: { type: "id", id },
      get: (client) => rowMessageClient(client, idRef.current, lastClient),
    }),
    composer: Derived({
      source: "message",
      query: {},
      get: (client) => rowMessageClient(client, idRef.current, lastClient).composer(),
    }),
  });
  // A read that fell back to the dropped message's client saw no change, so
  // the row's readers have not been told to read again; React skips a memoised
  // one that is handed no new props. A new context value, made as the row is
  // handed another id, has every reader under the row read through the new id.
  const scope = useMemo(() => Object.create(aui, { rowMessageId: { value: id } }) as AssistantClient, [aui, id]);
  // One message that cannot be drawn is that message's notice, never the app's
  // crash screen; the row gets another try when the list hands it another id.
  return (
    <ErrorBoundary label="message-row" resetKey={id} fallback={<RowCouldNotDraw />}>
      <AuiProvider value={scope}>
        <RowByRole components={components} />
      </AuiProvider>
    </ErrorBoundary>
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
