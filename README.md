# Tab AutoClose

Tab AutoClose is a browser extension for keeping tab counts under control with a
global tab limit, regex-based close rules, regex-based ignore rules, and
optional bookmark saving for tabs that get closed automatically.

The options UI is designed to make those rules editable without manually
touching stored preference strings. You can set how many matching tabs should
remain open, decide whether auto-closed tabs should first be saved as bookmarks
in a selected folder, and control whether active, audible, or pinned tabs are
eligible for automatic closing at all.

Close Rules use regular expressions to decide which tabs are candidates for
cleanup. Each rule combines:

- an idle interval in seconds
- a tab group title regular expression (leave it empty to match tabs that are
  not in a tab group)
- a URL regular expression
- an optional comment

When a tab matches the tab group and URL patterns and has been inactive for at
least the configured interval, it can be considered for closing. Tabs are then
closed from oldest to newest activity until the remaining number of eligible
tabs is down to the configured threshold.

Ignore Rules also use regular expressions, but they work as exclusions. You can
define tab group ignores and URL ignores so specific tab types are
never auto-closed even if they would otherwise match a close rule.

The bookmark-saving option stores a bookmark for each tab immediately before it
is closed. If no bookmark folder is selected, tabs are simply closed without
being saved. The tab filter toggles let you include or exclude active tabs,
audible tabs, and pinned tabs from cleanup, which is useful if you want
aggressive cleanup for background tabs while leaving currently used or
intentionally pinned tabs alone.

![Tab AutoClose options panel](./screenshot.png)

## Chrome

This branch is the Chrome (Manifest V3) port of the Firefox extension.

Chrome has no containers, so a Chrome profile takes their place. Each profile
runs its own copy of the extension with its own settings, and inside a profile
the rules match tab group titles where Firefox matched container names. An
empty tab group pattern matches only tabs that are not in a group, so tabs that
an agent such as Claude in Chrome keeps in its own tab group are left alone
unless a rule names that group.

A configuration exported from the Firefox version can be imported as-is: the
storage keys are the same, and Firefox's built-in bookmark folders are mapped
to Chrome's. Container patterns are then read as tab group patterns, so review
the rules in each profile after importing.

Differences from the Firefox version:

- Rules are checked with `chrome.alarms`, which Chrome runs at most every 30
  seconds. A shorter interval still closes tabs after their idle time, but is
  checked every 30 seconds.
- Cleanup passes never overlap. A rule that comes due while another pass is
  running waits for it to finish.
- A tab is closed only after its bookmark is saved. If the bookmark folder no
  longer exists, tabs stay open and the toolbar badge shows `err`.
- Tabs in popup and app windows are never closed.
- Tabs opened by the Workspaces import as unloaded placeholders are matched
  and bookmarked by the URL they stand for.

To install it, open `chrome://extensions`, turn on Developer mode, click Load
unpacked and select this folder. Do this in every profile that should use it.
Run the tests with `make test`.

## History

This extension is based on auto-close-tabs, which is part of the following
project: https://github.com/igorlogius/webextensions/. The original extension is
public domain, but with different goals from this extension, so this is
essentially a fork of that extension developed under my own command.
