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
   * `read(force)`, `more()`, `reset()` and `state()`.
   *
   * `opts.params()`, when given, adds to each read's parameters (Decisions: `open`, `order: "newest"`, and `repo` for
   * a tab). `opts.page`, when given, is how many records the first read asks for, and `more()` asks for that many more,
   * up to the method's most: a page that shows 24 at a time reads 24 at a time, and a read again of the arc reads what
   * it shows, from the start, so rows stay in place and a record filed meanwhile comes in at the top (A-1126-12).
   */
  function reader(ctx, kind, isShown, onRead, opts) {
    var page = (opts && opts.page) || 0;
    var extra = (opts && opts.params) || null;
    var root = null;
    var state = { phase: "none" };
    var busy = false;
    var again = false;
    var at = 0;
    var limit = page || LIMIT;

    /** The arc on screen: another arc's records are not this one's, so they go. */
    function forArc(rootKey) {
      if (rootKey === root) return;
      root = rootKey;
      state = { phase: "none" };
      at = 0;
      limit = page || LIMIT;
    }

    function ask(gw, chat) {
      try {
        var params = Object.assign({ sessionKey: chat, kind: kind, limit: limit }, extra ? extra() : {});
        return Promise.resolve(gw.request("arc.records.list", params));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    /** Reads unless a read is in flight; without `force`, only once a minute has passed since the last. */
    function read(force) {
      var gw = ctx.gw();
      var chat = ctx.chat();
      if (!gw || !chat || !root) return;
      // A forced read asked for while one is in flight (another tab, the next 24) follows it, so it is not lost.
      if (busy) {
        if (force) again = true;
        return;
      }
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
          // A newer read was asked for meanwhile: this answer is for what was asked before it.
          if (again) {
            again = false;
            read(true);
            return;
          }
          state = next;
          onRead();
        });
    }

    /** The next `page` records: the same read with a higher limit. False when there is no more to ask for. */
    function more() {
      if (!page || limit >= LIMIT) return false;
      limit = Math.min(LIMIT, limit + page);
      read(true);
      return true;
    }

    /** Back to the first `page` (another tab, or "Show fewer"); the caller reads. */
    function reset() {
      limit = page || LIMIT;
    }

    return {
      forArc: forArc,
      read: read,
      more: more,
      reset: reset,
      state: function () {
        return state;
      },
    };
  }

  /** How far back Decisions reads the journal for the decisions it records, until the records feed is live. */
  var JOURNAL_DAYS = 7;
  var JOURNAL_PAGE = 100;
  var JOURNAL_PAGES = 10;

  /**
   * The arc's journal of the last `JOURNAL_DAYS` days, newest first, for the decisions it records: read in pages when
   * Decisions is shown, and again at most once a minute, stopping at the first entry older than that or after
   * `JOURNAL_PAGES` pages. `state()` is { phase: "none" | "reading" | "ok" | "unavailable", entries }.
   */
  function journalReader(ctx, isShown, onRead) {
    var root = null;
    var state = { phase: "none", entries: [] };
    var busy = false;
    var at = 0;

    function forArc(rootKey) {
      if (rootKey === root) return;
      root = rootKey;
      state = { phase: "none", entries: [] };
      at = 0;
    }

    function read(force) {
      var gw = ctx.gw();
      var chat = ctx.chat();
      if (!gw || !chat || !root || busy) return;
      if (!force && state.phase !== "none" && Date.now() - at < REREAD_MS) return;
      busy = true;
      at = Date.now();
      var mine = root;
      var from = Date.now() - JOURNAL_DAYS * 86400000;
      var got = [];
      function page(cursor, left) {
        var params = { sessionKey: chat, scope: "tree", history: true, limit: JOURNAL_PAGE };
        if (cursor) params.cursor = cursor;
        return Promise.resolve(gw.request("journal.query", params)).then(function (res) {
          var answer = window.ArcLiveReads.answer(res);
          if (!answer.ok) return got.length ? got : null;
          got = got.concat(answer.payload.entries || []);
          var oldest = got.length ? got[got.length - 1].at : Date.now();
          if (answer.payload.nextCursor && left > 1 && oldest > from) return page(answer.payload.nextCursor, left - 1);
          return got;
        });
      }
      page(null, JOURNAL_PAGES)
        .then(null, function () {
          return null;
        })
        .then(function (entries) {
          busy = false;
          if (mine !== root) {
            if (isShown()) read(true);
            return;
          }
          state = entries
            ? {
                phase: "ok",
                entries: entries.filter(function (e) {
                  return e && e.at >= from;
                }),
              }
            : { phase: "unavailable", entries: [] };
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

  window.ArcLiveRecordsRead = Object.freeze({ reader: reader, journalReader: journalReader, LIMIT: LIMIT, REREAD_MS: REREAD_MS, JOURNAL_DAYS: JOURNAL_DAYS });
})();
