/*
 * The live arc, Pulse: one arc's divisions as lanes with time flowing through them, the questions agents asked the
 * operator, what runs, and the journal as it is written. It reads `arc.tree`, `arc.waiting` (the lanes' wait counts and
 * marks), `arc.needs` (Needs you) and `journal.query` (the arc's whole tree, superseded entries and the runtime's own
 * start and finish rows included), and reads again when the arc changes (`arc.changed`; a question asked, answered,
 * cancelled or timed out arrives as a change of the asking chat's session). The arc is the one the page was opened
 * with (`?chat=<sessionKey>`, any chat in it), else the one that wrote to the journal last; the others that wrote
 * recently are offered as a choice (`reads.js`).
 *
 * It reaches Arc only through the SDK (`PlayerOne.connect()`), as the operator, on the app's own connection.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var timeline = window.ArcLiveTimeline;
  var reads = window.ArcLiveReads;
  var MINUTE = timeline.MINUTE;
  var REREAD_DELAY_MS = 400;
  /** The clock's step: the lanes glide, ages and "last entry" move on. */
  var STEP_MS = 15000;

  var byId = function (id) {
    return document.getElementById(id);
  };
  /**
   * Ask the page to open a chat (the title of anything here is the way in), with words typed in its composer when
   * `draft` is given, never sent. The page opens only a chat the person may open (`sdk.js`).
   */
  function openChat(sessionKey, draft) {
    if (!gw || !sessionKey) return;
    if (draft && typeof gw.open === "function") gw.open("chat", sessionKey, { draft: draft });
    else if (typeof gw.openChat === "function") gw.openChat(sessionKey);
  }
  function connection() {
    return gw;
  }
  /** The arc's own chat, where a message from the page goes: its root, by its name. Null before the arc is read. */
  function arcChat() {
    return last && rootKey ? { key: rootKey, name: arcName } : null;
  }
  var arcName = "";
  var needs = window.ArcLiveNeeds.mount(openChat, connection);
  var message = window.ArcLiveNeeds.mountMessage(connection, arcChat);
  var lanes = window.ArcLiveLanes.mount(openChat);
  var running = window.ArcLiveLists.mountRunning(openChat);
  var feed = window.ArcLiveLists.mountFeed(openChat);
  var latest = window.ArcLiveLists.mountLatest(openChat);
  var holds = window.ArcLiveLists.mountHolds(openChat);
  var done = window.ArcLiveLists.mountDone(openChat);
  var stage = byId("stage");
  var layout = window.ArcLiveLayout.mount(stage, { needs: needs.el, message: message.el, lanes: lanes.el, running: running.el, holds: holds.el, done: done.el, feed: feed.el, latest: latest.el });
  layout.apply(stage.clientWidth);
  var jump = dom.h("button", { type: "button", class: "jump", hidden: true }, dom.icon("arrow", 14), "Needs you", dom.h("span", { class: "count tnum" }));
  document.body.appendChild(jump);

  var gw = null;
  var chat = null;
  var rootKey = null;
  var choiceList = [];
  var keys = {};
  var seen = null;
  var last = null;
  var reading = false;
  var again = false;
  var timer = null;

  var STATUS_WORDS = { connecting: "Connecting…", connected: "Live", disconnected: "Not connected" };
  var status = "connecting";

  function notice(message) {
    byId("notice").textContent = message || "";
  }

  function liveText(now) {
    var words = STATUS_WORDS[status] || "";
    var newest = last && last.entries[0];
    byId("live").dataset.status = status;
    byId("live-text").textContent = status === "connected" && newest ? words + " · last entry " + dom.ago(newest.at, now) : words;
  }

  /** Journal entries drawn; one column shows the first few (`pulse.css`), so what follows is not pages away. */
  var FEED_LENGTH = 14;
  /** Chats drawn under Running now. */
  var RUNNING_LENGTH = 6;
  /** Tasks drawn under Recently done. */
  var DONE_LENGTH = 6;

  /** Everything on the page from one read of the arc. New entry ids drop into their lanes; the first read lands settled. */
  function draw(read, now) {
    var tree = read.tree;
    var items = read.waiting.items;
    var fresh = new Set();
    read.entries.forEach(function (e) {
      if (seen && !seen.has(e.id)) fresh.add(e.id);
    });
    seen = new Set(read.entries.map(function (e) {
      return e.id;
    }));
    var top = tree.sessions[0];
    // The arc is named as its own chat is, never by an id (#261's names, and a lead's label as "Arc lead").
    arcName = model.nameOf(top, null, model.divisionNamesOf(tree));
    byId("arc-title").textContent = arcName;
    message.update(top ? { key: tree.rootKey || top.key, name: arcName } : null);
    // A needs read that failed is null: the card says it could not be read, and never claims all clear.
    needs.update(read.needs ? model.needsOf(tree, read.needs.items) : null, read.needs ? read.needs.truncated : false, now, now);
    var picture = timeline.timelineOf({ tree: tree, waitingItems: items, entries: read.entries, from: now - (timeline.WINDOW_MIN + 5) * MINUTE, now: now });
    lanes.update({ lanes: model.lanesOf(tree, items), marks: picture.marks, threads: picture.threads, fresh: fresh, now: now });
    running.update(model.runningOf(tree, read.entries), RUNNING_LENGTH);
    holds.update(model.holdsOf(tree, items), now);
    done.update(model.doneOf(tree, read.entries, DONE_LENGTH));
    feed.update(model.feedOf(tree, read.entries, FEED_LENGTH));
    latest.update(model.latestChatsOf(tree, 4));
    byId("truncated").hidden = !tree.truncated;
    liveText(now);
    checkJump();
  }

  function readArc() {
    if (!gw || !chat) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    reads
      .arc(gw, chat, Date.now())
      .then(function (read) {
        if (!read.ok) {
          notice(read.message);
          return;
        }
        if (read.tree.rootKey !== rootKey) seen = null;
        rootKey = read.tree.rootKey;
        keys = {};
        read.tree.sessions.forEach(function (s) {
          keys[s.key] = true;
        });
        notice(read.warning || "");
        last = read;
        draw(read, Date.now());
        reads.drawChoices(choiceList, rootKey, choose);
      })
      .catch(function () {
        notice("The arc could not be shown.");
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
    seen = null;
    readArc();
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

  function onStatus(next) {
    status = next;
    liveText(Date.now());
    // Every time the connection comes up, the first time included: what changed while it was down was missed.
    if (next !== "connected") return;
    reads.loadChoices(gw).then(function (list) {
      choiceList = list;
      if (!chat && list.length) chat = list[0].key;
      if (!chat) return notice("No arc has written to its journal yet. Open this page from an arc's chat to show that arc.");
      readArc();
    });
  }

  function tick() {
    if (document.hidden) return;
    var now = Date.now();
    lanes.step(now, false);
    needs.ages(now);
    liveText(now);
  }

  /** On one column, a pill brings Needs you back once it has scrolled away while something waits. */
  function checkJump() {
    var open = needs.count();
    jump.querySelector(".count").textContent = String(open);
    jump.setAttribute("aria-label", "Back to Needs you, " + open + " waiting");
    var away = needs.el.getBoundingClientRect().bottom < 0;
    jump.hidden = layout.mode() !== "one" || !open || !away;
  }

  jump.addEventListener("click", function () {
    needs.el.scrollIntoView({ behavior: dom.reduce ? "auto" : "smooth", block: "start" });
    needs.el.querySelector("h2").focus({ preventScroll: true });
  });
  window.addEventListener("scroll", checkJump, { passive: true });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) lanes.step(Date.now(), true);
  });
  window.setInterval(tick, STEP_MS);
  if (window.ResizeObserver) {
    new window.ResizeObserver(function () {
      layout.apply(stage.clientWidth);
      lanes.measure(Date.now());
      checkJump();
    }).observe(stage);
  }
  lanes.measure(Date.now());

  if (!window.PlayerOne) return;
  liveText(Date.now());
  window.PlayerOne.connect().then(
    function (gateway) {
      gw = gateway;
      chat = new URLSearchParams(window.location.search).get("chat") || null;
      gw.on("arc.changed", onChanged);
      gw.onStatus(onStatus);
      onStatus(gw.status);
    },
    function (error) {
      status = "disconnected";
      liveText(Date.now());
      notice(error.message);
    },
  );
})();
