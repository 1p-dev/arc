/*
 * The live arc: a row of the arc's pages (`tabs.js`: Organization, Activity, Tasks and Decisions), each in its own file
 * and handed every read of the arc. It reads `arc.tree`, `arc.waiting` (the lanes' wait counts and marks, and Blocked
 * and on hold on Tasks), `arc.needs` (pending asks shown as Activity waiting lines and chat waiting state) and
 * `journal.query` (the arc's whole tree, superseded entries and the runtime's own start and finish rows included), and
 * reads again when the arc changes (`arc.changed`). The arc is the one the page was opened with (`?chat=<sessionKey>`,
 * any chat in it), else the chat the page is on (`PlayerOne.context()`), else the one that wrote to the journal last;
 * the others that wrote recently are offered as a choice (`reads.js`). When the person switches project
 * (`PlayerOne.onContextChange`) the arc on screen is the old project's and goes: it reads the new project's. The tab on
 * screen and the arc are kept by the app's place (`gw.setView`), so it opens where it was.
 *
 * It reaches Arc only through the SDK (`PlayerOne.connect()`), as the operator, on the app's own connection.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var reads = window.ArcLiveReads;
  var REREAD_DELAY_MS = 400;
  /** The clock's step: the lanes glide, and every time the page says ("5 min ago", "last entry") moves on. */
  var STEP_MS = 15000;
  var START_ARC_PROMPT = "Help me start an arc.";
  var START_ARC_SKILLS = ["arc-router"];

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
  var arcName = "";

  /**
   * What every page of the arc gets: the connection (once there is one), the arc's chat, and the ways out of the app.
   * Each page mounts with it, is handed every read of the arc (`update(read, now)`), and is told when its tab is shown
   * (`shown()`), to read what only it needs or to fit itself to the room it has.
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
    /** Open the Inbox (the page's panel) on an ask, from an "is waiting on" line in Activity; with no id, its list. */
    showNeeds: function (entryId) {
      if (gw && typeof gw.open === "function") gw.open("inbox", typeof entryId === "string" ? entryId : "");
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
  };
  /** The pages, by tab, and the global each one's file sets. A page whose file is not loaded has no tab. */
  var PAGES = { organization: "ArcLiveOrg", activity: "ArcLiveActivity", tasks: "ArcLiveTasks", decisions: "ArcLiveDecisions" };
  var pages = {};
  Object.keys(PAGES).forEach(function (id) {
    var page = window[PAGES[id]];
    if (page) pages[id] = page.mount(pageContext);
  });
  /** How the app was opened: `?chat=` (the arc), `?tab=` (the page it opens at) and `single=1` (that page alone). */
  var opened = new URLSearchParams(window.location.search);
  var tabs = window.ArcLiveTabs.mount(
    function (id) {
      if (pages[id] && pages[id].shown) pages[id].shown();
      syncTruncated();
      saveView();
    },
    pages,
    { single: opened.get("single") === "1" },
  );
  // The tabs come first; the arc's name, live line and chooser follow them on the same row (pulse.css, `.c-head`).
  document.querySelector(".c-top").before(tabs.el);
  // One view alone under a host page's own tab row: the page keeps its gutter, so the view lines up with the row.
  if (tabs.single) document.documentElement.setAttribute("data-single", "");
  var head = document.querySelector(".c-head");
  head.after.apply(head, tabs.panels);
  // The page it was opened at shows from the first paint, before the arc is read. Retired `?tab=now` lands on Activity.
  var openedTab = opened.get("tab");
  var initialTab = openedTab === "now" ? "activity" : openedTab;
  if (initialTab) tabs.show(initialTab);
  var wantedView = null;
  if (window.PlayerOne && typeof window.PlayerOne.onShow === "function") {
    window.PlayerOne.onShow(function (view) {
      wantedView = view;
      tabs.show(view);
    });
  }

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

  /** Switches arc-only tabs on or off, toggles the standalone no-arc empty state, and refreshes the header title. */
  function applyHasArc(flag) {
    hasArc = !!flag;
    if (tabs && typeof tabs.setHasArc === "function") tabs.setHasArc(hasArc);
    if (hasArc && wantedView) tabs.show(wantedView);
    var showEmpty = !hasArc && !tabs.single;
    var emptyEl = byId("no-arc-empty");
    if (emptyEl) emptyEl.hidden = !showEmpty;
    var activityPanel = byId("panel-activity");
    if (activityPanel) {
      if (showEmpty) activityPanel.hidden = true;
      else if (tabs.current() === "activity") activityPanel.hidden = false;
    }
    if (window.PlayerOne && typeof window.PlayerOne.setCount === "function") {
      window.PlayerOne.setCount("arc", hasArc ? 1 : 0);
    }
    if (!hasArc) {
      var chooseBox = byId("choose");
      if (chooseBox) chooseBox.hidden = true;
    }
    byId("arc-title").textContent = headerTitle();
  }

  /**
   * The numbers on the row, from the last read and the pages as drawn: Tasks counts the tasks under way. Decisions has
   * none: it is the record of what was decided, and what waits on the operator is counted in the Inbox.
   */
  function recount() {
    var runningCount = last ? model.runningOf(last.tree, last.entries).length : 0;
    var tasksCount = hasArc && last ? (pages.tasks && pages.tasks.count ? pages.tasks.count() : runningCount) : 0;
    tabs.counts({
      tasks: tasksCount,
    });
    if (window.PlayerOne && typeof window.PlayerOne.setCount === "function") {
      window.PlayerOne.setCount("tasks", tasksCount);
    }
  }

  /** The view this app shows, as its address would carry it: the arc's chat and tab. Its place keeps it. */
  function saveView() {
    if (!gw || typeof gw.setView !== "function") return;
    var query = new URLSearchParams();
    if (chat) query.set("chat", chat);
    if (tabs.current() && tabs.current() !== tabs.defaultId) query.set("tab", tabs.current());
    if (tabs.single) query.set("single", "1");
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

  /** Shows the 300-chat tree limit notice only on tabs that read the tree (never Decisions). */
  function syncTruncated() {
    var el = byId("truncated");
    if (el) el.hidden = !(last && last.tree.truncated && tabs.current() !== "decisions");
  }

  /** Everything on the page from one read of the arc. */
  function draw(read, now) {
    var tree = read.tree;
    var top = tree.sessions[0];
    // The arc is named as its own chat is, never by an id (#261's names, and a lead's label as "Arc lead").
    arcName = model.nameOf(top, null, model.divisionNamesOf(tree));
    byId("arc-title").textContent = headerTitle();
    Object.keys(pages).forEach(function (id) {
      pages[id].update(read, now);
    });
    recount();
    syncTruncated();
    liveText(now);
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
    // Activity is project-scoped (not arc-scoped): any journal, session or division change in the project notifies it.
    if (
      change &&
      (change.what === "journal" || change.what === "session" || change.what === "division") &&
      pages.activity &&
      typeof pages.activity.onChanged === "function"
    ) {
      pages.activity.onChanged(change);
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

  /** Enters no-arc mode cleanly: hides arc-only tabs and timeline, clears stale arc state. */
  function enterNoArc() {
    var now = Date.now();
    last = null;
    rootKey = null;
    arcName = "";
    keys = {};
    applyHasArc(false);
    notice("");
    if (pages.activity && typeof pages.activity.update === "function") pages.activity.update(null, now);
    syncTruncated();
    liveText(now);
    if (tabs.current() === "activity" && pages.activity && typeof pages.activity.shown === "function") {
      pages.activity.shown();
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
      readArc();
    });
  }

  function onStatus(next) {
    status = next;
    liveText(Date.now());
    // Every time the connection comes up, the first time included: what changed while it was down was missed.
    if (next !== "connected") return;
    var active = tabs.current();
    if (active && pages[active] && typeof pages[active].shown === "function") pages[active].shown();
    load();
  }

  function syncContext(context) {
    currentContext = context || null;
    project = context ? context.projectId : null;
    allProjects = !!(context && context.allProjects === true);
    projectName = context && !allProjects && typeof context.projectName === "string" && context.projectName ? context.projectName : null;
  }

  /** The person switched project or toggled All projects: drop old arc state, and load the new scope. */
  function onContext(context) {
    if (!context) return;
    var nextAll = context.allProjects === true;
    var nextName = !nextAll && typeof context.projectName === "string" && context.projectName ? context.projectName : null;
    // The first snapshot the page sends is where the app starts, not a switch away from anything.
    if (project === null) {
      syncContext(context);
      byId("arc-title").textContent = headerTitle();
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
    keys = {};
    last = null;
    choiceList = [];
    notice("");
    syncTruncated();
    byId("arc-title").textContent = headerTitle();
    Object.keys(pages).forEach(function (id) {
      if (pages[id] && typeof pages[id].onProjectChange === "function") pages[id].onProjectChange(context);
    });
    if (gw && status === "connected") load();
  }

  function tick() {
    if (document.hidden) return;
    var now = Date.now();
    if (pages.activity && typeof pages.activity.step === "function") pages.activity.step(now, false);
    dom.retime(document, now);
    liveText(now);
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    var now = Date.now();
    if (pages.activity && typeof pages.activity.step === "function") pages.activity.step(now, true);
    dom.retime(document, now);
  });
  window.setInterval(tick, STEP_MS);

  var startArcBtn = byId("start-arc-btn");
  if (startArcBtn) {
    startArcBtn.addEventListener("click", function () {
      if (gw && typeof gw.open === "function") {
        gw.open("new-chat", "", { prompt: START_ARC_PROMPT, skills: START_ARC_SKILLS });
      }
    });
  }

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
      // A place that remembers a retired page (Now, Inbox, or an inbox entry) lands on its replacement and saves the
      // new view so it forgets the old tab. A tab only hidden for now (no arc) stays remembered.
      var known = window.ArcLiveTabs.TABS.some(function (tab) {
        return tab.id === openedTab;
      });
      if ((openedTab && !known) || opened.has("entry")) saveView();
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
