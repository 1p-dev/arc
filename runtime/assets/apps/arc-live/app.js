/*
 * The live arc, Pulse: one arc's divisions as lanes with time flowing through them, the questions agents asked the
 * operator, what runs, and the journal as it is written: the Now tab of a row of the arc's pages (`tabs.js`), each other
 * page in its own file and handed every read of the arc. It reads `arc.tree`, `arc.waiting` (the lanes' wait counts and
 * marks), `arc.needs` (Needs you) and `journal.query` (the arc's whole tree, superseded entries and the runtime's own
 * start and finish rows included), and reads again when the arc changes (`arc.changed`; a question asked, answered,
 * cancelled or timed out arrives as a change of the asking chat's session). The arc is the one the page was opened
 * with (`?chat=<sessionKey>`, any chat in it), else the chat the page is on (`PlayerOne.context()`), else the one that
 * wrote to the journal last; the others that wrote recently are offered as a choice (`reads.js`). When the person
 * switches project (`PlayerOne.onContextChange`) the arc on screen is the old project's and goes: it reads the new
 * project's. The tab on screen and the arc are kept by the app's place (`gw.setView`), so it opens where it was.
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
  /** The clock's step: the lanes glide, and every time the page says ("5 min ago", "last entry") moves on. */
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
  var holds = window.ArcLiveLists.mountHolds(openChat);
  var done = window.ArcLiveLists.mountDone(openChat);
  var stage = byId("stage");
  var layout = window.ArcLiveLayout.mount(stage, { needs: needs.el, message: message.el, lanes: lanes.el, running: running.el, holds: holds.el, done: done.el });
  layout.apply(stage.clientWidth);

  /**
   * What every page of the arc gets: the connection (once there is one), the arc's chat, and the ways out of the app.
   * Each page beside Now mounts with it, is handed every read of the arc (`update(read, now)`), and is told when its tab
   * is shown (`shown()`), to read what only it needs or to fit itself to the room it has.
   */
  var pageContext = {
    gw: connection,
    chat: function () {
      return rootKey || chat;
    },
    openChat: openChat,
    /** The arcs that wrote lately, newest first, each `{ key, name }` (`reads.loadChoices`): the Organization page draws them all. */
    arcs: function () {
      return choiceList;
    },
    /** A page drew between reads: the numbers on the row are counted again. */
    recount: function () {
      recount();
    },
    /** Show a filed decision on the Decisions page, opened, from a link on another page (Activity's lines). */
    showDecision: function (key) {
      if (!pages.decisions || !pages.decisions.showDecision) return;
      tabs.show("decisions");
      pages.decisions.showDecision(key);
    },
    /** Show a filed task on the Tasks page, opened, from a link on another page (Activity's lines). */
    showTask: function (key) {
      if (!pages.tasks || !pages.tasks.showTask) return;
      tabs.show("tasks");
      pages.tasks.showTask(key);
    },
    /** Switch to Now (where pending operator asks sit) from an "is waiting on" line in Activity. */
    showNeeds: function () {
      tabs.show("now");
    },
    /** The operator's own name as the host context knows it, or "" (never hardcoded; used for "You decided"). */
    personName: function () {
      var context = window.PlayerOne && typeof window.PlayerOne.context === "function" ? window.PlayerOne.context() : null;
      return (context && context.person && typeof context.person.name === "string" && context.person.name.trim()) || "";
    },
    /** Ask the page to open a chat, session, agent or job: it checks the ask before it goes (`sdk.js`, `gw.open`). */
    open: function (kind, ref) {
      if (gw && ref && typeof gw.open === "function") gw.open(kind, ref);
    },
    /** The current host context (`{ projectId, allProjects, projectName, ... }`), falling back to tracked scope. */
    context: function () {
      if (currentContext) return currentContext;
      var c = window.PlayerOne && typeof window.PlayerOne.context === "function" ? window.PlayerOne.context() : null;
      return c || { projectId: project || "", allProjects: allProjects, projectName: projectName };
    },
    /** Whether the current project scope has an arc (`false` hides Organization, Tasks and Decisions). */
    hasArc: function () {
      return hasArc;
    },
    /** Whether Live arc is opened in single-tab mode (`single=1`, e.g. entry in a tab beside a chat). */
    single: function () {
      return tabs ? tabs.single : opened.get("single") === "1";
    },
    /** Called by the Inbox page when an entry opens or closes so `saveView()` persists `?entry=<id>`. */
    onEntryViewChange: function () {
      saveView();
    },
  };
  /** The pages beside Now, by tab, and the global each one's file sets. A page whose file is not loaded has no tab. */
  var PAGES = { inbox: "ArcLiveInbox", organization: "ArcLiveOrg", activity: "ArcLiveActivity", tasks: "ArcLiveTasks", decisions: "ArcLiveDecisions", chats: "ArcLiveChats" };
  var pages = {};
  Object.keys(PAGES).forEach(function (id) {
    var page = window[PAGES[id]];
    if (page) pages[id] = page.mount(pageContext);
  });
  /** How the app was opened: `?chat=` (the arc), `?tab=` (the page it opens at) and `single=1` (that page alone). */
  var opened = new URLSearchParams(window.location.search);
  var tabs = window.ArcLiveTabs.mount(
    byId("panel-now"),
    function (id) {
      if (id !== "inbox" && pages.inbox && pages.inbox.hidden) pages.inbox.hidden();
      if (id === "now") lanes.measure(Date.now());
      if (pages[id] && pages[id].shown) pages[id].shown();
      checkJump();
      saveView();
    },
    pages,
    { single: opened.get("single") === "1" },
  );
  // The tabs come first; the arc's name, live line and chooser follow them on the same row (pulse.css, `.c-head`).
  document.querySelector(".c-top").before(tabs.el);
  if (pages.inbox) byId("panel-now").before(pages.inbox.el);
  var afterNow = tabs.panels.filter(function (panel) {
    return !pages.inbox || panel !== pages.inbox.el;
  });
  byId("panel-now").after.apply(byId("panel-now"), afterNow);
  var jump = dom.h("button", { type: "button", class: "jump", hidden: true }, dom.icon("arrow", 14), "Needs you", dom.h("span", { class: "count tnum" }));
  document.body.appendChild(jump);
  // The page it was opened at shows from the first paint, before the arc is read.
  var initialEntryId = (opened.get("entry") || "").trim();
  if (initialEntryId && pages.inbox) tabs.show("inbox");
  else if (opened.get("tab")) tabs.show(opened.get("tab"));

  var gw = null;
  var chat = null;
  /** The project scope on screen, as the host last said; a read that began before a switch is not shown. */
  var currentContext = null;
  var project = null;
  var allProjects = false;
  var projectName = null;
  var hasArc = true;
  var epoch = 0;

  function headerTitle() {
    if (allProjects) return "All projects";
    if (hasArc && arcName) return arcName;
    if (projectName) return projectName;
    return "Live arc";
  }

  /** Switches arc-only tabs and Now's arc-only controls (timeline and arc write box) on or off. */
  function applyHasArc(flag) {
    hasArc = !!flag;
    if (tabs && typeof tabs.setHasArc === "function") tabs.setHasArc(hasArc);
    if (lanes && lanes.el) {
      lanes.el.hidden = !hasArc;
      if (lanes.el.parentElement && lanes.el.parentElement.classList.contains("a-lanes")) {
        lanes.el.parentElement.hidden = !hasArc;
      }
    }
    if (message && message.el) {
      message.el.hidden = !hasArc;
      if (message.el.parentElement && message.el.parentElement.classList.contains("a-message")) {
        message.el.parentElement.hidden = !hasArc;
      }
    }
    if (!hasArc) {
      var chooseBox = byId("choose");
      if (chooseBox) chooseBox.hidden = true;
    }
    byId("arc-title").textContent = headerTitle();
  }

  /**
   * The numbers on the row, from the last read and the pages as drawn: Inbox counts actionable waiting entries,
   * Tasks counts the tasks under way, Decisions the questions waiting, Chats the chats (arc or project/all-projects).
   */
  function recount() {
    var inboxCount = pages.inbox && typeof pages.inbox.count === "function" ? pages.inbox.count() : 0;
    var runningCount = last ? model.runningOf(last.tree, last.entries).length : 0;
    var chatsCount =
      pages.chats && typeof pages.chats.count === "function"
        ? pages.chats.count()
        : last
          ? last.tree.sessions.length
          : 0;
    tabs.counts({
      inbox: inboxCount,
      tasks: hasArc && last ? (pages.tasks && pages.tasks.count ? pages.tasks.count() : runningCount) : 0,
      decisions: hasArc && last && last.needs ? model.needsOf(last.tree, last.needs.items, Date.now()).length : 0,
      chats: chatsCount,
    });
  }

  /** The view this app shows, as its address would carry it: the arc's chat, tab and open entry. Its place keeps it. */
  function saveView() {
    if (!gw || typeof gw.setView !== "function") return;
    var query = new URLSearchParams();
    if (chat) query.set("chat", chat);
    if (tabs.current() !== tabs.defaultId) query.set("tab", tabs.current());
    if (tabs.single) query.set("single", "1");
    var entryId = pages.inbox && typeof pages.inbox.currentEntryId === "function" ? pages.inbox.currentEntryId() : null;
    if (entryId && tabs.current() === "inbox") query.set("entry", entryId);
    gw.setView(query.toString());
  }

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

  /** The status pill. It is a live region, so it is written again only when what it says has changed. */
  function liveText(now) {
    var words = STATUS_WORDS[status] || "";
    var newest = status === "connected" && last ? last.entries[0] : null;
    byId("live").dataset.status = status;
    var text = byId("live-text");
    var said = newest ? words + " · last entry " + dom.when(newest.at, now) + "\n" + newest.at : words;
    if (text._said === said) return;
    text._said = said;
    text.textContent = words;
    if (newest) text.append(" · last entry ", dom.time(newest.at, now));
  }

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
    byId("arc-title").textContent = headerTitle();
    message.update(top ? { key: tree.rootKey || top.key, name: arcName } : null);
    // A needs read that failed is null: the card says it could not be read, and never claims all clear.
    needs.update(read.needs ? model.needsOf(tree, read.needs.items, now) : null, read.needs ? read.needs.truncated : false, now, now);
    lastAt = now;
    var picture = timeline.timelineOf({ tree: tree, waitingItems: items, entries: read.entries, from: now - (timeline.WINDOW_MIN + 5) * MINUTE, now: now });
    lanes.update({ lanes: model.lanesOf(tree, items), marks: picture.marks, threads: picture.threads, fresh: fresh, now: now });
    var inFlight = model.runningOf(tree, read.entries);
    running.update(inFlight, RUNNING_LENGTH, now);
    holds.update(model.holdsOf(tree, items), now);
    done.update(model.doneOf(tree, read.entries, DONE_LENGTH), now);
    Object.keys(pages).forEach(function (id) {
      pages[id].update(read, now);
    });
    recount();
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
    saveView();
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
    if (pages.inbox && typeof pages.inbox.onChanged === "function") pages.inbox.onChanged(change);
    // Activity is project-scoped (not arc-scoped): any journal, session or division change in the project notifies it.
    if (
      change &&
      (change.what === "journal" || change.what === "session" || change.what === "division") &&
      pages.activity &&
      typeof pages.activity.onChanged === "function"
    ) {
      pages.activity.onChanged(change);
    }
    if (change && change.what === "session" && (!hasArc || allProjects) && pages.chats && typeof pages.chats.onChanged === "function") {
      pages.chats.onChanged(change);
    }
    // If an arc starts writing in a project currently in no-arc mode, re-check once debounced so arc tabs appear.
    if (change && change.what === "journal" && !hasArc && !timer) {
      timer = window.setTimeout(function () {
        timer = null;
        if (gw && status === "connected") load();
      }, REREAD_DELAY_MS);
      return;
    }
    if (!concerns(change) || timer) return;
    timer = window.setTimeout(function () {
      timer = null;
      readArc();
    }, REREAD_DELAY_MS);
  }

  /** Enters no-arc mode cleanly: hides arc-only tabs and Now's arc controls, clears stale arc state, loads project Chats. */
  function enterNoArc() {
    var now = Date.now();
    last = null;
    rootKey = null;
    arcName = "";
    seen = null;
    keys = {};
    applyHasArc(false);
    notice("");
    message.update(null);
    needs.update([], false, now, now);
    running.update([], RUNNING_LENGTH, now);
    holds.update({ blocked: [], onHold: [] }, now);
    done.update([], now);
    byId("truncated").hidden = true;
    liveText(now);
    if (tabs.current() === "activity" && pages.activity && typeof pages.activity.shown === "function") {
      pages.activity.shown();
    }
    if (pages.chats && typeof pages.chats.loadScope === "function") {
      pages.chats.loadScope({ hasArc: false, allProjects: allProjects });
    }
    recount();
  }

  /** Finds the arc to show (the address's, the page's chat, the one that wrote last) and reads it, or enters no-arc mode. */
  function load() {
    var mine = epoch;
    reads.loadChoices(gw).then(function (list) {
      if (mine !== epoch) return;
      choiceList = list;
      if (!chat) chat = contextChat();
      if (!chat && list.length) chat = list[0].key;
      if (!chat) {
        enterNoArc();
        return;
      }
      applyHasArc(true);
      if (allProjects && pages.chats && typeof pages.chats.loadScope === "function") {
        pages.chats.loadScope({ hasArc: true, allProjects: true });
      }
      readArc();
    });
  }

  function onStatus(next) {
    status = next;
    liveText(Date.now());
    // Every time the connection comes up, the first time included: what changed while it was down was missed.
    if (next !== "connected") return;
    if (pages.inbox && typeof pages.inbox.refresh === "function") pages.inbox.refresh(true);
    if (initialEntryId && pages.inbox && typeof pages.inbox.openEntryById === "function") {
      var targetEntryId = initialEntryId;
      initialEntryId = "";
      tabs.show("inbox");
      pages.inbox.openEntryById(targetEntryId);
    }
    if (tabs.current() === "activity" && pages.activity && pages.activity.shown) pages.activity.shown();
    load();
  }

  function syncContext(context) {
    currentContext = context || null;
    project = context ? context.projectId : null;
    allProjects = !!(context && context.allProjects === true);
    projectName = context && !allProjects && typeof context.projectName === "string" && context.projectName ? context.projectName : null;
  }

  /** The person switched project or toggled All projects: update Inbox immediately, drop old arc state, and load the new scope. */
  function onContext(context) {
    if (!context) return;
    var nextAll = context.allProjects === true;
    var nextName = !nextAll && typeof context.projectName === "string" && context.projectName ? context.projectName : null;
    // The first snapshot the page sends is where the app starts, not a switch away from anything.
    if (project === null) {
      syncContext(context);
      byId("arc-title").textContent = headerTitle();
      if (gw && status === "connected" && pages.inbox && typeof pages.inbox.refresh === "function") pages.inbox.refresh(true);
      return;
    }
    if (context.projectId === project && nextAll === allProjects) {
      if (nextName !== projectName) {
        syncContext(context);
        byId("arc-title").textContent = headerTitle();
      }
      return;
    }
    syncContext(context);
    epoch += 1;
    chat = null;
    rootKey = null;
    arcName = "";
    seen = null;
    keys = {};
    last = null;
    choiceList = [];
    notice("");
    byId("arc-title").textContent = headerTitle();
    Object.keys(pages).forEach(function (id) {
      if (pages[id] && typeof pages[id].onProjectChange === "function") pages[id].onProjectChange(context);
    });
    if (gw && status === "connected") load();
  }

  /** When the arc was last read: the calm card's "checked at". */
  var lastAt = 0;

  /** A question whose deadline has passed since the last read leaves Needs you and the counts on the clock's step. */
  function expireNeeds(now) {
    if (!last || !last.needs) return;
    var open = model.needsOf(last.tree, last.needs.items, now);
    if (open.length === needs.count()) return;
    needs.update(open, last.needs.truncated, now, lastAt || now);
    recount();
  }

  function tick() {
    if (document.hidden) return;
    var now = Date.now();
    expireNeeds(now);
    lanes.step(now, false);
    needs.ages(now);
    if (pages.inbox && typeof pages.inbox.tick === "function") pages.inbox.tick(now);
    dom.retime(document, now);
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
    if (document.hidden) return;
    lanes.step(Date.now(), true);
    dom.retime(document, Date.now());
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
      chat = opened.get("chat") || null;
      var context = typeof window.PlayerOne.context === "function" ? window.PlayerOne.context() : null;
      syncContext(context);
      byId("arc-title").textContent = headerTitle();
      if (typeof window.PlayerOne.onContextChange === "function") window.PlayerOne.onContextChange(onContext);
      if (typeof gw.onNavigate === "function") {
        gw.onNavigate(function (target) {
          if (!target || typeof target.entryId !== "string" || !target.entryId) return;
          if (!pages.inbox || typeof pages.inbox.openEntryById !== "function") return;
          tabs.show("inbox");
          pages.inbox.openEntryById(target.entryId);
        });
      }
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
