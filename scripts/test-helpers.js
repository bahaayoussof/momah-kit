/**
 * Shared helpers for the documentation-tooling tests.
 *
 * Every test runs against a throw-away repository created under the OS temp
 * directory. Scripts are pointed at it with MOMAH_DOCS_ROOT (and
 * MOMAH_COMPONENTS_DIR for sync-docs), so the real add/, update/ and docs/
 * folders are never read for writing, modified or deleted.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { HARNESS_FILE } = require("./test-hooks");

const SCRIPTS_DIR = __dirname;
const TEMP_PREFIX = "momah-docs-test-";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
}

/** Remove a directory this suite created. Refuses anything else. */
function removeTempDir(dir) {
  const resolved = path.resolve(dir);
  if (!isTestTempDir(resolved)) {
    throw new Error(`Refusing to remove '${resolved}': not a test temp directory.`);
  }
  // Tests may leave read-only files behind (fault injection); make them removable.
  const unlock = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) unlock(full);
      else fs.chmodSync(full, 0o666);
    }
  };
  if (fs.existsSync(resolved)) unlock(resolved);
  fs.rmSync(resolved, { recursive: true, force: true });
}

/**
 * Create an isolated repo layout, run `fn(ctx)`, and always remove it,
 * whether `fn` succeeds or throws.
 */
async function withTempRepo(fn) {
  const root = makeTempDir();
  const ctx = {
    root,
    addDir: path.join(root, "add"),
    updateDir: path.join(root, "update"),
    docsDir: path.join(root, "docs", "components"),
    componentsDir: path.join(root, "component-library"),
  };
  for (const d of [ctx.addDir, ctx.updateDir, ctx.docsDir, ctx.componentsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // Test-harness signal (scripts/test-hooks.js): a per-repo random token, stored
  // in the repo AND passed via MOMAH_TEST_HARNESS. Hooks need both to match.
  ctx.harnessToken = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(path.join(root, HARNESS_FILE), ctx.harnessToken);
  try {
    return await fn(ctx);
  } finally {
    removeTempDir(root);
  }
}

/** True only for a directory created by makeTempDir (direct child of the OS temp dir). */
function isTestTempDir(dir) {
  const resolved = path.resolve(dir);
  return (
    path.dirname(resolved) === path.resolve(os.tmpdir()) &&
    path.basename(resolved).startsWith(TEMP_PREFIX)
  );
}

/**
 * Environment for a tooling script pointed at the temp repo. Throws unless the
 * target is a test temp directory. `extraEnv` may only set MOMAH_TEST_* hooks.
 */
function scriptEnv(ctx, script, { withComponents = false, env: extraEnv = {}, harness = true } = {}) {
  // Guard: scripts may only ever be pointed at a test temp directory.
  if (!isTestTempDir(ctx.root) || (withComponents && !path.resolve(ctx.componentsDir).startsWith(path.resolve(ctx.root) + path.sep))) {
    throw new Error(`Refusing to run ${script}: '${ctx.root}' is not a test temp directory.`);
  }
  for (const key of Object.keys(extraEnv)) {
    if (!key.startsWith("MOMAH_TEST_")) throw new Error(`Refusing to override ${key} in tests.`);
  }
  const env = { ...process.env };
  // Never inherit hook settings or redirections; only what this call asks for.
  for (const key of Object.keys(env)) {
    if (key.startsWith("MOMAH_")) delete env[key];
  }
  Object.assign(env, extraEnv, { MOMAH_DOCS_ROOT: ctx.root });
  // harness:false runs the script like a normal CLI user would (hooks must stay inert).
  if (harness && !("MOMAH_TEST_HARNESS" in extraEnv)) env.MOMAH_TEST_HARNESS = ctx.harnessToken;
  if (withComponents) env.MOMAH_COMPONENTS_DIR = ctx.componentsDir;
  return env;
}

/** Run one of the tooling scripts against the temp repo (synchronously). */
function runScript(ctx, script, args = [], options = {}) {
  const env = scriptEnv(ctx, script, options);
  const res = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, script), ...args], {
    cwd: ctx.root,
    env,
    encoding: "utf8",
  });
  return { status: res.status, output: `${res.stdout || ""}\n${res.stderr || ""}` };
}

/**
 * Start a tooling script asynchronously. Resolves to { status, output } when it exits.
 * `child` is exposed for tests that need its pid.
 */
function startScript(ctx, script, args = [], options = {}) {
  const env = scriptEnv(ctx, script, options);
  const child = spawn(process.execPath, [path.join(SCRIPTS_DIR, script), ...args], { cwd: ctx.root, env });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const done = new Promise((resolve) => child.on("close", (status) => resolve({ status, output })));
  return { child, done };
}

/** Resolve once `file` exists (polling), or reject after `timeoutMs`. */
async function waitForFile(file, timeoutMs = 10000) {
  const started = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Content hash + mtime of every file below `dir` (missing dir -> empty). */
function snapshot(dir) {
  const result = {};
  if (!fs.existsSync(dir)) return result;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const stat = fs.statSync(full);
        result[path.relative(dir, full).split(path.sep).join("/")] = {
          sha: crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"),
          mtimeMs: stat.mtimeMs,
        };
      }
    }
  };
  walk(dir);
  return result;
}

const OLD_DATE = new Date("2000-01-01T00:00:00Z");
const FUTURE_DATE = new Date("2099-01-01T00:00:00Z");

function setMtime(file, date) {
  fs.utimesSync(file, date, date);
}

/* ------------------------------ fixtures ------------------------------ */

const BADGE_CSHTML = [
  "@model object",
  "@{",
  "    int Radius = 4;",
  '    string Content = "";',
  "}",
  '<span class="badge rounded-@Radius">@Content</span>',
].join("\n");

const BADGE_GUIDE = [
  "Badge shows a short status label.",
  "",
  "## Properties",
  "",
  "| Property | Type | Default Value | Description |",
  "| :--- | :--- | :--- | :--- |",
  "| `Radius` | `int` | `4` | Corner radius. |",
  "",
  "![Border](border.png)",
  "",
].join("\n");

/** Write a component into the fake component library. */
function writeLibraryComponent(ctx, folder, files) {
  const dir = path.join(ctx.componentsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function seedBadgeLibrary(ctx) {
  return writeLibraryComponent(ctx, "_Badge", {
    "_Badge.cshtml": BADGE_CSHTML,
    "_Badge.md": BADGE_GUIDE,
    "border.png": Buffer.from("fake-png-border"),
  });
}

function seedMomahTableLibrary(ctx) {
  return writeLibraryComponent(ctx, "momah-table", {
    "momahTable.js": "(function (global) {\n  global.MomahTable = { render: function () {} };\n})(window);",
    "momah-table.css": ".momah-table { color: red; }",
    "momah-table.md": "MomahTable renders a data grid.\n",
  });
}

function readDoc(ctx, name) {
  return fs.readFileSync(path.join(ctx.docsDir, name, "index.mdx"), "utf8");
}

function readOwnership(ctx) {
  const file = path.join(ctx.docsDir, ".docs-ownership.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

module.exports = {
  TEMP_PREFIX,
  makeTempDir,
  isTestTempDir,
  removeTempDir,
  withTempRepo,
  runScript,
  startScript,
  waitForFile,
  snapshot,
  setMtime,
  OLD_DATE,
  FUTURE_DATE,
  BADGE_CSHTML,
  BADGE_GUIDE,
  writeLibraryComponent,
  seedBadgeLibrary,
  seedMomahTableLibrary,
  readDoc,
  readOwnership,
};
