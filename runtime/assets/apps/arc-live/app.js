/*
 * The live arc, Pulse: one arc's divisions as lanes with time flowing through them, the questions agents asked the
 * operator, what runs, and the journal as it is written, as the Now tab of a row of the arc's pages (`tabs.js`). Needs
 * you and the marks open their chat through the SDK's `openChat`, which the page checks before it leaves for it.
 *
 * It reads `arc.tree`, `arc.waiting` (the lanes' wait counts and marks), `arc.needs` (Needs you) and `journal.query`
 * (the arc's whole tree, superseded entries and the runtime's own start and finish rows included), and reads again when
 * the arc changes (`arc.changed`; a question asked, answered, cancelled or timed out arrives as a change of the asking
 * chat's session). The arc is the one the page was opened with (`?chat=<sessionKey>`, any chat in it), else the chat the
 * page is on (`PlayerOne.context()`), else the one that wrote to the journal last; the others that wrote recently are
 * offered as a choice (`reads.js`). When the person switches project (`PlayerOne.onContextChange`) the arc on screen is
 * the old project's and goes: it reads the new project's.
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
  var gw = null;
  /** Ask the page to open a chat; the page opens it only when it is one the person may open. */
  var openChat = function (sessionKey) {
    if (gw && sessionKey) gw.openChat(sessionKey);
  };
  var needs = window.ArcLiveNeeds.mount(openChat);
  var lanes = window.ArcLiveLanes.mount(openChat);
  var running = window.ArcLiveLists.mountRunning();
  var feed = window.ArcLiveLists.mountFeed();
  var latest = window.ArcLiveLists.mountLatest();
  var stage = byId("stage");
  var layout = window.ArcLiveLayout.mount(stage, { needs: needs.el, lanes: lanes.el, running: running.el, feed: feed.el, latest: latest.el });
  layout.apply(stage.clientWidth);
  var tabs = window.ArcLiveTabs.mount(byId("panel-now"), function (id) {
    if (id === "now") lanes.measure(Date.now());
    checkJump();
    saveView();
  });
  document.querySelector(".c-top").after(tabs.el);
  byId("panel-now").after.apply(byId("panel-now"), tabs.soonPanels);
  var jump = dom.h("button", { type: "button", class: "jump", hidden: true }, dom.icon("arrow", 14), "Needs you", dom.h("span", { class: "count tnum" }));
  document.body.appendChild(jump);

  /** The view this app shows, as its address would carry it: the arc's chat and the tab. Its place keeps it. */
  function saveView() {
    if (!gw) return;
    var query = new URLSearchParams();
    if (chat) query.set("chat", chat);
    if (tabs.current() !== "now") query.set("tab", tabs.current());
    gw.setView(query.toString());
  }

  var chat = null;
  /** The project the arc on screen belongs to, as the page last said; a read that began before a switch is not shown. */
  var project = null;
  var epoch = 0;

  /** The chat the page is on, from the page's context, when the SDK has one. */
  function contextChat() {
    var context = typeof window.PlayerOne.context === "function" ? window.PlayerOne.context() : null;
    return (context && context.sessionKey) || null;
  }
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
    byId("arc-title").textContent = model.nameOf(top);
    // A needs read that failed is null: the card says it could not be read, and never claims all clear.
    needs.update(read.needs ? model.needsOf(tree, read.needs.items) : null, read.needs ? read.needs.truncated : false, now, now);
    var picture = timeline.timelineOf({ tree: tree, waitingItems: items, entries: read.entries, from: now - (timeline.WINDOW_MIN + 5) * MINUTE, now: now });
    lanes.update({ lanes: model.lanesOf(tree, items), marks: picture.marks, threads: picture.threads, fresh: fresh, now: now });
    var inFlight = model.runningOf(tree, read.entries);
    running.update(inFlight, RUNNING_LENGTH);
    tabs.counts({ tasks: inFlight.length, decisions: read.needs ? read.needs.items.length : 0, chats: tree.sessions.length });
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
    var mine = epoch;
    reads
      .arc(gw, chat, Date.now())
      .then(function (read) {
        // Begun before the person switched project: it is the old project's, and is not drawn.
        if (mine !== epoch) return;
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

  /** Finds the arc to show (the address's, the page's chat, the one that wrote last) and reads it. */
  function load() {
    var mine = epoch;
    reads.loadChoices(gw).then(function (list) {
      if (mine !== epoch) return;
      choiceList = list;
      if (!chat) chat = contextChat();
      if (!chat && list.length) chat = list[0].key;
      if (!chat) return notice("No arc has written to its journal yet. Open this page from an arc's chat to show that arc.");
      readArc();
    });
  }

  function onStatus(next) {
    status = next;
    liveText(Date.now());
    // Every time the connection comes up, the first time included: what changed while it was down was missed.
    if (next !== "connected") return;
    load();
  }

  /** The person switched project: the arc on screen is the old project's. Let it go and read the new project's. */
  function onContext(context) {
    if (!context || context.projectId === project) return;
    // The first snapshot the page sends is where the app starts, not a switch away from anything.
    if (project === null) {
      project = context.projectId;
      return;
    }
    project = context.projectId;
    epoch += 1;
    chat = null;
    rootKey = null;
    seen = null;
    keys = {};
    notice("");
    if (gw && status === "connected") load();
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
    jump.hidden = tabs.current() !== "now" || layout.mode() !== "one" || !open || !away;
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
      var opened = new URLSearchParams(window.location.search);
      chat = opened.get("chat") || null;
      if (opened.get("tab")) tabs.show(opened.get("tab"));
      var context = typeof window.PlayerOne.context === "function" ? window.PlayerOne.context() : null;
      project = context ? context.projectId : null;
      if (typeof window.PlayerOne.onContextChange === "function") window.PlayerOne.onContextChange(onContext);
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
