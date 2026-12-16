/*
 * Where Now's parts sit at each width of the page (Frank, 25 Nov 2026 15:28: "recently done is shown way down the page
 * - the columns and rows are badly organized"). Now holds what waits on the person, what runs and what just finished,
 * and nothing more: the journal is the Activity tab, the latest chats the Chats tab and the decisions the Decisions
 * tab. The parts move between columns rather than being drawn again, so the reading order is always the order on screen:
 * - one column (a phone, a side panel): Needs you, the message to the arc, running, blocked and on hold, recently done,
 *   the lanes;
 * - two (a page): Needs you, the message and recently done on the left; the lanes over running and blocked and on
 *   hold on the right. Needs you is often empty on a wide page, so recently done sits near the top there rather than at
 *   the foot of the long right column (the Arc lead, 25 Nov 2026 16:23, from Frank's "recently done is shown way down
 *   the page").
 * Each column is a stack of its own, so a part starts straight under the one above it in its column and no part waits
 * for a taller one in the other column (no shared rows, so no holes).
 */
(function () {
  "use strict";

  var h = window.ArcLiveDom.h;
  /** The stage widths each layout starts at, widest first: two columns need room for a question and the work beside it. */
  var MODES = [
    ["two", 860],
    ["one", 0],
  ];

  function modeFor(width) {
    for (var i = 0; i < MODES.length; i += 1) if (width >= MODES[i][1]) return MODES[i][0];
    return "one";
  }

  /** `parts`: the sections. Returns `apply(width)`, which moves them when the layout changes, and `mode()`. */
  function mount(stage, parts) {
    var wrap = {};
    Object.keys(parts).forEach(function (name) {
      wrap[name] = h("div", { class: "a-" + name }, parts[name]);
    });
    var waits = h("div", { class: "col col-waits" });
    var work = h("div", { class: "col col-work" });
    var current = null;

    function apply(width) {
      // A frame hidden or not yet laid out measures nothing: keep what is there, one column at first.
      if (!width && current) return current;
      var mode = modeFor(width);
      if (mode === current) return mode;
      current = mode;
      stage.dataset.layout = mode;
      // Moving a part takes it out of the page and puts it back, which drops focus from a box someone is writing in
      // (the side panel or the window resized across the line): the box keeps its focus, caret and words.
      window.ArcLiveDom.keepFocus(function () {
        if (mode === "one") {
          stage.replaceChildren(wrap.needs, wrap.message, wrap.running, wrap.holds, wrap.done, wrap.lanes);
        } else {
          waits.replaceChildren(wrap.needs, wrap.message, wrap.done);
          work.replaceChildren(wrap.lanes, wrap.running, wrap.holds);
          stage.replaceChildren(waits, work);
        }
      });
      return mode;
    }

    return {
      apply: apply,
      mode: function () {
        return current;
      },
    };
  }

  window.ArcLiveLayout = Object.freeze({ mount: mount, modeFor: modeFor });
})();

/*
 * The live arc's lists on Now: "Running now" (the chats whose run is in progress), "Blocked and on hold" (what waits)
 * and "Recently done", the one feed Now keeps (the journal is the Activity tab's, the latest chats the Chats tab's and
 * the decisions the Decisions tab's). Each keeps its rows by key, so a new row enters and the others move to make room.
 * A moment reads as a person says it (`ArcLiveDom.when`, the exact moment on hover); how long something has been held
 * is a span.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var h = dom.h;
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };

  function dot(status) {
    return h("span", { class: "dot " + (DOT[status] || "running"), "aria-hidden": "true" });
  }

  function section(title, small) {
    var note = h("small", null, small || "");
    return { el: h("section", { class: "sec" }, h("h2", null, title, note)), note: note };
  }

  function emptyLine(words) {
    return h("p", { class: "quiet" }, words);
  }

  /** A name or a line that is the way into the chat it is about (Frank, 25 Nov 12:05: titles are the click). */
  function chatLink(text, sessionKey, openChat, tag, className) {
    return h(tag || "button", { type: "button", class: "title-link" + (className ? " " + className : ""), title: "Open the chat", onclick: function () {
      openChat(sessionKey);
    } }, text);
  }

  /**
   * "Running now": the chats whose run is in progress, the first `max` of them as cards in fixed slots (Frank, 25 Nov
   * 2026 17:18: "'running now' card swaps ... are the transitions" that made Blocked and on hold jump). A card keeps its
   * slot while its chat stays among those shown, and a chat that comes in takes the slot of one that went: its card
   * cross-fades over the old one in place, the slot holding its height, so nothing below moves. Every card has the same
   * height, and "And N more running." keeps its room while the slots are full. Only when fewer run than there are slots
   * does a slot go, after its card has faded out.
   */
  function mountRunning(openChat) {
    var now = Date.now();
    var sec = section("Running now");
    var rows = h("div", { class: "rows rows2" });
    var none = emptyLine("Nothing is running. The arc is resting.");
    sec.el.appendChild(rows);
    sec.el.appendChild(none);
    function fill(card, item) {
      card.querySelector(".t .dot").className = "dot " + (DOT[item.status] || "running");
      card.querySelector(".ln").textContent = item.line || STATUS_WORDS[item.status] || "";
      card.querySelector(".role").textContent = [item.role, item.division].filter(Boolean).join(" · ");
      dom.setTime(card.querySelector(".since"), item.since, now, "started ");
    }
    function cardOf(item) {
      var card = h(
        "article",
        { class: "rr", "aria-label": item.name },
        h("div", { class: "t" }, h("h3", null, chatLink(item.name, item.key, openChat)), dot(item.status)),
        h("div", { class: "ln" }),
        h("div", { class: "ft" }, dom.face(dom.agentOfKey(item.key), item.name, 18), h("span", { class: "role" }), h("span", { class: "grow" }), h("time", { class: "tnum since" })),
      );
      fill(card, item);
      return card;
    }
    /** The slots in order: `{ el, card, key, settle }`; `settle` ends a cross-fade still under way at once. */
    var slots = [];
    function newSlot() {
      var slot = { el: h("div", { class: "rr-slot" }), card: null, key: null, settle: null };
      rows.appendChild(slot.el);
      slots.push(slot);
      return slot;
    }
    /** Shows `item` in `slot`: at once in a new slot, else by a cross-fade in place that holds the slot's height. */
    function put(slot, item) {
      if (slot.settle) slot.settle();
      var next = cardOf(item);
      var old = slot.card;
      slot.card = next;
      slot.key = item.key;
      if (!old) {
        slot.el.appendChild(next);
        return;
      }
      if (dom.reduce || typeof next.animate !== "function") {
        old.replaceWith(next);
        return;
      }
      slot.el.style.height = slot.el.offsetHeight + "px";
      next.classList.add("rr-over");
      slot.el.appendChild(next);
      var fading = old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "ease-out", fill: "forwards" });
      var coming = next.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "ease-in" });
      slot.settle = function () {
        slot.settle = null;
        fading.cancel();
        coming.cancel();
        if (old.parentNode) old.remove();
        next.classList.remove("rr-over");
        slot.el.style.height = "";
      };
      coming.onfinish = function () {
        if (slot.settle) slot.settle();
      };
    }
    /** A slot nothing is left to show in: its card fades out, then the slot goes. */
    function drop(slot) {
      if (slot.settle) slot.settle();
      slots.splice(slots.indexOf(slot), 1);
      var gone = function () {
        slot.el.remove();
      };
      if (dom.reduce || !slot.card || typeof slot.card.animate !== "function") return gone();
      slot.card.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease-in", fill: "forwards" }).onfinish = gone;
    }
    function draw(shown) {
      var byKey = new Map();
      shown.forEach(function (item) {
        byKey.set(item.key, item);
      });
      var kept = new Set();
      slots.forEach(function (slot) {
        if (byKey.has(slot.key)) kept.add(slot.key);
      });
      var coming = shown.filter(function (item) {
        return !kept.has(item.key);
      });
      var empty = [];
      slots.slice().forEach(function (slot) {
        if (kept.has(slot.key)) fill(slot.card, byKey.get(slot.key));
        else if (coming.length) put(slot, coming.shift());
        else empty.push(slot);
      });
      coming.forEach(function (item) {
        var slot = newSlot();
        put(slot, item);
        dom.enter(slot.el);
      });
      empty.forEach(drop);
    }
    var more = h("p", { class: "quiet rr-more", hidden: true });
    sec.el.appendChild(more);
    /** The `max` that spoke last; the count says how many run in all. `at` is the time of the read. */
    function update(list, max, at) {
      now = at || Date.now();
      sec.note.textContent = list.length ? list.length + " in flight" : "";
      none.hidden = list.length > 0;
      // The line keeps its room while every slot is in use, so one more or one fewer running moves nothing.
      more.hidden = list.length < max;
      more.style.visibility = list.length > max ? "" : "hidden";
      more.textContent = list.length > max ? "And " + (list.length - max) + " more running." : "";
      draw(list.slice(0, max));
    }
    return { el: sec.el, update: update };
  }

  /**
   * A row that opens in place (Frank, 25 Nov 2026 12:05: the title is the click, never a separate button): its short
   * title opens the chat that wrote it; a press anywhere else on the row, or its chevron, shows the whole note. Nothing
   * on it is an id: a task's name shows only when it is a name and not a machine key (`ArcLiveModel.shownName`).
   */
  var rowCount = 0;
  function openRow(item, when, tone, openChat) {
    var task = window.ArcLiveModel.shownName(item.taskId || "");
    var id = "xr-detail-" + (rowCount += 1);
    var detail = h("div", { class: "xr-detail", id: id, hidden: true }, h("p", { class: "xr-note" }, item.note), task ? h("p", { class: "quiet" }, "Task " + task) : null);
    var more = h("button", { type: "button", class: "xr-more", "aria-expanded": "false", "aria-controls": id, "aria-label": "Show the whole note: " + item.title }, dom.icon("arrow", 12));
    function toggle() {
      var open = more.getAttribute("aria-expanded") !== "true";
      more.setAttribute("aria-expanded", open ? "true" : "false");
      dom.reveal(detail, open);
    }
    more.addEventListener("click", function (event) {
      event.stopPropagation();
      toggle();
    });
    var row = h(
      "div",
      { class: "xr-row", onclick: toggle },
      h("span", { class: "dot " + tone, "aria-hidden": "true" }),
      h("button", { type: "button", class: "title-link xr-title", title: "Open the chat", onclick: function (event) {
        event.stopPropagation();
        openChat(item.sessionKey);
      } }, item.title),
      // A row that goes by its chat's name (its own words carried an id) does not say the name twice.
      h("span", { class: "xr-meta" }, [item.title === item.who ? null : item.who, item.division].filter(Boolean).join(" · ")),
      h("span", { class: "xr-when tnum" }, when),
    );
    row.appendChild(more);
    return h("li", { class: "xr" }, row, detail);
  }

  /** "Blocked" and "On hold": what is held up in the arc (`ArcLiveModel.holdsOf`), the longest held first. */
  /**
   * "Blocked and on hold": the blocked, then what is on hold, each the newest first (`ArcLiveModel.holdsOf`). The first
   * `HOLDS_SHOWN` show, as Running now shows its first six, and the rest wait behind a counted "N more" that opens them
   * in place, with "Show fewer" to fold them again (Frank's list rule; the Arc lead, 25 Nov 2026 16:36: on mai all 14
   * showed and the right column ran twice as long as the left).
   */
  var HOLDS_SHOWN = 6;

  function mountHolds(openChat) {
    var sec = section("Blocked and on hold");
    var blockedTitle = h("h3", { class: "lh" }, "Blocked");
    var blocked = h("ul", { class: "xrows", "aria-label": "Blocked" });
    var holdTitle = h("h3", { class: "lh" }, "On hold");
    var onHold = h("ul", { class: "xrows", "aria-label": "On hold" });
    var none = emptyLine("Nothing is blocked or on hold.");
    var now = Date.now();
    function heldFor(item) {
      return item.since ? "for " + dom.span(item.since, now) : "";
    }
    function rows(box, tone) {
      var draw = dom.keyedList(box, {
        key: function (item) {
          return item.key;
        },
        make: function (item) {
          return openRow(item, heldFor(item), tone, openChat);
        },
        // How long it has been held moves on with every read; the row itself stays.
        update: function (node, item) {
          node.querySelector(".xr-when").textContent = heldFor(item);
        },
      });
      return dom.held(box, draw, function (item) {
        return item.key;
      });
    }
    var drawBlocked = rows(blocked, "bad");
    var drawHold = rows(onHold, "warn");
    var open = false;
    var last = { blocked: [], onHold: [] };
    var fold = h("button", { type: "button", class: "btn btn-outline btn-sm xr-fold", hidden: true, "aria-expanded": "false" });
    fold.addEventListener("click", function () {
      open = !open;
      draw();
    });
    sec.el.appendChild(h("div", null, blockedTitle, drawBlocked.pill, blocked, holdTitle, drawHold.pill, onHold, none, fold));
    /** The rows as the fold has them: the first `HOLDS_SHOWN`, the blocked before what is on hold, or all when open. */
    function draw() {
      var total = last.blocked.length + last.onHold.length;
      var cut = !open && total > HOLDS_SHOWN;
      var shownBlocked = cut ? last.blocked.slice(0, HOLDS_SHOWN) : last.blocked;
      var shownHold = cut ? last.onHold.slice(0, HOLDS_SHOWN - shownBlocked.length) : last.onHold;
      blockedTitle.hidden = blocked.hidden = !shownBlocked.length;
      holdTitle.hidden = onHold.hidden = !shownHold.length;
      drawBlocked.update(shownBlocked);
      drawHold.update(shownHold);
      fold.hidden = total <= HOLDS_SHOWN;
      fold.textContent = open ? "Show fewer" : total - HOLDS_SHOWN + " more";
      fold.setAttribute("aria-expanded", String(open));
    }
    function update(holds, at) {
      now = at;
      last = holds;
      var count = holds.blocked.length + holds.onHold.length;
      sec.note.textContent = count ? String(count) : "";
      none.hidden = count > 0;
      // Folded again once nothing is left behind it.
      if (count <= HOLDS_SHOWN) open = false;
      draw();
    }
    return { el: sec.el, update: update };
  }

  /** "Recently done": the tasks that finished lately, newest first (`ArcLiveModel.doneOf`). */
  function mountDone(openChat) {
    var now = Date.now();
    var sec = section("Recently done");
    var box = h("ul", { class: "xrows", "aria-label": "Recently done" });
    var none = emptyLine("Nothing has finished in the last hour.");
    var draw = dom.keyedList(box, {
      key: function (item) {
        return item.key;
      },
      make: function (item) {
        return openRow(item, dom.time(item.at, now), "done", openChat);
      },
    });
    var list = dom.held(box, draw, function (item) {
      return item.key;
    });
    sec.el.appendChild(list.pill);
    sec.el.appendChild(box);
    sec.el.appendChild(none);
    function update(items, at) {
      now = at || Date.now();
      none.hidden = items.length > 0;
      list.update(items);
    }
    return { el: sec.el, update: update };
  }

  window.ArcLiveLists = Object.freeze({ mountRunning: mountRunning, mountHolds: mountHolds, mountDone: mountDone });
})();
