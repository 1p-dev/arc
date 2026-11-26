/*
 * The live arc's Decisions tab (the org view's part 10). At the top, every question an agent asked the operator
 * (`arc.needs`, the operator inbox), answered here exactly as on Now's Needs you: the same component
 * (`ArcLiveNeeds.answerBox` and `titleLink`), so the same choices as buttons, the same box with Send for words of the
 * person's own, the same words when an answer cannot go, the same urgent question typed in its chat for the person to
 * send, and an answered question leaving with the list's own exit. Below, the arc's filed decisions
 * (`arc.records.list`, kind decision): the settled ones newest first, then those not decided yet. A decision's title
 * opens the chat that holds it, when the journal names one; the rest of its row opens it in place to why, who decided,
 * when, and what it replaces or was replaced by.
 *
 * The filed decisions are read when the tab is shown, and again on a read of the arc while it is shown, at most once a
 * minute (`records-read.js`); where they cannot be read one calm line says so. Nothing moves under the person: each
 * list holds what a read brings while the pointer or focus is on it, or anyone types (`dom.held`).
 */
(function () {
  "use strict";

  /** Settled rows shown at first, and how many more each press of its "N more" shows. */
  var SETTLED_STEP = 24;

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var needs = window.ArcLiveNeeds;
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
      settledShown = settledShown < settledTotal ? settledShown + SETTLED_STEP : SETTLED_STEP;
      paint();
    });
    /** Whether the files hold more decisions than the page has read. */
    function filedTruncated() {
      return reader.state().phase === "ok" && reader.state().truncated === true;
    }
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
      paint();
    }
    function drawTabs(tabs) {
      var key = tabs
        .map(function (t) {
          return t.repo + "\u0000" + t.name + "\u0000" + t.count + (t.more ? "+" : "");
        })
        .join("\u0001");
      srcTabs.hidden = tabs.length < 3;
      if (key !== tabsKey) {
        tabsKey = key;
        srcTabs.textContent = "";
        tabs.forEach(function (t) {
          var tab = h("button", { type: "button", role: "tab", class: "tab", "data-repo": t.repo }, h("span", { class: "tab-name", "data-name": t.name }, t.name), " ", h("span", { class: "count quiet tnum" }, t.count + (t.more ? "+" : "")));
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
    /** The tabs for the rows read: All, then each record repo by how many it holds; none with one repo or none. */
    function tabsOf(rows) {
      var by = new Map();
      rows.forEach(function (row) {
        if (!row.source) return;
        var t = by.get(row.source.repo) || { repo: row.source.repo, name: row.source.name, count: 0, more: false };
        t.count += 1;
        by.set(row.source.repo, t);
      });
      var totals = reader.state().phase === "ok" ? reader.state().totals || {} : {};
      var list = Array.from(by.values()).sort(function (a, b) {
        return b.count - a.count || a.name.localeCompare(b.name);
      });
      list.forEach(function (t) {
        t.more = typeof totals[t.repo] === "number" && totals[t.repo] > t.count;
      });
      if (list.length < 2) return [];
      return [{ repo: "", name: "All", count: rows.length, more: filedTruncated() }].concat(list);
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
    // The method's most (1000): it answers the asking arc's own division first, all of it, and only then the others
    // newest first, so a short read missed tonight's decisions of every other division (Frank, 26 Nov 2026 01:05: "the
    // decisions all seem to be out of date"). The page sorts what it read newest first and draws 24 at a time. Each record
    // repo that read cut short is read again alone, so the Company tab never loses its decisions to Arc's.
    var reader = window.ArcLiveRecordsRead.reader(ctx, "decision", isShown, draw, null, true);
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
          item.context ? h("p", { class: "ctx" }, item.context) : null,
          h(
            "div",
            { class: "meta" },
            h("span", { class: "who" }, dom.face(dom.agentOfKey(item.sessionKey), item.who, 18), item.who),
            item.division ? h("span", { class: "dv" }, "· " + item.division) : null,
            h("time", { class: "tnum age" }),
            item.urgent ? h("span", { class: "chip urgent" }, "Urgent") : null,
          ),
          needs.answerBox(item, {
            send: function (text) {
              return needs.answerRequest(ctx.gw(), item.id, text);
            },
            draft: function (text) {
              ctx.openChat(item.sessionKey, "Answer to “" + item.note + "”: " + text);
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
      var words = records.noteOf(reader.state(), "decision");
      if (words === records.FEED_LATER) words += " " + FILED_WHERE;
      // A record repo that could not be read, while the others were: one plain line each.
      var missing = reader.state().phase === "ok" ? reader.state().missing || [] : [];
      missing.forEach(function (m) {
        words += (words ? " " : "") + "The " + m.name + " decisions are not shown: " + (MISSING_WHY[m.code] || "they could not be read") + ".";
      });
      if (note.textContent !== words) note.textContent = words;
      note.hidden = !words;
    }

    function draw() {
      drawNote();
      if (!last) return;
      var entries = journal.state().phase === "ok" ? journal.state().entries : last.entries;
      var phase = reader.state().phase;
      // While the filed decisions are being read, no row shows: the journal's stood in for those seconds and were then
      // swapped for the files, a flash and a shift (A-1125-66). The loading line says what is happening; the journal's
      // show only once the feed has answered that it is refused or not there.
      if (phase === "none" || phase === "reading") {
        hold.update([], true);
        return;
      }
      var live = phase === "ok";
      hold.update(records.decisionRows(last.tree, entries, live ? reader.state().items : [], live));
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
      var settled = inTab.filter(function (row) {
        return row.group === "settled";
      });
      var open = inTab.filter(function (row) {
        return row.group === "open";
      });
      settled.sort(records.newestFirst);
      open.sort(records.newestFirst);
      settledCount.textContent = settled.length + (!sourceTab && filedTruncated() ? "+" : "");
      openCount.textContent = String(open.length);
      settledPart.hidden = !settled.length;
      openPart.hidden = !open.length;
      settledTotal = settled.length;
      if (settledTotal <= SETTLED_STEP) settledShown = SETTLED_STEP;
      var left = settledTotal - settledShown;
      settledFold.hidden = settledTotal <= SETTLED_STEP;
      // The count of what is read and not shown, then "Show fewer" once all of it is.
      settledFold.textContent = left > 0 ? left + " more" : "Show fewer";
      settledFold.setAttribute("aria-expanded", String(left <= 0));
      drawSettled(settled.slice(0, settledShown));
      drawOpen(open);
      nodes.forEach(function (node, key) {
        if (!byKey.has(key)) nodes.delete(key);
      });
      var words = "";
      var feed = reader.state().phase;
      if ((feed === "refused" || feed === "unavailable") && !applied.length) words = "No decision in the journal's last " + window.ArcLiveRecordsRead.JOURNAL_DAYS + " days.";
      else if (reader.state().phase === "ok" && !applied.length) words = "No decisions filed yet.";
      else if (reader.state().phase === "ok" && !settled.length) words = "Nothing filed is settled yet.";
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
      }
      reader.forArc(root);
      journal.forArc(root);
      last = read;
      now = at;
      drawWaiting(read);
      if (isShown()) {
        reader.read(false);
        journal.read(false);
      }
      draw();
    }

    function shown() {
      if (!last) return;
      reader.read(true);
      journal.read(true);
      draw();
      ages();
    }

    return { el: el, update: update, shown: shown };
  }

  window.ArcLiveDecisions = Object.freeze({ mount: mount });
})();
