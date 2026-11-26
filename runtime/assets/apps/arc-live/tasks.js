/*
 * The live arc's Tasks tab (the org view's part 9): every task, running, waiting, blocked, open or done, with who holds
 * it, its division and when it last moved. The arc's filed tasks (`arc.records.list`, kind task) are merged with the
 * journal by task id (`records-model.js`): a record's latest journal entry gives its live state and who holds it now,
 * and a task the journal names that has no record shows too, "from the journal". A task's title opens the chat that
 * holds it; the rest of its row opens it in place to its record and its whole history (`journal.query` by task id,
 * superseded entries included). Done is folded away until asked for.
 *
 * The filed tasks are read when the tab is shown, and again on a read of the arc while it is shown, at most once a
 * minute (`records-read.js`). Where they cannot be read (a gateway that does not know the method yet, a project with no
 * record repo) one calm line says so, and the list is what the journal says. Nothing moves under the person: what a
 * read brings waits while the pointer or focus is on the list, or anyone types (`dom.held`).
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var records = window.ArcLiveRecordsModel;
  var kit = window.ArcLiveRecordsRows;
  var h = dom.h;

  var SECTION_NAMES = { running: "Running", waiting: "Waiting", blocked: "Blocked", open: "Open", done: "Done" };
  /** A task's history: the most entries read for each of its task ids, and the most task ids read for one row. */
  var HISTORY_LIMIT = 100;
  var HISTORY_IDS = 6;
  var JOURNAL_ONLY = "The list is what the journal says.";

  function mount(ctx) {
    var last = null;
    var now = Date.now();
    var root = null;
    var index = model.indexTree(null);
    /** The rows the held list last let through; the filters and Done's fold draw from these at once. */
    var applied = [];
    var active = 0;
    var byKey = new Map();
    var titles = new Map();
    var nodes = new Map();
    var expanded = new Set();
    var histories = new Map();

    var search = h("input", { type: "search", class: "rc-search", placeholder: "Search tasks", "aria-label": "Search tasks", autocomplete: "off", spellcheck: "false" });
    var division = h("select", null, h("option", { value: "" }, "All divisions"));
    var note = h("p", { class: "quiet rc-note", role: "status", hidden: true });
    var box = h("div", { class: "rc-lists" });
    var empty = h("p", { class: "quiet rc-empty", hidden: true });
    var fold = h("button", { type: "button", class: "btn btn-outline btn-sm rc-fold", "aria-expanded": "false", "aria-controls": "tk-rows-done" });
    var parts = {};
    records.SECTIONS.forEach(function (id) {
      var count = h("span", { class: "rc-n tnum" });
      var list = h("ul", { class: "rc-list", id: "tk-rows-" + id, "aria-labelledby": "tk-h-" + id, hidden: id === "done" });
      var el = h("section", { class: "rc-sec", "data-section": id, hidden: true }, h("div", { class: "rc-sh" }, h("h2", { id: "tk-h-" + id }, SECTION_NAMES[id]), count, id === "done" ? fold : null), list);
      box.appendChild(el);
      parts[id] = { el: el, count: count, list: list, draw: dom.keyedList(list, { key: keyOf, make: make, update: function (node, row) {
        nodes.set(row.key, node);
        node._set(row);
      } }) };
    });
    var hold = dom.held(
      box,
      function (rows) {
        applied = rows;
        paint();
      },
      keyOf,
    );
    var el = h(
      "section",
      { class: "rc-page rc-tasks" },
      h("div", { class: "rc-tools" }, search, h("label", { class: "rc-pick" }, h("span", null, "Division"), division)),
      note,
      h("div", { class: "rc-held" }, hold.pill, box),
      empty,
    );
    var reader = window.ArcLiveRecordsRead.reader(ctx, "task", isShown, draw);
    search.addEventListener("input", paint);
    division.addEventListener("change", paint);
    division.addEventListener("blur", function () {
      // paint() puts the divisions in, and shows the rows again should the chosen one have gone.
      if (divisionsLater) paint();
    });
    fold.addEventListener("click", function () {
      setDone(fold.getAttribute("aria-expanded") !== "true", true);
    });

    function keyOf(row) {
      return row.key;
    }

    function isShown() {
      return !el.hidden;
    }

    function find(id) {
      return byKey.get("rec:" + id) || null;
    }

    function filed() {
      var state = reader.state();
      return state.phase === "ok" ? state.items : [];
    }

    /** The calm line over the list: reading, why the filed tasks are not shown, or that some are not. */
    function drawNote() {
      var state = reader.state();
      var words = records.noteOf(state, "task");
      if ((state.phase === "refused" || state.phase === "unavailable") && words !== records.FEED_LATER) words += " " + JOURNAL_ONLY;
      // A status line says it again only when it changed.
      if (note.textContent !== words) note.textContent = words;
      note.hidden = !words;
    }

    function draw() {
      drawNote();
      if (last) hold.update(records.taskRows(last.tree, last.entries, filed()));
    }

    /** The division choice, from every row's division; rebuilt only when that set changes, keeping what was chosen. */
    var divisionsSeen = "";
    /** Whether the divisions changed while the choice had focus, to be put in once it loses it. */
    var divisionsLater = false;
    function drawDivisions() {
      var names = [];
      applied.forEach(function (row) {
        var place = row.place || row.division;
        if (place && names.indexOf(place) < 0) names.push(place);
      });
      names.sort(function (a, b) {
        return a.localeCompare(b);
      });
      var seen = names.join("\u0000");
      if (seen === divisionsSeen) return;
      // Never rebuilt under the person choosing: it waits for them to leave it (Frank, 26 Nov 2026 09:31).
      if (document.activeElement === division) {
        divisionsLater = true;
        return;
      }
      divisionsLater = false;
      divisionsSeen = seen;
      var chosen = division.value;
      division.textContent = "";
      division.appendChild(h("option", { value: "" }, "All divisions"));
      names.forEach(function (name) {
        division.appendChild(h("option", { value: name }, name));
      });
      division.value = names.indexOf(chosen) >= 0 ? chosen : "";
    }

    function matches(row) {
      var words = search.value.trim().toLowerCase();
      if (division.value && (row.place || row.division) !== division.value) return false;
      if (!words) return true;
      return [row.title, row.holder && row.holder.name, row.owner && row.owner.name].some(function (text) {
        return !!text && text.toLowerCase().indexOf(words) >= 0;
      });
    }

    function setDone(open, animate) {
      fold.setAttribute("aria-expanded", open ? "true" : "false");
      fold.textContent = open ? "Hide done" : "Show " + parts.done.count.textContent + " done";
      if (animate) dom.reveal(parts.done.list, open);
      else parts.done.list.hidden = !open;
    }

    /** The sections from the rows held last, through the filters: the person's own changes draw at once. */
    function paint() {
      byKey = new Map();
      titles = new Map();
      applied.forEach(function (row) {
        byKey.set(row.key, row);
        if (row.id) titles.set(row.id, row.title);
      });
      drawDivisions();
      // The tab's number: the tasks under way (running, waiting or blocked), whatever the filters show.
      active = applied.filter(function (row) {
        return row.section === "running" || row.section === "waiting" || row.section === "blocked";
      }).length;
      var visible = applied.filter(matches);
      records.SECTIONS.forEach(function (id) {
        var part = parts[id];
        var list = visible
          .filter(function (row) {
            return row.section === id;
          })
          .sort(records.byMoved);
        part.el.hidden = !list.length;
        part.count.textContent = String(list.length);
        part.draw(list);
      });
      // A row that left the arc's tasks is forgotten; one a filter hides is made again when it is let through.
      nodes.forEach(function (node, key) {
        if (!byKey.has(key)) nodes.delete(key);
      });
      if (fold.getAttribute("aria-expanded") !== "true") fold.textContent = "Show " + parts.done.count.textContent + " done";
      // The tab's number follows what this page now holds.
      if (ctx.recount) ctx.recount();
      var phase = reader.state().phase;
      var words = "";
      if (!applied.length && phase === "ok") words = "No task is filed yet, and the journal names none.";
      else if (!applied.length && (phase === "refused" || phase === "unavailable")) words = "The journal names no task yet.";
      else if (applied.length && !visible.length) words = "No task matches.";
      empty.textContent = words;
      empty.hidden = !words;
    }

    function make(row) {
      var node = kit.openRow({
        openChat: ctx.openChat,
        meta: metaOf,
        detail: fillDetail,
        toggled: function (item, open) {
          if (!open) return expanded.delete(item.key);
          expanded.add(item.key);
          wantHistory(item, true);
        },
      });
      nodes.set(row.key, node);
      node._set(row);
      if (expanded.has(row.key)) node._open(true, false);
      return node;
    }

    /** A row's line: who holds it (else who owns it), its division, when it last moved or was raised. */
    function metaOf(row) {
      var who = row.holder || row.owner;
      return [
        who ? kit.person(who, null, true) : null,
        row.division,
        row.movedAt ? dom.time(row.movedAt, now, "moved ") : row.date ? "raised " + kit.day(row.date) : null,
        row.fromJournal ? "from the journal" : null,
      ];
    }

    /** The open row: its record's summary and fields, then its history, kept apart so a new history keeps the rest. */
    function fillDetail(detail, row) {
      if (!detail._body) {
        detail._body = h("div", { class: "rc-body" });
        detail._history = h("div", { class: "rc-hist" });
        detail.appendChild(detail._body);
        detail.appendChild(detail._history);
      }
      var list = kit.fields([
        ["Held by", row.holder ? kit.person(row.holder, ctx.openChat, false) : null],
        ["Last said", row.said ? [row.said, h("span", { class: "rc-at tnum" }, " · ", dom.time(row.movedAt, now))] : null],
        ["Owner", row.owner ? row.owner.name : null],
        ["Division", row.division],
        ["Filed as", row.filed && row.filed !== row.status ? row.filed : null],
        ["Raised", row.date ? kit.day(row.date) : null],
        ["Part of", row.partOf ? kit.related([row.partOf], find, reveal) : null],
        ["Waits on", row.waitsOn],
        ["Blocked by", row.blockedBy],
        ["Task", row.taskName],
      ]);
      kit.swap(detail._body, [row.summary ? h("p", { class: "rc-text" }, row.summary) : null, list]);
      drawHistory(detail._history, row);
    }

    /** Reads an open row's history when it has none, or its latest entry changed; one that failed, on a new open. */
    function wantHistory(row, retry) {
      var had = histories.get(row.key);
      if (had && had.phase === "reading") return;
      if (had && had.phase === "failed" && !retry) return;
      if (had && had.phase === "ok" && had.movedAt === row.movedAt) return;
      readHistory(row);
    }

    /** Every journal entry of the task, by each task id it goes by, superseded ones included, newest first. */
    function readHistory(row) {
      var had = histories.get(row.key);
      var mine = { movedAt: row.movedAt, phase: "reading", entries: had ? had.entries : [], partial: false, more: false };
      histories.set(row.key, mine);
      var gw = ctx.gw();
      var chat = ctx.chat();
      if (!gw || !chat) {
        mine.phase = "failed";
        return;
      }
      Promise.all(
        row.taskIds.slice(0, HISTORY_IDS).map(function (taskId) {
          return Promise.resolve()
            .then(function () {
              return gw.request("journal.query", { sessionKey: chat, scope: "tree", taskId: taskId, history: true, limit: HISTORY_LIMIT });
            })
            .then(
              function (res) {
                var payload = res && res.ok === true ? res.payload || {} : null;
                if (!payload || payload.ok === false || !Array.isArray(payload.entries)) return { ok: false };
                // The journal matches the id exactly: an entry of another task is not this one's.
                var entries = payload.entries.filter(function (e) {
                  return e && e.taskId === taskId;
                });
                return { ok: true, entries: entries, more: !!payload.nextCursor };
              },
              function () {
                return { ok: false };
              },
            );
        }),
      ).then(function (answers) {
        // A later read of this row, or another arc, took its place.
        if (histories.get(row.key) !== mine) return;
        var seen = new Set();
        var entries = [];
        var failed = 0;
        answers.forEach(function (got) {
          if (!got.ok) return (failed += 1);
          if (got.more) mine.more = true;
          got.entries.forEach(function (e) {
            if (seen.has(e.id)) return;
            seen.add(e.id);
            entries.push(e);
          });
        });
        entries.sort(function (a, b) {
          return b.at - a.at;
        });
        mine.phase = failed && !entries.length ? "failed" : "ok";
        mine.entries = entries;
        mine.partial = failed > 0;
        var node = nodes.get(row.key);
        if (node && node.isConnected) node._refresh();
      });
    }

    function drawHistory(box, row) {
      var had = histories.get(row.key);
      var entries = had ? had.entries : [];
      var words = "";
      if (!had || (had.phase === "reading" && !entries.length)) words = "Reading its history…";
      else if (had.phase === "failed") words = "Its history could not be read.";
      else if (!entries.length) words = "No journal entry names this task yet.";
      else if (had.partial) words = "Some of its history could not be read.";
      else if (had.more) words = "Older entries are not shown.";
      kit.swap(box, [
        h("h4", { class: "rc-hh" }, "History"),
        entries.length ? h("ol", { class: "rc-hlist", "aria-label": "History, newest first" }, entries.map(historyRow)) : null,
        words ? h("p", { class: "quiet" }, words) : null,
      ]);
    }

    /** One entry of a task's history: who wrote it, with their face and the way into their chat, when, and its note. */
    function historyRow(e) {
      var status = typeof e.status === "string" ? e.status : "";
      var who = { name: model.nameOf(index.sessions.get(e.sessionKey), e, index.names), sessionKey: e.sessionKey };
      return h(
        "li",
        { class: "rc-he" },
        h("div", { class: "rc-hm" }, kit.joined([kit.person(who, ctx.openChat, false), dom.setTime(h("time", { class: "tnum" }), e.at, now), records.STATUS_WORDS[status] || status])),
        h("p", { class: "rc-hn" }, records.readable(e.note, titles, index.names)),
      );
    }

    /** Shows a listed task the person asked for from a link: the filters let it through, Done opens, its row opens. */
    function reveal(key) {
      var row = byKey.get(key);
      if (!row) return;
      if (!matches(row)) {
        search.value = "";
        division.value = "";
      }
      if (row.section === "done" && fold.getAttribute("aria-expanded") !== "true") setDone(true, false);
      expanded.add(key);
      paint();
      var node = nodes.get(key);
      if (!node || !node.isConnected) return;
      node._open(true, true);
      wantHistory(row, true);
      kit.bringIn(node);
    }

    function update(read, at) {
      if (read.tree.rootKey !== root) {
        // Another arc: what was open and read here was the old one's.
        root = read.tree.rootKey;
        expanded.clear();
        histories.clear();
      }
      reader.forArc(root);
      last = read;
      now = at;
      index = model.indexTree(read.tree);
      if (isShown()) reader.read(false);
      draw();
    }

    function shown() {
      if (!last) return;
      reader.read(true);
      draw();
    }

    return { el: el, update: update, shown: shown, count: function () {
      return active;
    } };
  }

  window.ArcLiveTasks = Object.freeze({ mount: mount });
})();
