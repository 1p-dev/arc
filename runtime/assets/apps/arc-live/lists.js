/*
 * The live arc's lists on Now: "Running now" (the chats whose run is in progress), "Blocked and on hold" (what waits),
 * "Recently done", the journal (newest first) and "Latest" (the chats that spoke last, and decisions, which this page
 * cannot read yet). Each keeps its rows by key, so a new row enters and the others move to make room. A moment reads
 * as a person says it (`ArcLiveDom.when`, the exact moment on hover); how long something has been held is a span.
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

  function mountRunning(openChat) {
    var now = Date.now();
    var sec = section("Running now");
    var rows = h("div", { class: "rows rows2" });
    var none = emptyLine("Nothing is running. The arc is resting.");
    sec.el.appendChild(rows);
    sec.el.appendChild(none);
    function fill(row, item) {
      row.querySelector(".t .dot").className = "dot " + (DOT[item.status] || "running");
      row.querySelector(".ln").textContent = item.line || STATUS_WORDS[item.status] || "";
      row.querySelector(".role").textContent = [item.role, item.division].filter(Boolean).join(" · ");
      dom.setTime(row.querySelector(".since"), item.since, now, "started ");
    }
    var draw = dom.keyedList(rows, {
      key: function (item) {
        return item.key;
      },
      make: function (item) {
        var row = h(
          "article",
          { class: "rr", "aria-label": item.name },
          h("div", { class: "t" }, h("h3", null, chatLink(item.name, item.key, openChat)), dot(item.status)),
          h("div", { class: "ln" }),
          h("div", { class: "ft" }, dom.face(dom.agentOfKey(item.key), item.name, 18), h("span", { class: "role" }), h("span", { class: "grow" }), h("time", { class: "tnum since" })),
        );
        fill(row, item);
        return row;
      },
      update: fill,
    });
    var more = h("p", { class: "quiet", hidden: true });
    sec.el.appendChild(more);
    /** The `max` that spoke last; the count says how many run in all. `at` is the time of the read. */
    function update(list, max, at) {
      now = at || Date.now();
      sec.note.textContent = list.length ? list.length + " in flight" : "";
      none.hidden = list.length > 0;
      more.hidden = list.length <= max;
      more.textContent = "And " + (list.length - max) + " more running.";
      draw(list.slice(0, max));
    }
    return { el: sec.el, update: update };
  }

  function mountFeed(openChat) {
    var now = Date.now();
    var sec = section("Journal", "newest first");
    sec.el.classList.add("c-feed");
    var feed = h("ol", { class: "feed", "aria-label": "Journal, newest first" });
    var none = emptyLine("Nothing written yet.");
    sec.el.appendChild(feed);
    sec.el.appendChild(none);
    var draw = dom.keyedList(feed, {
      key: function (e) {
        return e.id;
      },
      make: function (e) {
        return h(
          "li",
          { class: "fe", "data-u": e.runtime ? "routine" : e.urgency },
          dom.face(dom.agentOfKey(e.sessionKey), e.who, 26),
          h(
            "div",
            null,
            chatLink(e.note, e.sessionKey, openChat, "button", "tx"),
            h("div", { class: "mt" }, h("b", null, e.who), h("span", null, e.division), dom.setTime(h("time", { class: "tnum" }), e.at, now), h("span", { class: "kd", title: STATUS_WORDS[e.status] || e.status }, dot(e.status), h("span", { class: "sr" }, STATUS_WORDS[e.status] || e.status))),
          ),
        );
      },
    });
    function update(list, at) {
      now = at || Date.now();
      none.hidden = list.length > 0;
      draw(list);
    }
    return { el: sec.el, update: update };
  }

  function mountLatest(openChat) {
    var now = Date.now();
    var sec = section("Latest");
    var chats = h("ul", { class: "lt", "aria-label": "Latest chats" });
    var noChats = emptyLine("No chat has spoken yet.");
    var decisions = emptyLine("Decisions are not recorded where this page can read them yet.");
    sec.el.appendChild(
      h("div", { class: "lt2" }, h("div", null, h("h3", { class: "lh" }, "Latest chats"), chats, noChats), h("div", null, h("h3", { class: "lh" }, "Latest decisions"), decisions)),
    );
    function fill(row, c) {
      dom.setTime(row.querySelector(".tm"), c.at, now);
    }
    var draw = dom.keyedList(chats, {
      key: function (c) {
        return c.key;
      },
      make: function (c) {
        var row = h("li", { class: "lr" }, dom.face(dom.agentOfKey(c.key), c.name, 24), h("div", { class: "tt" }, chatLink(c.name, c.key, openChat, "button", "n"), h("small", null, [c.role, c.division].filter(Boolean).join(" · "))), h("time", { class: "tm tnum" }));
        fill(row, c);
        return row;
      },
      update: fill,
    });
    function update(list, at) {
      now = at || Date.now();
      noChats.hidden = list.length > 0;
      draw(list);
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
      h("span", { class: "xr-meta" }, [item.who, item.division].filter(Boolean).join(" · ")),
      h("span", { class: "xr-when tnum" }, when),
    );
    row.appendChild(more);
    return h("li", { class: "xr" }, row, detail);
  }

  /** "Blocked" and "On hold": what is held up in the arc (`ArcLiveModel.holdsOf`), the longest held first. */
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
    sec.el.appendChild(h("div", null, blockedTitle, drawBlocked.pill, blocked, holdTitle, drawHold.pill, onHold, none));
    function update(holds, at) {
      now = at;
      var count = holds.blocked.length + holds.onHold.length;
      sec.note.textContent = count ? String(count) : "";
      none.hidden = count > 0;
      blockedTitle.hidden = blocked.hidden = !holds.blocked.length;
      holdTitle.hidden = onHold.hidden = !holds.onHold.length;
      drawBlocked.update(holds.blocked);
      drawHold.update(holds.onHold);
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

  window.ArcLiveLists = Object.freeze({ mountRunning: mountRunning, mountFeed: mountFeed, mountLatest: mountLatest, mountHolds: mountHolds, mountDone: mountDone });
})();
