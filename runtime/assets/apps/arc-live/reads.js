/*
 * The live arc's reads, through the SDK: one arc (`arc.tree`, `arc.waiting`, and its journal from `journal.query`),
 * and the arcs that wrote recently, offered as a choice. Each answer is unwrapped once here, so the rest of the app
 * works on plain values.
 */
(function () {
  "use strict";

  var TREE_LIMIT = 300;
  var WAITING_LIMIT = 50;
  /** The journal's most per read. */
  var JOURNAL_LIMIT = 100;
  /** The journal pages one read of the arc may take, and how far back it needs them to reach. */
  var JOURNAL_PAGES = 3;
  var JOURNAL_REACH_MS = 60 * 60000;
  var CHOICES_MAX = 10;

  function answer(res) {
    if (!res || !res.ok) return { ok: false, message: (res && res.error && res.error.message) || "No answer." };
    var payload = res.payload || {};
    if (payload.ok === false) return { ok: false, message: payload.message || "The arc could not be read." };
    return { ok: true, payload: payload };
  }

  /**
   * The arc's journal, newest first: every entry of its whole tree, the ones a later entry of their task superseded
   * and the runtime's own start and finish rows included, page after page until the last hour is covered.
   */
  function journal(gw, chat, now) {
    var entries = [];
    function page(cursor, left) {
      var params = { sessionKey: chat, scope: "tree", history: true, runtime: true, limit: JOURNAL_LIMIT };
      if (cursor) params.cursor = cursor;
      return gw.request("journal.query", params).then(function (res) {
        var read = answer(res);
        if (!read.ok) return { ok: false, message: read.message, entries: entries };
        entries = entries.concat(read.payload.entries || []);
        var oldest = entries.length ? entries[entries.length - 1].at : now;
        var next = read.payload.nextCursor;
        if (next && left > 1 && oldest > now - JOURNAL_REACH_MS) return page(next, left - 1);
        return { ok: true, entries: entries };
      });
    }
    return page(null, JOURNAL_PAGES);
  }

  /** One arc, from any chat in it. A journal that cannot be read leaves the rest of the arc on screen, with a word. */
  function arc(gw, chat, now) {
    return Promise.all([
      gw.request("arc.tree", { sessionKey: chat, limit: TREE_LIMIT }),
      gw.request("arc.waiting", { sessionKey: chat, limit: WAITING_LIMIT }),
      journal(gw, chat, now),
    ]).then(function (answers) {
      var tree = answer(answers[0]);
      if (!tree.ok) return { ok: false, message: tree.message };
      var waiting = answer(answers[1]);
      var read = answers[2];
      var warnings = [];
      if (!waiting.ok) warnings.push(waiting.message);
      if (!read.ok) warnings.push("The journal could not be read: " + read.message);
      return {
        ok: true,
        tree: { rootKey: tree.payload.rootKey, sessions: tree.payload.sessions || [], divisions: tree.payload.divisions || [], truncated: tree.payload.truncated === true },
        waiting: waiting.ok ? { items: waiting.payload.items || [], truncated: waiting.payload.truncated === true } : { items: [], truncated: false },
        entries: read.entries,
        warning: warnings.join(" "),
      };
    });
  }

  /**
   * The arcs that wrote to the journal most recently, newest first, each named by its top chat. The runtime's own rows
   * count (a teammate's or a started harness's start and finish), so a tree whose sessions wrote nothing of their own
   * is still offered; the read keeps the journal's scope either way.
   */
  function loadChoices(gw) {
    return gw
      .request("journal.query", { limit: JOURNAL_LIMIT, runtime: true })
      .then(function (res) {
        var read = answer(res);
        var roots = [];
        (read.ok ? read.payload.entries || [] : []).forEach(function (entry) {
          var root = entry.arc || entry.rootKey;
          if (root && roots.indexOf(root) < 0 && roots.length < CHOICES_MAX) roots.push(root);
        });
        return Promise.all(
          roots.map(function (root) {
            return gw.request("arc.tree", { sessionKey: root, limit: 1 }).then(function (res2) {
              var top = answer(res2);
              var first = top.ok && top.payload.sessions && top.payload.sessions[0];
              return first ? { key: top.payload.rootKey || root, name: first.title || first.label || root } : null;
            });
          }),
        );
      })
      .then(function (list) {
        return list.filter(Boolean);
      });
  }

  /** The choice of arc, shown when there is more than one; `current` is the one on screen. */
  function drawChoices(list, current, onChoose) {
    var box = document.getElementById("choose");
    var select = document.getElementById("arc-select");
    select.textContent = "";
    var known = list.some(function (item) {
      return item.key === current;
    });
    var all = current && !known ? [{ key: current, name: "This arc" }].concat(list) : list;
    all.forEach(function (item) {
      var option = document.createElement("option");
      option.value = item.key;
      option.textContent = item.name;
      option.selected = item.key === current;
      select.appendChild(option);
    });
    box.hidden = all.length < 2;
    select.onchange = function () {
      onChoose(select.value);
    };
  }

  window.ArcLiveReads = Object.freeze({ answer: answer, arc: arc, loadChoices: loadChoices, drawChoices: drawChoices });
})();
