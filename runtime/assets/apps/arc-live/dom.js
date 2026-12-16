/*
 * The live arc's DOM helpers: elements, icons, faces, keyed lists that move by FLIP, and the words for a time. Text
 * only: every note and name here was written by an agent, so nothing is ever set as HTML.
 */
(function () {
  "use strict";

  var EASE = "cubic-bezier(.22,1,.36,1)";
  var SVG = "http://www.w3.org/2000/svg";
  var reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  /** `h("div", { class: "x" }, "text", child)`: attributes as strings, `on<event>` as listeners, children flattened. */
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (name) {
        var value = attrs[name];
        if (value == null || value === false) return;
        if (name === "class") node.className = value;
        else if (name.slice(0, 2) === "on") node.addEventListener(name.slice(2), value);
        else node.setAttribute(name, value === true ? "" : String(value));
      });
    }
    append(node, Array.prototype.slice.call(arguments, 2));
    return node;
  }

  function append(node, children) {
    children.forEach(function (child) {
      if (child == null || child === false) return;
      if (Array.isArray(child)) append(node, child);
      else node.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
    });
  }

  var PATHS = {
    check: "M20 6 9 17l-5-5",
    question: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01",
    block: "M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9zM12 8v4M12 16h.01",
    x: "M18 6 6 18M6 6l12 12",
    pause: "M10 15V9M14 15V9",
    chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    arrow: "M12 19V5M5 12l7-7 7 7",
    // A division's mark (Lucide's network, as the org chart's division wears it): a group, never one more person.
    division: "M9 2h6v6H9zM16 16h6v6h-6zM2 16h6v6H2zM5 16v-4h14v4M12 12V8",
    // Lucide's paths, as the web UI draws them (its lucide-react), each drawn as one path: the Organization page's marks for
    // a division (`ArcLiveOrgTree`'s marks) and for each fact its cards state.
    "zap": "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z",
    "list-checks": "M3 17l2 2 4-4M3 7l2 2 4-4M13 6h8M13 12h8M13 18h8",
    "messages-square": "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2zM18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1",
    "clock": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M12 6L12 12L16 14",
    "archive": "M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1 -1 1h-18a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1zM4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4",
    "users": "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
    "waypoints": "M9.5 4.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M10.2 6.3l-3.9 3.9M2 12a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M7 12h10M17 12a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M13.8 17.7l3.9-3.9M9.5 19.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0",
    "building-2": "M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18ZM6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2M10 6h4M10 10h4M10 14h4M10 18h4",
    "wrench": "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
    "layers": "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83ZM22 17.65l-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65M22 12.65l-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65",
    "folder-open": "M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
    "smile": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M8 14s1.5 2 4 2 4-2 4-2M9 9L9.01 9M15 9L15.01 9",
    "orbit": "M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0M17 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M3 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M10.4 21.9a10 10 0 0 0 9.941-15.416M13.5 2.1a10 10 0 0 0-9.841 15.416",
    "cpu": "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2zM10 9h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1zM15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2",
    "layout-dashboard": "M4 3h5a1 1 0 0 1 1 1v7a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1zM15 3h5a1 1 0 0 1 1 1v3a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1zM15 12h5a1 1 0 0 1 1 1v7a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-7a1 1 0 0 1 1 -1zM4 16h5a1 1 0 0 1 1 1v3a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1z",
    "brain": "M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18ZM12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18ZM15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4M17.599 6.5a3 3 0 0 0 .399-1.375M6.003 5.125A3 3 0 0 0 6.401 6.5M3.477 10.896a4 4 0 0 1 .585-.396M19.938 10.5a4 4 0 0 1 .585.396M6 18a4 4 0 0 1-1.967-.516M19.967 17.484A4 4 0 0 1 18 18",
    "radio": "M4.9 19.1C1 15.2 1 8.8 4.9 4.9M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5M19.1 4.9C23 8.8 23 15.1 19.1 19",
    "workflow": "M5 3h4a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-4a2 2 0 0 1 -2 -2v-4a2 2 0 0 1 2 -2zM7 11v4a2 2 0 0 0 2 2h4M15 13h4a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-4a2 2 0 0 1 -2 -2v-4a2 2 0 0 1 2 -2z",
    "shield-check": "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9 12l2 2 4-4",
    "book-open": "M12 7v14M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
    "database": "M3 5a9 9 0 1 0 18 0a9 9 0 1 0 -18 0M3 5V19A9 3 0 0 0 21 19V5M3 12A9 3 0 0 0 21 12",
    "palette": "M13 6.5a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0M17 10.5a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0M8 7.5a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0M6 12.5a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z",
    "search": "M3 11a8 8 0 1 0 16 0a8 8 0 1 0 -16 0M21 21l-4.3-4.3",
    "life-buoy": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M4.93 4.93l4.24 4.24M14.83 9.17l4.24-4.24M14.83 14.83l4.24 4.24M9.17 14.83l-4.24 4.24M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0",
    "trending-up": "M22 7L13.5 15.5L8.5 10.5L2 17M16 7L22 7L22 13",
    "megaphone": "M3 11l18-5v12L3 14v-3zM11.6 16.8a3 3 0 1 1-5.8-1.6",
    "scale": "M16 16l3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1ZM2 16l3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1ZM7 21h10M12 3v18M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2",
    "wallet": "M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4",
    "package": "M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73zM12 22V12M3.3 7l7.703 4.734a2 2 0 0 0 1.994 0L20.7 7M7.5 4.27l9 5.15",
    "server": "M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-16a2 2 0 0 1 -2 -2v-4a2 2 0 0 1 2 -2zM4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-16a2 2 0 0 1 -2 -2v-4a2 2 0 0 1 2 -2zM6 6L6.01 6M6 18L6.01 18",
    "flask-conical": "M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2M8.5 2h7M7 16h10",
    "globe": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20",
    "credit-card": "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-16a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2zM2 10L22 10",
    "smartphone": "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-16a2 2 0 0 1 2 -2zM12 18h.01",
    "plug": "M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z",
    "code-xml": "M18 16l4-4-4-4M6 8l-4 4 4 4M14.5 4l-5 16",
    "handshake": "M11 17l2 2a1 1 0 1 0 3-3M14 14l2.5 2.5a1 1 0 1 0 3-3l-3.88-3.88a3 3 0 0 0-4.24 0l-.88.88a1 1 0 1 1-3-3l2.81-2.81a5.79 5.79 0 0 1 7.06-.87l.47.28a2 2 0 0 0 1.42.25L21 4M21 3l1 11h-2M3 3 2 14l6.5 6.5a1 1 0 1 0 3-3M3 4h8",
    "rocket": "M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09zM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5",
    "user-plus": "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0M19 8L19 14M22 11L16 11",
    "chevron-right": "M9 18l6-6-6-6",
    "chevron-down": "M6 9l6 6 6-6",
    "file-text": "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4M10 9H8M16 13H8M16 17H8",
    "arrow-left": "M19 12H5M12 19l-7-7 7-7",
    "external-link": "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
    "undo-2": "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11",
    "info": "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01",
    "more-horizontal": "M12 12h.01M19 12h.01M5 12h.01",
    "mail": "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM22 6l-10 7L2 6",
    "history": "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M12 7v5l4 2",
    "triangle-alert": "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01",
    "arrow-up": "m5 12 7-7 7 7M12 19V5",
    "arrow-down": "M12 5v14m7-7-7 7-7-7",
    "minus": "M5 12h14",
    "eye-off": "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49M14.084 14.158a3 3 0 0 1-4.242-4.242M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143M2 2l20 20",
    "ban": "M4.929 4.929 19.07 19.071M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0",
    "trash-2": "M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6",
    "play": "M6 3l14 9-14 9V3z",
    "send": "M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11zM21.854 2.147l-10.94 10.939",
    "shield-alert": "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM12 8v4M12 16h.01",
    "refresh-cw": "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
    "flag": "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7",
    "thumbs-up": "M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z",
    "thumbs-down": "M17 14V2M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z",
    "circle-check": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M9 12l2 2 4-4",
    "circle-x": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M15 9l-6 6M9 9l6 6",
    "lock": "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM7 11V7a5 5 0 0 1 10 0v4",
    "unlock": "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM7 11V7a5 5 0 0 1 9.9-1",
    "bell-off": "M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7M10.3 21a1.94 1.94 0 0 0 3.4 0M2 2l20 20",
    "user-round": "M18 20a6 6 0 0 0-12 0M12 14a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  };

  function normalizeIconName(name) {
    if (typeof name !== "string") return "";
    var trimmed = name.trim();
    if (!trimmed) return "";
    if (PATHS[trimmed]) return trimmed;
    var kebab = trimmed
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/[_\s]+/g, "-")
      .toLowerCase();
    if (kebab === "alert-triangle") return "triangle-alert";
    return kebab;
  }

  function hasIcon(name) {
    var key = normalizeIconName(name);
    return Boolean(key && PATHS[key]);
  }

  function icon(name, size, stroke) {
    var svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size || 16));
    svg.setAttribute("height", String(size || 16));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", String(stroke || 2));
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "ic");
    var path = document.createElementNS(SVG, "path");
    var key = normalizeIconName(name);
    path.setAttribute("d", PATHS[key] || PATHS.chat);
    svg.appendChild(path);
    return svg;
  }

  /**
   * Shared Inbox priority marker parity with `ui/src/components/operator/InboxPriorityMarker.tsx`.
   * Precedence: Info (empty compact slot) -> Urgent (TriangleAlert) -> High (ArrowUp) -> Low (ArrowDown) -> Normal (Minus).
   */
  var PRIORITY_SPECS = {
    urgent: { icon: "triangle-alert", label: "Urgent", ariaLabel: "Urgent priority", boxed: true },
    high: { icon: "arrow-up", label: "High", ariaLabel: "High priority", boxed: true },
    normal: { icon: "minus", label: "Normal", ariaLabel: "Normal priority", boxed: false },
    low: { icon: "arrow-down", label: "Low", ariaLabel: "Low priority", boxed: false },
    info: { icon: "info", label: "Info", ariaLabel: "Info entry", boxed: false },
  };

  function priorityLevel(input) {
    if (!input) return "normal";
    if (input.isInfo || input.state === "info") return "info";
    var urgency = typeof input.urgency === "string" ? input.urgency.trim().toLowerCase() : "";
    if (urgency === "urgent" || urgency === "critical") return "urgent";
    var priority = typeof input.priority === "string" ? input.priority.trim().toLowerCase() : "";
    if (priority === "urgent" || priority === "critical") return "urgent";
    if (priority === "high") return "high";
    if (priority === "low" || urgency === "low" || urgency === "fyi" || urgency === "quiet") return "low";
    return "normal";
  }

  function priorityMarker(input, opts) {
    var level = priorityLevel(input);
    var spec = PRIORITY_SPECS[level] || PRIORITY_SPECS.normal;
    var variant = opts && opts.variant === "chip" ? "chip" : "icon";
    if (variant === "icon") {
      if (level === "info") return null;
      return h(
        "span",
        {
          class: "inb-pm inb-pm-" + level,
          "data-inbox-priority": level,
          title: spec.ariaLabel,
          "aria-label": spec.ariaLabel,
        },
        icon(spec.icon, 13, spec.boxed ? 2.1 : 2),
      );
    }
    return h(
      "span",
      {
        class: "inb-pm-chip inb-pm-" + level,
        "data-inbox-priority": level,
        title: spec.ariaLabel,
        "aria-label": spec.ariaLabel,
      },
      icon(spec.icon, 12, 2.1),
      h("span", null, spec.label),
    );
  }

  /** A name's hue, the same every time: the avatar pastels. */
  function hue(name) {
    var x = 0;
    for (var i = 0; i < name.length; i += 1) x = (x * 31 + name.charCodeAt(i)) % 360;
    return x;
  }

  function initials(name) {
    var words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return "?";
    var first = Array.from(words[0]);
    var second = words[1] ? Array.from(words[1])[0] : first[1] || "";
    return (first[0] + second).toUpperCase();
  }

  var AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

  /** A face: the name's initials on its pastel. Decorative: the name is always written beside it. */
  function avatar(name, size) {
    return h("span", { class: "av", "aria-hidden": "true", style: "--s:" + (size || 28) + "px;--h:" + hue(name) }, initials(name));
  }

  /**
   * The address of an agent's own picture (`/__avatars__/<agentId>`: the uploaded one, else the face Arc made for it,
   * readable with no sign-in, and the app's own address under its `img-src 'self'`), or "" for anything that is not an
   * agent id as the runtime makes them (`routing/session-key.ts`): never a path such as "..". `face` and the org chart's
   * boxes both ask here.
   */
  function faceSrc(agentId) {
    var id = typeof agentId === "string" ? agentId.trim() : "";
    return AGENT_ID.test(id) ? "/__avatars__/" + encodeURIComponent(id) : "";
  }

  /**
   * An agent's own face, as Arc draws it everywhere (Frank, 25 Nov 2026: the agents' real avatars, not letters): its
   * picture (`faceSrc`) over the name's initials, which stay only when the picture cannot load. Every page uses this one
   * helper. Decorative: the name is written beside it.
   */
  function face(agentId, name, size) {
    var box = avatar(name, size);
    var src = faceSrc(agentId);
    if (!src) return box;
    var img = h("img", { src: src, alt: "", decoding: "async", loading: "lazy" });
    img.addEventListener("load", function () {
      box.classList.add("has-img");
    });
    img.addEventListener("error", function () {
      img.remove();
    });
    box.appendChild(img);
    return box;
  }

  /** The agent a session key belongs to (`agent:<id>:...`), or "". */
  function agentOfKey(sessionKey) {
    var m = /^agent:([^:]+):/.exec(typeof sessionKey === "string" ? sessionKey : "");
    return m ? m[1] : "";
  }

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  /** Whether `ms` is a moment a Date can hold. */
  function valid(ms) {
    return typeof ms === "number" && isFinite(ms) && !isNaN(new Date(ms).getTime());
  }

  /** "14:05", in the viewer's own time: a clock time, as the lanes' ruler marks it. */
  function clock(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  /**
   * The calendar day a moment fell on, in the viewer's own time: "today", "yesterday", "Mon 23 Nov" earlier this year,
   * else "23 Nov 2025". `when` says a day this way, and so do Activity's day lines.
   */
  function day(ms, now) {
    if (!valid(ms)) return "";
    var d = new Date(ms);
    var t = new Date(valid(now) ? now : Date.now());
    if (sameDay(d, t)) return "today";
    if (sameDay(d, new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1))) return "yesterday";
    if (d.getFullYear() === t.getFullYear()) return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()];
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
  }

  /**
   * A moment as a person says it, in the viewer's own time (Frank, 25 Nov 2026: human time across the live app):
   * "just now", "5 min ago", "an hour ago", "today 14:21", "yesterday 09:40", "Mon 23 Nov", "23 Nov 2025". A moment
   * after `now` (a clock out of step) is "just now". Its twin in the UI is `ui/src/lib/human-time.ts`, and a parity
   * test holds the two alike.
   */
  function when(ms, now) {
    if (!valid(ms)) return "";
    if (!valid(now)) now = Date.now();
    var min = (now - ms) / 60000;
    if (min < 1) return "just now";
    if (min < 60) return Math.floor(min) + " min ago";
    if (min < 120) return "an hour ago";
    var name = day(ms, now);
    return name === "today" || name === "yesterday" ? name + " " + clock(ms) : name;
  }

  /** The exact moment, for a hover: "Tue 25 Nov 2026, 14:21:05", in the viewer's own time. */
  function stamp(ms) {
    if (!valid(ms)) return "";
    var d = new Date(ms);
    return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear() + ", " + clock(ms) + ":" + pad(d.getSeconds());
  }

  /**
   * How long since `ms`, as a span and never a moment: "under a minute", "41 min", "3 h", "2 d". A hold's "for 41 min"
   * and "oldest waiting 29 min" say it.
   */
  function span(ms, now) {
    var min = Math.max(0, (now - ms) / 60000);
    if (min < 1) return "under a minute";
    if (min < 60) return Math.floor(min) + " min";
    if (min < 48 * 60) return Math.floor(min / 60) + " h";
    return Math.floor(min / 1440) + " d";
  }

  function sayTime(el, now) {
    var at = Number(el.getAttribute("data-at"));
    var words = (el.getAttribute("data-prefix") || "") + (el.hasAttribute("data-span") ? span(at, now) : when(at, now));
    if (el.textContent !== words) el.textContent = words;
  }

  /**
   * Points a `<time>` at a moment: its words are `when`'s, after `prefix` ("started "), its `datetime` the moment and
   * its title the exact stamp. With `asSpan` its words are how long since instead (`span`: a "Running for 41 min").
   * With no moment it is left empty. `retime` says it again as the clock moves on.
   */
  function setTime(el, ms, now, prefix, asSpan) {
    if (!valid(ms)) {
      ["datetime", "title", "data-at", "data-prefix", "data-span"].forEach(function (name) {
        el.removeAttribute(name);
      });
      el.textContent = "";
      return el;
    }
    el.setAttribute("datetime", new Date(ms).toISOString());
    el.setAttribute("title", stamp(ms));
    el.setAttribute("data-at", String(ms));
    el.setAttribute("data-prefix", prefix || "");
    if (asSpan) el.setAttribute("data-span", "");
    else el.removeAttribute("data-span");
    sayTime(el, now);
    return el;
  }

  /** A moment drawn as its own element: `<time datetime title>` with `when`'s words (`setTime`). */
  function time(ms, now, prefix) {
    return setTime(document.createElement("time"), ms, now, prefix);
  }

  /** Says every moment under `root` again as of `now`, so "2 min ago" does not stay put between reads. */
  function retime(root, now) {
    Array.prototype.forEach.call((root || document).querySelectorAll("time[data-at]"), function (el) {
      sayTime(el, now);
    });
  }

  function enter(node) {
    if (reduce || !node.animate) return;
    node.animate([{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: EASE });
  }

  function leave(node, done) {
    if (reduce || !node.animate) return done();
    node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-in", fill: "forwards" }).onfinish = done;
  }

  /** A field's caret and selection, or null for an element that has none (a button, a choice, an input of a kind without one). */
  function selectionOf(el) {
    try {
      return typeof el.selectionStart === "number" ? [el.selectionStart, el.selectionEnd, el.selectionDirection] : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Runs `move`, which moves nodes about the page, and hands focus back to the element that had it, with its caret,
   * selection and scroll, if the move took it (Frank, 26 Nov 2026 09:31: nothing may take a text box from the person
   * writing in it). A browser drops focus from an element whose node is taken out and put back, though its text stays,
   * so the next keystroke went nowhere. An element the move removed for good is not followed: its row has gone.
   */
  function keepFocus(move) {
    var el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return move();
    var selection = selectionOf(el);
    var scroll = [el.scrollTop, el.scrollLeft];
    var result = move();
    if (el.isConnected && document.activeElement !== el && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
      if (selection && el.setSelectionRange) {
        try {
          el.setSelectionRange(selection[0], selection[1], selection[2] || "none");
        } catch (e) {
          /* a field whose kind changed under it keeps the caret the browser gives it */
        }
      }
      el.scrollTop = scroll[0];
      el.scrollLeft = scroll[1];
    }
    return result;
  }

  /** Move a box's children from where they were to where `mutate` puts them, by transform only. */
  function flip(box, mutate) {
    var kids = Array.prototype.slice.call(box.children);
    var before = kids.map(function (kid) {
      return kid.getBoundingClientRect();
    });
    // A row moved to its new place is taken out and put back: what had focus in it keeps it.
    keepFocus(mutate);
    if (reduce) return;
    kids.forEach(function (kid, i) {
      if (!kid.isConnected || !kid.animate) return;
      var now = kid.getBoundingClientRect();
      var dx = before[i].left - now.left;
      var dy = before[i].top - now.top;
      if (dx || dy) kid.animate([{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "none" }], { duration: 220, easing: EASE });
    });
  }

  /** A list kept by key: new items enter, gone ones leave, the rest move to their new places. */
  function keyedList(box, spec) {
    var nodes = new Map();
    var leaving = new Map();
    var first = true;
    return function (items) {
      var keep = new Set(items.map(spec.key));
      var fresh = [];
      flip(box, function () {
        items.forEach(function (item, i) {
          var key = spec.key(item);
          var node = nodes.get(key) || leaving.get(key);
          if (leaving.has(key)) {
            // Back before it had gone: the same row stays, never a second copy beside the first.
            leaving.delete(key);
            nodes.set(key, node);
            if (node.getAnimations) node.getAnimations().forEach(function (a) {
              a.cancel();
            });
            node.style.pointerEvents = "";
          }
          if (!node) {
            node = spec.make(item);
            nodes.set(key, node);
            fresh.push(node);
          } else if (spec.update) spec.update(node, item);
          if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null);
        });
        nodes.forEach(function (node, key) {
          if (keep.has(key)) return;
          nodes.delete(key);
          leaving.set(key, node);
          node.style.pointerEvents = "none";
          leave(node, function () {
            if (leaving.get(key) !== node) return;
            leaving.delete(key);
            node.remove();
          });
        });
      });
      // The first draw is history: it lands settled.
      if (!first) fresh.forEach(enter);
      first = false;
    };
  }

  /** How long a list waits after the pointer leaves it, or focus goes, before it takes what it held. */
  var HOLD_AFTER_MS = 400;

  /**
   * A list that never moves under the person: while the pointer is over it, or focus is inside it (a row being read, a
   * field being typed in, a button about to be pressed), or (when `opts.scrollHold` is true) while the page is scrolled
   * away from its top, what arrives is held, and a pill says how many new rows wait. It is drawn when they leave or
   * scroll back to the top (after `HOLD_AFTER_MS`), or at once from the pill (Frank, 23 Nov 2026: the screen never
   * moves under someone typing or tapping). `draw(items)` is the list's own drawing (a `keyedList`); `key(item)` names a
   * row, so the pill counts only rows not already shown. Returns `update(items, now)`, `pill` (to place above the list)
   * and `drop(k)`; `now` draws at once whatever the pointer, focus or scroll, for a change the person asked for.
   */
  function held(box, draw, key, opts) {
    var scrollHold = !!(opts && opts.scrollHold);
    var scrollEl = opts && opts.scrollEl;
    var shown = new Set();
    var pending = null;
    var timer = null;
    var pill = h("button", { type: "button", class: "held-pill", hidden: true });
    function scrolled() {
      if (!scrollHold) return false;
      var top = scrollEl ? scrollEl.scrollTop : window.scrollY || (document.documentElement ? document.documentElement.scrollTop : 0) || 0;
      return top > 8;
    }
    function busy() {
      return box.matches(":hover") || box.contains(document.activeElement) || typing() || scrolled();
    }
    function apply() {
      timer = null;
      if (!pending) return;
      var items = pending;
      pending = null;
      pill.hidden = true;
      shown = new Set(items.map(key));
      draw(items);
    }
    function later() {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        if (busy()) return later();
        apply();
      }, HOLD_AFTER_MS);
    }
    box.addEventListener("pointerleave", later);
    box.addEventListener("focusout", later);
    if (scrollHold) {
      var onScroll = function () {
        if (pending && !scrolled()) later();
      };
      (scrollEl || window).addEventListener("scroll", onScroll, { passive: true });
    }
    pill.addEventListener("click", function () {
      apply();
      // The pill hides itself: focus goes to the first thing in the list it opened, never lost to the page.
      var first = box.querySelector("button, input, [tabindex]");
      if (first) first.focus();
    });
    /** Forget a row the person removed themselves (an answered question), so a held read cannot bring it back. */
    function drop(k) {
      shown.delete(k);
      if (!pending) return;
      pending = pending.filter(function (item) {
        return key(item) !== k;
      });
    }
    function update(items, now) {
      if (now || !busy()) {
        pending = items;
        return apply();
      }
      pending = items;
      var fresh = items.filter(function (item) {
        return !shown.has(key(item));
      }).length;
      pill.hidden = fresh === 0;
      pill.textContent = fresh === 1 ? "1 new" : fresh + " new";
      later();
    }
    return { update: update, pill: pill, drop: drop };
  }

  /**
   * Whether the person is typing anywhere on the page: then every held list holds, since a list that grows above the
   * box moves it down (ui-motion: nothing beside or below a change moves).
   */
  function typing() {
    var el = document.activeElement;
    return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !el.readOnly));
  }

  /**
   * Open or close a part in place, its height moving through the measured content (ui-motion: a disclosure's body
   * animates its height; under reduced motion it just shows).
   */
  /** What takes room above and below a part besides its content: all of it moves with the height in `reveal`. */
  var BOX_SIDES = ["marginTop", "marginBottom", "paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"];

  function reveal(part, open) {
    if (part.getAnimations) part.getAnimations().forEach(function (a) {
      a.cancel();
    });
    if (reduce || !part.animate) {
      part.hidden = !open;
      return;
    }
    part.hidden = false;
    // Its whole laid-out height (the border box: scrollHeight leaves out borders) and every margin, padding and border
    // it has grow from nothing together and shrink to nothing together. A padding that stayed while the height reached
    // 0 was the jump at the end of a close, and at the start of an open (Frank, 25 Nov 2026 15:10).
    var style = window.getComputedStyle(part);
    var full = { height: part.offsetHeight + "px", opacity: 1 };
    var none = { height: "0px", opacity: 0 };
    BOX_SIDES.forEach(function (name) {
      full[name] = style[name];
      none[name] = "0px";
    });
    part.style.overflow = "hidden";
    part.animate(open ? [none, full] : [full, none], { duration: 180, easing: EASE }).onfinish = function () {
      part.style.overflow = "";
      if (!open) part.hidden = true;
    };
  }

  /** Play a one-off class again (a wash, a ring): remove, reflow, add. */
  function replay(node, className) {
    if (reduce || !node) return;
    node.classList.remove(className);
    void node.offsetWidth;
    node.classList.add(className);
  }

  window.ArcLiveDom = Object.freeze({
    reduce: reduce,
    keepFocus: keepFocus,
    h: h,
    icon: icon,
    hasIcon: hasIcon,
    priorityLevel: priorityLevel,
    priorityMarker: priorityMarker,
    avatar: avatar,
    face: face,
    faceSrc: faceSrc,
    agentOfKey: agentOfKey,
    initials: initials,
    clock: clock,
    day: day,
    when: when,
    stamp: stamp,
    span: span,
    time: time,
    setTime: setTime,
    retime: retime,
    enter: enter,
    keyedList: keyedList,
    held: held,
    reveal: reveal,
    replay: replay,
  });
})();
