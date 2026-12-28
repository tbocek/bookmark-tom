# Tom's Bookmark Saver

**What**: Tom's Bookmark Saver is a browser extension designed to synchronize bookmarks between your local browser and a remote WebDAV server. It handles authentication, fetching, updating, and synchronizing of bookmarks to ensure data consistency between local and remote sources. The extension also includes a confirmation interface for reviewing changes before they are applied.

**Why**: Since I have multiple machines which are synchronized with Nextcloud, I also wanted a simple solution for syncing bookmarks. Unfortunately, the export/import feature of Firefox creates files with modified content and a new timestamp, so I ended up with a lot of conflicts. Another option is to use Firefox Sync, but this requires yet another account, or alternatively [self-host](https://github.com/mozilla-services/syncstorage-rs) it. Both options are not optimal and I wanted to have something that works with my existing setup. Also, I wanted to try GenAI, so this seems like a good real-world project ([read my findings](Background.md)).

**How**: Plain JavaScript with HTML/CSS, no build step and no runtime dependencies.

**Limitations**: Bookmark ids differ between browsers, so the sync identifies a bookmark by its title, url and folder. A bookmark with a new title, url or folder is seen as removed and added again. On the other machines a new title or folder still changes the bookmark in place, so it keeps its tags, keyword and date added there; one with a new url does not. Separators and folders without a name are not synced.

[![Tom's Bookmark Saver](https://img.youtube.com/vi/Cs-66kEOFVY/0.jpg)](https://www.youtube.com/watch?v=Cs-66kEOFVY "Tom's Bookmark Saver")

## User Setup
To install the extension, follow these steps:

* Visit the [Tom's Bookmark Saver add-on page](https://addons.mozilla.org/en-US/firefox/addon/tom-s-bookmark-saver/).
* Click on the "Install" button to add the extension to your browser.

### Developer Setup
If you want to extend or run from source, then you can get the sources from GitHub:

```
git clone git@github.com:tbocek/bookmark-tom.git
```
Next, open Firefox and navigate to:
```
about:debugging#/runtime/this-firefox
```
Then, click on "Load Temporary Add-on..." and select the ```src/manifest.json``` file from the cloned repository. The extension should now be visible in your browser. To apply code changes:
   * Click "Reload".
   * To view logs, click "Inspect". A new window will open where you can see the console logs.

The repository ships a devcontainer (```.devcontainer/```) with nodejs, npm, yarn and jq installed. Dependencies are installed with:

```
yarn install
```

The available scripts are:
```
npm run test    # unit tests (mocha)
npm run lint    # web-ext lint on src/
npm run build   # packages src/ into web-ext-artifacts/
```

## Extension/Addon Setup
To make this extension/addon work, enter your WebDAV settings in the options:

![setup](setup.png)

* **WebDAV URL, Username, Password**: the full URL of the bookmark file (starting with https:// or http://), for example on Nextcloud. The folder has to exist; the first sync creates the file. The extension logs in with HTTP Basic authentication: if your account uses two-factor login, create an app password for it. Over http:// the password travels unencrypted.
* **Check every (minutes)**: how often the timer syncs (default: 5).
* **Ask before applying sync changes**: "Only for removals or more than 10 changes" (default) or "Always".
* **Save** stores the settings. **Test connection** reads the file on WebDAV to check them and saves them if that works. If the file does not exist yet, it checks that its folder does. Saving the settings starts a sync right away.
* **Download config** / **Load config** save the settings to a file and read them back, to set up another machine. The file holds your password in clear text.
* The settings are kept in Firefox's synced extension storage. If you use Firefox Sync with add-ons turned on, they travel to your other Firefox installations, the password included.
* **Clear tombstones older than** removes old tombstones (see [Tombstones](#tombstones)) on WebDAV and in this browser. Deletions made in this browser that have not reached WebDAV yet keep theirs.
* **Push this version to WebDAV**: see [This Version Is Master](#this-version-is-master).
* **Show debug logs** prints the changes of the last 3 syncs that changed something to the browser console, and for the newest one also the states it merged (baseline, this browser, WebDAV, result).

### Synchronization

Once the configuration works, check the sync popup for errors. After a successful sync, it looks like this:

![popup](popup.png)

If something is wrong, the error message is shown in this popup, and the toolbar button shows a red "!". A change Firefox refused is listed there too. If the file on WebDAV is not a bookmark list (a damaged file, or a login page the server sends instead), the sync stops there and changes nothing: check the address, or repair or delete the file.

When changes wait for your confirmation, the toolbar button shows a blue "?" and the popup says so; "Sync now" opens the confirmation page.

Changes are applied automatically as long as no bookmark would be removed from this browser and no more than 10 bookmarks change at once. Moves, renamed titles and position changes count as kept. Otherwise the sync asks first (see [Synchronization Triggers](#synchronization-triggers)). To confirm every change, set "Ask before applying sync changes" to "Always" in the options. The confirmation page shows the changes coming from WebDAV under "This browser", and your changes going to WebDAV under "WebDAV". Nothing is applied until you click Proceed:

![confirmation](confirmation.png)

### This Version Is Master

If a machine wants to push changes you do not want (for example duplicates from a machine that was offline for a long time), you can skip the merge and make one machine the master. Use "This version is master" on the confirmation page, or "Push this version to WebDAV" in the options. Click the button, then click it again to confirm; a double click counts once. This overwrites the WebDAV file with the bookmarks of this browser. Anything that only existed on WebDAV is written as a tombstone, so your other machines delete it on their next sync instead of pushing it back.

## Synchronization Algorithm

### Evolution: From 2-Way to 3-Way Sync

#### The Problem with 2-Way Sync

The original implementation used a simple 2-way sync that compared **local bookmarks** with **remote bookmarks**. This worked fine for a single machine but caused problems with multiple machines:

```
2-WAY SYNC:
  Local State  <-->  Remote State
       ↓                  ↓
    Compare and apply changes
```

**Issues with 2-way sync:**
- **No change detection**: Cannot tell if a bookmark was added locally or deleted remotely
- **False conflicts**: Moving a bookmark on Machine A, then syncing Machine B would show a conflict (old position vs new position) even though there's no real conflict
- **Cascading sync loops**: Changes applied during sync would trigger new change events, causing infinite sync loops

#### The 3-Way Sync Solution

The current implementation uses a 3-way merge algorithm with three states:

```
3-WAY SYNC:
  oldRemoteState ──┬── currentLocalState
                   │
                   └── currentRemoteState
                            ↓
                   Calculate merged newState
                            ↓
         ┌──────────────────┴──────────────────┐
         ↓                                     ↓
  localChanges = diff(local, newState)   remoteChanges = diff(remote, newState)
```

**The three states:**
1. **oldRemoteState**: The bookmarks as this machine and WebDAV agreed on them at the last successful sync (baseline, no tombstones)
2. **currentLocalState**: Current local bookmarks (what the user has now)
3. **currentRemoteState**: Fresh remote state fetched at sync time

By comparing both local and remote against the **same baseline** (oldRemoteState), we can accurately determine:
- What changed locally since last sync
- What changed remotely since last sync
- Whether a bookmark missing on one side was deleted there or added on the other

### Bookmark Matching Strategy

A bookmark is identified by its **title, url and path** (folder hierarchy). Its position (`index`) is not part of the identity:

- Same title, url and path at a different index: the same bookmark at a new position. The sync only moves it.
- Two copies with the same title and url in one folder are one bookmark to the sync. The extension merges them, and folders with the same name in one folder too: at startup, and whenever you add, move or change a bookmark (the copy you just touched is kept). Folders without a name are left alone.
- A new title, url or folder: the old bookmark is removed and a new one is added (delete + insert). The confirmation page shows such a pair as one change (a new title, a new url or a move).

### Tombstones

When a bookmark or folder is deleted, a **tombstone** record is created instead of immediately removing it:

```javascript
{
  title: "Deleted Bookmark",
  url: "https://example.com",
  path: ["Bookmarks Toolbar", "Work"],
  deleted: true,
  deletedAt: 1706745600000
}
```

Tombstones serve several purposes:
- Propagate deletions to other machines during sync
- Distinguish "deleted" from "never existed"

Tombstones are cleaned up when:
- The bookmark is recreated (revived)
- A folder tombstone exists but the folder has content (folder survives)
- You clear them in the options ("Clear tombstones older than"). A machine that has not synced since then may bring those bookmarks back. Deletions made in this browser that have not reached WebDAV yet keep their tombstones.

### No Conflicts to Resolve

The sync never asks you to choose between two versions of a bookmark. A bookmark with a new title, url or folder counts as a new bookmark, so edits on two machines never collide: each edit removes the old version and adds a new one, and both new versions are kept.

```
Baseline:    { title: "News", url: "https://news.com" }
Local:       { title: "Daily News", url: "https://news.com" }
Remote:      { title: "Tech News", url: "https://news.com" }
                     ↓
Result:      both "Daily News" and "Tech News"
```

The same happens when one machine changes the title and the other the url (both versions are kept, not merged into one), or when two machines move the same bookmark into different folders (it ends up in both). Remove the version you do not want; the removal syncs like any other.

A deletion only removes the version the deleting machine knew:

```
Baseline:    { title: "News", url: "https://news.com" }
Local:       (deleted)
Remote:      { title: "News", url: "https://news.com/updated" }
                     ↓
Result:      "News" with https://news.com/updated stays
```

Positions are merged per folder. The order on WebDAV is the start: it holds what the other machines moved. What the syncing machine moved or added goes right after the bookmark it follows there; a bookmark added at the end stays at the end, one added at the top stays at the top. If both machines moved the same bookmark, the syncing machine wins. After applying the changes, the sync puts each folder whose order differs into the merged order, moving only the bookmarks that are out of place, so a folder sorted on one machine arrives sorted, and a new or renamed folder keeps its place.

```
Baseline:    a b c d e
Local:       e a b c d      (e moved to the top)
Remote:      b c d e a      (a moved to the end)
                     ↓
Result:      e b c d a      (both moves)
```

### Corner Cases and Edge Scenarios

#### Index-Only Changes

When a bookmark's position changes as a **side effect** of another operation (adding/removing a sibling), this is not considered a move: a bookmark counts as moved only if its order relative to the bookmarks that were there before changed.

```
Baseline:    x a b c
Local:       y x a b c      (y added at the top: every index shifts)
Remote:      x c a b        (c moved up)
                     ↓
Result:      y x c a b      (the move from the other machine arrives)
```

#### Folder Deletion with New Content

When a folder is deleted on one machine but new content is added to it on another:

```
Machine A: Has folder F with bookmarks a, b
Machine B: Has folder F with bookmarks a, b
           B deletes folder F (creates tombstones for F, a, b)
           A adds bookmark c to folder F
           A syncs first → remote has F with a, b, c
           B syncs → sees F was "deleted" locally but remote has c
                     ↓
           Folder F survives with only c
           (a and b are deleted as B intended, c is new so it stays)
```

**Key insight**: New content (c) was added AFTER B's knowledge, so B's deletion intent only applies to content B knew about (a, b).

#### Folder Deletion with Modified Content

When a folder is deleted on one machine but a bookmark in it is changed on another:

```
Machine A: Has folder F with bookmark X
Machine B: Has folder F with bookmark X
           B deletes folder F
           A renames X to X2
           Both sync
                     ↓
           Folder F survives with only X2
           (X is deleted as B intended; X2 is a new bookmark B never saw)
```

#### Move Into Deleted Folder

When a bookmark is moved into a folder that was deleted on another machine:

```
Machine A: Has root bookmark c, empty folder F
Machine B: Has root bookmark c, empty folder F
           B deletes empty folder F
           A moves c into folder F
           Both sync
                     ↓
           F survives with c inside
           (F was empty when deleted, now has content)
```

#### Nested Folder Deletion with Deep Content

```
Machine A: Has F1/F2/X
Machine B: Has F1/F2/X
           B deletes F1 (and everything inside)
           A adds Y to F2
           Both sync
                     ↓
           F1 and F2 survive with only Y
           (X is deleted, Y is new content)
```

#### Concurrent Identical Changes

When both machines make the same change, no duplicate occurs:

```
Machine A: Renames X to Y
Machine B: Renames X to Y
           Both sync
                     ↓
           Both agree, the result is Y
```

#### Bookmark Added Again

A bookmark that another machine deleted can be added again:

```
Machine A: Deletes X, syncs → WebDAV has a tombstone for X
Machine B: Syncs (X is deleted there too), then adds X again
           B syncs
                     ↓
           X stays and is pushed to WebDAV; its tombstone is removed
```

#### A Machine Joins

The first sync of a machine (a new one, after reinstalling the extension, when WebDAV is set up after installing, or when it is pointed at another WebDAV file or login) has no state it agreed on with WebDAV. It adds what only WebDAV has and pushes what only this machine has, also where WebDAV has the same bookmark in another folder: nothing moves or disappears because WebDAV has it elsewhere.

```
WebDAV:      Bookmarks Menu/Dev: GitHub, MDN        (from machine A)
Machine B:   Bookmarks Toolbar: GitHub, Work/MDN    (its first sync)
                     ↓
Result:      both places, on both machines
```

WebDAV's tombstones still delete what they name, and what you deleted on the machine before its first sync is deleted on WebDAV. Remove the copies you do not want afterwards; the removal syncs like any other.

If the file disappears from the server (deleted, moved, or replaced by an empty one), the next machine that syncs writes it again: its bookmarks and the tombstones it has stored, so that what was deleted stays deleted on the other machines. A deletion made on another machine that this one had not received yet is not among them: such a bookmark comes back. A file at an address the machine has not synced with before gets no tombstones.

### Multi-Machine Sync Scenarios

The 3-way algorithm handles 3+ machines correctly:

```
Machine A, B, C all start with same bookmarks

1. A adds bookmark X, syncs → remote has X
2. B deletes folder F, syncs → remote has X + F tombstone
3. C syncs:
   - C's oldRemoteState: no X, has F
   - C's local: no X, has F
   - Remote: has X, F tombstone
   
   Result: C gets X, deletes F locally
   
4. A syncs again:
   - Sees F tombstone from B
   - A still has F locally
   - Result: A deletes F, unless A added something to F since its last sync;
     then F stays with that content
```

Two machines that sync at the same time do not overwrite each other. Before it writes, a sync reads the file again; if another machine wrote since the sync read it, it writes nothing and merges again against the new file a second later (up to three times in a row, then at the next sync). That leaves the moment between this check and the write. It is closed on servers that give the file a strong ETag and honor If-Match (Apache mod_dav, except for one second after a write; Nextcloud): there the write goes through only if the file is still the version read. On other servers (no ETag, a weak one, or If-Match ignored, as nginx does; a proxy that compresses the answers also makes the ETag weak) a write of another machine in that moment is overwritten, and what it deleted can come back. A server that refuses such writes although the file did not change gets the write without the condition.

A sync that only changes this browser writes nothing to WebDAV. A write the server stored but whose answer got lost (a timeout, a dropped connection) counts as written once a new read shows it on WebDAV. If that read fails too, or another machine wrote in between, the machine remembers what it sent, and its next sync takes from it what WebDAV shows: what the write added and WebDAV has counts as synced, so a bookmark you remove in between stays removed, and what it removed and WebDAV no longer has counts as removed. The rest is pushed once more. WebDAV does not show everything (see Known Limits).

A write that is cut off can leave half a file on the server, which no machine can read ("Remote file is not valid JSON"). The machine that sent it recognizes its beginning and sends the whole file again at its next sync or master push. Any other broken file is left alone, also one cut off while tombstones were cleared or after the server had confirmed the write: repair it, or delete it on the server and sync. If two machines had a write without an answer and the file was cut off near its beginning, the wrong one may send its file, and a bookmark deleted on the other can come back.

### Preventing Sync Loops

Firefox reports every bookmark change as an event, also the changes the sync makes itself. The sync registers each change before it makes it (`ownBookmarks` in `bookmarks.js`), and the bookmark listeners take that event out again:

```javascript
await ownBookmarks.create({ parentId, title, url }); // registered, then created

// listener
const own = takeOwnEvent("created", id, info);  // true for the sync's own event
if (!own) {
  // a change of the user's: record its tombstones, schedule a sync
}
```

This prevents:
- Sync-applied changes being recorded as new local changes
- Cascading sync operations

A change the user makes while a sync applies its changes is still recorded, and the sync stops right there, so that nothing it would do next undoes the change (moving back a bookmark the user just moved). It writes nothing to WebDAV. What it changed here until then is recorded as synced, and the next sync does the rest from the new state. A change made while the sync writes to WebDAV comes too late to stop it: the next sync takes it as a change against what was written.

The tombstones of a change are stored the moment it happens, also while a sync is still waiting for WebDAV. If Firefox is closed before that sync ends, the next start records them, so the deletion is not lost.

Firefox can show a change in the bookmarks up to two milliseconds before it reports the event (measured in Firefox 162). Each time the sync rebuilds its view of the bookmarks, it makes one more call to Firefox before it uses what it read: for changes made through Firefox's bookmark interface, the event had arrived by the answer to that call. A rename made in that moment then still leaves a tombstone for the old name and still stops the sync. This narrows the gap; it does not close it (see Known Limits).

### Folders Without a Name and Separators

A path cannot name a folder without a name, so such folders are not synced, nor is anything inside them. Moving a bookmark into one removes it from the sync (and from your other machines); moving it out adds it again.

When another machine renames or moves a folder, the sync renames or moves it here as a whole, with its separators and folders without a name. It takes the new folder for the old one if there was none of that name, the old one holds a bookmark, and everything the sync knows in it is at the same place in the new one, apart from bookmarks that were deleted or moved to a folder that is here already. Otherwise (a folder in it was renamed or deleted as well, or another folder now has its old name, say) it moves the bookmarks one by one into a new folder, and the old one goes with its separators, as below.

When another machine deletes a folder, the sync first deletes what it knows inside and moves out what went elsewhere, then the folder, with any separators and empty folders left in it, only if no bookmark is left in it. A folder that still holds bookmarks in a folder without a name, or bookmarks put there while the sync ran, is kept, and comes back on the other machines.

Separators are not synced either: they all look alike, so the sync cannot tell one from another. Each machine keeps its own. Positions are counted without separators and folders without a name, so machines with different separators still agree on the order of the bookmarks, and a bookmark the sync places goes right before the one that follows it, leaving the separators where they are.

### Known Limits

Firefox gives an extension no way to remove a bookmark only if it has not changed. The extension looks at the bookmark and then removes it, and a change you make in between (about a millisecond) goes unseen. Firefox also reports a change up to two milliseconds after it shows in the bookmarks. In four places a change of yours in exactly that moment is lost:

- **A bookmark the sync removes** because another machine deleted it or changed its url. Move it in that moment, and it is deleted in its new folder. Rename it or change its url in that moment, and the bookmark you just edited is deleted.
- **Two identical bookmarks in one folder**, which the extension merges into one. Change one of the two or move one away in that moment, and a bookmark that is no longer a copy is removed. Of two folders with the same name, the contents of one move into the other first: rename it while they move, and it keeps its new name but not all of its contents.
- **An empty folder the sync removes** because another machine deleted it. Rename it or put an empty folder into it in that moment, and it is gone. A folder that holds a bookmark is safe: Firefox refuses to remove it.
- **A bookmark or folder the sync renames** because another machine renamed it. Rename it in that moment, and the other machine's title replaces yours.

Each needs a change to the very bookmark or folder the extension is about to remove or rename, within a few milliseconds.

Other limits, described where they belong:

- A bookmark with a new title, url or folder is a removal and an addition to the sync (see Limitations at the top).
- A bookmark you delete while the extension is disabled, or in the first moment after Firefox starts, comes back with the next sync: no tombstone was recorded, and a bookmark that is missing without one is restored, never deleted.
- On a WebDAV server without a usable version of the file, two machines that write in the same moment can overwrite each other (see Multi-Machine Sync Scenarios).
- A write to WebDAV that got no answer or an error, and a change to one of its bookmarks on another machine before this machine syncs again. This machine cannot tell whether the write arrived and goes by what WebDAV shows. A bookmark the write added, which another machine then deleted, renamed or moved, comes back. A bookmark the write removed, which another machine then added again, is removed again. A bookmark the write added, which you remove here while another machine adds the same one, is removed there too. What the write added and you then remove comes back in two cases: on a machine's first sync with the file, once another machine wrote in between, and when you clear the tombstones before the next sync.
- Firefox closed while a sync applies its changes to the bookmarks: what it added until then is not recorded as synced. If another machine deletes one of those bookmarks before this one syncs again, it comes back. A bookmark or folder that was both moved and renamed on another machine, caught between the two, ends up in the new folder twice, with the old and the new title.
- A change of yours while a sync puts a folder into the merged order stops it halfway. That half-sorted order can then win over the other machine's. No bookmark is lost; sort the folder again.
- Firefox Sync for bookmarks running next to this extension: Firefox may report the changes its own sync applies later than the extension waits for. A bookmark it removes at the very moment this extension syncs can then go without a tombstone and come back.

## Synchronization Triggers

### Automatic Sync
- A timer syncs at a regular interval, set in the options (default: every 5 minutes; from 1 minute to 35,791 minutes, about 25 days, which is the longest a timer can wait).

### Manual Sync
- "Sync now" in the popup starts a sync right away.

### Event-Driven Sync
- A bookmark change in this browser starts a sync one second later. Further changes within that second restart the wait.
- Saving the settings in the options starts a sync, and so does the start of Firefox.
- If the last sync failed, Firefox coming back online starts one.

Only "Sync now" opens the confirmation page right away. When any other sync needs confirmation, a notification asks first, so that bookmarking a page does not pull you to another tab; none comes while the confirmation page is open. It is shown once: later syncs leave it alone until you click or close it, and a click then shows the changes of the latest sync. If you missed it, the "?" on the toolbar button reminds you, and "Sync now" shows the changes. Proceed applies exactly the changes the page shows: if a newer sync replaced them meanwhile, the page reloads with the new ones. A sync that finds nothing left to do closes a page that still shows older changes.

## Browser Compatibility
The extension works with Firefox 140 or newer on the desktop. It does not work with Fennec / Firefox for Android or Wolvic, because they do not support the [bookmark API](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/bookmarks).
