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
  /** After this long on a reading state, tell the person it can take a minute or two. */
  var SLOW_MS = 6000;
  /** How long a timed-out read keeps asking (joining gateway singleFlight) before giving up. */
  var WAIT_MAX_MS = 300000;
  /** Cap on consecutive timeout retries so fast synthetic timeouts can never spin. */
  var WAIT_MAX_TRIES = 10;

  /** In-flight `arc.records.list` promises keyed by gateway and canonical params so tabs share one read. */
  var inFlight = new WeakMap();

  function requestList(gw, params) {
    var byKey = inFlight.get(gw);
    if (!byKey) inFlight.set(gw, (byKey = new Map()));
    var key = Object.keys(params).sort().map(function (k) { return k + "=" + JSON.stringify(params[k]); }).join("&");
    var running = byKey.get(key);
    if (running) return running;
    var promise;
    try { promise = Promise.resolve(gw.request("arc.records.list", params)); }
    catch (error) { return Promise.reject(error); }
    var done = function () { if (byKey.get(key) === promise) byKey.delete(key); };
    promise.then(done, done);
    byKey.set(key, promise);
    return promise;
  }

  /** Scope fields that distinguish one view/tab/repo/filter from another for an answer in hand. */
  function scopeOf(params) {
    return [params.repo || "", params.division || "", params.text || "", params.open === undefined ? "" : String(params.open)].join("\u0000");
  }

  /** Shared reader loop: keeps answer in hand, shows slow line after SLOW_MS, retries timeouts up to WAIT_MAX_MS. */
  function createLoop(ctx, isShown, onRead, spec) {
    var root = null;
    var state = spec.initial();
    var held = null;
    var heldToken = null;
    var busy = false;
    var again = false;
    var at = 0;
    var waitStart = 0;
    var tries = 0;
    var slowTimer = null;
    function clearSlow() {
      if (slowTimer) window.clearTimeout(slowTimer);
      slowTimer = null;
    }
    function dropHeld() {
      held = null;
      heldToken = null;
    }
    function syncScope() {
      var chat = ctx.chat();
      if (!held || !spec.sameScope || !chat || spec.sameScope(heldToken, chat)) return false;
      dropHeld();
      return true;
    }
    function forArc(rootKey) {
      if (rootKey === root) return;
      root = rootKey;
      state = spec.initial();
      dropHeld();
      again = false;
      at = 0;
      waitStart = 0;
      tries = 0;
      if (spec.onArc) spec.onArc();
      clearSlow();
    }
    function read(force, continuing) {
      var retry = continuing === true;
      var gw = ctx.gw();
      var chat = ctx.chat();
      if (!gw || !chat || !root) return;
      if (busy) {
        if (force) again = true;
        return;
      }
      var now = Date.now();
      if (!force && state.phase !== "none" && now - at < REREAD_MS) return;
      busy = true;
      at = now;
      if (!retry) {
        waitStart = now;
        tries = 0;
      }
      tries += 1;
      var mine = root;
      var token = spec.prepare ? spec.prepare(chat) : null;
      syncScope();
      if (!retry && (state.phase === "none" || (force && state.phase !== "ok"))) {
        state = spec.reading(held, false);
        onRead();
      }
      clearSlow();
      if (state.phase === "reading" && !state.slow) {
        slowTimer = window.setTimeout(function () {
          slowTimer = null;
          if (!busy || mine !== root || state.phase !== "reading") return;
          state = spec.reading(held, true);
          onRead();
        }, Math.max(0, SLOW_MS - (Date.now() - waitStart)));
      }
      spec.run(gw, chat, token).then(function (next) {
        busy = false;
        clearSlow();
        if (mine !== root || (spec.sameScope && !spec.sameScope(token, ctx.chat() || chat))) {
          again = false;
          syncScope();
          if (isShown()) read(true);
          return;
        }
        if (next.phase === "unavailable" && next.code === "timeout" && isShown() && tries < WAIT_MAX_TRIES && Date.now() - waitStart < WAIT_MAX_MS) {
          again = false;
          read(true, true);
          return;
        }
        if (next.phase === "ok") {
          held = next;
          heldToken = token;
          state = next;
        } else if (next.phase === "refused") {
          dropHeld();
          at = Date.now();
          state = next;
        } else if (next.phase === "unavailable" && next.code === "timeout" && !isShown()) {
          at = 0;
          state = held || spec.initial();
        } else {
          at = Date.now();
          state = held && spec.keepOnFail ? spec.keepOnFail(held, next) : next;
        }
        onRead();
        if (again) {
          again = false;
          if (next.phase === "ok" && isShown()) read(true);
        }
      });
    }
    return { forArc: forArc, read: read, syncScope: syncScope, state: function () { return state; } };
  }

  /**
   * `ctx` is the page's context (`gw()`, `chat()`), `kind` "task" or "decision". `isShown()` says whether a read for
   * the arc that took another's place should follow; `onRead()` hears each change of state. Returns `forArc(rootKey)`,
   * `read(force)`, `more()`, `reset()` and `state()`.
   */
  function reader(ctx, kind, isShown, onRead, opts) {
    var page = (opts && opts.page) || 0;
    var extra = (opts && opts.params) || null;
    var limit = page || LIMIT;
    function paramsFor(chat) {
      return Object.assign({ sessionKey: chat, kind: kind, limit: limit }, extra ? extra() : {});
    }
    var loop = createLoop(ctx, isShown, onRead, {
      initial: function () { return { phase: "none" }; },
      onArc: function () { limit = page || LIMIT; },
      reading: function (h, slow) { return h ? Object.assign({}, h, { phase: "reading", slow: slow }) : { phase: "reading", slow: slow }; },
      keepOnFail: function (h, next) { return records.canRetry(next) ? Object.assign({}, h, { phase: "unavailable", code: next.code }) : next; },
      prepare: function (chat) { var p = paramsFor(chat); return { params: p, scope: scopeOf(p) }; },
      sameScope: function (tok, chat) { return scopeOf(paramsFor(chat)) === tok.scope; },
      run: function (gw, _chat, tok) {
        return requestList(gw, tok.params).then(
          function (res) { return records.answerOf(res, kind); },
          function () { return { phase: "unavailable", code: "" }; },
        );
      },
    });
    return {
      forArc: loop.forArc,
      read: loop.read,
      more: function () {
        if (!page || limit >= LIMIT) return false;
        limit = Math.min(LIMIT, limit + page);
        loop.read(true);
        return true;
      },
      reset: function () { limit = page || LIMIT; loop.syncScope(); },
      state: loop.state,
    };
  }

  /** How far back Decisions reads the journal for the decisions it records, until the records feed is live. */
  var JOURNAL_DAYS = 7;
  var JOURNAL_PAGE = 100;
  var JOURNAL_PAGES = 10;

  /**
   * The arc's journal of the last `JOURNAL_DAYS` days, newest first, for the decisions it records.
   */
  function journalReader(ctx, isShown, onRead) {
    return createLoop(ctx, isShown, onRead, {
      initial: function () { return { phase: "none", entries: [] }; },
      reading: function (h, slow) { return h ? { phase: "reading", slow: slow, entries: h.entries, kept: true } : { phase: "reading", slow: slow, entries: [] }; },
      keepOnFail: function (h) { return { phase: "unavailable", entries: h.entries, kept: true }; },
      run: function (gw, chat) {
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
        return page(null, JOURNAL_PAGES).then(null, function () { return null; }).then(function (entries) {
          return entries
            ? { phase: "ok", entries: entries.filter(function (e) { return e && e.at >= from; }) }
            : { phase: "unavailable", entries: [] };
        });
      },
    });
  }

  window.ArcLiveRecordsRead = Object.freeze({ reader: reader, journalReader: journalReader, requestList: requestList, LIMIT: LIMIT, REREAD_MS: REREAD_MS, SLOW_MS: SLOW_MS, WAIT_MAX_MS: WAIT_MAX_MS, JOURNAL_DAYS: JOURNAL_DAYS });
})();
