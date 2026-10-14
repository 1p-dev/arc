---
name: ui-sidekick-panel
parent: sidekick-router
description: "The Sidekick side panel and chat windows: agent faces, the All agents picker, the chat list, project selector, New chat, the pin, Open in browser, and previews opening as windows. Use when someone chatting from Sidekick asks about the panel around the chat or where a link or file opened."
tier: deferred
tags: [sidekick, rider, side-panel, panel, chat-window, desktop, pin, open-in-browser, preview, viewer, agent-chips, project-selector, new-chat, windows, macos, all-agents, picker, faces, displays, dragging, move, chats, recent, folders, pinned, download, all-projects, link, file, not-shown, paired-computer, font, use-the-player-one-font, this-computers-font]
metadata:
  player-one:
    emoji: "🪟"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# The Sidekick side panel

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

When a person chats with you from Sidekick, they are in the **side panel**: a full-height panel at the edge of their screen, above every other window, which their instance draws and the app holds. It opens with a click on the tray or menu bar icon, a global shortcut, or a desktop shortcut for one agent, and it closes when they click elsewhere, press Esc, or click the icon again, unless it is pinned. The chat inside it is the ordinary chat, at a desktop text size, with the same composer, attachments, voice and progress line the `player-one-ui` skill describes. Only the frame around it is different, and that frame is what this skill covers.

The same page is the chat inside the Sidekick browser extension's panel, which has no pin and whose close closes the browser's side panel; the `ui-sidekick-browser-panel` skill has that surface. You do not see the panel and cannot open, close, pin or move it. What you can do is name the control and say where a thing went.

## The header

One bar at the top, which is also how the panel is moved. Left to right:

- The Player One mark, which starts a new chat with the open agent, then the other agents they have used most recently, up to five, as a row of small overlapping faces with no names on the bar. Hovering a face, or reaching it with the keyboard, shows the agent's name and the one line the site says about it; clicking switches the panel to that agent. The open agent is not in the row: it is named in the bar below.
- **All agents** (the "+" at the end of the row) opens the site's agent picker: a search box, then every agent with its avatar, name and what it does.
- The font button: **Use the Player One font** or **Use this computer's font** switches the panel's text between Player One's own typeface and the computer's (the computer's is the default), and the panel remembers the choice.
- The pin: **Keep the panel open** or **Let the panel close**. Pinned, the panel stays put when they click elsewhere or another window takes focus; Esc and the icon still hide it.
- **Open in browser** opens the current chat's ordinary page in their default browser, where the full web app is, the tabs beside the chat and the sidebar included.
- **Close the panel**, at the far right, hides it; the icon brings it back.

Dragging the bar moves the whole panel, as a title bar does; the chips and buttons still click. It snaps to a side of whichever display it is dropped on, and remembers. The icon's menu also offers **Move panel to** with a left and a right entry per display, for the keyboard route.

## Choosing a chat

With an agent chosen and no chat open, a bar shows that agent's face, name and one line about it; the small chevron at the face's corner (**Choose an agent**) opens the same picker as the "+". Below it is the web app's own chat list for that agent, across every project: **Folders** (every project's chat folders in one tree, named after their project where two clash) and **Pinned**, each with its **Show**, **All** and **Hidden** filter, then the recent chats grouped by day, with the sidebar's cog on their header (which kind of chat, unread or read, **Mark all read**; the `ui-layout` skill has the menu) and loading more as they scroll. Helper chats show around the chat they belong to here as in the sidebar. Each row has the same actions as in the sidebar: pin, rename, fold into a folder, hide, delete. What the panel leaves out is the sidebar's agent switcher and **Search all chats**, since the header owns the agent and the panel cannot leave its page. The footer holds the project selector at the left (**All projects** first and by default) and **New chat** at the right, which starts a chat with the chosen agent in the project selected there. Under **All projects** the project button wears the site's dark red and **New chat** is greyed, because a chat belongs to one project: hovering it, or pressing the Player One mark, says "Choose a project first: a new chat belongs to one", and both work again the moment a project is chosen. Leaving a blank chat puts the scope back to All projects when that is what they had, and a project change that drops the open agent out of scope moves the panel to that project's first agent rather than to an empty page.

With a chat open, a thin bar above it carries **Back to chats**, the chat's title, and at its right the chat's own information and more controls, the same ones that float over the transcript on the site (the pin is in that more menu). The composer is the desktop one: the model and effort chip, the context gauge, the keyboard behaviour and the voice controls with their shortcut are all where the web app has them. The model picker and the pickers behind **Move to folder** and **Move to project** open as bottom sheets, as on a phone. A face on the row above the composer, or on the helpers map, opens that chat inside the panel.

The panel remembers the last agent and chat and the pin per computer, in the panel itself, so reopening it shows what was last open. None of that is readable from here.

## Links, files and previews

The panel is allowed one destination, its own page, so:

- **Every link you produce opens in their default browser**, the instance's own pages included. Say so when you hand someone a link from the panel; they will not see the page inside the panel.
- **A preview opens as its own window.** An image, a PDF, markdown, HTML, CSV, code or an Office file, whether attached, generated, or shown by you in a `panels` file tab, opens in a native window of the operating system's own, resizable and closable, with the file's name in its title bar and a quiet row above the file with **Download** and **Open in browser**. The panel draws no tabs beside the chat: the tab you make visible opens in that window instead, and a document you generate without opening a tab shows as its card in the message with **View**, which a click opens in the window.
- A page you open in a `panels` `url` or `browser` tab (a managed browser session, a login handoff included) opens in the same kind of window, with **Take control** and **Hand back** where the site has them. A page that refuses to be framed goes to their default browser instead, as does a kind none of the viewers can show (an archive, an installer, a font).

Files dropped onto the panel and the paperclip's file dialog both attach. Downloads go to their Downloads folder. The microphone is asked for once per connection and remembered.

## Chat windows

Besides the panel, the app can open one window per agent: the agent's current conversation, titled with the agent's name and the instance's name, opened from an agent's face in the companion window. It opens the agent's current chat, never a blank one; a new chat starts inside it, as in the browser. A window that could not arrive signed in says "This window did not arrive signed in. Sign in again from the Connection page, then open the chat again." On a Mac, Command-W closes a chat window and Command-Q quits the whole app.

## What you know about them

Your standing line for the computer names it, says what machine it is, and carries the access its owner chose; the `sidekick-router` skill reads it. The person is not shown any notice about which window they are in, so do not refer to one. Whether they are in the panel, a chat window or the browser changes nothing about what you may do on the computer: that is the access line, and only the app changes it.

## Related places

- The Devices page, the instance's list of paired computers and browsers -- `/admin/devices`
- The full web app for the same chat is one click away for them: **Open in browser**

Routes are link targets; show a readable label, never a bare path, and the `web-ui-pages` skill is the authority for any other route. A link from the panel opens in their browser.

Coverage is info: you chat here as anywhere; the panel's controls are the person's own, on their computer.
