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
   *
   * `page`, when given, is how many records the first read asks for, and `more()` asks for that many more: the
   * method answers the newest first and has no cursor, so a longer list is a read with a higher limit (Decisions: the
   * arc-arc repo files thousands of decisions, and reading and drawing 1000 at once hung the page, 25 Nov 2026).
   *
   * `eachRepo`, when true, reads again alone (`repo`) each record repo the first read cut short, so that one repo's
   * newer records never crowd out another's (Decisions' tabs, one per repo: Frank and the Arc lead, 26 Nov 2026).
   */
  function reader(ctx, kind, isShown, onRead, page, eachRepo) {
    var root = null;
    var state = { phase: "none" };
    var busy = false;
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

    function ask(gw, chat, repo) {
      try {
        var params = { sessionKey: chat, kind: kind, limit: repo ? LIMIT : limit };
        if (repo) params.repo = repo;
        return Promise.resolve(gw.request("arc.records.list", params));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    /**
     * The first read's answer with each record repo it cut short (fewer than its `totals` count, up to the most a read
     * gives) read again alone, its records in place of the first read's. A repo whose read fails keeps what the first
     * gave. With no `totals` (one repo, or a gateway before #370) there is nothing to read again.
     */
    function withEachRepo(gw, chat, first) {
      if (!eachRepo || first.phase !== "ok") return first;
      var got = {};
      var sources = {};
      first.items.forEach(function (r) {
        if (!r.source) return;
        got[r.source.repo] = (got[r.source.repo] || 0) + 1;
        sources[r.source.repo] = r.source;
      });
      var short = Object.keys(first.totals || {}).filter(function (repo) {
        return (got[repo] || 0) < Math.min(first.totals[repo], LIMIT);
      });
      if (!short.length) return first;
      return Promise.all(
        short.map(function (repo) {
          return ask(gw, chat, repo).then(
            function (res) {
              return records.answerOf(res, kind);
            },
            function () {
              return null;
            },
          );
        }),
      ).then(function (answers) {
        var items = first.items;
        answers.forEach(function (answer, i) {
          var repo = short[i];
          if (!answer || answer.phase !== "ok") return;
          var source = sources[repo] || { repo: repo, name: repo.split("/").pop() };
          items = items
            .filter(function (r) {
              return !r.source || r.source.repo !== repo;
            })
            .concat(
              answer.items
                .map(function (r) {
                  return r.source ? r : Object.assign({}, r, { source: source });
                })
                .filter(function (r) {
                  return r.source.repo === repo;
                }),
            );
        });
        // More is filed than was read while any repo holds more than the page now has of it.
        var have = {};
        items.forEach(function (r) {
          if (r.source) have[r.source.repo] = (have[r.source.repo] || 0) + 1;
        });
        var truncated = Object.keys(first.totals).some(function (repo) {
          return (have[repo] || 0) < first.totals[repo];
        });
        return Object.assign({}, first, { items: items, truncated: truncated });
      });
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
        .then(function (first) {
          return Promise.resolve()
            .then(function () {
              return withEachRepo(gw, chat, first);
            })
            .then(null, function () {
              return first;
            });
        })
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

    /** The next `page` records: the same read with a higher limit. False when there is no more to ask for. */
    function more() {
      if (!page || limit >= LIMIT) return false;
      limit = Math.min(LIMIT, limit + page);
      read(true);
      return true;
    }

    return {
      forArc: forArc,
      read: read,
      more: more,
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
