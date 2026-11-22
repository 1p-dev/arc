/*
 * The live arc: one arc's tree of chats (`arc.tree`) and what waits in it (`arc.waiting`), read again when the arc
 * changes (`arc.changed`). The arc is the one the page was opened with (`?chat=<sessionKey>`, any chat in it), else
 * the one that wrote to the journal last; the others that wrote recently are offered as a choice.
 *
 * It reaches Arc only through the SDK (`PlayerOne.connect()`), as the operator, on the app's own connection.
 */
(function () {
  "use strict";

  var TREE_LIMIT = 300;
  var WAITING_LIMIT = 50;
  // The journal's most per read; the arcs among them are what the choice offers.
  var JOURNAL_LIMIT = 100;
  var CHOICES_MAX = 10;
  var REREAD_DELAY_MS = 400;

  var render = window.ArcLiveRender;
  var gw = null;
  var chat = null;
  var rootKey = null;
  var choiceList = [];
  var keys = {};
  var reading = false;
  var again = false;
  var timer = null;

  function answer(res) {
    if (!res || !res.ok) return { ok: false, message: (res && res.error && res.error.message) || "No answer." };
    var payload = res.payload || {};
    if (payload.ok === false) return { ok: false, message: payload.message || "The arc could not be read." };
    return { ok: true, payload: payload };
  }

  /**
   * The arcs that wrote to the journal most recently, newest first, each named by its top chat. The runtime's own
   * rows count (a teammate's or a started harness's start and finish), so a tree whose sessions wrote nothing of their
   * own is still offered; the read keeps the journal's scope either way.
   */
  function loadChoices() {
    return gw.request("journal.query", { limit: JOURNAL_LIMIT, runtime: true }).then(function (res) {
      var read = answer(res);
      var roots = [];
      (read.ok ? read.payload.entries || [] : []).forEach(function (entry) {
        var root = entry.arc || entry.rootKey;
        if (root && roots.indexOf(root) < 0 && roots.length < CHOICES_MAX) roots.push(root);
      });
      return Promise.all(
        roots.map(function (root) {
          return gw.request("arc.tree", { sessionKey: root, limit: 1 }).then(function (tree) {
            var top = answer(tree);
            var first = top.ok && top.payload.sessions && top.payload.sessions[0];
            return first ? { key: top.payload.rootKey || root, name: first.title || first.label || root } : null;
          });
        }),
      );
    }).then(function (list) {
      return list.filter(Boolean);
    });
  }

  function readArc() {
    if (!gw || !chat) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    Promise.all([
      gw.request("arc.tree", { sessionKey: chat, limit: TREE_LIMIT }),
      gw.request("arc.waiting", { sessionKey: chat, limit: WAITING_LIMIT }),
    ])
      .then(function (answers) {
        var tree = answer(answers[0]);
        var waiting = answer(answers[1]);
        if (!tree.ok) {
          render.notice(tree.message);
          render.clear();
          return;
        }
        rootKey = tree.payload.rootKey;
        render.choices(choiceList, rootKey, choose);
        keys = {};
        var sessions = tree.payload.sessions || [];
        sessions.forEach(function (session) {
          keys[session.key] = true;
        });
        var top = sessions[0];
        render.title(top ? top.title || top.label : null);
        render.notice("");
        render.tree(sessions, tree.payload.truncated === true);
        if (waiting.ok) render.waiting(waiting.payload.items || [], waiting.payload.truncated === true);
        else render.notice(waiting.message);
      })
      .catch(function () {
        render.notice("The arc could not be shown.");
      })
      .then(function () {
        reading = false;
        if (again) {
          again = false;
          readArc();
        }
      });
  }

  function choose(key) {
    chat = key;
    rootKey = null;
    readArc();
  }

  function refresh() {
    loadChoices().then(function (list) {
      choiceList = list;
      if (!chat && list.length) chat = list[0].key;
      if (!chat) {
        render.notice("No arc has written to its journal yet. Open this page from an arc's chat to show that arc.");
        return;
      }
      readArc();
    });
  }

  /** Whether a change is in the arc on screen. A session placed in a division may be joining it, so that reads too. */
  function concerns(change) {
    if (!change || !rootKey) return false;
    if (change.what === "journal") return change.rootKey === rootKey || keys[change.sessionKey] === true;
    if (change.what === "session") return keys[change.sessionKey] === true;
    return change.what === "division";
  }

  function onChanged(change) {
    if (!concerns(change) || timer) return;
    timer = window.setTimeout(function () {
      timer = null;
      readArc();
    }, REREAD_DELAY_MS);
  }

  function onStatus(status) {
    render.connection(status);
    // Every time the connection comes up, the first time included: what changed while it was down was missed.
    if (status === "connected") refresh();
  }

  if (!window.PlayerOne || !render) return;
  render.connection("connecting");
  window.PlayerOne.connect().then(
    function (gateway) {
      gw = gateway;
      chat = new URLSearchParams(window.location.search).get("chat") || null;
      gw.on("arc.changed", onChanged);
      gw.onStatus(onStatus);
      onStatus(gw.status);
    },
    function (error) {
      render.connection("disconnected");
      render.notice(error.message);
    },
  );
})();
