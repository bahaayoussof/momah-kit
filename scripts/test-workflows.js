/**
 * add/ and update/ workflow tests.
 *
 * Run: npm test   (or: node --test scripts/test-workflows.js)
 *
 * Every test builds its own repository under the OS temp directory and points
 * the scripts at it with MOMAH_DOCS_ROOT. Nothing in the real add/, update/ or
 * docs/ folders is read for writing, modified or deleted.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  withTempRepo,
  runScript,
  snapshot,
  BADGE_CSHTML,
  seedBadgeLibrary,
  seedMomahTableLibrary,
  readDoc,
  readOwnership,
} = require("./test-helpers");

/** Generate the Badge page the normal way (sync from the component library). */
function seedBadgeDoc(ctx) {
  seedBadgeLibrary(ctx);
  const res = runScript(ctx, "sync-docs.js", [], { withComponents: true });
  assert.equal(res.status, 0, res.output);
}

/** Developer-owned files that no workflow may touch. */
function seedDeveloperFiles(ctx) {
  const files = {
    [path.join(ctx.addDir, "notes.txt")]: "my staging notes",
    [path.join(ctx.addDir, "_WorkInProgress.cshtml")]: "<div>draft</div>",
    [path.join(ctx.updateDir, "README-dev.txt")]: "do not delete",
    [path.join(ctx.updateDir, "_Unrelated.cshtml")]: "<div>other component</div>",
  };
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(file, content);
  return Object.keys(files);
}

test("update: missing source file is reported and nothing changes", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    const before = snapshot(ctx.root);
    const res = runScript(ctx, "update-component.js", ["NonExistentFile"]);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /No source file matching/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("update: path traversal is rejected", () =>
  withTempRepo((ctx) => {
    const res = runScript(ctx, "update-component.js", ["../Badge"]);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /path traversal/);
  }));

test("update: unknown component with no documentation is rejected", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_UnknownWidget.cshtml"), "<div>test</div>");
    const res = runScript(ctx, "update-component.js", ["_UnknownWidget"]);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /Could not identify documentation directory/);
  }));

test("update: --dry-run modifies nothing (content, timestamps, ownership)", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n// DRY RUN LINE\n");
    const before = snapshot(ctx.root);
    const res = runScript(ctx, "update-component.js", ["_Badge", "--dry-run"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /\[DRY RUN\]/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("update: added, modified and removed source lines reach the page; staged file is kept", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    const staged = path.join(ctx.updateDir, "_Badge.cshtml");

    fs.writeFileSync(staged, BADGE_CSHTML + "\n// NEW_FEATURE_TAG_12345\n");
    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    let mdx = readDoc(ctx, "Badge");
    assert.ok(mdx.includes("// NEW_FEATURE_TAG_12345"));
    assert.ok(mdx.includes('sidebar_label: "Badge"'), "frontmatter preserved");
    assert.ok(mdx.includes('<TabItem value="guide" label="Guide" default>'), "guide tab preserved");
    assert.ok(fs.existsSync(staged), "staged file must not be deleted");

    fs.writeFileSync(staged, BADGE_CSHTML.replace("int Radius = 4;", "int Radius = 6;"));
    res = runScript(ctx, "update-component.js", ["_Badge"]);
    assert.equal(res.status, 0, res.output);
    mdx = readDoc(ctx, "Badge");
    assert.ok(mdx.includes("int Radius = 6;"));
    assert.ok(!mdx.includes("NEW_FEATURE_TAG_12345"), "removed line must be gone");
    assert.match(mdx, /\| `Radius` \| `int` \| `6` \|/, "guide default updated");
  }));

test("update: human-authored guide content survives a generated update", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    const mdxPath = path.join(ctx.docsDir, "Badge", "index.mdx");
    const handWritten = "> **Team note:** use Badge only for statuses, never for counts.";
    const edited = readDoc(ctx, "Badge").replace(
      "Badge shows a short status label.",
      `Badge shows a short status label.\n\n${handWritten}`,
    );
    fs.writeFileSync(mdxPath, edited);

    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    const mdx = readDoc(ctx, "Badge");
    assert.ok(mdx.includes(handWritten), "hand-written guide text must survive");
    assert.ok(mdx.includes("@* v2 *@"), "code tab must be updated");
  }));

/* ------------------------- explicit ownership ------------------------- */

test("update: a sync-owned page is refused without --take-ownership and nothing is written", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("staged-image"));
    const before = snapshot(ctx.docsDir);
    const res = runScript(ctx, "update-component.js", ["_Badge"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /owned by 'sync'/);
    assert.match(res.output, /--take-ownership/);
    assert.deepEqual(snapshot(ctx.docsDir), before, "page, images and ownership record untouched");
  }));

test("update: --take-ownership applies the update and transfers ownership", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /ownership will be transferred/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
  }));

test("update: a workflow-owned page updates without the flag", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    const staged = path.join(ctx.updateDir, "_Badge.cshtml");
    fs.writeFileSync(staged, BADGE_CSHTML + "\n@* v2 *@\n");
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);
    fs.writeFileSync(staged, BADGE_CSHTML + "\n@* v3 *@\n");
    const res = runScript(ctx, "update-component.js", ["_Badge"]);
    assert.equal(res.status, 0, res.output);
    assert.doesNotMatch(res.output, /--take-ownership/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v3 *@"));
  }));

test("update: a page with no recorded owner also requires --take-ownership", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.unlinkSync(path.join(ctx.docsDir, ".docs-ownership.json"));
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const before = snapshot(ctx.docsDir);
    const res = runScript(ctx, "update-component.js", ["_Badge"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /nobody \(unrecorded\)/);
    assert.deepEqual(snapshot(ctx.docsDir), before);
  }));

test("update: --dry-run reports the ownership requirement and writes nothing", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const before = snapshot(ctx.root);

    let res = runScript(ctx, "update-component.js", ["_Badge", "--dry-run"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /A real run requires --take-ownership/);

    res = runScript(ctx, "update-component.js", ["_Badge", "--dry-run", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /ownership would be transferred/);

    assert.deepEqual(snapshot(ctx.root), before);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

test("update: a no-op update never transfers ownership, even with --take-ownership", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML); // identical to documented
    const before = snapshot(ctx.docsDir);
    for (const args of [["_Badge"], ["_Badge", "--take-ownership"]]) {
      const res = runScript(ctx, "update-component.js", args);
      assert.equal(res.status, 0, res.output);
      assert.match(res.output, /No changes to apply/);
    }
    assert.deepEqual(snapshot(ctx.docsDir), before);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

/* ---------------------- image ordering and failures ---------------------- */

function listTmpFiles(dir) {
  return Object.keys(snapshot(dir)).filter((f) => f.endsWith(".tmp"));
}

test("update: a failed image copy leaves the page and ownership unchanged, no temp files", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("staged-image"));
    // Make the destination un-writable as a file: a directory with the image's name.
    fs.mkdirSync(path.join(ctx.docsDir, "Badge", "_Badge.png"));
    const before = snapshot(ctx.docsDir);

    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Image copy failed; index\.mdx and ownership were not modified/);
    assert.deepEqual(snapshot(ctx.docsDir), before);
    assert.deepEqual(listTmpFiles(ctx.root), []);
  }));

test("add: a failed image copy creates no page, no record, no temp files, and can be re-run", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    const badImage = path.join(ctx.addDir, "_TestWidget.png");
    fs.mkdirSync(badImage); // not a regular file -> copy must fail

    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Image copy failed; no page was created/);
    assert.equal(fs.existsSync(path.join(ctx.docsDir, "TestWidget")), false, "empty folder it created is removed");
    assert.equal(readOwnership(ctx), null);
    assert.deepEqual(listTmpFiles(ctx.root), []);

    fs.rmdirSync(badImage);
    fs.writeFileSync(badImage, Buffer.from("real-image"));
    const retry = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(retry.status, 0, retry.output);
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")));
  }));

test("add: refuses to replace a different image already in the target folder", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.png"), Buffer.from("staged"));
    fs.mkdirSync(path.join(ctx.docsDir, "TestWidget"));
    fs.writeFileSync(path.join(ctx.docsDir, "TestWidget", "_TestWidget.png"), Buffer.from("developer screenshot"));
    const before = snapshot(ctx.docsDir);
    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /already exists with different content/);
    assert.deepEqual(snapshot(ctx.docsDir), before);
  }));

/* --------- failure at every write point (deterministic fault injection) ---------
 * MOMAH_TEST_FAULT=rename:<basename> makes the atomic write of that file fail after
 * its temp file was written, on every OS (no reliance on permission behaviour).
 */

const RECORD = ".docs-ownership.json";
const fault = (name) => ({ env: { MOMAH_TEST_FAULT: `rename:${name}` } });
const lockFile = (ctx) => path.join(ctx.root, ".docs-tooling.lock");

function assertCleanAfterFailure(ctx, res) {
  assert.equal(res.status, 1, res.output);
  assert.match(res.output, /Injected test fault/);
  assert.deepEqual(listTmpFiles(ctx.root), [], "no temp files left");
  assert.equal(fs.existsSync(lockFile(ctx)), false, "lock released after failure");
}

test("update fault 1/4 (image write): page, image and record unchanged; re-run completes", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("staged image"));
    const before = snapshot(ctx.docsDir);

    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], fault("_Badge.png"));
    assertCleanAfterFailure(ctx, res);
    assert.match(res.output, /Image copy failed; index\.mdx and ownership were not modified/);
    assert.deepEqual(snapshot(ctx.docsDir), before);

    res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
  }));

test("update fault 2/4 (ownership record): page and record unchanged, image kept and protected; re-run completes", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    // The library also ships a _Badge.png, so sync has recorded that image.
    fs.writeFileSync(path.join(ctx.componentsDir, "_Badge", "_Badge.png"), Buffer.from("library screenshot"));
    assert.equal(runScript(ctx, "sync-docs.js", [], { withComponents: true }).status, 0);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("staged image"));
    const pageBefore = readDoc(ctx, "Badge");
    const recordBefore = fs.readFileSync(path.join(ctx.docsDir, RECORD), "utf8");

    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], fault(RECORD));
    assertCleanAfterFailure(ctx, res);
    assert.match(res.output, /Could not save the ownership record; index\.mdx was not modified/);
    assert.equal(readDoc(ctx, "Badge"), pageBefore);
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, RECORD), "utf8"), recordBefore);
    // The verified image copy already happened (no destructive rollback).
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, "Badge", "_Badge.png"), "utf8"), "staged image");

    // In between, sync must not silently overwrite that image with the library's.
    const between = runScript(ctx, "sync-docs.js", [], { withComponents: true });
    assert.equal(between.status, 0, between.output);
    assert.match(between.output, /IMAGE CONFLICT, kept as is .*Badge\/_Badge\.png/);
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, "Badge", "_Badge.png"), "utf8"), "staged image");
    assert.equal(readDoc(ctx, "Badge"), pageBefore);

    res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
  }));

test("update fault 3/4 (page write): ownership NOT transferred, pending recorded; sync leaves it; re-run completes", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const pageBefore = readDoc(ctx, "Badge");

    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], fault("index.mdx"));
    assertCleanAfterFailure(ctx, res);
    assert.match(res.output, /ownership was NOT transferred/);
    assert.equal(readDoc(ctx, "Badge"), pageBefore);
    const entry = readOwnership(ctx).components.Badge;
    assert.equal(entry.owner, "sync", "previous owner kept until the page is written");
    assert.equal(entry.pending.op, "update");

    const between = runScript(ctx, "sync-docs.js", [], { withComponents: true });
    assert.equal(between.status, 0, between.output);
    assert.match(between.output, /INTERRUPTED UPDATE, left untouched: Badge/);
    assert.equal(readDoc(ctx, "Badge"), pageBefore, "sync does not touch a page with a pending update");
    assert.equal(runScript(ctx, "sync-docs.js", ["--dry-run", "--strict"], { withComponents: true }).status, 1);

    res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Resuming an interrupted update/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    const done = readOwnership(ctx).components.Badge;
    assert.equal(done.owner, "workflow");
    assert.equal(done.pending, undefined);
  }));

test("update fault 4/4 (finalizing the record): page written, still pending; re-run finalizes without rewriting", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    // 1st record write = pending marker (ok), 2nd = finalize (fails).
    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], fault(`${RECORD}@2`));
    assertCleanAfterFailure(ctx, res);
    assert.match(res.output, /page was updated, but its ownership could not be finalized/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    let entry = readOwnership(ctx).components.Badge;
    assert.equal(entry.owner, "sync");
    assert.ok(entry.pending);

    const pageMtime = fs.statSync(path.join(ctx.docsDir, "Badge", "index.mdx")).mtimeMs;
    res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Completed an interrupted update/);
    assert.equal(fs.statSync(path.join(ctx.docsDir, "Badge", "index.mdx")).mtimeMs, pageMtime, "page not rewritten");
    entry = readOwnership(ctx).components.Badge;
    assert.equal(entry.owner, "workflow");
    assert.equal(entry.pending, undefined);
  }));

/* ------------- process interruption (real SIGKILL at each transition) ------------- */

const crashAt = (point) => ({ env: { MOMAH_TEST_CRASH_AT: point } });

function assertCrashed(ctx, res) {
  assert.notEqual(res.status, 0, res.output);
  assert.doesNotMatch(res.output, /Successfully updated/);
  assert.ok(fs.existsSync(lockFile(ctx)), "a killed process leaves its lock behind (stale)");
}

test("update crash after the image copy: re-run clears the stale lock and completes", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("staged image"));
    const pageBefore = readDoc(ctx, "Badge");
    assertCrashed(ctx, runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], crashAt("update:after-image")));
    assert.equal(readDoc(ctx, "Badge"), pageBefore);
    assert.equal(readOwnership(ctx).components.Badge.pending, undefined);

    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Removing stale documentation lock/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
  }));

test("update crash after the pending marker: owner unchanged; sync skips; re-run resumes deterministically", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    const pageBefore = readDoc(ctx, "Badge");
    assertCrashed(ctx, runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], crashAt("update:after-pending")));
    assert.equal(readDoc(ctx, "Badge"), pageBefore);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
    assert.ok(readOwnership(ctx).components.Badge.pending);

    const sync = runScript(ctx, "sync-docs.js", [], { withComponents: true });
    assert.equal(sync.status, 0, sync.output);
    assert.match(sync.output, /INTERRUPTED UPDATE, left untouched: Badge/);
    assert.equal(readDoc(ctx, "Badge"), pageBefore);

    // A dry run reports but changes nothing.
    const before = snapshot(ctx.docsDir);
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership", "--dry-run"]).status, 0);
    assert.deepEqual(snapshot(ctx.docsDir), before);

    const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Resuming an interrupted update/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
  }));

test("update crash after the page write: re-run (with or without the flag) only finalizes ownership", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assertCrashed(ctx, runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], crashAt("update:after-page")));
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync", "not transferred yet");

    const sync = runScript(ctx, "sync-docs.js", [], { withComponents: true });
    assert.match(sync.output, /INTERRUPTED UPDATE, left untouched: Badge/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"), "sync did not revert the written page");

    // The pending record carries the authorization of the interrupted command.
    const res = runScript(ctx, "update-component.js", ["_Badge"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Completed an interrupted update/);
    assert.match(res.output, /No changes to apply/);
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");
    assert.equal(readOwnership(ctx).components.Badge.pending, undefined);
  }));

test("recovery never overwrites a developer edit made after a crash; --abandon-pending is explicit and safe", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assertCrashed(ctx, runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], crashAt("update:after-page")));
    const mdxPath = path.join(ctx.docsDir, "Badge", "index.mdx");
    fs.writeFileSync(mdxPath, readDoc(ctx, "Badge").replace("Badge shows", "Badge (team note) shows"));
    const edited = readDoc(ctx, "Badge");

    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /changed after an interrupted update/);
    assert.match(res.output, /--abandon-pending/);
    assert.equal(readDoc(ctx, "Badge"), edited);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");

    res = runScript(ctx, "update-component.js", ["_Badge", "--abandon-pending"]);
    assert.equal(res.status, 0, res.output);
    assert.equal(readDoc(ctx, "Badge"), edited, "abandoning never touches the page");
    const entry = readOwnership(ctx).components.Badge;
    assert.equal(entry.owner, "sync");
    assert.equal(entry.pending, undefined);

    // Now sync sees an edited sync-owned page: a conflict, still untouched.
    const sync = runScript(ctx, "sync-docs.js", [], { withComponents: true });
    assert.match(sync.output, /CONFLICT, left untouched .*: Badge/);
    assert.equal(readDoc(ctx, "Badge"), edited);
  }));

test("a forced sync discards a pending update and says so before applying", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assertCrashed(ctx, runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], crashAt("update:after-page")));
    const res = runScript(ctx, "sync-docs.js", ["--force=Badge"], { withComponents: true });
    assert.equal(res.status, 0, res.output);
    assert.ok(res.output.indexOf("interrupted updates discarded: Badge") < res.output.indexOf("Synced "));
    assert.ok(!readDoc(ctx, "Badge").includes("@* v2 *@"));
    const entry = readOwnership(ctx).components.Badge;
    assert.equal(entry.owner, "sync");
    assert.equal(entry.pending, undefined);
  }));

test("add fault 1/2 (ownership record): no page, not registered; re-run completes", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.png"), Buffer.from("staged image"));

    let res = runScript(ctx, "add-component.js", ["_TestWidget"], fault(RECORD));
    assertCleanAfterFailure(ctx, res);
    assert.match(res.output, /Could not save the ownership record; no page was created/);
    assert.equal(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")), false);
    assert.equal(readOwnership(ctx), null);

    res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")));
    assert.equal(readOwnership(ctx).components.TestWidget.owner, "workflow");
  }));

test("add fault 2/2 (page write): registered without a page; re-run resumes", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    let res = runScript(ctx, "add-component.js", ["_TestWidget"], fault("index.mdx"));
    assertCleanAfterFailure(ctx, res);
    assert.equal(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")), false);
    assert.equal(readOwnership(ctx).components.TestWidget.owner, "workflow");

    res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Resuming an interrupted add/);
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")));
  }));

test("after a failed page write, a developer edit blocks recovery until explicitly resolved", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assert.equal(
      runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"], fault("index.mdx")).status,
      1,
    );
    // Developer edits the guide by hand before re-running.
    const mdxPath = path.join(ctx.docsDir, "Badge", "index.mdx");
    fs.writeFileSync(mdxPath, readDoc(ctx, "Badge").replace("Badge shows", "Badge (team note) shows"));
    const edited = readDoc(ctx, "Badge");

    let res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 1, res.output);
    assert.equal(readDoc(ctx, "Badge"), edited, "recovery refuses instead of overwriting");

    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--abandon-pending"]).status, 0);
    res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    const mdx = readDoc(ctx, "Badge");
    assert.ok(mdx.includes("Badge (team note) shows"), "hand edit preserved by the guide-preserving update");
    assert.ok(mdx.includes("@* v2 *@"));
  }));

test("add: an add interrupted after registration resumes without overwriting anything", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    assert.equal(runScript(ctx, "add-component.js", ["_TestWidget"]).status, 0);
    // Simulate: record saved, page write never happened.
    fs.unlinkSync(path.join(ctx.docsDir, "TestWidget", "index.mdx"));
    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Resuming an interrupted add/);
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "index.mdx")));
  }));

test("update: accompanying image is copied and referenced exactly once", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.png"), Buffer.from("dummy-png-data"));

    for (let i = 0; i < 2; i++) {
      const res = runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]);
      assert.equal(res.status, 0, res.output);
    }
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "Badge", "_Badge.png")));
    const refs = readDoc(ctx, "Badge").match(/\.\/_Badge\.png/g) || [];
    assert.equal(refs.length, 1);
    assert.ok(readDoc(ctx, "Badge").includes("./border.png"), "existing image reference kept");
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "Badge", "border.png")), "existing image kept");
  }));

test("update: momahTable.js maps to the momah-table page", () =>
  withTempRepo((ctx) => {
    seedMomahTableLibrary(ctx);
    assert.equal(runScript(ctx, "sync-docs.js", [], { withComponents: true }).status, 0);
    const original = fs.readFileSync(path.join(ctx.componentsDir, "momah-table", "momahTable.js"), "utf8");
    fs.writeFileSync(path.join(ctx.updateDir, "momahTable.js"), original + "\n// MOMAHTABLE_DIFF_TEST\n");
    const res = runScript(ctx, "update-component.js", ["momahTable", "--take-ownership"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /docs\/components\/momah-table\/index\.mdx/);
    assert.ok(readDoc(ctx, "momah-table").includes("// MOMAHTABLE_DIFF_TEST"));
  }));

test("add: --dry-run creates nothing", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    const before = snapshot(ctx.root);
    const res = runScript(ctx, "add-component.js", ["_TestWidget", "--dry-run"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /\[DRY RUN\]/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("add: creates the page, records workflow ownership, keeps the staged file", () =>
  withTempRepo((ctx) => {
    const staged = path.join(ctx.addDir, "_TestWidget.cshtml");
    fs.writeFileSync(staged, '@model object\n@{ string Title = "Hello"; }\n<div>@Title</div>');
    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 0, res.output);
    const mdx = readDoc(ctx, "TestWidget");
    assert.ok(mdx.includes('title: "TestWidget"'));
    assert.ok(mdx.includes('<TabItem value="guide" label="Guide" default>'));
    assert.ok(mdx.includes('<TabItem value="_TestWidget.cshtml" label="_TestWidget.cshtml">'));
    assert.ok(mdx.includes("@Title"));
    assert.ok(fs.existsSync(staged), "staged file must not be deleted");
    assert.equal(readOwnership(ctx).components.TestWidget.owner, "workflow");
  }));

test("add: duplicate component is rejected and nothing changes", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    assert.equal(runScript(ctx, "add-component.js", ["_TestWidget"]).status, 0);
    const before = snapshot(ctx.root);
    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /Duplicate Component Error/);
    assert.match(res.output, /npm run update/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("add: refuses a component that sync already owns", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    fs.writeFileSync(path.join(ctx.addDir, "_Badge.cshtml"), "<div>dup</div>");
    const before = snapshot(ctx.docsDir);
    const res = runScript(ctx, "add-component.js", ["_Badge"]);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /Duplicate Component Error/);
    assert.deepEqual(snapshot(ctx.docsDir), before);
  }));

test("add: accompanying image is copied and referenced", () =>
  withTempRepo((ctx) => {
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.cshtml"), "<div>Test Widget</div>");
    fs.writeFileSync(path.join(ctx.addDir, "_TestWidget.png"), Buffer.from("dummy-png-data"));
    const res = runScript(ctx, "add-component.js", ["_TestWidget"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "TestWidget", "_TestWidget.png")));
    assert.ok(readDoc(ctx, "TestWidget").includes("./_TestWidget.png"));
  }));

test("pre-existing developer files are never modified or deleted by add/update", () =>
  withTempRepo((ctx) => {
    seedBadgeDoc(ctx);
    const devFiles = seedDeveloperFiles(ctx);
    // A developer's own backup next to a generated page (the old .bak logic clobbered this).
    const devBackup = path.join(ctx.docsDir, "Badge", "index.mdx.bak");
    fs.writeFileSync(devBackup, "developer backup");
    devFiles.push(devBackup);

    const watched = (files) => Object.fromEntries(files.map((f) => [f, snapshot(path.dirname(f))[path.basename(f)]]));
    const before = watched(devFiles);

    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);
    fs.writeFileSync(path.join(ctx.addDir, "_NewThing.cshtml"), "<div>new</div>");
    assert.equal(runScript(ctx, "add-component.js", ["_NewThing"]).status, 0);
    runScript(ctx, "update-component.js", ["DoesNotExist"]);

    assert.deepEqual(watched(devFiles), before);
    const leftovers = Object.keys(snapshot(ctx.docsDir)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "no temp files may be left behind");
  }));
