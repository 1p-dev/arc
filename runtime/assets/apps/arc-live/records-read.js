/*
 * The arc's filed records, one kind at a time, read through the SDK (`arc.records.list`) for the arc on screen. A page
 * reads its kind when its tab is shown, and again on a read of the arc while it is shown, at most once a minute. The
 * answer is unwrapped once (`ArcLiveRecordsModel.answerOf`), so a page works on its phase: "none" (not read yet),
 * "reading", "ok", "refused" (by the method, with its code) or "unavailable" (an error answer, such as a gateway that
 * does not know the method yet).
 */
(function () {
  "use strict";

  var records = window.ArcLiveRecordsModel;

  /** The most records one read asks for: the method's own most. It has no cursor. */
  var LIMIT = 1000;
  /** While a page is shown, a read of the arc reads its records again at most this often. */
  var REREAD_MS = 60000;

  /**
   * `ctx` is the page's context (`gw()`, `chat()`), `kind` "task" or "decision". `isShown()` says whether a read for
   * the arc that took another's place should follow; `onRead()` hears each change of state. Returns `forArc(rootKey)`,
   * `read(force)` and `state()`.
   */
  function reader(ctx, kind, isShown, onRead) {
    var root = null;
    var state = { phase: "none" };
    var busy = false;
    var at = 0;

    /** The arc on screen: another arc's records are not this one's, so they go. */
    function forArc(rootKey) {
      if (rootKey === root) return;
      root = rootKey;
      state = { phase: "none" };
      at = 0;
    }

    function ask(gw, chat) {
      try {
        return Promise.resolve(gw.request("arc.records.list", { sessionKey: chat, kind: kind, limit: LIMIT }));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    /** Reads unless a read is in flight; without `force`, only once a minute has passed since the last. */
    function read(force) {
      var gw = ctx.gw();
      var chat = ctx.chat();
      if (!gw || !chat || !root || busy) return;
      if (!force && state.phase !== "none" && Date.now() - at < REREAD_MS) return;
      busy = true;
      at = Date.now();
      var mine = root;
      if (state.phase === "none") {
        state = { phase: "reading" };
        onRead();
      }
      ask(gw, chat)
        .then(
          function (res) {
            return records.answerOf(res, kind);
          },
          function () {
            return { phase: "unavailable", code: "" };
          },
        )
        .then(function (next) {
          busy = false;
          // Begun for an arc that another took the place of: not this arc's records.
          if (mine !== root) {
            if (isShown()) read(true);
            return;
          }
          state = next;
          onRead();
        });
    }

    return {
      forArc: forArc,
      read: read,
      state: function () {
        return state;
      },
    };
  }

  window.ArcLiveRecordsRead = Object.freeze({ reader: reader, LIMIT: LIMIT, REREAD_MS: REREAD_MS });
})();
