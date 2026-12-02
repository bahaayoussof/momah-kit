/**
 * sync-docs tests: content-based synchronisation and single-writer ownership.
 *
 * Run: npm test   (or: node --test scripts/test-sync-docs.js)
 *
 * All tests use a temporary repository and a temporary component library
 * (MOMAH_DOCS_ROOT / MOMAH_COMPONENTS_DIR); the real sibling component folder
 * is never consulted.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  withTempRepo,
  runScript,
  snapshot,
  setMtime,
  OLD_DATE,
  FUTURE_DATE,
  BADGE_CSHTML,
  writeLibraryComponent,
  seedBadgeLibrary,
  readDoc,
  readOwnership,
} = require("./test-helpers");

const sync = (ctx, args = []) => runScript(ctx, "sync-docs.js", args, { withComponents: true });

function pagePath(ctx, name = "Badge") {
  return path.join(ctx.docsDir, name, "index.mdx");
}

test("sync: creates the page and records sync ownership", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /1 created/);
    assert.ok(readDoc(ctx, "Badge").includes("int Radius = 4;"));
    assert.ok(fs.existsSync(path.join(ctx.docsDir, "Badge", "border.png")));
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

test("sync: identical source content causes no writes at all", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    // Make every output look stale by timestamp; content is unchanged.
    for (const rel of Object.keys(snapshot(ctx.docsDir))) setMtime(path.join(ctx.docsDir, rel), OLD_DATE);
    const playground = path.join(ctx.root, "src/components/Playground/generated.js");
    setMtime(playground, OLD_DATE);
    const before = { docs: snapshot(ctx.docsDir), playground: fs.statSync(playground).mtimeMs };

    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /0 created, 0 regenerated, 0 forced, 0 reclaimed, 1 unchanged/);
    assert.match(res.output, /0 images copied/);
    assert.deepEqual(snapshot(ctx.docsDir), before.docs, "no doc, image or ownership file rewritten");
    assert.equal(fs.statSync(playground).mtimeMs, before.playground, "playground stub not rewritten");
  }));

test("sync: a source change is applied even when the source looks older than the page", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const src = path.join(libDir, "_Badge.cshtml");
    fs.writeFileSync(src, BADGE_CSHTML.replace("int Radius = 4;", "int Radius = 9;"));
    setMtime(src, OLD_DATE); // older than the generated page
    setMtime(pagePath(ctx), FUTURE_DATE);

    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /1 regenerated/);
    assert.ok(readDoc(ctx, "Badge").includes("int Radius = 9;"));
  }));

test("sync: a changed image is copied even when timestamps say otherwise", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const img = path.join(libDir, "border.png");
    fs.writeFileSync(img, Buffer.from("new-image-bytes"));
    setMtime(img, OLD_DATE);
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, "Badge", "border.png"), "utf8"), "new-image-bytes");
  }));

test("sync: a timestamp-only change in the source does not trigger a write", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    for (const f of fs.readdirSync(libDir)) setMtime(path.join(libDir, f), FUTURE_DATE);
    const before = snapshot(ctx.docsDir);
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.deepEqual(snapshot(ctx.docsDir), before);
  }));

test("sync: never writes a page owned by the add/update workflow, and reports it", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* from update *@\n");
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);

    // The library changes afterwards; sync must leave the workflow-owned page alone.
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* library v3 *@\n");
    fs.writeFileSync(path.join(libDir, "border.png"), Buffer.from("library-v3-image"));
    const before = snapshot(path.join(ctx.docsDir, "Badge"));

    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /owned by add\/update workflow, component library differs\): Badge/);
    assert.deepEqual(snapshot(path.join(ctx.docsDir, "Badge")), before, "page and images untouched");
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");

    const strict = sync(ctx, ["--strict"]);
    assert.equal(strict.status, 1, "--strict must fail when a page is not synchronized");
  }));

test("sync: a hand-edited page is a conflict and its human content survives", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const humanNote = "\n> **Reviewer note:** keep this paragraph.\n";
    fs.writeFileSync(pagePath(ctx), readDoc(ctx, "Badge").replace("</Tabs>", `${humanNote}</Tabs>`));
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* library change *@\n");

    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /CONFLICT, left untouched .*: Badge/);
    const mdx = readDoc(ctx, "Badge");
    assert.ok(mdx.includes("Reviewer note"), "human edit must survive");
    assert.ok(!mdx.includes("library change"), "conflicting page must not be regenerated");
  }));

/* ------------------------------- force -------------------------------- */

/** Two library components; Badge workflow-owned, Banner hand-edited (conflict). */
function seedForceScenario(ctx) {
  seedBadgeLibrary(ctx);
  writeLibraryComponent(ctx, "_Banner", { "_Banner.cshtml": "<div>banner</div>", "_Banner.md": "Banner guide.\n" });
  assert.equal(sync(ctx).status, 0);
  fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* from update *@\n");
  assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);
  fs.writeFileSync(pagePath(ctx, "Banner"), readDoc(ctx, "Banner") + "\nHand edit.\n");
}

test("sync: bare --force exits 1 and writes nothing", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const before = snapshot(ctx.root);
    const res = sync(ctx, ["--force"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Bare --force is no longer supported/);
    assert.match(res.output, /--force=<Name>.*--force-all/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("sync: an unknown --force name fails before any write", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const before = snapshot(ctx.root);
    const res = sync(ctx, ["--force=Badge,Nope"]);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Unknown component\(s\) for --force: Nope/);
    assert.deepEqual(snapshot(ctx.root), before, "Badge must not be forced either");
  }));

test("sync: --force=<Name> forces only that component", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const bannerBefore = readDoc(ctx, "Banner");
    const res = sync(ctx, ["--force=Badge"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(!readDoc(ctx, "Badge").includes("from update"), "Badge regenerated");
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync", "Badge reclaimed");
    assert.equal(readDoc(ctx, "Banner"), bannerBefore, "Banner conflict untouched");
    assert.match(res.output, /CONFLICT, left untouched .*: Banner/);
  }));

test("sync: --force accepts several names, with or without a leading underscore", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const res = sync(ctx, ["--force=_Badge,Banner"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(!readDoc(ctx, "Badge").includes("from update"));
    assert.ok(!readDoc(ctx, "Banner").includes("Hand edit."));
  }));

test("sync: --force-all forces every component", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const res = sync(ctx, ["--force-all"]);
    assert.equal(res.status, 0, res.output);
    assert.ok(!readDoc(ctx, "Badge").includes("from update"));
    assert.ok(!readDoc(ctx, "Banner").includes("Hand edit."));
    const record = readOwnership(ctx).components;
    assert.equal(record.Badge.owner, "sync");
    assert.equal(record.Banner.owner, "sync");
  }));

test("sync: --force-all combined with --force=<Name> is rejected", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const before = snapshot(ctx.root);
    const res = sync(ctx, ["--force-all", "--force=Badge"]);
    assert.equal(res.status, 1, res.output);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("sync: forced overwrites and reclaims are reported before anything is applied", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const res = sync(ctx, ["--force-all"]);
    assert.equal(res.status, 0, res.output);
    const planAt = res.output.indexOf("Forced plan (applying next)");
    const firstWrite = res.output.indexOf("Synced ");
    assert.ok(planAt >= 0, res.output);
    assert.ok(firstWrite > planAt, "plan must be printed before the first write");
    const planBlock = res.output.slice(planAt, firstWrite);
    assert.match(planBlock, /pages overwritten: .*Badge/);
    assert.match(planBlock, /pages overwritten: .*Banner/);
    assert.match(planBlock, /ownership reclaimed from add\/update: Badge/);
  }));

test("sync: --force-all --dry-run prints the full plan and writes nothing", () =>
  withTempRepo((ctx) => {
    seedForceScenario(ctx);
    const before = snapshot(ctx.root);
    const res = sync(ctx, ["--force-all", "--dry-run"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Forced plan \(dry run, not applied\)/);
    assert.match(res.output, /ownership reclaimed from add\/update: Badge/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("sync: forcing an identical workflow-owned page is reported as a reclaim", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const record = readOwnership(ctx);
    record.components.Badge.owner = "workflow"; // identical content, other owner
    fs.writeFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), JSON.stringify(record, null, 2));
    const res = sync(ctx, ["--force=Badge"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /ownership reclaimed from add\/update: Badge/);
    assert.match(res.output, /1 reclaimed/);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

/* --------------------------- image hashes ----------------------------- */

const imagePath = (ctx, name = "border.png") => path.join(ctx.docsDir, "Badge", name);

test("sync: records image hashes in the ownership metadata", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const images = readOwnership(ctx).components.Badge.images;
    assert.equal(typeof images["border.png"], "string");
    assert.equal(images["border.png"].length, 64);
  }));

test("sync: a screenshot replaced in docs is preserved and reported as an image conflict", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(imagePath(ctx), Buffer.from("developer screenshot"));
    setMtime(imagePath(ctx), OLD_DATE);

    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /IMAGE CONFLICT, kept as is .*: Badge\/border\.png/);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "developer screenshot");
    assert.equal(sync(ctx, ["--strict"]).status, 1, "--strict fails on image conflicts");
  }));

test("sync: an image conflict persists when the library image also changes", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(imagePath(ctx), Buffer.from("developer screenshot"));
    fs.writeFileSync(path.join(libDir, "border.png"), Buffer.from("library v2"));
    const res = sync(ctx);
    assert.match(res.output, /IMAGE CONFLICT/);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "developer screenshot");
  }));

test("sync: --force=<Name> replaces a conflicting image and re-records it", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(imagePath(ctx), Buffer.from("developer screenshot"));
    const res = sync(ctx, ["--force=Badge"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /images overwritten: Badge\/border\.png/);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "fake-png-border");
    assert.doesNotMatch(sync(ctx).output, /IMAGE CONFLICT/);
  }));

test("sync: an image never recorded that differs from the library is a conflict", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    fs.mkdirSync(path.join(ctx.docsDir, "Badge"), { recursive: true });
    fs.writeFileSync(imagePath(ctx), Buffer.from("pre-existing screenshot"));
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /IMAGE CONFLICT/);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "pre-existing screenshot");
  }));

/* ------- failure at every write point (deterministic fault injection) ------- */

const syncFault = (ctx, name, args = []) =>
  runScript(ctx, "sync-docs.js", args, { withComponents: true, env: { MOMAH_TEST_FAULT: `rename:${name}` } });

function assertCleanFailure(ctx, res) {
  assert.equal(res.status, 1, res.output);
  assert.deepEqual(Object.keys(snapshot(ctx.root)).filter((f) => f.endsWith(".tmp")), [], "no temp files left");
  assert.equal(fs.existsSync(path.join(ctx.root, ".docs-tooling.lock")), false, "lock released");
}

test("sync fault (ownership record): pages written, record stale; next run re-adopts without conflict", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const recordBefore = fs.readFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), "utf8");
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    const res = syncFault(ctx, ".docs-ownership.json");
    assertCleanFailure(ctx, res);
    assert.match(res.output, /Pages were written but the ownership record could not be saved/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"), "page was written before the record");
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), "utf8"), recordBefore);

    const next = sync(ctx);
    assert.equal(next.status, 0, next.output);
    assert.match(next.output, /1 unchanged/);
    assert.doesNotMatch(next.output, /CONFLICT/);
    assert.notEqual(fs.readFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), "utf8"), recordBefore);
  }));

test("sync fault (page write): page and record unchanged, images already copied; re-run completes", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const pageBefore = readDoc(ctx, "Badge");
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");
    fs.writeFileSync(path.join(libDir, "border.png"), Buffer.from("library v2"));

    const res = syncFault(ctx, "index.mdx");
    assertCleanFailure(ctx, res);
    assert.equal(readDoc(ctx, "Badge"), pageBefore);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "library v2", "images are applied before the page");

    const next = sync(ctx);
    assert.equal(next.status, 0, next.output);
    assert.match(next.output, /1 regenerated/);
    assert.doesNotMatch(next.output, /CONFLICT/);
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
  }));

test("sync fault (image write): nothing for that page changes; re-run completes", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const before = snapshot(ctx.docsDir);
    fs.writeFileSync(path.join(libDir, "border.png"), Buffer.from("library v2"));
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* v2 *@\n");

    const res = syncFault(ctx, "border.png");
    assertCleanFailure(ctx, res);
    assert.deepEqual(snapshot(ctx.docsDir), before);

    const next = sync(ctx);
    assert.equal(next.status, 0, next.output);
    assert.equal(fs.readFileSync(imagePath(ctx), "utf8"), "library v2");
    assert.ok(readDoc(ctx, "Badge").includes("@* v2 *@"));
  }));

test("sync fault during a forced reclaim: re-running the same command completes the reclaim", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(path.join(ctx.updateDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* from update *@\n");
    assert.equal(runScript(ctx, "update-component.js", ["_Badge", "--take-ownership"]).status, 0);

    const res = syncFault(ctx, ".docs-ownership.json", ["--force=Badge"]);
    assertCleanFailure(ctx, res);
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow", "record not saved");

    // Without --force the page stays protected (no silent reclaim either way).
    const plain = sync(ctx);
    assert.equal(plain.status, 0, plain.output);
    assert.equal(readOwnership(ctx).components.Badge.owner, "workflow");

    const again = sync(ctx, ["--force=Badge"]);
    assert.equal(again.status, 0, again.output);
    assert.match(again.output, /ownership reclaimed from add\/update: Badge/);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

test("sync: an unrecorded page that differs is treated as a conflict, not overwritten", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    fs.mkdirSync(path.join(ctx.docsDir, "Badge"), { recursive: true });
    fs.writeFileSync(pagePath(ctx), "---\ntitle: Badge\n---\n\nHand-written page.\n");
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /CONFLICT/);
    assert.equal(readDoc(ctx, "Badge"), "---\ntitle: Badge\n---\n\nHand-written page.\n");
  }));

test("sync: an unrecorded page identical to the generated output is adopted without a write", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.unlinkSync(path.join(ctx.docsDir, ".docs-ownership.json")); // e.g. repo before this change
    setMtime(pagePath(ctx), OLD_DATE);
    const pageBefore = snapshot(path.join(ctx.docsDir, "Badge"));
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.deepEqual(snapshot(path.join(ctx.docsDir, "Badge")), pageBefore);
    assert.equal(readOwnership(ctx).components.Badge.owner, "sync");
  }));

test("sync: CRLF/LF differences alone are not treated as changes", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    fs.writeFileSync(pagePath(ctx), readDoc(ctx, "Badge").replace(/\n/g, "\r\n")); // git autocrlf checkout
    setMtime(pagePath(ctx), OLD_DATE);
    const before = snapshot(ctx.docsDir);
    const res = sync(ctx);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /1 unchanged/);
    assert.deepEqual(snapshot(ctx.docsDir), before);
  }));

test("sync: never deletes extra files in a component's docs folder", () =>
  withTempRepo((ctx) => {
    const libDir = seedBadgeLibrary(ctx);
    assert.equal(sync(ctx).status, 0);
    const extra = path.join(ctx.docsDir, "Badge", "team-notes.md");
    fs.writeFileSync(extra, "keep me");
    fs.writeFileSync(path.join(libDir, "_Badge.cshtml"), BADGE_CSHTML + "\n@* change *@\n");
    assert.equal(sync(ctx).status, 0);
    assert.equal(fs.readFileSync(extra, "utf8"), "keep me");
  }));

test("sync: --dry-run writes nothing", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    const before = snapshot(ctx.root);
    const res = sync(ctx, ["--dry-run"]);
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /\[dry-run\] would sync _Badge/);
    assert.deepEqual(snapshot(ctx.root), before);
  }));

test("sync: without a component library it only ensures the playground stub", () =>
  withTempRepo((ctx) => {
    const res = runScript(ctx, "sync-docs.js"); // MOMAH_DOCS_ROOT set, no MOMAH_COMPONENTS_DIR
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /Source components folder not found/);
    assert.ok(fs.existsSync(path.join(ctx.root, "src/components/Playground/generated.js")));
    assert.deepEqual(snapshot(ctx.docsDir), {});
  }));

test("sync: a corrupt ownership record stops the run instead of being discarded", () =>
  withTempRepo((ctx) => {
    seedBadgeLibrary(ctx);
    fs.writeFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), "{ not json");
    const res = sync(ctx);
    assert.equal(res.status, 1);
    assert.match(res.output, /Cannot parse/);
    assert.equal(fs.readFileSync(path.join(ctx.docsDir, ".docs-ownership.json"), "utf8"), "{ not json");
  }));
