/**
 * Test-only hooks (fault injection, simulated crashes, synchronization
 * barriers, lock hold). They do nothing unless the test harness is active.
 *
 * The harness is active only when ALL of these hold:
 *   1. MOMAH_DOCS_ROOT points at a directory that is a direct child of the OS
 *      temp directory (where the test suite creates its throw-away repos);
 *   2. MOMAH_TEST_HARNESS holds a token of at least 32 characters;
 *   3. that directory contains a `.momah-test-harness` file with exactly the
 *      same token (written by the test helper when it creates the repo).
 * A normal CLI user cannot activate it by setting MOMAH_DOCS_ROOT or any
 * MOMAH_TEST_* variable: the token must match a file the harness created.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const HARNESS_FILE = ".momah-test-harness";
let cached;

function isHarnessActive() {
  if (cached !== undefined) return cached;
  cached = false;
  const root = process.env.MOMAH_DOCS_ROOT;
  const token = process.env.MOMAH_TEST_HARNESS;
  if (!root || !token || token.length < 32) return cached;
  const resolved = path.resolve(root);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir())) return cached;
  try {
    cached = fs.readFileSync(path.join(resolved, HARNESS_FILE), "utf8").trim() === token;
  } catch (_) {
    cached = false;
  }
  return cached;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * MOMAH_TEST_FAULT="rename:<basename>[@<n>][,...]": the atomic write of a file
 * with that basename fails after its temp file was written, before the rename.
 * With @<n>, only the n-th write of that file in this process fails (default 1st
 * and every later one).
 */
const faultCounts = new Map();
function injectFault(op, target) {
  if (!isHarnessActive()) return;
  const spec = process.env.MOMAH_TEST_FAULT;
  if (!spec) return;
  const base = path.basename(target);
  const seen = (faultCounts.get(`${op}:${base}`) || 0) + 1;
  faultCounts.set(`${op}:${base}`, seen);
  for (const item of spec.split(",")) {
    const [faultOp, rest = ""] = item.trim().split(":");
    const [name, nth] = rest.split("@");
    if (faultOp !== op || name !== base) continue;
    if (nth && Number(nth) !== seen) continue;
    const err = new Error(`Injected test fault: ${op} ${name}${nth ? ` (write #${nth})` : ""}`);
    err.code = "EINJECTED";
    throw err;
  }
}

/**
 * MOMAH_TEST_CRASH_AT="<point>": the process is killed at that point, with no
 * finally blocks, exit handlers or lock release (a real crash).
 */
function crashPoint(name) {
  if (!isHarnessActive() || process.env.MOMAH_TEST_CRASH_AT !== name) return;
  process.kill(process.pid, "SIGKILL");
  sleepMs(10000); // never reached; the kill is immediate
}

/**
 * MOMAH_TEST_BARRIERS="<name>[,...]": at barrier <name> the process writes
 * <root>/.test-barriers/<name>.<pid>.ready and waits until the test creates
 * <root>/.test-barriers/<name>.go. Lets tests line processes up exactly.
 */
function barrier(name) {
  if (!isHarnessActive()) return;
  const list = (process.env.MOMAH_TEST_BARRIERS || "").split(",").map((s) => s.trim());
  if (!list.includes(name)) return;
  const dir = path.join(path.resolve(process.env.MOMAH_DOCS_ROOT), ".test-barriers");
  fs.mkdirSync(dir, { recursive: true });
  const fileName = barrierFileName(name); // ':' would create an NTFS alternate data stream
  fs.writeFileSync(path.join(dir, `${fileName}.${process.pid}.ready`), String(process.pid));
  const go = path.join(dir, `${fileName}.go`);
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(go)) {
    if (Date.now() > deadline) throw new Error(`Test barrier '${name}' timed out`);
    sleepMs(10);
  }
}

/** Filesystem-safe file name for a barrier ("lock:acquired" -> "lock-acquired"). */
function barrierFileName(name) {
  return name.replace(/[^A-Za-z0-9._-]/g, "-");
}

/** MOMAH_TEST_LOCK_HOLD_MS: hold the lock for a while after acquiring it. */
function lockHoldMs() {
  if (!isHarnessActive()) return 0;
  const ms = Number(process.env.MOMAH_TEST_LOCK_HOLD_MS);
  return ms > 0 ? ms : 0;
}

module.exports = {
  HARNESS_FILE,
  isHarnessActive,
  injectFault,
  crashPoint,
  barrier,
  barrierFileName,
  lockHoldMs,
  sleepMs,
};
