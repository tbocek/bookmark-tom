# Tom's Bookmark Saver

**What**: A Firefox extension that keeps the bookmarks of several machines in sync through one file on your own WebDAV server. It merges what changed on each machine, and asks before it removes bookmarks or changes many at once.

**Why**: Since I have multiple machines which are synchronized with Nextcloud, I also wanted a simple solution for syncing bookmarks. Unfortunately, the export/import feature of Firefox creates files with modified content and a new timestamp, so I ended up with a lot of conflicts. Another option is to use Firefox Sync, but this requires yet another account, or alternatively [self-host](https://github.com/mozilla-services/syncstorage-rs) it. Both options are not optimal and I wanted to have something that works with my existing setup. Also, I wanted to try GenAI, so this seems like a good real-world project ([read my findings](Background.md)).

**How**: Plain JavaScript with HTML/CSS, no build step and no runtime dependencies.

**Limitations**: Separators and folders without a name are not synced. For the rest, see [Known Limits](#known-limits).

[![Tom's Bookmark Saver](https://img.youtube.com/vi/Cs-66kEOFVY/0.jpg)](https://www.youtube.com/watch?v=Cs-66kEOFVY "Tom's Bookmark Saver")

## User Setup

Install it from the [Tom's Bookmark Saver add-on page](https://addons.mozilla.org/en-US/firefox/addon/tom-s-bookmark-saver/), then enter your WebDAV settings in the options:

![setup](setup.png)

* **WebDAV URL, Username, Password**: the full URL of the bookmark file, for example on Nextcloud. Its folder has to exist; the first sync creates the file. If your account uses two-factor login, create an app password. Over http:// the password travels unencrypted.
* **Check every (minutes)**: how often to sync (default: 5).
* **Ask before applying sync changes**: "Only for removals or more than 10 changes" (default) or "Always". A move or a new title is not a removal.
* **Save** stores the settings and starts a sync. **Test connection** does the same, but only if they work.
* **Download config** / **Load config** copy the settings to another machine. The file holds your password in clear text.
* **Clear tombstones older than** forgets old [deletions](#how-the-sync-works). A machine that has not synced since then may bring those bookmarks back.
* **Push this version to WebDAV**: see [This Version Is Master](#this-version-is-master).
* **Show debug logs** prints the last 3 syncs that changed something to the browser console.

If you use Firefox Sync for add-ons, it copies these settings to your other machines, the password included.

## Everyday Use

The popup shows the last sync, or what went wrong:

![popup](popup.png)

* A red **!** on the button: the last sync failed.
* A blue **?** on the button: changes wait for your confirmation. "Sync now" shows them.

The confirmation page lists under "This browser" what changes here, and under "WebDAV" what changes in the file. Nothing is applied until you click Proceed:

![confirmation](confirmation.png)

If the popup says that the file is not valid JSON, an upload was probably cut off. No bookmark is changed then, and the machine that sent the file repairs it at its next sync. If that does not help, check the URL, or delete the file on the server and sync again.

### This Version Is Master

To skip the merge and make all machines follow this one, use "This version is master" on the confirmation page, or "Push this version to WebDAV" in the options. The file is overwritten with the bookmarks of this browser. What only the file had is marked as deleted, so the other machines remove it instead of pushing it back.

## How the Sync Works

All machines share one file. A sync merges three lists:

* **Last sync**: what this browser and WebDAV agreed on last time
* **This browser**: the bookmarks here now
* **WebDAV**: the file now, with the changes of the other machines

Three rules decide the result:

1. **A deletion leaves a tombstone (†).** The entry stays in the file, marked as deleted, and every other machine that sees it deletes the bookmark too. Without a tombstone, nothing is deleted.
2. **A bookmark is its title, url and folder.** If one of them changes, the old version gets a tombstone and the new version is added.
3. **What was added since the last sync stays**, even if there is a tombstone for it. A folder stays as long as something is in it.

| What happened | Last sync | This browser | WebDAV | Result |
|---|---|---|---|---|
| Added here | – | News | – | News |
| Deleted here | News | †News | News | †News |
| Deleted earlier, added again here | – | News | †News | News |
| Renamed here | News | †News, Daily | News | †News, Daily |
| Renamed here and there | News | †News, Daily | †News, Tech | †News, Daily, Tech |
| Deleted here, renamed there | News | †News | †News, Tech | †News, Tech |
| Folder F deleted here, Blog added to it there | F/News | †F/News | F/News, F/Blog | †F/News, F/Blog |
| Gone here without a tombstone | News | – | News | News |

It works the same the other way round. The result goes to both sides and becomes the "last sync" of the next one. So there are no conflicts to resolve: if two machines change the same bookmark, both versions stay, and you delete the one you do not want.

**In the file**, a tombstone looks like this:

```json
{ "title": "News", "url": "https://news.com", "path": ["Bookmarks Toolbar"], "index": 0,
  "deleted": true, "deletedAt": 1706745600000 }
```

**Order** is merged too. The order in the file is the start, and what you moved or added here goes after the bookmark it follows here. If two machines moved the same bookmark, the later sync wins.

```
Last sync:     a b c d e
This browser:  e a b c d      (e moved to the top)
WebDAV:        b c d e a      (a moved to the end)
Result:        e b c d a      (both moves)
```

**Renamed or moved elsewhere**: the bookmark here is changed in place and keeps its tags, keyword and date added. A folder is changed as a whole too, but may lose its separators if something in it was changed as well.

**First sync of a machine**, or with a new URL or login: there is no last sync yet, so both sides get everything the other one has, except what has a tombstone. A bookmark that is in different folders ends up in both.

**Two machines at once**: before it writes, a sync checks that no other machine wrote since it read the file. If one did, it writes nothing and merges again a second later.

**You change something during a sync**: the sync stops before it could undo your change, or the next sync picks it up.

### When It Syncs

* One second after your last bookmark change
* Every 5 minutes, or as set in the options
* When Firefox starts, when you save the settings, and when the network is back after a failed sync
* When you click "Sync now"

Only "Sync now" opens the confirmation page by itself. The other syncs show a notification if they need your confirmation.

### Known Limits

Things that are not kept:

* Each machine has its own separators and folders without a name (with everything in them). A folder deleted on another machine takes its separators along; one that still holds bookmarks in a folder without a name stays, and comes back on the other machines.
* A bookmark whose url changed loses its tags, keyword and date added on the other machines.
* Copies of a bookmark in the same folder (same title and url) are merged into one, and so are folders with the same name.

A deleted bookmark can come back:

* if you delete it while the extension is off or Firefox is just starting, as there is no tombstone then
* if its tombstone was cleared, or the file was removed from the server, before all machines had synced
* if the answer to a write got lost, or Firefox was closed in the middle of a sync, and another machine deletes the bookmark before this one syncs again
* if Firefox Sync also syncs your bookmarks

In rare cases a change is lost or doubled:

* You change a bookmark or folder in the very millisecond the sync deletes, merges or renames it: your change to it can be lost.
* The answer to a write got lost, and another machine adds the same bookmark before this one syncs again: it can be deleted there.
* Two machines write in the same moment, and the server does not support strong ETags with If-Match (Nextcloud and Apache do; nginx and some proxies do not): one write overwrites the other, and what that machine deleted can come back.
* Firefox is closed while a sync moves and renames a bookmark or folder: it can end up there twice, with the old and the new title.
* You change something while a sync sorts a folder: the folder can stay half sorted. Sort it again.

## Developer Setup

```
git clone git@github.com:tbocek/bookmark-tom.git
yarn install
npm run test    # unit tests (mocha)
npm run lint    # web-ext lint on src/
npm run build   # packages src/ into web-ext-artifacts/
```

To run it from source, open `about:debugging#/runtime/this-firefox`, click "Load Temporary Add-on..." and select `src/manifest.json`. After a code change, click "Reload". "Inspect" shows the console logs. The repository also has a devcontainer with all the tools.

## Browser Compatibility

Firefox 140 or newer on the desktop. Firefox for Android and Wolvic do not support the [bookmark API](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/bookmarks).
