/**
 * What an app's request names, read from its values and not from the names they travel under. The method registry
 * decides what a call may do (`gateway/method-project-scope.ts`); this only refuses, and never lets a call through:
 * a call whose request names, anywhere and under any name, another project's chat, project or entity is refused. The
 * project fence (`project-fence.ts`) walks every value of the request, at any depth:
 *
 * - a string shaped like a session key (`agent:<id>:...`) is a chat, whichever parameter carries it, and so is a
 *   field whose name is one (a map keyed by chat);
 * - an id-shaped string is looked up in the link table (`AppProjectLookup.entityProjects`), which holds jobs, flows,
 *   teams, agents and the other linked entities, in the project store (`isProject`), and as a bare alias of a chat
 *   that has a row (`filedProjectOfSession`);
 * - a flag that asks for every project (`allProjects`, `includeAllChats`) is read wherever it sits.
 *
 * Pure: the lookups are the fence's deps. A request too large to walk is refused rather than read in part.
 */

const MAX_NODES = 512;
const MAX_DEPTH = 8;
const MAX_KEYS = 256;
const MAX_IDS = 48;
const MAX_TEXT = 300;

/** A chat's session key: `agent:<agent id>:<kind...>`, trimmed, any case (the store folds it). */
const SESSION_KEY_SHAPE = /^agent:[^\s:]+:\S+$/i;
/** An id: one word of 3 to 128 letters, digits and `_ . : @ -`. Prose has spaces and is not one. */
const ENTITY_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{2,127}$/;
/** A flag that widens a read to every project, spelled as the handlers spell it. */
const WIDENING_FLAG = /^(all|includeAll)(Projects?|Chats?|Sessions?)$/i;

export type AppTouches = {
  /** Session-key-shaped strings, trimmed. */
  sessionKeys: string[];
  /** Id-shaped strings that are not session keys, once each. */
  ids: string[];
  /** A flag that asks for every project was set. */
  widened: boolean;
  /** The request is too large or too deep to read whole. */
  tooLarge: boolean;
};

const isSet = (value: unknown): boolean => value === true || value === 1 || value === "true" || value === "1";

export function readTouches(params: unknown): AppTouches {
  const keys = new Set<string>();
  const ids = new Set<string>();
  let widened = false;
  let tooLarge = false;
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: params, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      tooLarge = true;
      break;
    }
    if (typeof value === "string") {
      const text = value.trim();
      if (text.length > MAX_TEXT) {
        continue;
      }
      if (SESSION_KEY_SHAPE.test(text)) {
        keys.add(text);
      } else if (ENTITY_ID_SHAPE.test(text)) {
        ids.add(text);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        stack.push({ value: item, depth: depth + 1 });
      }
    } else if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) {
        if (WIDENING_FLAG.test(name) && isSet(item)) {
          widened = true;
        }
        // A map keyed by chat (`{ [sessionKey]: ... }`) names it in the field's name.
        const field = name.trim();
        if (field.length <= MAX_TEXT && SESSION_KEY_SHAPE.test(field)) {
          keys.add(field);
        }
        stack.push({ value: item, depth: depth + 1 });
      }
    }
  }
  return {
    sessionKeys: [...keys],
    ids: [...ids],
    widened,
    tooLarge: tooLarge || keys.size > MAX_KEYS || ids.size > MAX_IDS,
  };
}
