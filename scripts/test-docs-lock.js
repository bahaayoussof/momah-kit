/**
 * Repository-level lock shared by sync-docs, add-component and update-component.
 *
 * Run: npm test   (or: node --test scripts/test-docs-lock.js)
 *
 * All tests use throw-away repositories in the OS temp directory.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  withTempRepo,
  runScript,
  startScript,
  waitForFile,
  snapshot,
  BADGE_CSHTML,
  seedBadgeLibrary,
  readDoc,
  readOwnership,
} = require("./test-helpers");
const { acquireDocsLock, readLock, LockError, LockLostError } = require("./docs-lock");
const { writeTextIfChanged } = require("./docs-ownership");
const { isHarnessActive, barrierFileName } = require("./test-hooks");

const lockFile = (ctx) => path.join(ctx.root, ".docs-tooling.lock");
const sync = (ctx, args = [], env) => runScript(ctx, "sync-docs.js", args, { withComponents: true, env });

/** A pid that certainly belonged to a process that has exited. */
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", ""]);
  return r.pid;
}

function writeForeignLock(ctx, overrides) {
  const meta = {
    token: "foreign-token",
    pid: process.pid,
    hostname: os.hostname(),
    command: "update-component",
    argv: ["_Badge"],
    cwd: ctx.root,
    startedAt: "2026-01-01T00:00:00.000Z",
    node: process.version,
    ...overrides,
  };
  fs.writeFileSync(lockFile(ctx), JSON.stringify(meta, null, 2));
  return fs.readFileSync(lockFile(ctx), "utf8");
}

function seedSynced(ctx) {
  seedBadgeLibrary(ctx);
  const res = sync(ctx);
  assert.equal(res.status, 0, res.output);
}

/* ---------------------------- concurrency ---------------------------- */

test("lock: a second writer is refused while the first holds the lock", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    const first = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_LOCK_HOLD_MS: "2500" },
    });
    await waitForFile(lockFile(ctx));
    const held = readLock(lockFile(ctx));
    assert.equal(held.pid, first.child.pid);
    assert.equal(held.command, "sync-docs");
    assert.equal(held.hostname, os.hostname());
    assert.ok(held.startedAt && held.token && held.cwd, "diagnostic metadata present");

    const docsBefore = snapshot(ctx.docsDir);
    const second = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(second.status, 1, second.output);
    assert.match(second.output, new RegExp(`Another documentation command is running \\(pid ${first.child.pid}`));
    assert.match(second.output, /command 'sync-docs'/);
    assert.deepEqual(snapshot(ctx.docsDir), docsBefore, "refused writer wrote nothing");

    const firstResult = await first.done;
    assert.equal(firstResult.status, 0, firstResult.output);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "first writer released the lock");

    const retry = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(retry.status, 0, retry.output);
  }));

test("lock: two writers started together never both write (one is refused)", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>w</div>");
    const opts = { withComponents: true, env: { MOMAH_TEST_LOCK_HOLD_MS: "1500" } };
    const a = startScript(ctx, "sync-docs.js", [], opts);
    const b = startScript(ctx, "add-component.js", ["_TestWidget"], opts);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    const statuses = [ra.status, rb.status].sort();
    assert.deepEqual(statuses, [0, 1], `exactly one must win:\n${ra.output}\n${rb.output}`);
    const loser = ra.status === 1 ? ra : rb;
    assert.match(loser.output, /Another documentation command is running/);
    assert.equal(fs.existsSync(lockFile(ctx)), false);
  }));

test("lock: --dry-run does not take the lock and works while a writer holds it", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    const writer = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_LOCK_HOLD_MS: "2000" },
    });
    await waitForFile(lockFile(ctx));
    const check = sync(ctx, ["--dry-run", "--strict"]);
    assert.equal(check.status, 0, check.output);
    assert.equal(readLock(lockFile(ctx)).pid, writer.child.pid, "writer's lock untouched");
    assert.equal((await writer.done).status, 0);
  }));

/* ------------------------------ release ------------------------------ */

test("lock: released after a successful run of each command", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after sync");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after update");
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>w</div>");
    assert.equal(runScript(ctx, "add-component.js", ["_TestWidget"]).status, 0);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after add");
  }));

test("lock: released after a refused command (early exit) and after a crash (unexpected error)", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    const refused = runScript(ctx, "update-component.js", ["_Badge"]); // needs --take-ownership
    assert.equal(refused.status, 1, refused.output);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after early exit");

    // Library change so the run has a page write to fail on.
    fs.writeFileSync(path.join(ctx.componentsDir, "_Badge", "_Badge.cshtml"), BADGE_CSHTML + "\n@* lib v2 *@\n");
    const crashed = sync(ctx, [], { MOMAH_TEST_FAULT: "rename:index.mdx" });
    assert.equal(crashed.status, 1, crashed.output);
    assert.match(crashed.output, /Injected test fault/);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after crash");

    const strictFail = (() => {
      fs.writeFileSync(path.join(ctx.docsDir, "Badge", "border.png"), "developer screenshot");
      return sync(ctx, ["--strict"]);
    })();
    assert.equal(strictFail.status, 1, strictFail.output);
    assert.equal(fs.existsSync(lockFile(ctx)), false, "after --strict failure");
  }));

/* ---------------------------- stale locks ---------------------------- */

test("lock: a stale lock from a dead process on this host is recovered", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    const pid = deadPid();
    writeForeignLock(ctx, { pid, token: "stale-token" });
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, new RegExp(`Removing stale documentation lock \\(pid ${pid} .*command 'update-component'`));
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(fs.existsSync(lockFile(ctx)), false);
    assert.deepEqual(
      fs.readdirSync(ctx.root).filter((f) => f.includes(".docs-tooling.lock.")),
      [],
      "no leftover stale/tmp lock files",
    );
  }));

test("lock: never removes the lock of another live process", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    const before = writeForeignLock(ctx, { pid: process.pid }); // this test runner: alive
    const docsBefore = snapshot(ctx.docsDir);

    for (const [script, args] of [
      ["sync-docs.js", []],
      ["update-component.js", ["_Badge", "--take-ownership"]],
      ["add-component.js", ["_TestWidget"]],
    ]) {
      if (script === "update-component.js") fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
      if (script === "add-component.js") fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>w</div>");
      const res = runScript(ctx, script, args, { withComponents: script === "sync-docs.js" });
      assert.equal(res.status, 1, `${script}: ${res.output}`);
      assert.match(res.output, new RegExp(`Another documentation command is running \\(pid ${process.pid}`));
      assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), before, `${script} must not touch the lock`);
    }
    assert.deepEqual(snapshot(ctx.docsDir), docsBefore);
  }));

test("lock: a lock from another host, or an unreadable lock, is never removed automatically", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    const foreign = writeForeignLock(ctx, { pid: deadPid(), hostname: "some-other-machine" });
    let res = sync(ctx);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /locked by another machine \(pid \d+ on some-other-machine/);
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), foreign);

    fs.writeFileSync(lockFile(ctx), "{ half-written");
    res = sync(ctx);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /exists but cannot be read/);
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), "{ half-written");
  }));

/* ------------------------- in-process guarantees ------------------------- */

test("lock: release() only removes a lock that still carries its own token", () =>
  withTempRepo((ctx) => {
    const handle = acquireDocsLock(ctx.root, "test");
    assert.ok(fs.existsSync(lockFile(ctx)));
    assert.throws(() => acquireDocsLock(ctx.root, "test-2"), LockError, "same process cannot double-acquire");
    // Simulate the lock having been replaced by another process's lock.
    const replaced = writeForeignLock(ctx, { token: "someone-else" });
    handle.release();
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), replaced, "foreign lock left in place");
    fs.unlinkSync(lockFile(ctx));
  }));

test("lock: writing without holding the lock, or after losing it, is refused", () =>
  withTempRepo((ctx) => {
    const target = path.join(ctx.docsDir, "Probe", "index.mdx");
    assert.throws(() => writeTextIfChanged(target, "x"), /without holding the documentation tooling lock/);

    const handle = acquireDocsLock(ctx.root, "test");
    writeTextIfChanged(target, "while held"); // allowed
    const foreign = writeForeignLock(ctx, { token: "someone-else" }); // lock taken over
    assert.throws(() => writeTextIfChanged(target, "after loss"), LockLostError);
    assert.equal(fs.readFileSync(target, "utf8"), "while held", "nothing written after losing the lock");
    handle.release();
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), foreign, "release leaves the other lock in place");
    fs.unlinkSync(lockFile(ctx));
  }));

/* ------------- competing stale-lock recovery (synchronization barriers) ------------- */

const barrierDir = (ctx) => path.join(ctx.root, ".test-barriers");
async function waitForBarrier(ctx, name, count) {
  const deadline = Date.now() + 20000;
  for (;;) {
    const prefix = `${barrierFileName(name)}.`;
    const ready = fs.existsSync(barrierDir(ctx))
      ? fs.readdirSync(barrierDir(ctx)).filter((f) => f.startsWith(prefix) && f.endsWith(".ready"))
      : [];
    if (ready.length >= count) return;
    if (Date.now() > deadline) throw new Error(`barrier ${name}: ${ready.length}/${count} ready`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
function openBarrier(ctx, name) {
  fs.writeFileSync(path.join(barrierDir(ctx), `${barrierFileName(name)}.go`), "go");
}
const lockLeftovers = (ctx) => fs.readdirSync(ctx.root).filter((f) => f.startsWith(".docs-tooling.lock"));
const STALE = { token: "staletoken0000000000000000000000" };

test("stale recovery: two processes detect the same stale lock together; exactly one recovers and runs", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    writeForeignLock(ctx, { ...STALE, pid: deadPid() });
    const env = { MOMAH_TEST_BARRIERS: "lock:stale-detected", MOMAH_TEST_LOCK_HOLD_MS: "1500" };
    const a = startScript(ctx, "sync-docs.js", [], { withComponents: true, env });
    const b = startScript(ctx, "sync-docs.js", [], { withComponents: true, env });
    await waitForBarrier(ctx, "lock:stale-detected", 2); // both have read the same stale lock
    openBarrier(ctx, "lock:stale-detected");
    const results = await Promise.all([a.done, b.done]);

    assert.deepEqual(results.map((r) => r.status).sort(), [0, 1], results.map((r) => r.output).join("\n----\n"));
    const loser = results.find((r) => r.status === 1);
    assert.match(loser.output, /Another documentation command is running/);
    const removals = results.map((r) => (r.output.match(/Removing stale documentation lock/g) || []).length);
    assert.equal(removals[0] + removals[1], 1, "the stale lock is removed exactly once");
    assert.deepEqual(lockLeftovers(ctx), [], "no lock, claim or temp files left");
  }));

test("stale recovery: a delayed recoverer never removes the lock a faster process re-acquired", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    writeForeignLock(ctx, { ...STALE, pid: deadPid() });

    // A reads the stale lock, then pauses.
    const a = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_BARRIERS: "lock:stale-detected" },
    });
    await waitForBarrier(ctx, "lock:stale-detected", 1);

    // B recovers the same stale lock and now holds a fresh lock.
    const b = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_BARRIERS: "lock:acquired" },
    });
    await waitForBarrier(ctx, "lock:acquired", 1);
    const bLock = fs.readFileSync(lockFile(ctx), "utf8");
    assert.equal(JSON.parse(bLock).pid, b.child.pid);

    // A resumes with its outdated view of the stale lock.
    openBarrier(ctx, "lock:stale-detected");
    const ra = await a.done;
    assert.equal(ra.status, 1, ra.output);
    assert.match(ra.output, new RegExp(`Another documentation command is running \\(pid ${b.child.pid}`));
    assert.doesNotMatch(ra.output, /Removing stale/);
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), bLock, "B's lock untouched while B holds it");

    openBarrier(ctx, "lock:acquired");
    const rb = await b.done;
    assert.equal(rb.status, 0, rb.output);
    assert.deepEqual(lockLeftovers(ctx), []);
  }));

test("stale recovery: while one process holds the claim, a competitor waits and never touches the lock", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    const staleContent = writeForeignLock(ctx, { ...STALE, pid: deadPid() });
    const a = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_BARRIERS: "lock:claim-acquired", MOMAH_TEST_LOCK_HOLD_MS: "1500" },
    });
    await waitForBarrier(ctx, "lock:claim-acquired", 1);
    assert.ok(lockLeftovers(ctx).some((f) => f.includes(".takeover-")), "A holds the recovery claim");

    const c = startScript(ctx, "sync-docs.js", [], { withComponents: true, env: { MOMAH_TEST_LOCK_HOLD_MS: "1500" } });
    await new Promise((r) => setTimeout(r, 400)); // C is now waiting on A's claim
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), staleContent, "competitor did not touch the lock");

    openBarrier(ctx, "lock:claim-acquired");
    const results = await Promise.all([a.done, c.done]);
    assert.deepEqual(results.map((r) => r.status).sort(), [0, 1], results.map((r) => r.output).join("\n----\n"));
    assert.deepEqual(lockLeftovers(ctx), []);
  }));

test("stale recovery: a recovery interrupted by a crash is never guessed; both files are named for manual recovery", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    const lockContent = writeForeignLock(ctx, { ...STALE, pid: deadPid() });
    const claim = `${lockFile(ctx)}.takeover-${STALE.token}`;
    const claimContent = JSON.stringify({ token: "claimant", pid: deadPid(), hostname: os.hostname(), command: "stale-lock-recovery", startedAt: "x" });
    fs.writeFileSync(claim, claimContent);

    const res = sync(ctx);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Recovery of a stale documentation lock was interrupted/);
    assert.ok(res.output.includes(lockFile(ctx)) && res.output.includes(claim), "both paths reported");
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), lockContent);
    assert.equal(fs.readFileSync(claim, "utf8"), claimContent);
  }));

test("stale recovery: an orphaned claim for a lock that is already gone is ignored", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    fs.writeFileSync(
      `${lockFile(ctx)}.takeover-oldtoken`,
      JSON.stringify({ token: "c", pid: deadPid(), hostname: os.hostname(), command: "stale-lock-recovery", startedAt: "x" }),
    );
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.equal(fs.existsSync(lockFile(ctx)), false);
  }));

test("lock: a running command that loses its lock stops without writing", () =>
  withTempRepo(async (ctx) => {
    seedSynced(ctx);
    fs.writeFileSync(path.join(ctx.componentsDir, "_Badge", "_Badge.cshtml"), BADGE_CSHTML + "\n@* lib v2 *@\n");
    const docsBefore = snapshot(ctx.docsDir);
    const run = startScript(ctx, "sync-docs.js", [], {
      withComponents: true,
      env: { MOMAH_TEST_BARRIERS: "lock:acquired" },
    });
    await waitForBarrier(ctx, "lock:acquired", 1);
    const foreign = writeForeignLock(ctx, { token: "intruder", pid: process.pid }); // lock replaced
    openBarrier(ctx, "lock:acquired");
    const res = await run.done;
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /lost the documentation tooling lock/);
    assert.deepEqual(snapshot(ctx.docsDir), docsBefore, "nothing written after losing the lock");
    assert.equal(fs.readFileSync(lockFile(ctx), "utf8"), foreign, "the other lock is left in place");
  }));

/* -------------- test hooks are inert outside the test harness -------------- */

const HOOKS = {
  MOMAH_TEST_FAULT: "rename:index.mdx,rename:.docs-ownership.json",
  MOMAH_TEST_CRASH_AT: "update:after-pending",
  MOMAH_TEST_LOCK_HOLD_MS: "8000",
  MOMAH_TEST_BARRIERS: "lock:acquired",
};

function runUpdateWithHooks(ctx, extra = {}, options = {}) {
  fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + `\n@* ${Math.random()} *@\n`);
  const started = Date.now();
  const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], { env: { ...HOOKS, ...extra }, ...options });
  return { ...res, ms: Date.now() - started };
}

function assertHooksIgnored(ctx, res) {
  assert.equal(res.status, 0, res.output);
  assert.doesNotMatch(res.output, /Injected test fault/);
  assert.ok(res.ms < 6000, `lock-hold hook must be ignored (took ${res.ms} ms)`);
  assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
  assert.equal(readOwnership(ctx).components.Badge.pending, undefined);
}

test("hooks: MOMAH_DOCS_ROOT plus MOMAH_TEST_* settings alone do nothing (no harness token)", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    assertHooksIgnored(ctx, runUpdateWithHooks(ctx, {}, { harness: false }));
  }));

test("hooks: a wrong harness token does nothing", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    assertHooksIgnored(ctx, runUpdateWithHooks(ctx, { MOMAH_TEST_HARNESS: "f".repeat(48) }));
  }));

test("hooks: the right token without the harness file in the repo does nothing", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    fs.unlinkSync(path.join(ctx.root, ".momah-test-harness"));
    assertHooksIgnored(ctx, runUpdateWithHooks(ctx));
  }));

test("hooks: control - with the full harness signal the same settings do take effect", () =>
  withTempRepo((ctx) => {
    seedSynced(ctx);
    const res = runUpdateWithHooks(ctx, { MOMAH_TEST_CRASH_AT: "", MOMAH_TEST_LOCK_HOLD_MS: "", MOMAH_TEST_BARRIERS: "" });
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Injected test fault/);
  }));

test("hooks: inactive in a normal process (this test runner)", () => {
  assert.equal(isHarnessActive(), false);
});
