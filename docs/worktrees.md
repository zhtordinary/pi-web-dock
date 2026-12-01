# Worktrees in Pi Web

Pi Web can show all Git worktrees for one project in the sidebar. Use this when you want to keep separate checkouts for different branches, while keeping the project's sessions grouped together.

## When the Worktree Control Appears

The worktree switcher appears below the project picker when the selected directory is a Git repository root.

It is hidden when:

- The selected directory is not a Git repository.
- The selected directory is inside a repository, but not the repository root.
- Git cannot read the repository's worktree list.

If you are inside a repo subdirectory, open the repository root from the project picker to manage worktrees.

## Switching Worktrees

Use the worktree switcher to choose which checkout Pi Web should use for new work in that project.

Switching worktrees affects:

- New sessions started from the sidebar.
- The file Explorer.
- File mentions inserted from the Explorer.

Existing sessions stay grouped under the same project. Opening an existing session moves the effective working directory back to that session's checkout.

## Creating a Worktree

Choose `New worktree...` from the worktree menu and enter a branch name.

Pi Web creates the checkout at:

```text
<repo>/.worktrees/<branch>
```

For example, if the main checkout is:

```text
/Users/alex/Documents/Workspace/pi-web
```

and you create branch `codex/worktree-help`, the worktree is created under:

```text
/Users/alex/Documents/Workspace/pi-web/.worktrees/codex-worktree-help
```

Commit `/.worktrees/` in the main checkout’s root `.gitignore` before creating a worktree. Pi Web requires the directory to be ignored and physical, and never edits the project’s ignore policy automatically. Projects managed by Syncthing must also exclude the whole repository there; Git ignore rules do not control file synchronization.

Creation from any linked worktree uses the same main checkout’s `.worktrees/`, not a nested task directory. If the branch exists, Pi Web reuses it; otherwise it uses the already-fetched `origin/<branch>` when available, or the main checkout’s `HEAD`. Follow the project’s `AGENTS.md` for baseline, validation, integration, and cleanup; the UI does not replace those rules. Existing externally-created worktrees remain usable at their registered paths.

## Renaming a Worktree's Branch

Choose **Rename branch** from a worktree group's menu (in **By worktree** grouping). Pi Web runs `git branch -m` for the branch checked out in that worktree. The checkout directory stays where it is, so sessions started there keep their working directory. A detached checkout has no branch to rename.

## Removing a Worktree

Choose **Delete worktree** from a worktree group's menu, or use the cleanup button in the worktree graph, to remove that checkout.

Removing a worktree does not delete:

- The Git branch.
- Pi Web session history.
- The main checkout.

Reader does not force-remove a checkout. Removal is refused if uncommitted or untracked changes, unmerged commits, an active session (running, queued, waiting for user input, or busy on the sibling Reader channel) or a process using the directory are found. Git-ignored files also block removal unless explicitly confirmed (`allowIgnored`), and the file Explorer never bypasses that protection. The server checks the directory identity and commit ancestry again at removal time and refuses when another Reader channel, commit ancestry, or process inspection cannot be confirmed; inactive historical, archived, or deleted session records no longer lock removal permanently. Windows currently refuses this action because process inspection is unavailable. These checks are snapshots, not locks against other tools starting concurrently; a network timeout leaves the outcome unknown and must not be retried automatically.

## Sessions and Worktrees

Pi Web groups sessions by project root, so sessions from the main checkout and linked worktrees appear together.

Each session still remembers the working directory it was created with. That means:

- A session started in a worktree continues to use that worktree path.
- A session started in the main checkout continues to use the main checkout.
- If a worktree has been removed, old sessions from it stay visible under the project so you can still find the history.

### Starting a session from an existing worktree

The worktree graph, the sidebar worktree menu, and **By worktree** grouping all reuse the checkout path that Git already reports. Their **New session** actions start an ordinary session whose working directory is that checkout. **By worktree** grouping also lists linked worktrees that have no sessions yet, so a session can be started there. New session actions never create another Git worktree.

Creating a physical checkout is a separate, explicit operation: use **New worktree...** in the worktree menu and provide a branch name. A DevSpace, task, or other externally-created checkout is an ordinary Git worktree to Pi Web: it may open it, start a session there, and group its sessions; the graph's New session action never creates, renames, or removes it.

The Git graph inspector's **Associated sessions** list includes visible, non-archived sessions whose `cwd` matches the selected worktree path or is inside it, sessions whose successful tool history confirms they created that worktree, and sessions with a verified structured `pi-web:worktree-binding` record. Subagent sessions are projected onto their owning main session, including nested subagents; relation labels distinguish child evidence from the main session's own directory, creation or binding. A row's activity status is the main session's status. Orphaned or cyclic subagent metadata is omitted when no main session can be resolved. Click a row to open that main session; reopening Git preserves the originating worktree selection for that session and device. Otherwise the graph selects the session's matching worktree or one identified by a verified creation record. The current session is identified in its row, and a worktree with no associated sessions shows an explicit empty state.

Association history is read in bounded batches, prioritizing the current session. Recent managed creation records for that session can be confirmed from a bounded file tail while the remaining history is still verified. An unfinished creation is never treated as an absence. A small private local cache can suggest its previously verified worktree while history is checked again; this suggestion is provisional, not a verified association or a removal approval. Workspace actions wait for verification unless you explicitly select the worktree. Confirmed associations appear as they become available while the remaining history continues to load. Unchanged sessions reuse the result, including when registered worktrees change; appended history is read after its existing prefix is verified. A read failure, incomplete session inventory, a single entry over 32 MiB, or a historical shell command that cannot be safely resolved is reported as incomplete or unknown while confirmed associations remain visible; unknown results are never treated as an absence of associations. Unverifiable historical creation records have a distinct warning because repeated refreshes cannot resolve their ambiguity. A server restart starts a new scan while any valid local suggestion remains available. History inspection reads sessions without executing their commands.

After opening a session in a Git project, Reader preloads one graph and one bounded history batch in the background for that device and session. Quickly switching sessions cancels requests that have not started. Preloading uses some CPU and disk, reads history without executing commands, and never replaces full verification.

Reopening the graph in the same page can immediately show an in-memory, device-specific snapshot and a provisional previously verified current-session location. Snapshots expire after five minutes and are not written to browser storage. Their working-tree status is unknown, and all checkout actions wait for the graph to refresh, even after a manual selection. A failed refresh leaves the snapshot read-only and reports the failure. While the graph loads, scanning yields after the first history batch for at most 400 ms so repeated scans do not delay the initial display.

A structured binding is an append-only native session entry with this shape:

```json
{
  "version": 1,
  "action": "bind",
  "relation": "task-root",
  "projectRoot": "/repo",
  "worktreePath": "/repo/.worktrees/task"
}
```

`relation` is `task-root` for an explicit task ownership binding or `creator` for a session that owns the worktree creation operation. Reader validates the project root, session identity and currently registered Git worktree before projecting the record. A later `action: "release"` for the same relation and path removes that binding from the projection; repeating an active bind is idempotent. The trusted local `POST /api/worktrees/bind` endpoint writes this record to an existing session, and new sessions created from the worktree graph can carry a validated binding during session creation.

A normal Reader session can use `reader_worktree_create` to create a worktree and record itself as creator. An optional `baseRef` selects the starting commit of a new branch; otherwise existing local branch, fetched matching remote branch, or HEAD behavior is retained. The built-in isolated subagent records the parent session as creator. Managed creation persists an intent before Git runs and confirms the binding only after Git registration, session identity and persistence checks. Interrupted or unverifiable outcomes remain unknown; inspect them before retrying or removing a worktree. A worktree created in the page without a session context is not attributed to an arbitrarily selected session. External terminals and arbitrary shell commands cannot always be attributed automatically.

For a supported session `bash` command, Reader writes a `creator` binding only after the command has a successful, non-cancelled result, the output confirms one supported `git worktree add`, and a fresh Git inventory registers the exact target for the current session project. Failed results, mismatched identities, unregistered targets and ambiguous shell forms do not create a creator fact. The association API labels structured entries with `source: "structured"` and legacy records with `source: "history"`; it also reports `state: "complete"`, `"incomplete"` or `"unknown"`. Legacy successful `git worktree add` history remains a read-only fallback, so existing sessions continue to be visible while producers adopt the structured record. An unknown state keeps confirmed associations visible without inventing associations, while worktree removal relies on live session/process occupation and Git clean/merged checks instead of blocking indefinitely on historical logs.

### Reading worktree labels

In **By worktree** grouping, the main checkout is labelled `Main`. Every linked worktree is labelled with the exact Git branch it has checked out, or with its directory path when its `HEAD` is detached.

### Reading graph status

The graph opens with **All** selected. `CURRENT` marks the listed checkout containing the current session's actual working directory, including a subdirectory; the deepest matching checkout wins. An older peer that cannot resolve subdirectories does not guess the marker. The selected node can differ from `CURRENT`. Creation history, structured bindings, and associated session activity do not set this marker.

The graph separates Git position from integration history:

- **No commit increment** means the current `HEAD` sits on the main branch's first-parent history and has no branch reflog evidence of landed commits of its own. It does not prove that the working tree is clean; inspect the right-hand panel for uncommitted files.
- **Unmerged commits** means the current `HEAD` contains commits that are not in the main branch. This is a Git relationship, not by itself a ready-to-integrate candidate.
- **Merged into main** means the worktree's commits reached the main branch—either via a merge commit or via rebase/fast-forward recorded in its reflog—while the checkout remains available.

The timestamps only order or describe activity. They do not define any of these statuses.

The graph's `ahead N, behind M` values are a topology estimate with an explicit local scope. `behind` is the first-parent distance from the selected fork base to the current main HEAD. For a head outside the main first-parent spine, `ahead` counts commits reachable from that head before the spine boundary; a head on the spine has `ahead 0`. These values are not an upstream symmetric difference and never represent file count or uncommitted work.

A `WIP` row has one or more non-ignored uncommitted entries. The list receives these counts with the graph request, while the detail view may load redacted file names on demand. If Git status cannot be read, the row is marked as unknown.

## Troubleshooting

**I do not see the worktree switcher.**
Select a Git repository root. Non-Git directories and repo subdirectories show a small hint instead of the switcher.

**A branch cannot be added as a worktree.**
Git allows a branch to be checked out in only one worktree at a time. Switch to the existing worktree for that branch, or remove it first.

**A removed worktree still shows up in Git.**
Git can keep prunable worktree records after a checkout disappears. Pi Web filters those out of the switcher.

**The Explorer shows a different branch than the open chat.**
The Explorer follows the selected worktree. The chat follows the opened session. Click the session again to move the sidebar back to that session's checkout.
