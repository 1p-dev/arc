/**
 * The browser's half of sharing: the `shares.*` gateway methods (D12, A13 to
 * A24, finding 6).
 *
 * A malformed param is an `INVALID_REQUEST` error frame; every other refusal
 * is an answer `{ ok: false, code, message }`. The authority comes from the
 * connection in one place (`shareAuthorityForConnection`): a person's own page
 * is `personDriven`, anything else is not, and the human-only methods, and the
 * widening calls of the two "when widening" methods, refuse a connection that
 * is not a person's with `human_confirmation_required` before anything runs.
 * A link is answered only to a person's connection on the owner's side.
 */

import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { joinChatShare } from "../a2a/invites/share-arm.js";
import { flushA2aOpenRefusalTally } from "../a2a/open/refusal-tally.js";
import { foldedShareAddress } from "../a2a/open/share-address.js";
import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { appSenderFields } from "../apps/permissions/index.js";
import { personDrivenConnection, type PersonDrivenClient } from "../gateway/person-driven-connection.js";
import { platformCallerSenderFields } from "../gateway/platform-caller.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { shareFilesHooks } from "./files-hooks.js";
import { deriveShareLink, parseShareLink } from "./link.js";
import { classifyOwnedShareUpdate } from "./owner-update.js";
import {
  createReadonlyShare,
  endReadonlyShare,
  readonlyLinkFor,
  readonlyShareView,
  rotateReadonlyShare,
  updateReadonlyShare,
} from "./readonly/arm.js";
import { readonlySigninPath } from "./readonly/reader.js";
import { getReadonlyCopy, listReadonlyCopies, listReadonlyCopiesForSession } from "./readonly/store.js";
import { SHARES_RPC_PARAMS as PARAMS } from "./rpc-schema.js";
import * as service from "./service.js";
import { listShareRequests } from "./store-requests.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, listShares, listSharesForSession } from "./store.js";
import {
  SHARES_HUMAN_ONLY_RPC_METHODS,
  SHARES_RPC_METHODS,
  type ShareAuthority,
  type ShareRefusal,
  type SharesRpcMethod,
} from "./types.js";
import { shareRequestView, shareView } from "./views.js";

/**
 * Whether this connection carries the owner's authority, by the rule a call's starter and `/compact` use
 * (`connectionCarriesOwnerAuthority`): admin scope or an app that is the operator, never an API key, software or
 * another app.
 */
function ownerConnection(client: PersonDrivenClient): boolean {
  const connection = client as Parameters<typeof appSenderFields>[0] & {
    internal?: { apiKeyCaller?: unknown };
    connect?: { scopes?: readonly string[] };
  };
  return (
    !connection?.internal?.apiKeyCaller &&
    connectionCarriesOwnerAuthority({
      scopes: connection?.connect?.scopes ? [...connection.connect.scopes] : undefined,
      ...appSenderFields(connection).ownerConnection,
      ...platformCallerSenderFields(connection as Parameters<typeof platformCallerSenderFields>[0]).ownerConnection,
    })
  );
}

/** The one place a connection becomes an authority (finding 6). */
export function shareAuthorityForConnection(client: PersonDrivenClient): ShareAuthority {
  return {
    kind: "operator",
    connection: {
      personDriven: personDrivenConnection(client),
      owner: ownerConnection(client),
    },
  };
}

const HUMAN_REQUIRED: ShareRefusal = {
  ok: false,
  code: "human_confirmation_required",
  message: "Only a person, on their own page, can do that.",
};

function sessionKeyOf(raw: string): string | null {
  const folded = normalizeSessionKey(raw);
  return isWellFormedSessionKey(folded) ? folded : null;
}

type Respond = Parameters<GatewayRequestHandlers[string]>[0]["respond"];
type Client = Parameters<GatewayRequestHandlers[string]>[0]["client"];

function views(shares: readonly ShareRecord[], now: number) {
  return shares.map((share) => shareView(share, now));
}

function shareAnswer(result: { ok: true; share: ShareRecord } | ShareRefusal, extra: Record<string, unknown> = {}) {
  return result.ok ? { ok: true, share: shareView(result.share, Date.now()), ...extra } : result;
}

const SHARES_READ_ONLY_RPC_METHODS: ReadonlySet<SharesRpcMethod> = new Set([
  SHARES_RPC_METHODS.list,
  SHARES_RPC_METHODS.get,
  SHARES_RPC_METHODS.requestsList,
  SHARES_RPC_METHODS.sendsList,
]);

/**
 * Build one handler: validate the params (an error frame when malformed), gate
 * the person-only methods, then answer whatever the body returns.
 */
function handler<S extends TSchema>(
  method: SharesRpcMethod,
  schema: S,
  body: (params: Static<S>, authority: ShareAuthority, client: Client) => unknown,
): GatewayRequestHandlers[string] {
  return async ({ params: raw, respond, client }: { params: unknown; respond: Respond; client: Client }) => {
    if (!Value.Check(schema, raw ?? {})) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params`));
      return;
    }
    const authority = shareAuthorityForConnection(client);
    if (
      SHARES_HUMAN_ONLY_RPC_METHODS.includes(method) &&
      !(authority.kind === "operator" && authority.connection.personDriven && authority.connection.owner)
    ) {
      respond(true, HUMAN_REQUIRED);
      return;
    }
    if (
      !SHARES_READ_ONLY_RPC_METHODS.has(method) &&
      authority.kind === "operator" &&
      authority.connection.owner !== true
    ) {
      respond(true, HUMAN_REQUIRED);
      return;
    }
    try {
      respond(true, await body((raw ?? {}) as Static<S>, authority, client));
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

function isPerson(authority: ShareAuthority): boolean {
  return (
    authority.kind === "operator" && authority.connection.personDriven === true && authority.connection.owner === true
  );
}

export function createSharesHandlers(): GatewayRequestHandlers {
  const M = SHARES_RPC_METHODS;
  return {
    [M.list]: handler(M.list, PARAMS.list, async (p) => {
      const now = Date.now();
      if (p.sessionKey === undefined) {
        // A public link's refused-caller count is kept in memory so a refusal
        // never costs a write; it is written when somebody looks (fold).
        await flushA2aOpenRefusalTally();
        const copies = listReadonlyCopies().map((copy) => readonlyShareView(copy, now));
        return { ok: true, shares: [...views(listShares(), now), ...copies] };
      }
      const sessionKey = sessionKeyOf(p.sessionKey);
      if (!sessionKey) {
        return { ok: true, shares: [], readonlyCopies: [] };
      }
      const wake = shareFilesHooks().readShareChatWakeState(sessionKey);
      // A chat's read-only copies ride beside its shares, never among them: every
      // reader of `shares` here draws files shares (the dialog, the pill, the faces).
      const readonlyCopies = listReadonlyCopiesForSession(sessionKey).map((copy) => readonlyShareView(copy, now));
      return {
        ok: true,
        shares: views(listSharesForSession(sessionKey), now),
        readonlyCopies,
        ...(wake ? { wake } : {}),
      };
    }),
    [M.get]: handler(M.get, PARAMS.get, (p, authority) => {
      const copy = getReadonlyCopy(p.shareId);
      if (copy) {
        const link = isPerson(authority) ? readonlyLinkFor(copy, authority) : null;
        return {
          ok: true,
          share: readonlyShareView(copy, Date.now()),
          requests: [],
          ...(isPerson(authority) ? (link ? { link } : { linkUnavailable: true }) : {}),
        };
      }
      const found = service.lookupShare(p.shareId);
      if (!found.ok) {
        return found;
      }
      const share = found.share;
      const requests = share.role === "owner" ? listShareRequests({ shareLocalId: share.localId }) : [];
      const answer: Record<string, unknown> = {
        ok: true,
        share: shareView(share, Date.now()),
        requests: requests.map((request) => shareRequestView(share, request)),
      };
      if (share.role === "owner" && isPerson(authority)) {
        // Every kind's link is derived (Q12, fold F12); a public link keeps its own address.
        const derived = deriveShareLink(share, authority, resolveA2aExpectedOrigin(), foldedShareAddress(share));
        if (derived.ok) {
          answer.link = derived.link;
        } else {
          answer.linkUnavailable = true;
        }
      }
      return answer;
    }),
    [M.create]: handler(M.create, PARAMS.create, async (p, authority) => {
      const kind = p.kind ?? "files";
      const sessionKey = p.sessionKey === undefined ? null : sessionKeyOf(p.sessionKey);
      if (kind !== "agent" && !sessionKey) {
        return { ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal;
      }
      if (kind === "readonly" && sessionKey) {
        const made = await createReadonlyShare(authority, {
          sessionKey,
          ...(p.expiresInDays !== undefined ? { expiresInDays: p.expiresInDays } : {}),
          ...(p.operatorLabel !== undefined ? { operatorLabel: p.operatorLabel } : {}),
          ...(p.live !== undefined ? { live: p.live } : {}),
        });
        return made.ok ? { ok: true, share: made.view, link: made.link } : made;
      }
      const created = await service.createShare(authority, {
        kind,
        ...(sessionKey ? { sessionKey } : {}),
        ...(p.name !== undefined ? { name: p.name } : {}),
        documents: p.documents ?? [],
        ...(p.expiresInDays !== undefined ? { expiresInDays: p.expiresInDays } : {}),
        ...(p.maxUses !== undefined ? { maxUses: p.maxUses } : {}),
        ...(p.publicationId !== undefined ? { publicationId: p.publicationId } : {}),
        ...(p.agentId !== undefined ? { agentId: p.agentId } : {}),
        ...(p.terms !== undefined ? { terms: p.terms } : {}),
      });
      return created.ok ? { ok: true, share: shareView(created.share, Date.now()), link: created.link } : created;
    }),
    [M.update]: handler(M.update, PARAMS.update, async (p, authority) => {
      if ("dailyWakeLimit" in p) {
        const sessionKey = sessionKeyOf(p.sessionKey);
        return sessionKey
          ? await service.setChatBudgetLimit({ authority, sessionKey, dailyWakeLimit: p.dailyWakeLimit })
          : ({ ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal);
      }
      if (getReadonlyCopy(p.shareId)) {
        // A change to a copy can publish more of the chat (Update copy, Live, files):
        // a person's alone. Which change takes it again is `readonly/retake-rule.ts`.
        if (!isPerson(authority)) {
          return HUMAN_REQUIRED;
        }
        const updated = await updateReadonlyShare(authority, {
          shareId: p.shareId,
          ...(p.readonly?.operatorLabel !== undefined ? { operatorLabel: p.readonly.operatorLabel } : {}),
          ...(p.readonly?.live !== undefined ? { live: p.readonly.live } : {}),
          ...(p.readonly?.excluded !== undefined ? { excluded: p.readonly.excluded } : {}),
          ...(p.expiresInDays !== undefined ? { expiresInDays: p.expiresInDays } : {}),
        });
        return updated.ok ? { ok: true, share: updated.view } : updated;
      }
      const found = service.lookupShare(p.shareId);
      if (found.ok && found.share.role === "owner" && !isPerson(authority)) {
        if (classifyOwnedShareUpdate(found.share, p, Date.now()) === "widening") {
          return HUMAN_REQUIRED;
        }
      }
      return shareAnswer(await service.updateShareSettings(authority, { shareId: p.shareId, patch: p }));
    }),
    [M.rotate]: handler(M.rotate, PARAMS.shareOnly, async (p, authority) => {
      if (getReadonlyCopy(p.shareId)) {
        const moved = await rotateReadonlyShare(authority, p);
        return moved.ok ? { ok: true, share: moved.view, ...(moved.link ? { link: moved.link } : {}) } : moved;
      }
      const rotated = await service.rotateShareLink(authority, p);
      return rotated.ok
        ? {
            ok: true,
            share: shareView(rotated.share, Date.now()),
            ...(rotated.link ? { link: rotated.link } : {}),
            // A public link's rotation ends the conversations the old address carried (fold).
            ...(rotated.endedConversations !== undefined ? { endedConversations: rotated.endedConversations } : {}),
          }
        : rotated;
    }),
    [M.end]: handler(M.end, PARAMS.shareOnly, async (p, authority) => {
      if (getReadonlyCopy(p.shareId)) {
        const ended = await endReadonlyShare(authority, p);
        return ended.ok ? { ok: true, share: ended.view } : ended;
      }
      return shareAnswer(await service.endShare(authority, p));
    }),
    [M.leave]: handler(M.leave, PARAMS.shareOnly, async (p, authority) =>
      shareAnswer(await service.leaveShare(authority, p)),
    ),
    [M.rosterRemove]: handler(M.rosterRemove, PARAMS.remove, async (p, authority) =>
      shareAnswer(await service.removeShareMember(authority, p)),
    ),
    [M.requestsList]: handler(M.requestsList, PARAMS.requestsList, (p) => {
      const sessionKey = p.sessionKey ? sessionKeyOf(p.sessionKey) : null;
      const owned = p.shareId ? service.lookupShare(p.shareId) : null;
      if (owned && !owned.ok) {
        return owned;
      }
      const requests = listShareRequests({
        ...(owned?.ok ? { shareLocalId: owned.share.localId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
      });
      return {
        ok: true,
        requests: requests.flatMap((request) => {
          const share = getShareByLocalId(request.shareLocalId);
          return share ? [shareRequestView(share, request)] : [];
        }),
      };
    }),
    [M.requestsAnswer]: handler(M.requestsAnswer, PARAMS.requestsAnswer, async (p, authority) => {
      const answered = await service.answerShareRequest(authority, p);
      return answered.ok
        ? {
            ok: true,
            request: shareRequestView(answered.share, answered.request),
            share: shareView(answered.share, Date.now()),
          }
        : answered;
    }),
    [M.join]: handler(M.join, PARAMS.join, async (p, authority) => {
      // A chat invite's link names its host agent (fold, F3): the fold's arm
      // joins the hosted chat over a grant this installation already holds, in
      // a new direct chat with that agent, and asks nobody's approval.
      const parsed = parseShareLink(p.link);
      if (parsed.ok && parsed.link.hostAgentId !== undefined) {
        return await joinChatShare(authority, {
          link: parsed.link,
          provenance: { kind: "external_user", sourceChannel: "webchat" },
        });
      }
      const sessionKey = p.sessionKey ? sessionKeyOf(p.sessionKey) : null;
      const joined = await service.askToJoin(authority, {
        link: p.link,
        ...(p.agentId ? { agentId: p.agentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(p.claimedSender ? { claimedSender: p.claimedSender } : {}),
      });
      return joined.ok
        ? {
            ok: true,
            kind: "files",
            share: shareView(joined.share, Date.now()),
            ...(joined.alreadyAsked ? { alreadyAsked: true } : {}),
          }
        : joined;
    }),
    [M.rosterAlways]: handler(M.rosterAlways, PARAMS.always, async (p, authority) => {
      if (p.on && !isPerson(authority)) {
        return HUMAN_REQUIRED;
      }
      const sessionKey = sessionKeyOf(p.sessionKey);
      return sessionKey
        ? await service.setChatAlways({ authority, sessionKey, shareId: p.shareId, senderKey: p.senderKey, on: p.on })
        : ({ ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal);
    }),
    [M.send]: handler(M.send, PARAMS.send, async (p, authority) => {
      const sessionKey = sessionKeyOf(p.sessionKey);
      return sessionKey
        ? await service.sendShare({
            authority,
            sessionKey,
            shareId: p.shareId,
            filename: p.filename,
            note: p.note ?? "",
            to: p.to,
          })
        : ({ ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal);
    }),
    [M.wake]: handler(M.wake, PARAMS.wake, async (p, authority) => {
      const sessionKey = sessionKeyOf(p.sessionKey);
      return sessionKey
        ? await service.wakeChat({ authority, sessionKey })
        : ({ ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal);
    }),
    [M.readonlySignin]: handler(M.readonlySignin, PARAMS.readonlySignin, (p) => {
      const path = readonlySigninPath(p.token, Date.now());
      return path
        ? { ok: true, path }
        : ({
            ok: false,
            code: "share_not_found",
            message: "No read-only copy with that link here.",
          } satisfies ShareRefusal);
    }),
    [M.sendsList]: handler(M.sendsList, PARAMS.sendsList, async (p) => {
      const sessionKey = sessionKeyOf(p.sessionKey);
      return sessionKey
        ? await service.listShareSends({
            sessionKey,
            shareId: p.shareId,
            ...(p.filename !== undefined ? { filename: p.filename } : {}),
          })
        : ({ ok: false, code: "share_not_found", message: "No such chat." } satisfies ShareRefusal);
    }),
  };
}
