# Documentation tooling

## Who writes what

Each component page `docs/components/<Name>/index.mdx` has **one owner**, recorded in
`docs/components/.docs-ownership.json`. Ownership is per page (not per section). Each entry is:

```json
{ "owner": "sync", "hash": "<sha256 of the page the owner last wrote or confirmed>",
  "images": { "border.png": "<sha256 of the bytes the owner wrote or confirmed>" } }
```

| Writer | Command | May write | Never writes |
|---|---|---|---|
| `sync-docs.js` | `npm run presync` (also runs before `npm start` / `npm run build`) | pages owned by `sync`, new pages for library components, their images, `src/components/Playground/generated.js` | pages owned by `workflow`; pages or images changed outside sync (conflicts); anything in `add/` or `update/`, unless explicitly forced. It never deletes files. |
| `add-component.js` | `npm run add -- <name>` | a **new** page (and its image) from `add/`; records it as `workflow` | any page that already exists or is already registered; a different image already in the target folder |
| `update-component.js` | `npm run update -- <name>` | an existing page's code tab, guide defaults and image from `update/` | a page it does not own, unless `--take-ownership` is given; files in `update/` (staged files are kept) |

All three write through `scripts/docs-ownership.js` (atomic temp-file + rename, skipped when content is
identical). New scripts that write into `docs/components/` must use that module and record an owner;
they must not write a page another owner holds.

## `update` and ownership

| Page owner | `npm run update -- X` | `... --take-ownership` | `... --dry-run` |
|---|---|---|---|
| `workflow` | applied | applied | reports, writes nothing |
| `sync` or unrecorded | **refused, exit 1, nothing written** | applied; ownership moves to `workflow` | reports that a real run requires `--take-ownership`; writes nothing |

A no-op update (same documented source, unchanged guide, no image change) writes nothing and never
changes ownership, with or without `--take-ownership`. Once a page is `workflow`-owned, sync stops
regenerating it; hand it back with `node scripts/sync-docs.js --force=<Name>`.

### Two-phase ownership transfer (crash-safe)

An update writes in this order: image → **pending marker** → page → **finalize**.

1. The pending marker is added to the page's ownership entry:
   `pending: { op, toOwner, fromHash, toHash, images, startedAt, pid }`. Owner and hash stay the
   previous owner's, so **ownership has not changed yet**.
2. The page is written.
3. Finalize: owner → `workflow`, hash → the new page, pending removed.

While a pending marker exists, sync leaves the page and its images alone and reports
`INTERRUPTED UPDATE` (`--strict` / `docs:check` fail). The next `npm run update -- X` resolves it
before anything else, deterministically, by comparing the current page with the marker:

| Current page | Meaning | What the re-run does |
|---|---|---|
| matches `toHash` | crashed after the page write | finalizes ownership only; the page is not rewritten (the marker carries the original `--take-ownership` authorization) |
| matches `fromHash` | crashed before the page write | drops the marker and runs the update normally (same flags needed as before) |
| matches neither | the page was edited after the crash | **refuses**, writes nothing; review the page, then `npm run update -- X --abandon-pending` (removes only the marker; page and owner unchanged) |

`sync --force=X` discards a pending marker explicitly ("interrupted updates discarded" in the plan).

## How sync decides (content-based, no timestamps)

Sync works in three phases: **plan** (decide everything, write nothing), **report** (print every
forced overwrite and ownership reclaim), **apply** (images first, then the page, then the record).

| Page state | Result |
|---|---|
| owner is `workflow` | not written; listed as "owned by add/update" if the library differs |
| page missing | created, owner `sync` |
| page identical to generated output (line endings ignored) | no write; owner recorded as `sync` |
| page differs, and its content still matches what sync last wrote | regenerated |
| page differs and was changed by anything else, or was never recorded | **conflict**: left untouched and listed |

Images (only for pages sync may write):

| Image state in `docs/` | Result |
|---|---|
| missing, or identical to the library | copied / nothing to do; hash recorded |
| differs, and still has the bytes sync last wrote (recorded hash) | replaced with the library version |
| differs and was changed by anything else, or never recorded | **image conflict**: kept, listed |

Human-authored text on a sync-owned page is protected by freezing the whole page (conflict), not by
merging: write lasting guide text in the component library's `.md` instead.

## Flags

| Flag | Behaviour |
|---|---|
| `--dry-run` | print the plan and summary; write nothing |
| `--strict` | exit 1 if any page or image conflict exists, or a workflow-owned page differs from the library (for CI) |
| `--force=<Name>[,<Name>]` | for the named components only: overwrite differing pages and images, reclaim `workflow` pages. A leading `_` is accepted. Unknown names exit 1 before anything is written |
| `--force-all` | the same for every component |
| `--force` (bare) | rejected: exit 1, nothing written |

`--force=<Name>` and `--force-all` cannot be combined. The forced plan (pages overwritten, ownership
reclaimed, images overwritten) is printed before any write. There is no interactive prompt, so CI
and scripts keep working.

## Locking (one writer at a time)

`sync-docs`, `add` and `update` take a repository lock, `.docs-tooling.lock` in the site root
(git-ignored), **before reading any state they may modify**. `--dry-run` runs write nothing and do
not lock, so `npm run docs:check` works while a writer is running.

- **Created atomically and complete:** a fully written temp file is hard-linked into place (fails if a
  lock exists). Content: `token`, `pid`, `hostname`, `command`, `argv`, `cwd`, `startedAt`, `node`.
- **Held by a live process on this machine:** the second command exits 1 with the holder's pid,
  command and start time. The lock is never touched.
- **Stale (holder pid no longer running, same machine): atomic claim protocol.**
  1. Read the lock: token `T`, dead pid.
  2. Atomically create the claim `.docs-tooling.lock.takeover-T` (exclusive; exactly one process
     wins). Losers never touch the lock; while the winner is alive they wait, then retry.
  3. The winner re-reads the lock and deletes it **only if it still carries `T`**, prints
     "Removing stale documentation lock (...)", deletes its claim and competes for the lock normally.

  A lock carrying `T` can only be removed by T's (dead) owner or the single claim holder, and tokens
  are never reused, so a fresh lock can never be removed by a delayed recoverer, and two processes
  can never both hold the lock. A live lock is never renamed, moved or deleted by another process.
  If a claim's own claimant is dead (the recovery itself crashed) while the stale lock is still in
  place, the command stops and names both files; delete them by hand after checking nothing runs.
  An orphaned claim whose lock is already gone is ignored.
- **Lost ownership:** every documentation write first re-checks that the lock still carries this
  process's token (before writing and again right before the rename). If not, the command stops
  with "lost the documentation tooling lock" and writes nothing more. Writing without the lock is
  refused outright.
- **From another machine, or unreadable:** refused, never removed automatically; the message says
  which file to delete once you have checked nothing is running.
- **Release:** `runCli()` releases in `finally` on every exit path (success, refused command, error,
  `--strict` failure). A process `exit` hook and SIGINT/SIGTERM handlers are backstops. Release only
  deletes the lock if it still carries this process's token. A hard kill (`kill -9`, Task Manager)
  leaves a stale lock, which the next command clears.

## Failure at each write point

All writes are atomic per file (temp file + rename); a failed write leaves the target as it was and
no temp file behind. Every failure exits 1 and releases the lock. "Re-run" means the same command.

| Command | Failure point | State afterwards | Next `sync` | Re-run |
|---|---|---|---|---|
| `update` | image copy | nothing changed | normal | completes |
| `update` | pending marker (record) | image already replaced (verified copy of the staged image); page, owner and record unchanged | page unchanged; if the image is also a library image it is an **image conflict**, kept | completes |
| `update` | page | owner unchanged + pending marker; page unchanged | `INTERRUPTED UPDATE`, page untouched | resumes ("Resuming an interrupted update") |
| `update` | finalize (record) | page written; owner unchanged + pending marker | `INTERRUPTED UPDATE`, page untouched | finalizes ownership without rewriting the page |
| `update` | process killed at any point | as the matching row above, plus a stale lock | stale lock cleared, then as above | stale lock cleared, then as above |
| `add` | image copy | nothing (the empty folder it created is removed) | normal | completes |
| `add` | ownership record | image in the new folder; no page, not registered | not affected | completes |
| `add` | page | registered as `workflow`, no page | skips it | resumes ("Resuming an interrupted add") |
| `sync` | an image | earlier components fully applied; this component unchanged; record not saved | re-adopts identical pages, continues | completes |
| `sync` | a page | that component's images applied, page unchanged; record not saved | page still matches its recorded hash, so it is regenerated | completes |
| `sync` | ownership record | all pages/images written; record unchanged | identical pages re-adopted, no conflicts | completes |
| `sync --force=X` | ownership record | pages written, ownership still `workflow` | without `--force` the page stays protected | `--force=X` again completes the reclaim |

Re-running never silently overwrites a developer change made in between: `update` preserves the guide
(it only replaces the code tab and specific table rows), and sync treats anything it did not write as
a conflict. Nothing is rolled back destructively.

## Validation

```bash
npm run docs:check   # node scripts/sync-docs.js --dry-run --strict
```

Read-only. Exits 1 if any page or image conflict exists or a workflow-owned page differs from the
component library. It is not wired into CI: this repository has no CI workflow files (Vercel is
configured outside the repository); add it to the pipeline once that is reviewed.

## Tests

```bash
npm test
```

Tests run against throw-away repositories in the OS temp directory (`MOMAH_DOCS_ROOT`,
`MOMAH_COMPONENTS_DIR`); `runScript` refuses any other directory and only lets tests set
`MOMAH_TEST_*` variables. `test-repo-safety.js` verifies that the real `add/`, `update/`, `docs/`,
Playground output and the component library are unchanged (content and timestamps) after the suites
run, and that every child test actually ran.

### Test-only hooks (`scripts/test-hooks.js`)

| Variable | Effect |
|---|---|
| `MOMAH_TEST_FAULT=rename:<basename>[@<n>]` | the atomic write of that file (or only its n-th write) fails after its temp file is written |
| `MOMAH_TEST_CRASH_AT=<point>` | the process kills itself (SIGKILL, no cleanup) at `update:after-image`, `update:after-pending` or `update:after-page` |
| `MOMAH_TEST_BARRIERS=<name>[,...]` | the process waits at `lock:acquired`, `lock:stale-detected` or `lock:claim-acquired` until the test releases it (deterministic interleavings, no timing) |
| `MOMAH_TEST_LOCK_HOLD_MS=<ms>` | hold the lock for a while after acquiring it |

All of them are inert unless the **test harness is active**, which requires all three:
`MOMAH_DOCS_ROOT` is a direct child of the OS temp directory; `MOMAH_TEST_HARNESS` holds a token of
at least 32 characters; and that directory contains `.momah-test-harness` with the same token (written
by the test helper). Setting `MOMAH_DOCS_ROOT` or any `MOMAH_TEST_*` variable alone does nothing;
tests verify this (no token, wrong token, missing token file), plus a control run where the same
settings do take effect.
