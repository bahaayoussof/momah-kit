/**
 * Safety tests for the test suites themselves.
 *
 * Run: npm test   (or: node --test scripts/test-repo-safety.js)
 *
 *  - temporary fixtures are removed after success and after failure;
 *  - the cleanup helper refuses to delete anything it did not create;
 *  - running the workflow and sync suites leaves the real repository's
 *    add/, update/, docs/ and Playground output byte-for-byte and
 *    timestamp-for-timestamp unchanged (checked with read-only snapshots).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  withTempRepo,
  makeTempDir,
  removeTempDir,
  runScript,
  snapshot,
  TEMP_PREFIX,
} = require("./test-helpers");

const REPO_ROOT = path.join(__dirname, "..");
const REAL_COMPONENT_LIBRARY = path.join(REPO_ROOT, "..", "designes", "component", "components");

test("temp fixtures are removed after a successful test", async () => {
  let dir;
  await withTempRepo((ctx) => {
    dir = ctx.root;
    fs.writeFileSync(path.join(ctx.addDir, "fixture.cshtml"), "<div></div>");
    assert.ok(fs.existsSync(dir));
  });
  assert.ok(dir.startsWith(path.join(os.tmpdir(), TEMP_PREFIX)));
  assert.equal(fs.existsSync(dir), false);
});

test("temp fixtures are removed after a failing test", async () => {
  let dir;
  await assert.rejects(
    withTempRepo((ctx) => {
      dir = ctx.root;
      fs.writeFileSync(path.join(ctx.updateDir, "fixture.cshtml"), "<div></div>");
      throw new Error("simulated test failure");
    }),
    /simulated test failure/,
  );
  assert.equal(fs.existsSync(dir), false);
});

test("cleanup refuses to remove anything that is not a test temp directory", () => {
  assert.throws(() => removeTempDir(path.join(REPO_ROOT, "add")), /Refusing to remove/);
  assert.throws(() => removeTempDir(path.join(REPO_ROOT, "update")), /Refusing to remove/);
  assert.throws(() => removeTempDir(path.join(REPO_ROOT, "docs")), /Refusing to remove/);
  assert.throws(() => removeTempDir(os.tmpdir()), /Refusing to remove/);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "docs")));
});

test("scripts cannot be pointed at a directory that is not a test temp directory", () => {
  const fakeCtx = { root: REPO_ROOT, componentsDir: path.join(REPO_ROOT, "x") };
  assert.throws(() => runScript(fakeCtx, "sync-docs.js", ["--dry-run"]), /Refusing to run/);
  const outsideLib = { root: makeTempDir(), componentsDir: REAL_COMPONENT_LIBRARY };
  try {
    assert.throws(() => runScript(outsideLib, "sync-docs.js", [], { withComponents: true }), /Refusing to run/);
  } finally {
    removeTempDir(outsideLib.root);
  }
});

const SUITES = ["test-workflows.js", "test-sync-docs.js", "test-docs-lock.js"].map((f) => path.join(__dirname, f));
const countTests = (file) => (fs.readFileSync(file, "utf8").match(/^test\(/gm) || []).length;

test("running the workflow and sync suites leaves the real repository untouched", () => {
  const watched = [
    "add",
    "update",
    "docs",
    path.join("src", "components", "Playground"),
  ].map((rel) => path.join(REPO_ROOT, rel));
  // The real component library is snapshotted read-only too (when present on this machine).
  if (fs.existsSync(REAL_COMPONENT_LIBRARY)) watched.push(REAL_COMPONENT_LIBRARY);
  const before = watched.map(snapshot);

  const env = { ...process.env };
  delete env.MOMAH_DOCS_ROOT;
  delete env.MOMAH_COMPONENTS_DIR;
  // Inside `node --test`, children inherit NODE_TEST_CONTEXT; a nested `node --test`
  // then skips every file and still exits 0. Clear it so the suites really run.
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", ...SUITES],
    { cwd: REPO_ROOT, env, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `child suites failed:\n${res.stdout}\n${res.stderr}`);
  const count = (label) => Number((res.stdout.match(new RegExp(`^# ${label} (\\d+)`, "m")) || [])[1]);
  const expected = SUITES.reduce((n, f) => n + countTests(f), 0);
  assert.equal(count("tests"), expected, `child suites did not run every test:\n${res.stdout}\n${res.stderr}`);
  assert.equal(count("fail"), 0);
  assert.equal(count("pass") + count("skipped"), expected, `pass + skipped must cover every test:\n${res.stdout}`);

  const after = watched.map(snapshot);
  watched.forEach((dir, i) => {
    assert.deepEqual(after[i], before[i], `real '${path.relative(REPO_ROOT, dir)}' changed during tests`);
  });
});
