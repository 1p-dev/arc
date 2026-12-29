/*
 * The live arc's Tasks tab (the org view's part 9): every task, running, waiting, blocked, open or done, with who holds
 * it, its division and when it last moved. The arc's filed tasks (`arc.records.list`, kind task) are merged with the
 * journal by task id (`records-model.js`): a record's latest journal entry gives its live state and who holds it now,
 * and a task the journal names that has no record shows too, "from the journal". A task's title opens the chat that
 * holds it; the rest of its row opens it in place to its record and its whole history (`journal.query` by task id,
 * superseded entries included). Done is folded away until asked for.
 *
 * The filed tasks are read when the tab is shown, and again on a read of the arc while it is shown, at most once a
 * minute (`records-read.js`). The feed says where each task's filed status puts it and counts each section
 * (A-1126-23), so the page reads a page at a time: the tasks the journal names and those filed waiting or blocked whole,
 * Open 24 at a time with "N more", and Done 24 at a time once it is unfolded. Search and Division ask the feed too. Where they cannot be read (a gateway that does not know the method yet, a project with no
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
  /** Open and Done rows read at a time, and how many more each press of "N more" reads. */
  var STEP = 24;
  /** The most record ids one read names: the feed's own most. */
  var MAX_IDS = 500;
  /** How long the search waits after the last key before it asks the feed. */
  var SEARCH_WAIT_MS = 300;
  /** Chats drawn under Running now at the top of Tasks. */
  var RUNNING_LENGTH = 6;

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
    var retryBtn = h("button", { type: "button", class: "btn btn-outline btn-sm rc-retry", hidden: true }, "Try again");
    var noteRow = h("div", { class: "rc-note-row", hidden: true }, note, retryBtn);
    retryBtn.addEventListener("click", function () {
      ask();
      readAll(true);
      draw(true);
    });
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
    var lists = window.ArcLiveLists;
    var running = lists && lists.mountRunning ? lists.mountRunning(ctx.openChat) : null;
    var holds = lists && lists.mountHolds ? lists.mountHolds(ctx.openChat) : null;
    var runningWrap = running ? h("div", { class: "tk-running", hidden: true }, running.el) : null;
    var holdsWrap = holds ? h("div", { class: "tk-holds", hidden: true }, holds.el) : null;
    var el = h(
      "section",
      { class: "rc-page rc-tasks" },
      runningWrap,
      holdsWrap,
      h("div", { class: "rc-tools" }, search, h("label", { class: "rc-pick" }, h("span", null, "Division"), division)),
      noteRow,
      h("div", { class: "rc-held" }, hold.pill, box),
      empty,
    );
    var recordsRead = window.ArcLiveRecordsRead;
    /** Record ids a link asked for that no read holds yet: the named read brings them, then the row opens. */
    var linked = new Set();
    var pendingReveal = null;
    // The words and the division chosen, as the feed takes them; journal rows are filtered in the page as well.
    function narrowed(params) {
      var words = search.value.trim();
      if (words) params.text = words;
      var id = division.value ? divisionIds.get(division.value) : "";
      if (id) params.division = id;
      return params;
    }
    // A read the person asked for (the next 24, Done unfolded, a search) is drawn when it comes, though the pointer is
    // on the list; a read of the arc meanwhile still waits (as Decisions does, A-1126-12).
    // Every read one press starts counts as asked for, while they come in.
    var ASKED_MS = 5000;
    var askedAt = 0;
    function ask() {
      askedAt = Date.now();
    }
    /** The search and division a read was asked with; its counts stand only while they still are (`countOf`). */
    function filterKey() {
      return search.value.trim() + "\u0000" + division.value;
    }
    /** The filters each reader last asked with, and those its answer on screen was asked with. */
    var lastAsked = new Map();
    var answeredFor = new Map();
    var named = recordsRead.reader(ctx, "task", wantsUnderWay, onAnswer, {
      params: function () {
        var ids = records.recordIdsNamedBy(last ? records.journalTaskIds(last.entries) : [], MAX_IDS);
        linked.forEach(function (id) {
          if (ids.length < MAX_IDS && ids.indexOf(id) < 0 && (!records.isQueryableRecordId || records.isQueryableRecordId(id))) ids.push(id);
        });
        return { ids: ids };
      },
    });
    var under = recordsRead.reader(ctx, "task", wantsUnderWay, onAnswer, {
      params: function () {
        lastAsked.set(under, filterKey());
        return narrowed({ section: ["waiting", "blocked"], order: "newest" });
      },
    });
    var open = recordsRead.reader(ctx, "task", isShown, onAnswer, {
      page: STEP,
      params: function () {
        lastAsked.set(open, filterKey());
        return narrowed({ section: ["open"], order: "newest" });
      },
    });
    var done = recordsRead.reader(ctx, "task", isShown, onAnswer, {
      page: STEP,
      params: function () {
        lastAsked.set(done, filterKey());
        return narrowed({ section: ["done"], order: "newest" });
      },
    });
    var readers = [named, under, open, done];
    function onAnswer() {
      readers.forEach(function (reader) {
        // Each reader's answer, once, as it comes: the one whose state changed since last seen.
        var state = reader.state();
        if (seenState.get(reader) === state) return;
        seenState.set(reader, state);
        if (state.phase === "ok") answeredFor.set(reader, lastAsked.get(reader) || filterKey());
      });
      draw(Date.now() - askedAt < ASKED_MS);
    }
    var seenState = new Map();
    /** Each division's name, as the choice shows it, to its id, as the feed takes it. */
    var divisionIds = new Map();
    function doneOpen() {
      return fold.getAttribute("aria-expanded") === "true";
    }
    /** Reads the filed tasks needed to count tasks under way (waiting, blocked, and journal-named records). */
    function readUnderWay(force) {
      var ids = records.recordIdsNamedBy(last ? records.journalTaskIds(last.entries) : [], MAX_IDS);
      if (isShown() || ids.length || linked.size) named.read(force);
      under.read(force);
    }
    /** Reads what the page shows: Done only while it is unfolded. */
    function readAll(force) {
      readUnderWay(force);
      open.read(force);
      if (doneOpen()) done.read(force);
    }
    /** The person changed what is asked for: Open and Done from their first 24 again, drawn when they come. */
    function askAgain() {
      ask();
      open.reset();
      done.reset();
      under.read(true);
      open.read(true);
      if (doneOpen()) done.read(true);
    }
    var searchTimer = null;
    search.addEventListener("input", function () {
      paint();
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        searchTimer = null;
        askAgain();
      }, SEARCH_WAIT_MS);
    });
    division.addEventListener("change", function () {
      paint();
      askAgain();
    });
    division.addEventListener("blur", function () {
      // paint() puts the divisions in, and shows the rows again should the chosen one have gone.
      if (divisionsLater) paint();
    });
    fold.addEventListener("click", function () {
      var opening = !doneOpen();
      setDone(opening, true);
      if (opening) {
        ask();
        done.read(true);
      }
    });
    /** "N more" under Open and under Done: the next 24 from the feed. */
    function moreButton(reader) {
      var button = h("button", { type: "button", class: "btn btn-outline btn-sm xr-fold tk-more", hidden: true });
      button.addEventListener("click", function () {
        ask();
        reader.more();
      });
      return button;
    }
    var openMore = moreButton(open);
    var doneMore = moreButton(done);
    parts.open.el.appendChild(openMore);
    parts.done.el.appendChild(doneMore);

    function keyOf(row) {
      return row.key;
    }

    function isShown() {
      return !el.hidden;
    }

    /** In single-tab host mode, keep waiting/blocked filed records fresh even while another tab is active so the host's Tasks count arrives on first load. */
    function wantsUnderWay() {
      return isShown() || !!(ctx.single && ctx.single());
    }

    function find(id) {
      return byKey.get("rec:" + id) || null;
    }

    /** The filed tasks every read brought, each once (a task the journal names is also in its section's read). */
    function filed() {
      var seen = new Set();
      var out = [];
      readers.forEach(function (reader) {
        var state = reader.state();
        if (!Array.isArray(state.items) || (reader === done && !doneOpen())) return;
        state.items.forEach(function (r) {
          var key = (r.source ? r.source.repo : "") + "\u0000" + r.id;
          if (seen.has(key)) return;
          seen.add(key);
          out.push(r);
        });
      });
      return out;
    }

    /** The calm line over the list: reading, why the filed tasks are not shown, or that some are not. */
    function drawNote() {
      var state = open.state();
      var words = records.noteOf(state, "task");
      if ((state.phase === "refused" || state.phase === "unavailable") && words !== records.FEED_LATER && !Array.isArray(state.items)) words += " " + JOURNAL_ONLY;
      // A status line says it again only when it changed.
      if (note.textContent !== words) note.textContent = words;
      note.hidden = !words;
      retryBtn.hidden = !records.canRetry(state);
      noteRow.hidden = note.hidden && retryBtn.hidden;
    }

    function draw(now) {
      drawNote();
      if (!last) return;
      var rows = filed();
      // A task a read holds names others ("Waits on T-…"): the named read brings each, for its title, once Tasks is shown.
      if (isShown()) {
        var have = new Set(
          rows.map(function (r) {
            return r.id;
          }),
        );
        var more = records.idsRecordsName(rows).filter(function (id) {
          return !have.has(id) && !linked.has(id);
        });
        if (more.length) {
          more.forEach(function (id) {
            linked.add(id);
          });
          named.read(true);
        }
      }
      hold.update(records.taskRows(last.tree, last.entries, rows), now === true);
    }

    /**
     * How many tasks Open or Done holds: the feed's count of tasks filed there, less those the journal put elsewhere,
     * plus those it put there from elsewhere (and the journal's own). The rows the page holds are counted as they are.
     */
    function countOf(section, rows) {
      // Every section's read counts all sections: Open's, always read, counts Done too, folded or not.
      var reader = open;
      var state = reader.state();
      var shown = rows.filter(function (row) {
        return row.section === section;
      });
      // A count asked with other words or another division than now shows what it was asked: the rows count until the
      // read asked with these comes.
      if (!Array.isArray(state.items) || !state.sections || answeredFor.get(reader) !== filterKey()) return shown.length;
      var filedThere = state.sections[section] || 0;
      var namedState = named.state();
      var moved = Array.isArray(namedState.items) ? namedState.items : [];
      var out = moved.filter(function (r) {
        var row = byKey.get("rec:" + r.id);
        return r.section === section && row && row.section !== section;
      }).length;
      var into = shown.filter(function (row) {
        return !row.id || !row.filed || filedSectionOf(row) !== section;
      }).length;
      return Math.max(shown.length, filedThere - out + into);
    }
    /** The section a row's record was filed in, as the feed stamped it. */
    function filedSectionOf(row) {
      var record = null;
      readers.forEach(function (reader) {
        var state = reader.state();
        if (record || !Array.isArray(state.items)) return;
        record = state.items.find(function (r) {
          return r.id === row.id;
        });
      });
      return record ? record.section : "";
    }

    /** The division choice, from every row's division; rebuilt only when that set changes, keeping what was chosen. */
    var divisionsSeen = "";
    /** Whether the divisions changed while the choice had focus, to be put in once it loses it. */
    var divisionsLater = false;
    function drawDivisions() {
      var names = [];
      // Every division the files hold, as the feed counts them, by the name the rows show; then the journal's places.
      var counted = Array.isArray(open.state().items) ? open.state().divisions || {} : {};
      Object.keys(counted).forEach(function (id) {
        var name = records.divisionName(index.names, id);
        if (!name) return;
        divisionIds.set(name, id);
        if (names.indexOf(name) < 0) names.push(name);
      });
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
        // Open and Done count what the feed holds, not only what is read; the rest count their rows.
        var n = id === "open" || id === "done" ? countOf(id, visible) : list.length;
        part.el.hidden = !n;
        part.count.textContent = String(n);
        part.draw(list);
      });
      // "N more" under Open, and under Done once unfolded: what the feed holds past what is read.
      [
        [open, openMore, true],
        [done, doneMore, doneOpen()],
      ].forEach(function (pair) {
        var state = pair[0].state();
        var current = answeredFor.get(pair[0]) === filterKey();
        var left = current && Array.isArray(state.items) && typeof state.total === "number" ? state.total - state.items.length : 0;
        pair[1].hidden = !pair[2] || left <= 0;
        pair[1].textContent = left + " more";
      });
      // A row that left the arc's tasks is forgotten; one a filter hides is made again when it is let through.
      nodes.forEach(function (node, key) {
        if (!byKey.has(key)) nodes.delete(key);
      });
      if (fold.getAttribute("aria-expanded") !== "true") fold.textContent = "Show " + parts.done.count.textContent + " done";
      // The tab's number follows what this page now holds.
      if (ctx.recount) ctx.recount();
      // A linked task the named read has now brought opens.
      if (pendingReveal && byKey.has(pendingReveal)) window.setTimeout(reveal.bind(null, pendingReveal), 0);
      var openState = open.state();
      var phase = openState.phase;
      var words = "";
      if (!applied.length && phase === "ok") words = "No task is filed yet, and the journal names none.";
      else if (!applied.length && (phase === "refused" || (phase === "unavailable" && !Array.isArray(openState.items)))) words = "The journal names no task yet.";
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
      if (!row) {
        // A task no read holds yet: the named read brings it, and it opens then.
        if (key.indexOf("rec:") !== 0) return;
        linked.add(key.slice(4));
        pendingReveal = key;
        ask();
        named.read(true);
        return;
      }
      pendingReveal = null;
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
        linked.clear();
        pendingReveal = null;
        divisionIds = new Map();
      }
      readers.forEach(function (reader) {
        reader.forArc(root);
      });
      last = read;
      now = at;
      index = model.indexTree(read.tree);
      if (running && runningWrap) {
        runningWrap.hidden = false;
        running.update(model.runningOf(read.tree, read.entries), RUNNING_LENGTH, at);
      }
      if (holds && holdsWrap) {
        holdsWrap.hidden = false;
        holds.update(model.holdsOf(read.tree, read.waiting ? read.waiting.items : []), at);
      }
      if (isShown()) readAll(false);
      else if (wantsUnderWay()) readUnderWay(false);
      draw();
    }

    function onProjectChange() {
      last = null;
      root = null;
      readers.forEach(function (r) { r.forArc(null); });
      if (runningWrap) runningWrap.hidden = true;
      if (holdsWrap) holdsWrap.hidden = true;
    }

    function shown() {
      if (!last) return;
      readAll(true);
      draw();
    }

    return {
      el: el,
      update: update,
      onProjectChange: onProjectChange,
      shown: shown,
      showTask: reveal,
      count: function () {
        return active;
      },
    };
  }

  window.ArcLiveTasks = Object.freeze({ mount: mount });
})();
