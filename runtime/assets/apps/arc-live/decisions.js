/*
 * The live arc's Decisions tab (the org view's part 10). At the top, every question an agent asked the operator
 * (`arc.needs`, the operator inbox), answered here exactly as on Now's Needs you: the same component
 * (`ArcLiveNeeds.titleLink` and `body`), so the same formatted question and context, the same buttons (the recommended
 * answer first, "N more", "Explain more"), the same box with Send for words of the person's own, the same words when an
 * answer cannot go, the same urgent question typed in its chat for the person to send, and an answered question
 * leaving with the list's own exit. Below, the arc's filed decisions
 * (`arc.records.list`, kind decision): the settled ones newest first, then those not decided yet. A decision's title
 * opens the chat that holds it, when the journal names one; the rest of its row opens it in place to why, who decided,
 * when, and what it replaces or was replaced by.
 *
 * The filed decisions are read when the tab is shown, and again on a read of the arc while it is shown, at most once a
 * minute (`records-read.js`); where they cannot be read one calm line says so. The feed sorts them and says which are
 * still open (A-1126-12): those are read whole, and the settled 24 at a time, from the tab shown, so a page of
 * thousands reads only what it draws. Nothing moves under the person: each
 * list holds what a read brings while the pointer or focus is on it, or anyone types (`dom.held`).
 */
(function () {
  "use strict";

  /** Settled rows shown at first, and how many more each press of its "N more" shows. */
  var SETTLED_STEP = 24;

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var needs = window.ArcLiveNeeds;
  var question = window.ArcLiveQuestion;
  var records = window.ArcLiveRecordsModel;
  var kit = window.ArcLiveRecordsRows;
  var h = dom.h;

  /** What the page says when the questions could not be read: never calm (Now's words, `needs.js`). */
  var UNREAD = "Questions for you could not be read. This is not an all clear: look in the bell.";
  /** The id of this page's copy of a question's title: Now's own copy is `need-<id>` (`needs.js`, titleLink). */
  var TITLE_PREFIX = "dc-need-";

  function idOf(item) {
    return item.id;
  }

  function keyOf(row) {
    return row.key;
  }

  function mount(ctx) {
    var last = null;
    var now = Date.now();
    var root = null;
    var questions = [];
    var unread = false;
    var applied = [];
    var byKey = new Map();
    var byId = new Map();
    var nodes = new Map();
    var expanded = new Set();

    /* What waits on the operator */
    var count = h("span", { class: "count tnum", hidden: true });
    var heading = h("h2", { id: "dc-wait-heading", tabindex: "-1" }, "Waiting on you");
    var list = h("ul", { class: "nlist", "aria-label": "Questions for you" });
    var calm = h("p", { class: "quiet rc-calm", hidden: true });
    var more = h("p", { class: "quiet rc-calm", hidden: true }, "More questions than this page shows.");
    var drawQuestions = dom.keyedList(list, {
      key: idOf,
      make: makeQuestion,
      update: function (row, item) {
        row._since = item.since;
        needs.resync(row, item);
      },
    });
    var held = dom.held(list, paintQuestions, idOf);
    var wait = h("section", { class: "rc-wait", "aria-labelledby": "dc-wait-heading", "data-n": "0" }, h("div", { class: "rc-wh" }, heading, count), held.pill, list, calm, more);

    /* What is settled, newest first, and what is filed and not decided yet */
    var note = h("p", { class: "quiet rc-note", role: "status", hidden: true });
    var settledCount = h("span", { class: "rc-n tnum" });
    var openCount = h("span", { class: "rc-n tnum" });
    var settledList = h("ul", { class: "rc-list", "aria-labelledby": "dc-h-settled" });
    var openList = h("ul", { class: "rc-list", "aria-labelledby": "dc-h-open" });
    var empty = h("p", { class: "quiet rc-empty", hidden: true });
    var spec = {
      key: keyOf,
      make: make,
      update: function (node, row) {
        nodes.set(row.key, node);
        node._set(row);
      },
    };
    var drawSettled = dom.keyedList(settledList, spec);
    var drawOpen = dom.keyedList(openList, spec);
    // Settled shows the newest `SETTLED_STEP`; a counted "N more" shows the next ones in place, a step at a time, so
    // no read ever draws a thousand rows at once (the Arc lead, 25 Nov 2026 17:58: Settled 1018 hung the page).
    var settledShown = SETTLED_STEP;
    var settledFold = h("button", { type: "button", class: "btn btn-outline btn-sm xr-fold rc-fold", hidden: true, "aria-expanded": "false" });
    settledFold.addEventListener("click", function () {
      // "N more" while some are not drawn; "Show fewer" once all are.
      asked = true;
      if (settledFold.getAttribute("aria-expanded") !== "true") {
        settledShown += SETTLED_STEP;
        // The next 24 from the feed; the rows read stay while it reads.
        settled.more();
      } else {
        settledShown = SETTLED_STEP;
        settled.reset();
        settled.read(true);
      }
      paint();
    });
    var settledTotal = 0;
    var settledPart = h("section", { class: "rc-sec", "data-section": "settled", hidden: true }, h("div", { class: "rc-sh" }, h("h2", { id: "dc-h-settled" }, "Settled"), settledCount), settledList, settledFold);
    var openPart = h("section", { class: "rc-sec", "data-section": "open", hidden: true }, h("div", { class: "rc-sh" }, h("h2", { id: "dc-h-open" }, "Not decided yet"), openCount), openList);
    /*
     * Where they are filed, as tabs, once the records come from more than one record repo (Frank, 26 Nov 2026 01:33,
     * the company's decisions beside the arc's: "can we group them please (tabs)"): All first, then each repo by how
     * many it holds, its name the click. A tab shows its own decisions as All does, newest first, 24 and "N more".
     */
    var sourceTab = "";
    var tabsKey = "";
    var srcTabs = h("div", { class: "tabs rc-srcs", role: "tablist", "aria-label": "Decisions by where they are filed", hidden: true });
    function chooseSource(repo) {
      if (sourceTab === repo) return;
      sourceTab = repo;
      settledShown = SETTLED_STEP;
      // A repo's tab reads that repo's settled alone, from its newest.
      asked = true;
      settled.reset();
      settled.read(true);
      paint();
    }
    function drawTabs(tabs) {
      var key = tabs
        .map(function (t) {
          return t.repo + "\u0000" + t.name + "\u0000" + t.count;
        })
        .join("\u0001");
      srcTabs.hidden = tabs.length < 3;
      if (key !== tabsKey) {
        tabsKey = key;
        srcTabs.textContent = "";
        tabs.forEach(function (t) {
          var tab = h("button", { type: "button", role: "tab", class: "tab", "data-repo": t.repo }, h("span", { class: "tab-name", "data-name": t.name }, t.name), " ", h("span", { class: "count quiet tnum" }, String(t.count)));
          tab.addEventListener("click", function () {
            chooseSource(t.repo);
          });
          tab.addEventListener("keydown", function (event) {
            var all = Array.prototype.slice.call(srcTabs.querySelectorAll('[role="tab"]'));
            var at = all.indexOf(tab);
            var next = event.key === "ArrowRight" ? all[(at + 1) % all.length] : event.key === "ArrowLeft" ? all[(at - 1 + all.length) % all.length] : event.key === "Home" ? all[0] : event.key === "End" ? all[all.length - 1] : null;
            if (!next) return;
            event.preventDefault();
            next.focus();
            next.click();
          });
          srcTabs.appendChild(tab);
        });
      }
      Array.prototype.forEach.call(srcTabs.querySelectorAll('[role="tab"]'), function (tab) {
        var on = tab.getAttribute("data-repo") === sourceTab;
        tab.setAttribute("aria-selected", on ? "true" : "false");
        tab.tabIndex = on ? 0 : -1;
      });
    }
    /**
     * The tabs: All, then each record repo by how many it holds, open and settled, as the feed counts them (the settled
     * from the last read of All's, the open from their own read); none with one repo or none.
     */
    function tabsOf(rows) {
      var by = new Map();
      function tab(repo) {
        var t = by.get(repo) || { repo: repo, name: names.get(repo) || repo.split("/").pop(), count: 0 };
        by.set(repo, t);
        return t;
      }
      Object.keys(allTotals).forEach(function (repo) {
        tab(repo).count += allTotals[repo];
      });
      rows.forEach(function (row) {
        if (row.source && row.group === "open") tab(row.source.repo).count += 1;
      });
      var list = Array.from(by.values()).sort(function (a, b) {
        return b.count - a.count || a.name.localeCompare(b.name);
      });
      if (list.length < 2) return [];
      var all = list.reduce(function (sum, t) {
        return sum + t.count;
      }, 0);
      return [{ repo: "", name: "All", count: all }].concat(list);
    }
    var box = h("div", { class: "rc-lists" }, srcTabs, settledPart, openPart);
    var hold = dom.held(
      box,
      function (rows) {
        applied = rows;
        paint();
      },
      keyOf,
    );
    var el = h("section", { class: "rc-page rc-decisions" }, wait, note, h("div", { class: "rc-held" }, hold.pill, box), empty);
    // The feed answers plain newest first (`order`), the open apart from the settled (`open`), each decision stamped
    // (A-1126-12). The questions are few and read whole; the settled are read 24 at a time, the tab's repo alone on a
    // repo's tab, and "N more" reads the next 24. The feed's own order (the asking arc's first) hid every other
    // division's newest (Frank, 26 Nov 2026 01:05: "the decisions all seem to be out of date").
    var undecided = window.ArcLiveRecordsRead.reader(ctx, "decision", isShown, draw, {
      params: function () {
        return { open: true, order: "newest" };
      },
    });
    // A read the person asked for (a tab, "N more", "Show fewer") is drawn when it comes, though the pointer is on the
    // list: holding it behind a pill would answer their own press with nothing. A read of the arc meanwhile still waits.
    var asked = false;
    function settledRead() {
      var now = asked;
      asked = false;
      draw(now);
    }
    var settled = window.ArcLiveRecordsRead.reader(ctx, "decision", isShown, settledRead, {
      page: SETTLED_STEP,
      params: function () {
        var params = { open: false, order: "newest" };
        if (sourceTab) params.repo = sourceTab;
        return params;
      },
    });
    // How many settled each repo holds, from the last read of All's, and each repo's shown name: a repo's tab reads
    // that repo alone and answers its own total only.
    var allTotals = {};
    var names = new Map();
    // The journal's last days, for the decisions it records while the records feed is not live.
    var journal = window.ArcLiveRecordsRead.journalReader(ctx, isShown, draw);

    function isShown() {
      return !el.hidden;
    }

    /** A question, drawn as Needs you draws one (`needs.js`): its title the way into the chat that asked, then the answer. */
    function makeQuestion(item) {
      var title = needs.titleLink(item, ctx.openChat);
      // Now draws the same question with the same id: this page's copy has its own.
      title.id = TITLE_PREFIX + item.id;
      var row = h(
        "li",
        { class: "ni" + (item.urgent ? " urgent" : "") },
        h("span", { class: "k", "aria-hidden": "true" }, dom.icon("question", 16)),
        h(
          "div",
          null,
          title,
          needs.body(item, {
            openLink: function (href) {
              question.openHref({ open: ctx.open }, href);
            },
            checkWorkspace: function (href) {
              return question.canOpenWorkspace(ctx.gw(), href);
            },
            send: function (text) {
              return needs.answerRequest(ctx.gw(), item.id, text);
            },
            draft: function (text) {
              ctx.openChat(item.sessionKey, "Answer to “" + item.note + "”: " + text);
            },
            explain: function () {
              return question.explainRequest(ctx.gw(), item.id);
            },
            done: function () {
              dismiss(item.id);
            },
          }),
        ),
      );
      row._since = item.since;
      return row;
    }

    /** The questions, or why there are none; drawn only when the hold lets it, so a box being typed in stays. */
    function paintQuestions(items) {
      drawQuestions(items);
      list.hidden = !items.length;
      calm.textContent = unread ? UNREAD : "Nothing waits on you.";
      calm.hidden = items.length > 0;
      ages();
    }

    function counted() {
      count.hidden = !questions.length;
      count.textContent = String(questions.length);
      wait.dataset.n = String(questions.length);
    }

    function ages() {
      Array.prototype.forEach.call(list.querySelectorAll("li.ni"), function (row) {
        var age = row.querySelector(".age");
        if (age && row._since) dom.setTime(age, row._since, now, "· ");
      });
    }

    /**
     * An answered question leaves at once, with the list's exit, before the next read confirms it has gone; a read held
     * meanwhile forgets it too. Focus, if it was on it, goes to the next question's title, else the heading.
     */
    function dismiss(id) {
      var at = questions.findIndex(function (item) {
        return item.id === id;
      });
      var title = document.getElementById(TITLE_PREFIX + id);
      var row = title && title.closest("li");
      var hadFocus = !!(row && row.contains(document.activeElement));
      questions = questions.filter(function (item) {
        return item.id !== id;
      });
      counted();
      held.drop(id);
      paintQuestions(questions);
      if (!hadFocus) return;
      var next = questions[Math.min(Math.max(at, 0), questions.length - 1)];
      var nextTitle = next && document.getElementById(TITLE_PREFIX + next.id);
      (nextTitle ? nextTitle.querySelector("button") : heading).focus();
    }

    function drawWaiting(read) {
      unread = !read.needs;
      questions = unread ? [] : model.needsOf(read.tree, read.needs.items, Date.now());
      counted();
      more.hidden = unread || !read.needs.truncated;
      held.update(questions);
    }

    function find(id) {
      return byId.get(id) || null;
    }

    /** Where the arc's decisions are filed, said while the page can only show the journal's. */
    var FILED_WHERE = "Decisions are filed in the arc's record repo, in its decisions folder.";

    /** Why a record repo's decisions are missing, by the method's code. */
    var MISSING_WHY = { not_found: "its repo was not found", protected_path: "its repo is in a protected folder", search_incomplete: "the search for its repo stopped short" };

    function drawNote() {
      var words = records.noteOf(settled.state(), "decision");
      if (words === records.FEED_LATER) words += " " + FILED_WHERE;
      // A record repo that could not be read, while the others were: one plain line each.
      var missing = settled.state().phase === "ok" ? settled.state().missing || [] : [];
      missing.forEach(function (m) {
        words += (words ? " " : "") + "The " + m.name + " decisions are not shown: " + (MISSING_WHY[m.code] || "they could not be read") + ".";
      });
      if (note.textContent !== words) note.textContent = words;
      note.hidden = !words;
    }

    function draw(now) {
      drawNote();
      if (!last) return;
      var entries = journal.state().phase === "ok" ? journal.state().entries : last.entries;
      var phase = settled.state().phase;
      // While the filed decisions are being read, no row shows: the journal's stood in for those seconds and were then
      // swapped for the files, a flash and a shift (A-1125-66). The loading line says what is happening; the journal's
      // show only once the feed has answered that it is refused or not there.
      if (phase === "none" || phase === "reading") {
        hold.update([], true);
        return;
      }
      var live = phase === "ok";
      var read = live ? settled.state() : null;
      if (read) {
        read.items.forEach(function (r) {
          if (r.source) names.set(r.source.repo, r.source.name);
        });
        if (!sourceTab) allTotals = read.totals || {};
      }
      // The open ones once their own read has answered; until then, none rather than a guess.
      var notYet = live && undecided.state().phase === "ok" ? undecided.state().items : [];
      notYet.forEach(function (r) {
        if (r.source) names.set(r.source.repo, r.source.name);
      });
      hold.update(records.decisionRows(last.tree, entries, live ? notYet.concat(read.items) : [], live), now === true);
    }

    function paint() {
      byKey = new Map();
      byId = new Map();
      applied.forEach(function (row) {
        byKey.set(row.key, row);
        byId.set(row.id, row);
      });
      var tabs = tabsOf(applied);
      if (!tabs.some(function (t) { return t.repo === sourceTab; })) sourceTab = "";
      drawTabs(tabs);
      // The rows of the tab chosen; a decision from the journal is filed nowhere, so it shows under All alone.
      var inTab = sourceTab
        ? applied.filter(function (row) {
            return row.source && row.source.repo === sourceTab;
          })
        : applied;
      var done = inTab.filter(function (row) {
        return row.group === "settled";
      });
      var open = inTab.filter(function (row) {
        return row.group === "open";
      });
      done.sort(records.newestFirst);
      open.sort(records.newestFirst);
      // How many are settled in the tab shown, as the feed counts them; the journal's stand-ins count themselves.
      var counted = settled.state().phase === "ok" && typeof settled.state().total === "number" ? settled.state().total : null;
      settledTotal = counted === null ? done.length : Math.max(counted, done.length);
      settledCount.textContent = String(settledTotal);
      openCount.textContent = String(open.length);
      settledPart.hidden = !done.length;
      openPart.hidden = !open.length;
      if (settledTotal <= SETTLED_STEP) settledShown = SETTLED_STEP;
      // What is filed and not drawn: the next 24 count only once the feed has answered them.
      var left = settledTotal - Math.min(settledShown, done.length);
      settledFold.hidden = settledTotal <= SETTLED_STEP;
      // The count of what is filed and not shown, then "Show fewer" once all of it is.
      settledFold.textContent = left > 0 ? left + " more" : "Show fewer";
      settledFold.setAttribute("aria-expanded", String(left <= 0));
      drawSettled(done.slice(0, settledShown));
      drawOpen(open);
      nodes.forEach(function (node, key) {
        if (!byKey.has(key)) nodes.delete(key);
      });
      if (wanted) settleWanted(done);
      var words = "";
      var feed = settled.state().phase;
      if ((feed === "refused" || feed === "unavailable") && !applied.length) words = "No decision in the journal's last " + window.ArcLiveRecordsRead.JOURNAL_DAYS + " days.";
      else if (feed === "ok" && !applied.length) words = "No decisions filed yet.";
      else if (feed === "ok" && !done.length) words = "Nothing filed is settled yet.";
      empty.textContent = words;
      empty.hidden = !words;
    }

    function make(row) {
      var node = kit.openRow({
        openChat: ctx.openChat,
        meta: metaOf,
        detail: fillDetail,
        toggled: function (item, open) {
          if (open) expanded.add(item.key);
          else expanded.delete(item.key);
        },
      });
      nodes.set(row.key, node);
      node._set(row);
      if (expanded.has(row.key)) node._open(true, false);
      return node;
    }

    /** When a decision was made: the journal's moment, or the day a filed record gives. */
    function whenOf(row) {
      if (row.at) return dom.time(row.at, Date.now());
      return row.date ? kit.day(row.date, Date.now()) : null;
    }

    /** A row's line: who decided it, with their face, its division and when. */
    function metaOf(row) {
      return [row.owner ? kit.person(row.owner, null, true) : null, row.division, whenOf(row), row.fromJournal ? "from the journal" : null];
    }

    /** The open row: why, who decided and when, its division, and what it replaces or was replaced by. */
    function fillDetail(detail, row) {
      var list = kit.fields([
        [row.group === "open" ? "Decides" : "Decided by", row.owner ? kit.person(row.owner, ctx.openChat, false) : null],
        ["Date", whenOf(row)],
        ["Division", row.division],
        ["Status", row.status],
        ["Replaces", row.replaces.length ? kit.related(row.replaces, find, reveal) : null],
        ["Replaced by", row.replacedBy.length ? kit.related(row.replacedBy, find, reveal) : null],
      ]);
      kit.swap(detail, [row.summary ? h("p", { class: "rc-text" }, row.summary) : null, list]);
    }

    /**
     * A decision another page links to (Activity's lines, A-1125-47): shown whole when it is listed, with its settled
     * group read as far as it takes, and given up on when the feed has no more to read. The page is on All, where every
     * repo's decisions are.
     */
    var wanted = null;
    function showDecision(key) {
      wanted = key;
      if (sourceTab) {
        chooseSource("");
        return;
      }
      paint();
    }

    /** Called by `paint` while a link waits: reveal it, show the settled rows up to it, or read the next 24. */
    function settleWanted(done) {
      var key = wanted;
      var at = done.findIndex(function (row) {
        return row.key === key;
      });
      if (at >= settledShown) {
        settledShown = Math.ceil((at + 1) / SETTLED_STEP) * SETTLED_STEP;
        paint();
        return;
      }
      if (byKey.has(key)) {
        wanted = null;
        reveal(key);
        return;
      }
      var phase = settled.state().phase;
      if (phase === "none" || phase === "reading") return;
      if (phase !== "ok" || !settled.more()) wanted = null;
    }

    /** Opens a listed decision the person asked for from a link, and brings it into view. */
    function reveal(key) {
      if (!byKey.has(key)) return;
      expanded.add(key);
      var node = nodes.get(key);
      if (!node || !node.isConnected) return;
      node._open(true, true);
      kit.bringIn(node);
    }

    function update(read, at) {
      if (read.tree.rootKey !== root) {
        root = read.tree.rootKey;
        expanded.clear();
        // Another arc: its own repos, from All.
        sourceTab = "";
        settledShown = SETTLED_STEP;
        allTotals = {};
        names = new Map();
      }
      undecided.forArc(root);
      settled.forArc(root);
      journal.forArc(root);
      last = read;
      now = at;
      drawWaiting(read);
      if (isShown()) {
        undecided.read(false);
        settled.read(false);
        journal.read(false);
      }
      draw();
    }

    function shown() {
      if (!last) return;
      undecided.read(true);
      settled.read(true);
      journal.read(true);
      draw();
      ages();
    }

    return { el: el, update: update, shown: shown, showDecision: showDecision };
  }

  window.ArcLiveDecisions = Object.freeze({ mount: mount });
})();
