/*
 * The live arc's Activity tab:
 *
 * - At the top (when the project has an arc): "The arc, over time" (`lanes.js`), the 30-minute division timeline with
 *   marks and task threads.
 * - Default view: a calm, project-scoped activity feed matching the approved mockup. One line per task updated in
 *   place, grouped by day, with a fixed verb set, filed task titles (with the journal headline as expandable grey
 *   detail), lead milestones, pending operator asks from `arc.needs`, and "You decided" from filed decisions (plus a
 *   pure seam for settled inbox rows once the runtime's project-scoped inbox history lands). Never filters on `arc` or
 *   `sessionKey`. Holds incoming updates while the pointer is on the list, focus is inside, anyone is typing, or the
 *   page is scrolled away from the top (`dom.held` with `scrollHold: true`).
 * - Quiet "Show everything" switch (off by default): switches to the full project journal log (`history: true,
 *   runtime: true`) with status, division, person, kind, notable and text filters for debugging.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var timeline = window.ArcLiveTimeline;
  var reads = window.ArcLiveReads;
  var act = window.ArcLiveActivityModel;
  var h = dom.h;
  /** The pause in typing after which a full-log search reads; Enter reads at once. */
  var SEARCH_DELAY_MS = 300;
  /** Debounce for project-wide `arc.changed` refreshes. */
  var CHANGED_DELAY_MS = 400;
  /** Cap for `arc.records.list` `ids` lookups, matching `ARC_RECORDS_MAX_IDS`. */
  var MAX_TASK_IDS = 500;

  /**
   * A select whose options come from the tree. While it has focus they are not replaced: they wait for blur.
   */
  function picker(label, onPick) {
    var select = h("select", { class: "act-sel", "aria-label": label });
    var names = {};
    var drawn = "";
    var options = [];
    var waiting = false;
    function set(next, value) {
      options = next;
      next.forEach(function (o) {
        names[o.value] = o.name;
      });
      var known = next.some(function (o) {
        return o.value === value;
      });
      var list = known ? next : next.concat([{ value: value, name: names[value] || "" }]);
      var want = JSON.stringify([list, value]);
      if (want === drawn) return;
      if (document.activeElement === select) {
        waiting = true;
        return;
      }
      waiting = false;
      drawn = want;
      select.textContent = "";
      list.forEach(function (o) {
        select.appendChild(h("option", { value: o.value }, o.name));
      });
      select.value = value;
    }
    select.addEventListener("change", function () {
      onPick(select.value);
    });
    select.addEventListener("blur", function () {
      if (waiting) set(options, select.value);
    });
    return {
      el: select,
      set: set,
      value: function (value) {
        set(options, value);
      },
    };
  }

  /** `ctx` is the app's (`app.js`, `pageContext`). */
  function mount(ctx) {
    var showEverything = false;
    var filters = act.noFilters();
    var tree = null;
    var arc = null;
    var seenEntries = null;
    var needsItems = [];
    var settledInbox = [];
    var now = Date.now();
    /** Journal entries for the current mode/filters, newest first, and the cursor past the oldest of it. */
    var entries = [];
    var next = null;
    /** Newest entry id any read for the current mode/filters returned, kept or not. */
    var topId = 0;
    /** "idle" | "waiting" | "reading" | "ready" */
    var phase = "idle";
    var failure = "";
    var olderFailure = "";
    var generation = 0;
    var wanted = false;
    var loaded = false;
    var stale = false;
    var refreshing = false;
    var again = false;
    var readingOlder = false;
    var changedTimer = null;
    var lastTaskIdsKey = "";

    function isShown() {
      return !el.hidden;
    }

    function operatorName() {
      return typeof ctx.personName === "function" ? ctx.personName() : "";
    }

    /** Record-shaped task IDs named by the loaded journal entries, for looking up filed task titles. */
    function taskRecordIds() {
      var recMod = window.ArcLiveRecordsModel;
      if (!recMod || !recMod.recordIdsNamedBy) return [];
      var ids = [];
      entries.forEach(function (e) {
        if (e && !e.runtime && typeof e.taskId === "string" && e.taskId) ids.push(e.taskId);
      });
      return recMod.recordIdsNamedBy(ids, MAX_TASK_IDS);
    }

    /** Filed decisions for "You decided" lines (feed) and decision lines (full log). */
    var filedDecisions = window.ArcLiveRecordsRead
      ? window.ArcLiveRecordsRead.reader(
          ctx,
          "decision",
          isShown,
          function () {
            if (wanted) {
              paintCurrent(false);
              render();
            }
          },
          {
            params: function () {
              return { order: "newest" };
            },
          },
        )
      : null;

    /** Filed tasks for task IDs present in the journal, so feed lines show the filed task's title. */
    var filedTasks = window.ArcLiveRecordsRead
      ? window.ArcLiveRecordsRead.reader(
          ctx,
          "task",
          isShown,
          function () {
            if (wanted && !showEverything) {
              paintCurrent(false);
              render();
            }
          },
          {
            params: function () {
              return { ids: taskRecordIds() };
            },
          },
        )
      : null;

    function syncFiledTasks(force) {
      if (!filedTasks || !ctx.chat()) return;
      var ids = taskRecordIds();
      if (!ids.length) return;
      var key = ids.join(",");
      var changed = key !== lastTaskIdsKey;
      lastTaskIdsKey = key;
      filedTasks.read(!!force || changed);
    }

    /** Feed rows as drawn when `showEverything` is false. */
    function feedRowsNow() {
      var taskRead = filedTasks ? filedTasks.state() : null;
      var decRead = filedDecisions ? filedDecisions.state() : null;
      return act.feedItemsOf({
        tree: tree,
        entries: entries,
        filedTasks: taskRead && Array.isArray(taskRead.items) ? taskRead.items : [],
        filedDecisions: decRead && Array.isArray(decRead.items) ? decRead.items : [],
        needs: needsItems,
        settledInbox: settledInbox,
        operatorName: operatorName(),
        more: !!next,
        now: now,
      });
    }

    /** Full-log rows as drawn when `showEverything` is true. */
    function logListNow() {
      var read = filedDecisions ? filedDecisions.state() : null;
      var records = window.ArcLiveRecordsModel;
      if (!read || !Array.isArray(read.items) || !records || !tree) return entries;
      var rows = records.decisionRows(tree, [], read.items, true);
      var pairs = rows.map(function (row, i) {
        return { row: row, record: read.items[i] };
      });
      return act.merged(entries, act.decisionLines(pairs, filters, act.decisionsFrom(entries, !!next, now)));
    }

    /* ---- Top quiet bar: "Show everything" switch ---- */
    var switchBtn = h(
      "button",
      {
        type: "button",
        role: "switch",
        id: "act-show-everything",
        class: "act-switch",
        "aria-checked": "false",
        "aria-label": "Show everything",
        onclick: function () {
          setShowEverything(!showEverything);
        },
      },
      h("span", { class: "act-switch-thumb", "aria-hidden": "true" }),
    );
    var switchLabel = h("label", { class: "act-switch-label", for: "act-show-everything" }, h("span", null, "Show everything"), switchBtn);
    var topBar = h("div", { class: "act-bar" }, switchLabel);

    /* ---- Full-log filters (shown only when "Show everything" is on) ---- */
    var chips = act.STATUSES.map(function (choice) {
      return h(
        "button",
        {
          type: "button",
          role: "radio",
          class: "act-chip",
          onclick: function () {
            setFilter("status", choice.status);
          },
        },
        choice.name,
      );
    });
    var statusGroup = h("div", { class: "act-kinds", role: "radiogroup", "aria-label": "Status" }, chips);
    statusGroup.addEventListener("keydown", function (event) {
      var at = chips.indexOf(document.activeElement);
      if (at < 0) return;
      var last = chips.length - 1;
      var to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: last }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      to = to > last ? 0 : to < 0 ? last : to;
      chips[to].focus();
      setFilter("status", act.STATUSES[to].status);
    });
    var urgent = h(
      "button",
      {
        type: "button",
        class: "act-chip act-urg",
        "aria-pressed": "false",
        onclick: function () {
          setFilter("notable", !filters.notable);
        },
      },
      "Notable and above",
    );
    var division = picker("Division", function (value) {
      setFilter("division", value);
    });
    var person = picker("Person", function (value) {
      setFilter("who", value);
    });
    var kind = picker("Kind", function (value) {
      setFilter("kind", value);
    });
    kind.set(act.KINDS, "");

    var search = h("input", { type: "search", class: "act-search", "aria-label": "Search the notes", placeholder: "Search the notes", maxlength: String(act.TEXT_MAX), autocomplete: "off", spellcheck: "false" });
    var searchTimer = null;
    function searchNow() {
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = null;
      setFilter("text", act.searchText(search.value));
    }
    search.addEventListener("input", function () {
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(searchNow, SEARCH_DELAY_MS);
    });
    search.addEventListener("keydown", function (event) {
      if (event.key !== "Enter") return;
      event.preventDefault();
      searchNow();
    });
    var filtersBox = h("div", { class: "act-filters", hidden: true }, search, statusGroup, h("div", { class: "act-picks" }, division.el, person.el, kind.el, urgent));

    /* ---- Feed list and full-log list, both held under pointer / focus / typing / scroll ---- */
    var state = h("p", { class: "quiet act-state", role: "status" });
    var feedList = h("ol", { class: "act-feed-list", "aria-label": "Activity feed, newest first" });
    var logList = h("ol", { class: "act-list", "aria-label": "Journal, newest first", hidden: true });
    var olderButton = h("button", { type: "button", class: "btn btn-outline act-older", hidden: true, onclick: readOlder }, "Show older");
    var olderNote = h("p", { class: "quiet act-older-note", hidden: true });

    var pageAccessor = {
      tree: function () {
        return tree;
      },
      now: function () {
        return now;
      },
    };
    var feedRows = window.ArcLiveActivityRows.feedMaker(ctx, pageAccessor);
    var drawFeedList = dom.keyedList(feedList, {
      key: function (item) {
        return item.key;
      },
      make: feedRows.make,
      update: feedRows.fill,
    });
    var drawnFeedKeys = new Set();
    var feedDraws = 0;
    function feedHeldKey(item) {
      return item.day ? item.key : item.key + "@" + item.at + ":" + item.verb;
    }
    function drawFeed(items) {
      feedDraws += 1;
      drawnFeedKeys = new Set(items.map(feedHeldKey));
      drawFeedList(items);
    }
    var feedHeld = dom.held(feedList, drawFeed, feedHeldKey, { scrollHold: true });

    var logRows = window.ArcLiveActivityRows.maker(ctx, pageAccessor);
    var drawLogList = dom.keyedList(logList, {
      key: function (item) {
        return item.key;
      },
      make: logRows.make,
      update: logRows.fill,
    });
    var drawnLogIds = new Set();
    var logDraws = 0;
    function drawLog(items) {
      logDraws += 1;
      drawnLogIds = new Set(
        items.map(function (e) {
          return e.id;
        }),
      );
      drawLogList(act.itemsOf(tree, items));
    }
    var logHeld = dom.held(logList, drawLog, function (e) {
      return e.id;
    }, { scrollHold: true });

    function showFeed(items, own) {
      var before = feedDraws;
      feedHeld.update(items, own);
      if (feedDraws !== before) return;
      var fresh = items.filter(function (item) {
        return !item.day && !drawnFeedKeys.has(feedHeldKey(item));
      }).length;
      feedHeld.pill.hidden = fresh === 0;
      feedHeld.pill.textContent = fresh === 1 ? "1 new" : fresh + " new";
    }

    function showLog(items, own) {
      var before = logDraws;
      logHeld.update(items, own);
      if (logDraws !== before) return;
      var fresh = items.filter(function (e) {
        return !drawnLogIds.has(e.id);
      }).length;
      logHeld.pill.hidden = fresh === 0;
      logHeld.pill.textContent = fresh === 1 ? "1 new" : fresh + " new";
    }

    function paintCurrent(own) {
      if (showEverything) showLog(logListNow(), own);
      else showFeed(feedRowsNow(), own);
    }

    function currentCount() {
      if (showEverything) return logListNow().length;
      return feedRowsNow().filter(function (item) {
        return !item.day;
      }).length;
    }

    function render() {
      var line = act.stateWords({
        phase: phase,
        failure: failure,
        count: currentCount(),
        more: !!next,
        filtered: act.filtered(filters),
        everything: showEverything,
      });
      state.textContent = line;
      var activeList = showEverything ? logList : feedList;
      activeList.setAttribute("aria-busy", phase === "reading" ? "true" : "false");
      olderButton.hidden = !next || phase !== "ready";
      olderButton.setAttribute("aria-disabled", readingOlder ? "true" : "false");
      olderNote.hidden = !olderFailure;
      olderNote.textContent = olderFailure ? "Older entries could not be read: " + act.said(olderFailure) : "";
    }

    /** Project-scoped `journal.query` reader for either feed mode or full-log mode. */
    function readPages(cursor, pages) {
      var gw = ctx.gw();
      var everything = showEverything;
      var chosen = Object.assign({}, filters);
      var keeps = everything ? act.keeperOf(tree, chosen) : function () { return true; };
      var kept = [];
      var top = 0;
      var low = Infinity;
      function page(at, left) {
        var params = everything ? act.logParams(chosen, at) : act.feedParams(at);
        return gw.request("journal.query", params).then(function (res) {
          var read = reads.answer(res);
          if (!read.ok) return { ok: false, message: read.message };
          var got = Array.isArray(read.payload.entries) ? read.payload.entries : [];
          got.forEach(function (e) {
            top = Math.max(top, e.id);
            low = Math.min(low, e.id);
          });
          kept = kept.concat(got.filter(keeps));
          var after = read.payload.nextCursor || null;
          if (!kept.length && after && left > 1) return page(after, left - 1);
          return { ok: true, kept: kept, next: after, top: top, low: low };
        });
      }
      return page(cursor, pages).catch(function (error) {
        return { ok: false, message: (error && error.message) || "No answer." };
      });
    }

    function readFresh() {
      generation += 1;
      var mine = generation;
      readingOlder = false;
      olderFailure = "";
      if (!ctx.gw()) {
        loaded = false;
        phase = "waiting";
        return render();
      }
      loaded = true;
      stale = false;
      phase = "reading";
      render();
      readPages(null, showEverything ? act.FILL_PAGES : 1).then(function (got) {
        if (mine !== generation) return;
        phase = "ready";
        failure = got.ok ? "" : got.message;
        entries = got.ok ? act.sorted(got.kept) : [];
        next = got.ok ? got.next : null;
        topId = got.ok ? got.top : 0;
        if (!showEverything) syncFiledTasks(false);
        paintCurrent(true);
        render();
        if (again) {
          again = false;
          refresh();
        }
      });
    }

    function refresh() {
      if (!loaded) return;
      if (phase === "reading" || refreshing) {
        again = true;
        return;
      }
      if (!ctx.gw()) return;
      stale = false;
      refreshing = true;
      var mine = generation;
      readPages(null, 1).then(function (got) {
        refreshing = false;
        if (mine === generation) {
          failure = got.ok ? "" : got.message;
          if (got.ok) join(got);
          if (!showEverything) syncFiledTasks(false);
          paintCurrent(false);
          render();
        }
        if (again) {
          again = false;
          refresh();
        }
      });
    }

    function join(got) {
      if (got.next && got.low > topId) {
        generation += 1;
        readingOlder = false;
        entries = act.sorted(got.kept);
        next = got.next;
        topId = got.top;
        return;
      }
      if (!entries.length && !next) next = got.next;
      entries = act.union(entries, got.kept);
      topId = Math.max(topId, got.top);
    }

    function readOlder() {
      if (!next || readingOlder || !ctx.gw()) return;
      readingOlder = true;
      olderFailure = "";
      var mine = generation;
      render();
      readPages(next, showEverything ? act.FILL_PAGES : 1).then(function (got) {
        if (mine !== generation) return;
        readingOlder = false;
        olderFailure = got.ok ? "" : got.message;
        if (got.ok) {
          entries = act.union(entries, got.kept);
          next = got.next;
          topId = Math.max(topId, got.top);
          if (!showEverything) syncFiledTasks(false);
          paintCurrent(true);
        }
        render();
      });
    }

    function drawFilters() {
      chips.forEach(function (chip, i) {
        var on = act.STATUSES[i].status === filters.status;
        chip.setAttribute("aria-checked", on ? "true" : "false");
        chip.tabIndex = on ? 0 : -1;
      });
      urgent.setAttribute("aria-pressed", filters.notable ? "true" : "false");
      division.value(filters.division);
      person.value(filters.who);
      kind.value(filters.kind);
    }

    function setFilter(name, value) {
      if (filters[name] === value) return;
      filters[name] = value;
      drawFilters();
      if (wanted && showEverything) readFresh();
    }

    function setShowEverything(on) {
      if (showEverything === on) return;
      showEverything = on;
      switchBtn.setAttribute("aria-checked", on ? "true" : "false");
      el.classList.toggle("act-everything", on);
      filtersBox.hidden = !on;
      feedList.hidden = on;
      logList.hidden = !on;
      feedHeld.pill.hidden = true;
      logHeld.pill.hidden = true;
      if (wanted) readFresh();
      else render();
    }

    var lanes = window.ArcLiveLanes && timeline && model ? window.ArcLiveLanes.mount(ctx.openChat) : null;
    var lanesWrap = lanes ? h("div", { class: "act-lanes", hidden: true }, lanes.el) : null;
    if (lanesWrap && window.ResizeObserver) {
      new window.ResizeObserver(function () {
        if (!lanesWrap.hidden) lanes.measure(Date.now());
      }).observe(lanesWrap);
    }

    var wrap = h(
      "div",
      { class: "act-wrap" },
      topBar,
      filtersBox,
      h("div", { class: "act-body" }, state, feedHeld.pill, logHeld.pill, feedList, logList),
      h("div", { class: "act-foot" }, olderButton),
      olderNote,
    );
    var el = h("section", { class: "act" }, h("h2", { class: "sr" }, "Activity"), lanesWrap, wrap);
    division.set(act.divisionChoices(null), "");
    person.set(act.personChoices(null), "");
    drawFilters();

    /** Every read of the arc (when one exists): updates timeline, names/divisions, pending asks, and filed records. */
    function update(read, at) {
      now = at || Date.now();
      tree = (read && read.tree) || null;
      needsItems = read && read.needs && Array.isArray(read.needs.items) ? read.needs.items : [];
      var root = tree && tree.rootKey;
      if (root && root !== arc) {
        arc = root;
        seenEntries = null;
        lastTaskIdsKey = "";
        if (filedDecisions) filedDecisions.forArc(root);
        if (filedTasks) filedTasks.forArc(root);
      }
      if (lanes && lanesWrap) {
        if (tree) {
          var arcEntries = (read && Array.isArray(read.entries) ? read.entries : []);
          var waitingItems = (read && read.waiting && Array.isArray(read.waiting.items) ? read.waiting.items : []);
          var fresh = new Set();
          arcEntries.forEach(function (e) {
            if (seenEntries && !seenEntries.has(e.id)) fresh.add(e.id);
          });
          seenEntries = new Set(
            arcEntries.map(function (e) {
              return e.id;
            }),
          );
          var picture = timeline.timelineOf({
            tree: tree,
            waitingItems: waitingItems,
            entries: arcEntries,
            from: now - (timeline.WINDOW_MIN + 5) * timeline.MINUTE,
            now: now,
          });
          lanes.update({ lanes: model.lanesOf(tree, waitingItems), marks: picture.marks, threads: picture.threads, fresh: fresh, now: now });
          lanesWrap.hidden = false;
          if (isShown()) lanes.measure(now);
        } else {
          seenEntries = null;
          lanesWrap.hidden = true;
        }
      }
      division.set(act.divisionChoices(tree), filters.division);
      person.set(act.personChoices(tree), filters.who);
      if (!wanted) return;
      if (!loaded) {
        if (isShown()) {
          readFresh();
          if (filedDecisions) filedDecisions.read(false);
        }
        return;
      }
      paintCurrent(false);
      render();
      if (!isShown()) stale = true;
      else {
        refresh();
        if (filedDecisions) filedDecisions.read(false);
        if (!showEverything) syncFiledTasks(false);
      }
    }

    /** Project-wide `arc.changed` notification from `app.js` (even for other arcs or no-arc projects). */
    function onChanged() {
      if (!wanted || !loaded) return;
      if (!isShown()) {
        stale = true;
        return;
      }
      if (changedTimer) return;
      changedTimer = window.setTimeout(function () {
        changedTimer = null;
        refresh();
      }, CHANGED_DELAY_MS);
    }

    /** The person switched project: drop the previous project's entries and reload. */
    function onProjectChange() {
      if (changedTimer) {
        window.clearTimeout(changedTimer);
        changedTimer = null;
      }
      generation += 1;
      tree = null;
      arc = null;
      if (filedDecisions) filedDecisions.forArc(null);
      if (filedTasks) filedTasks.forArc(null);
      seenEntries = null;
      if (lanesWrap) lanesWrap.hidden = true;
      needsItems = [];
      settledInbox = [];
      entries = [];
      next = null;
      topId = 0;
      failure = "";
      olderFailure = "";
      readingOlder = false;
      loaded = false;
      phase = "idle";
      lastTaskIdsKey = "";
      filters.division = "";
      filters.who = "";
      drawFilters();
      paintCurrent(true);
      render();
      if (wanted && isShown() && ctx.gw()) readFresh();
    }

    /** Advances the division timeline's clock when visible (`app.js` tick and visibility change). */
    function step(at, snap) {
      if (lanes && lanesWrap && !lanesWrap.hidden) lanes.step(at, snap);
    }

    /** The tab was shown: first read, or catch up on anything that changed while hidden. */
    function shown() {
      wanted = true;
      if (lanes && lanesWrap && !lanesWrap.hidden) lanes.measure(Date.now());
      if (!loaded) readFresh();
      else if (stale) refresh();
      if (filedDecisions) filedDecisions.read(false);
      if (!showEverything) syncFiledTasks(false);
    }

    /** Seam for feeding settled inbox rows (tests and future unified-inbox runtime step 2). */
    function setSettledInbox(rows) {
      settledInbox = Array.isArray(rows) ? rows : [];
      if (wanted && !showEverything) {
        paintCurrent(false);
        render();
      }
    }

    render();
    return { el: el, update: update, shown: shown, step: step, onChanged: onChanged, onProjectChange: onProjectChange, setSettledInbox: setSettledInbox };
  }

  window.ArcLiveActivity = Object.freeze({ mount: mount });
})();
