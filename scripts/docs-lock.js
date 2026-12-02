/**
 * Repository-level lock shared by every documentation-writing command
 * (sync-docs, add-component, update-component).
 *
 * Lock file: <docs root>/.docs-tooling.lock (JSON). It is created atomically and
 * complete (a fully written temp file is hard-linked into place; the link fails
 * if a lock exists), so readers never see a half-written lock.
 * Contents: { token, pid, hostname, command, argv, cwd, startedAt, node }.
 *
 * Acquire: if the lock exists and its holder is
 *   - a live process on this host        -> refuse (LockError); lock untouched
 *   - on another host, or unreadable     -> refuse; manual removal only
 *   - a dead process on this host        -> stale: recover with the claim protocol
 *
 * Stale-lock recovery (atomic claim):
 *   1. Read the lock; its token T belongs to a dead process.
 *   2. Atomically create the claim file `<lock>.takeover-<T>` (link/wx: exactly one
 *      process can create it). Losers do not touch the lock.
 *   3. The claim winner re-reads the lock and deletes it only if it still holds T.
 *      This cannot remove a live lock: a lock holding T can only be removed by T's
 *      owner (dead) or by the single holder of the T claim, and tokens are unique,
 *      so a lock that is replaced never holds T again.
 *   4. The winner deletes its claim and competes for the lock normally.
 *   A live lock is never renamed, moved or deleted by another process.
 *   If a claim exists whose claimant is dead (recovery itself crashed), the command
 *   stops and names both files for manual recovery.
 *
 * Lost ownership: every documentation write calls assertLockHeldFor(target),
 * which re-reads the lock and throws LockLostError if it no longer carries this
 * process's token. The command then stops without writing.
 *
 * Release: only deletes the lock if it still carries this process's token. Runs in
 * runCli()'s `finally`; a process 'exit' hook and SIGINT/SIGTERM handlers are
 * backstops. A hard kill leaves a stale lock, which the next command recovers.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const hooks = require("./test-hooks");

const LOCK_FILE = ".docs-tooling.lock";
const RECOVERY_WAIT_MS = 10000;

class LockError extends Error {}
class LockLostError extends LockError {}

/** Thrown instead of process.exit() so that `finally` blocks (lock release) run. */
class CommandExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function exit(code) {
  throw new CommandExit(code);
}

function lockPath(root) {
  return path.join(root, LOCK_FILE);
}

function claimPath(file, token) {
  return `${file}.takeover-${String(token).replace(/[^A-Za-z0-9]/g, "")}`;
}

/** undefined = no file, null = present but unreadable, object = metadata */
function readLock(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0); // signal 0: existence check only
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists, but owned by someone else
  }
}

function describeHolder(meta) {
  return (
    `pid ${meta.pid} on ${meta.hostname}, command '${meta.command}', started ${meta.startedAt}` +
    (meta.cwd ? `, cwd ${meta.cwd}` : "")
  );
}

function newMeta(command) {
  return {
    token: crypto.randomBytes(16).toString("hex"),
    pid: process.pid,
    hostname: os.hostname(),
    command,
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    startedAt: new Date().toISOString(),
    node: process.version,
  };
}

/** Create `file` atomically with its full content. Returns false if it exists. */
function tryCreate(file, content) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    if (!["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"].includes(err.code)) throw err;
    // Filesystem without hard links: exclusive create, content written right after.
    let fd;
    try {
      fd = fs.openSync(file, "wx");
    } catch (openErr) {
      if (openErr.code === "EEXIST") return false;
      throw openErr;
    }
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* already gone */
    }
  }
}

/**
 * Try to recover a stale lock whose (dead) holder is `stale`. Returns normally
 * when the caller should simply retry acquiring (whether or not this process
 * removed it). Throws LockError when recovery is stuck and needs a human.
 */
function recoverStaleLock(file, stale, deadline) {
  const claim = claimPath(file, stale.token);
  hooks.barrier("lock:stale-detected");
  const claimMeta = { ...newMeta("stale-lock-recovery"), staleToken: stale.token };
  if (tryCreate(claim, JSON.stringify(claimMeta, null, 2) + "\n")) {
    try {
      hooks.barrier("lock:claim-acquired");
      const current = readLock(file);
      if (current && current.token === stale.token) {
        console.warn(`⚠️  Removing stale documentation lock (${describeHolder(stale)}): process is not running.`);
        fs.unlinkSync(file);
      }
      // Otherwise someone already replaced it: nothing to remove.
    } finally {
      try {
        fs.unlinkSync(claim);
      } catch (_) {
        /* already gone */
      }
    }
    return;
  }

  // Another process holds the claim for this stale lock.
  const claimant = readLock(claim);
  if (claimant === undefined) return; // claim finished meanwhile: retry
  if (claimant && claimant.hostname === os.hostname() && isProcessAlive(claimant.pid)) {
    if (Date.now() > deadline) {
      throw new LockError(`Timed out waiting for pid ${claimant.pid} to recover a stale documentation lock.`);
    }
    hooks.sleepMs(25); // recovery by a live process is in progress
    return;
  }
  // Recovery claim from a dead (or unreadable / other-host) process: never guess.
  if (readLock(file) === undefined || (readLock(file) || {}).token !== stale.token) {
    // The stale lock is already gone; only the orphaned claim remains. It no
    // longer guards anything (tokens are never reused), so it is safe to ignore.
    return;
  }
  throw new LockError(
    `Recovery of a stale documentation lock was interrupted.\n` +
      `   Lock:  ${file} (${describeHolder(stale)}; process not running)\n` +
      `   Claim: ${claim} (${claimant ? describeHolder(claimant) : "unreadable"})\n` +
      `   After checking that no add/update/sync command is running, delete both files and retry.`,
  );
}

const heldLocks = new Set();

/**
 * Acquire the docs lock for `root`. Throws LockError if another writer holds it.
 * Returns a handle with release().
 */
function acquireDocsLock(root, command) {
  const file = lockPath(root);
  const meta = newMeta(command);
  const content = JSON.stringify(meta, null, 2) + "\n";
  const deadline = Date.now() + RECOVERY_WAIT_MS;

  for (;;) {
    if (tryCreate(file, content)) {
      const handle = makeHandle(root, file, meta.token);
      hooks.barrier("lock:acquired"); // test harness only
      const hold = hooks.lockHoldMs(); // test harness only
      if (hold) hooks.sleepMs(hold);
      return handle;
    }
    const holder = readLock(file);
    if (holder === undefined) continue; // released meanwhile: retry
    if (holder === null || typeof holder.pid !== "number" || !holder.token) {
      throw new LockError(
        `Documentation tooling lock '${file}' exists but cannot be read. If no add/update/sync ` +
          `command is running, delete that file and retry.`,
      );
    }
    if (holder.hostname !== os.hostname()) {
      throw new LockError(
        `Documentation tooling is locked by another machine (${describeHolder(holder)}). ` +
          `If that process is no longer running, delete '${file}' and retry.`,
      );
    }
    if (isProcessAlive(holder.pid)) {
      throw new LockError(
        `Another documentation command is running (${describeHolder(holder)}). ` +
          `Wait for it to finish and retry. Lock: '${file}'.`,
      );
    }
    recoverStaleLock(file, holder, deadline);
    if (Date.now() > deadline) {
      throw new LockError(`Could not acquire the documentation tooling lock '${file}'. Retry.`);
    }
  }
}

function makeHandle(root, file, token) {
  let released = false;
  const handle = {
    root: path.resolve(root),
    file,
    token,
    /** True if the lock file still carries this handle's token. */
    stillHeld() {
      const current = readLock(file);
      return Boolean(current && current.token === token);
    },
    release() {
      if (released) return;
      released = true;
      heldLocks.delete(handle);
      process.removeListener("exit", onExit);
      if (handle.stillHeld()) {
        try {
          fs.unlinkSync(file);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
    },
  };
  const onExit = () => handle.release();
  process.on("exit", onExit); // backstop if something calls process.exit()
  heldLocks.add(handle);
  return handle;
}

/**
 * Every documentation write must happen under a lock this process still holds
 * for the target's root. Throws LockLostError if the lock was lost, and a plain
 * LockError if no lock covers the target at all.
 */
function assertLockHeldFor(target) {
  const resolved = path.resolve(target);
  for (const handle of heldLocks) {
    if (resolved === handle.root || resolved.startsWith(handle.root + path.sep)) {
      if (handle.stillHeld()) return;
      throw new LockLostError(
        `This command lost the documentation tooling lock ('${handle.file}' no longer carries its token). ` +
          `Stopping without writing '${target}'.`,
      );
    }
  }
  throw new LockError(`Refusing to write '${target}' without holding the documentation tooling lock.`);
}

// Ctrl+C / termination: release held locks, then exit. (The tooling is fully
// synchronous, so these run only between operations, never mid-write.)
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    for (const h of [...heldLocks]) h.release();
    process.exit(code);
  });
}

/**
 * Run a command body. CommandExit sets the exit code; LockError is printed;
 * every held lock is released in `finally`.
 */
function runCli(main) {
  try {
    main();
  } catch (err) {
    if (err instanceof CommandExit) {
      process.exitCode = err.code;
    } else if (err instanceof LockError) {
      console.error(`❌ ${err.message}`);
      process.exitCode = 1;
    } else {
      console.error(err && err.stack ? err.stack : err);
      process.exitCode = 1;
    }
  } finally {
    for (const h of [...heldLocks]) h.release();
  }
}

module.exports = {
  LOCK_FILE,
  LockError,
  LockLostError,
  CommandExit,
  exit,
  lockPath,
  claimPath,
  readLock,
  isProcessAlive,
  acquireDocsLock,
  assertLockHeldFor,
  runCli,
};
