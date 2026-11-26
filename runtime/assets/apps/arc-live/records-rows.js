/*
 * What the Tasks and Decisions pages draw alike (`tasks.js`, `decisions.js`): a row that opens in place, as Now's rows
 * do (`lists.js`), the labelled fields of an open row, a person with their face, the records one record names, and the
 * words for a record's day as a person says it (a moment is `ArcLiveDom.time`'s). A row's title is the way into the chat that holds it,
 * when there is one (Frank, 25 Nov 2026 12:05: the title is the click, never a separate Open button); a press anywhere
 * else on the row, or its chevron, opens its detail under it. Text only: every title, note and name here was written
 * by an agent or a person.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var h = dom.h;
  /** A name on a row's line is cut here; the open row has it whole. */
  var NAME_CHARS = 48;
  var serial = 0;

  /**
   * A record's day (`YYYY-MM-DD`, a day on the calendar with no hour) as a person says it, as of `now` (Frank, 25 Nov
   * 2026: human time across the live app): "today", "yesterday", "Mon 23 Nov" earlier this year, else "23 Nov 2025"
   * (`ArcLiveDom.day`, the words Activity's day lines use).
   */
  function day(iso, now) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    return m ? dom.day(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime(), now) : "";
  }

  function cut(text, max) {
    var chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max - 1).join("").replace(/\s+$/, "") + "…" : text;
  }

  /** The parts of a line with a dot between each, read the same aloud; a part with nothing to say is left out. */
  function joined(parts) {
    var out = [];
    parts.forEach(function (part) {
      if (part == null || part === "") return;
      if (out.length) out.push(" · ");
      out.push(typeof part === "string" ? h("span", null, part) : part);
    });
    return out;
  }

  /** What a part says, for `swap`: its words, its faces and how many of it can be pressed. */
  function said(el) {
    var faces = Array.prototype.map.call(el.querySelectorAll("img"), function (img) {
      return img.getAttribute("src");
    });
    return el.textContent + "\u0000" + faces.join(" ") + "\u0000" + el.querySelectorAll("button").length;
  }

  /**
   * Puts these children in the box in place of its own, unless they say the same: a read that changed nothing redraws
   * nothing, so a face never drops back to its initials and nothing under the person is replaced.
   */
  function swap(box, children) {
    var fresh = h("div", null, children);
    if (box.hasChildNodes() && said(box) === said(fresh)) return false;
    box.textContent = "";
    while (fresh.firstChild) box.appendChild(fresh.firstChild);
    return true;
  }

  /** Labelled fields; one with nothing to say is left out, and a list with none is no list. */
  function fields(pairs) {
    var list = h("dl", { class: "rc-fields" });
    pairs.forEach(function (pair) {
      var value = pair[1];
      if (value == null || value === "" || (Array.isArray(value) && !value.length)) return;
      list.appendChild(h("dt", null, pair[0]));
      list.appendChild(h("dd", null, value));
    });
    return list.children.length ? list : null;
  }

  /**
   * A person or a chat with their own face (`dom.face`: the agent's picture, else the name's initials). With
   * `openChat` and a chat, the name is the way into that chat. On a row's line the name is cut short (`short`).
   */
  function person(who, openChat, short) {
    var agentId = who.agentId || dom.agentOfKey(who.sessionKey || "");
    var name = short ? cut(who.name, NAME_CHARS) : who.name;
    var label = openChat && who.sessionKey
      ? h("button", { type: "button", class: "title-link rc-name", title: "Open the chat", onclick: function () {
          openChat(who.sessionKey);
        } }, name)
      : h("span", { class: "rc-name" }, name);
    return h("span", { class: "rc-person" }, dom.face(agentId, who.name, 18), label);
  }

  /**
   * The records one record names (what it replaces, what it is part of), each by its title as a press that opens that
   * row on this page; those the page does not list are counted in words, never named by their ids.
   */
  function related(ids, find, reveal) {
    var out = [];
    var missing = 0;
    ids.forEach(function (id) {
      var row = find(id);
      if (!row) {
        missing += 1;
        return;
      }
      if (out.length) out.push(", ");
      out.push(h("button", { type: "button", class: "title-link rc-ref", onclick: function () {
        reveal(row.key);
      } }, row.title));
    });
    if (missing) out.push((out.length ? ", and " : "") + (missing === 1 ? "one not listed here" : missing + " not listed here"));
    return out;
  }

  /**
   * A row that opens in place. `spec.openChat(sessionKey)` is the way into a chat, `spec.meta(item)` the parts of the
   * row's line, `spec.detail(box, item)` fills the open row (each time it opens, and as the item changes while it is
   * open), `spec.toggled(item, open)` hears it open and close. Each item has `title`, `chat` (or null), `status` and
   * `tone`. Returns the row, with `_set(item)`, `_open(open, animate)`, `_isOpen()`, `_refresh()` and `_focus(later)` (`bringIn`).
   */
  function openRow(spec) {
    var id = "rc-detail-" + (serial += 1);
    var dot = h("span", { class: "dot", "aria-hidden": "true" });
    var title = h("h3", { class: "rc-title" });
    var more = h("button", { type: "button", class: "xr-more rc-more", "aria-expanded": "false", "aria-controls": id }, dom.icon("arrow", 12));
    var chip = h("span", { class: "chip rc-chip" });
    var meta = h("span", { class: "rc-meta" });
    var head = h("div", { class: "rc-row" }, dot, title, more, h("div", { class: "rc-line" }, chip, meta));
    var detail = h("div", { class: "rc-detail", id: id, hidden: true });
    var node = h("li", { class: "rc" }, head, detail);
    var item = null;
    var drawn = null;

    function isOpen() {
      return more.getAttribute("aria-expanded") === "true";
    }

    function setOpen(open, animate) {
      if (open === isOpen()) return;
      more.setAttribute("aria-expanded", open ? "true" : "false");
      node.classList.toggle("open", open);
      if (open) spec.detail(detail, item);
      if (animate) dom.reveal(detail, open);
      else detail.hidden = !open;
      if (spec.toggled) spec.toggled(item, open);
    }

    // The rest of the row is the press that opens it; its title and chevron are buttons of their own.
    head.addEventListener("click", function (event) {
      if (event.target.closest && event.target.closest("button")) return;
      setOpen(!isOpen(), true);
    });
    more.addEventListener("click", function () {
      setOpen(!isOpen(), true);
    });

    function set(next) {
      item = next;
      // Drawn again only when it changed, so a title that has focus keeps it.
      if (!drawn || drawn.title !== next.title || drawn.chat !== next.chat) {
        title.textContent = "";
        title.appendChild(
          next.chat
            ? h("button", { type: "button", class: "title-link", title: "Open the chat", onclick: function () {
                spec.openChat(item.chat);
              } }, next.title)
            : document.createTextNode(next.title),
        );
        more.setAttribute("aria-label", "Details: " + next.title);
        drawn = { title: next.title, chat: next.chat };
      }
      dot.className = "dot " + (next.tone || "");
      chip.textContent = next.status;
      chip.setAttribute("data-tone", next.tone || "idle");
      swap(meta, joined(spec.meta(next)));
      if (isOpen()) spec.detail(detail, next);
    }

    node._set = set;
    node._open = setOpen;
    node._isOpen = isOpen;
    node._refresh = function () {
      if (isOpen()) spec.detail(detail, item);
    };
    node._focus = function (later) {
      if (later) dom.focusHere(more, { preventScroll: true });
      else more.focus({ preventScroll: true });
    };
    return node;
  }

  /**
   * Brings a row into view, smoothly unless motion is reduced, and puts focus on its chevron. `later` is a row brought
   * after the press that asked for it (a read it waited for): focus goes to it then only while this frame has the
   * person's focus (`dom.focusHere`), never taken back from Arc's page.
   */
  function bringIn(node, later) {
    if (node.scrollIntoView) node.scrollIntoView({ block: "nearest", behavior: dom.reduce ? "auto" : "smooth" });
    node._focus(later);
  }

  window.ArcLiveRecordsRows = Object.freeze({ day: day, joined: joined, swap: swap, fields: fields, person: person, related: related, openRow: openRow, bringIn: bringIn });
})();
