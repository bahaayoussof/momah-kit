#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const {
  validateComponentName,
  locateFiles,
  identifyComponentDoc,
  parseMdx,
  compareSources,
  detectBehaviorChanges,
  updateGuideContent,
  updateImageInGuide,
  reassembleMdx,
  safeWriteFile,
} = require("./component-utils");
const {
  OWNERS,
  getDocsRoot,
  getComponentDocsDir,
  loadOwnership,
  saveOwnership,
  getOwner,
  recordWrite,
  sameText,
  sameBytes,
  hashFile,
  copyImageVerified,
  hashText,
  getPending,
  setPending,
  clearPending,
} = require("./docs-ownership");
const { exit, CommandExit, LockError, acquireDocsLock, runCli } = require("./docs-lock");
const { crashPoint } = require("./test-hooks");

function printUsage() {
  console.log(`
Usage:
  npm run update -- <component-name> [--dry-run] [--take-ownership]
  node scripts/update-component.js <component-name> [--dry-run] [--take-ownership]

Options:
  --dry-run          Preview changes without modifying the filesystem.
  --take-ownership   Required when the page is owned by sync-docs (or has no
                     recorded owner). Hands the page to the add/update workflow;
                     sync-docs then stops regenerating it.
  --abandon-pending  Drop the record of an interrupted update without touching
                     the page (use after reviewing a page that was edited in between).

Examples:
  npm run update -- _Badge
  npm run update -- _Badge --dry-run
  npm run update -- _Badge --take-ownership
`);
}

function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printUsage();
    exit(0);
  }
  const isDryRun = rawArgs.includes("--dry-run");
  const takeOwnership = rawArgs.includes("--take-ownership");
  const abandonPending = rawArgs.includes("--abandon-pending");
  const filteredArgs = rawArgs.filter(
    (arg) => !["--dry-run", "--take-ownership", "--abandon-pending", "--help", "-h"].includes(arg)
  );

  if (filteredArgs.length === 0) {
    console.error("Error: Component name argument is required.");
    printUsage();
    exit(1);
  }

  const componentArg = filteredArgs[0];

  try {
    validateComponentName(componentArg);
  } catch (err) {
    console.error(`Validation Error: ${err.message}`);
    exit(1);
  }

  const rootDir = getDocsRoot();
  const updateDir = path.join(rootDir, "update");
  const docsDir = getComponentDocsDir(rootDir);

  if (!fs.existsSync(updateDir)) {
    console.error(`Error: Root 'update/' directory does not exist at '${updateDir}'.`);
    exit(1);
  }

  // Lock before reading any documentation state this command may modify.
  // Released by runCli's finally. Dry runs write nothing and do not lock.
  if (!isDryRun) acquireDocsLock(rootDir, "update-component");

  // 1. Locate source file and optional image in update/
  console.log(`\n🔍 Searching for '${componentArg}' in '${updateDir}'...`);
  const fileResult = locateFiles(updateDir, componentArg);

  if (fileResult.error) {
    console.error(`Error: ${fileResult.error}`);
    exit(1);
  }

  const { sourceFile, sourcePath, imageFile, imagePath } = fileResult;
  console.log(`✔ Found source file: update/${sourceFile}`);
  if (imageFile) {
    console.log(`✔ Found accompanying image: update/${imageFile}`);
  }

  // 2. Identify corresponding component documentation in docs/components/
  console.log(`\n🔍 Identifying documentation directory for '${sourceFile}'...`);
  const docResult = identifyComponentDoc(docsDir, sourceFile);

  if (docResult.error) {
    console.error(`Error: ${docResult.error}`);
    exit(1);
  }

  const { dirName, dirPath, mdxPath, matchedBy } = docResult;
  console.log(`✔ Identified documentation: docs/components/${dirName}/index.mdx (matched by ${matchedBy})`);

  let ownership;
  try {
    ownership = loadOwnership(docsDir);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    exit(1);
  }
  // 3. Read existing MDX and extract documented source
  const existingMdxContent = fs.readFileSync(mdxPath, "utf8");

  // 3a. Recover an interrupted update (pending operation in the ownership record).
  // Ownership only changes when the page write is confirmed; the page itself is
  // never rewritten here, so developer edits cannot be overwritten by recovery.
  let pendingCleared = false;
  const pending = getPending(ownership, dirName);
  if (pending) {
    const currentHash = hashText(existingMdxContent);
    if (abandonPending) {
      console.log(`\nℹ Abandoning the interrupted update of docs/components/${dirName} (started ${pending.startedAt}).`);
      console.log(`   The page and its ownership are left exactly as they are.`);
      if (!isDryRun) {
        clearPending(ownership, dirName);
        saveOwnership(docsDir, ownership);
      }
      return;
    }
    if (currentHash === pending.toHash) {
      // Interrupted after the page was written: finish the ownership transfer.
      if (isDryRun) {
        console.log(`\nℹ [DRY RUN] Would complete an interrupted update: page already written, ownership -> '${pending.toOwner}'.`);
        return;
      }
      recordWrite(ownership, dirName, pending.toOwner, existingMdxContent, pending.images || {});
      try {
        saveOwnership(docsDir, ownership);
      } catch (err) {
        if (err instanceof LockError) throw err;
        console.error(`\n❌ Could not save the ownership record: ${err.message}. Re-run the same command.`);
        exit(1);
      }
      console.log(`\n✔ Completed an interrupted update of docs/components/${dirName}: ownership is now '${pending.toOwner}'.`);
    } else if (currentHash === pending.fromHash) {
      // Interrupted before the page was written: the page is untouched; start over.
      console.log(`\nℹ Resuming an interrupted update of docs/components/${dirName} (the page was not written yet).`);
      clearPending(ownership, dirName);
      pendingCleared = true;
    } else {
      console.error(
        `\n❌ docs/components/${dirName}/index.mdx changed after an interrupted update (started ${pending.startedAt}).` +
          `\n   It matches neither the page before that update nor the page it was writing, so it was edited in between.` +
          `\n   Nothing was written. Review the page, then run:` +
          `\n     npm run update -- ${componentArg} --abandon-pending` +
          `\n   (keeps the page and its current ownership), and re-run the update if still needed.`
      );
      exit(1);
    }
  } else if (abandonPending) {
    console.log(`\nℹ No interrupted update is recorded for docs/components/${dirName}. Nothing to abandon.`);
    return;
  }

  const previousOwner = getOwner(ownership, dirName);
  const needsTakeover = previousOwner !== OWNERS.WORKFLOW;
  const ownerLabel = previousOwner || "nobody (unrecorded)";

  const parsedMdx = parseMdx(existingMdxContent);
  const newSource = fs.readFileSync(sourcePath, "utf8");

  // Find existing code tab matching sourceFile
  const existingCodeTab = parsedMdx.codeTabs.find(
    (tab) => tab.value === sourceFile || tab.label === sourceFile
  );

  const oldSource = existingCodeTab ? existingCodeTab.code : "";

  // 4. Source comparison
  console.log(`\n📊 Comparing source changes for '${sourceFile}'...`);
  const comparison = compareSources(oldSource, newSource);

  if (comparison.identical) {
    console.log("ℹ Source code is identical to currently documented source.");
  } else {
    console.log(`Changes detected:`);
    console.log(`  Lines: +${comparison.addedLines} / -${comparison.removedLines} (modified: ~${comparison.modifiedLines})`);
    console.log(`  Total lines: ${comparison.oldLineCount} -> ${comparison.newLineCount}`);
    if (comparison.diffPreview) {
      console.log(`\n--- Diff Preview ---`);
      console.log(comparison.diffPreview);
      console.log(`--------------------\n`);
    }
  }

  // 5. Detect behavior/API changes affecting Guide tab
  let updatedGuide = parsedMdx.guideContent;
  const manualReviewList = [];
  const behaviorChanges = detectBehaviorChanges(oldSource, newSource, sourceFile);

  if (behaviorChanges.hasChanges) {
    console.log(`\n📝 Documented behavior / API changes detected:`);
    behaviorChanges.notes.forEach((note) => console.log(`  • ${note}`));

    updatedGuide = updateGuideContent(parsedMdx.guideContent, behaviorChanges, manualReviewList);
  } else {
    console.log(`ℹ No public API or parameter changes detected. Preserving existing Guide content.`);
  }

  // 6. Image handling
  let imageAction = null;
  let destImagePath = null;
  if (imageFile && imagePath) {
    destImagePath = path.join(dirPath, imageFile);
    const imageExists = fs.existsSync(destImagePath);
    imageAction = imageExists ? "replaced" : "added";

    const imageUpdate = updateImageInGuide(updatedGuide, imageFile, dirName);
    updatedGuide = imageUpdate.updatedGuide;
  }

  // 7. Reassemble updated MDX
  const updatedMdx = reassembleMdx(parsedMdx, sourceFile, newSource, updatedGuide);

  // 8. No-op detection: nothing to write means nothing changes, ownership included.
  // Identical documented source + unchanged guide is a no-op even if reassembly
  // would only re-flow blank lines (reassembleMdx normalises whitespace).
  const semanticNoOp =
    Boolean(existingCodeTab) && comparison.identical && updatedGuide === parsedMdx.guideContent;
  const pageChanged = !semanticNoOp && !sameText(existingMdxContent, updatedMdx);
  const imageChanged = Boolean(imageFile && imagePath && !sameBytes(imagePath, destImagePath));
  if (!pageChanged && !imageChanged) {
    if (pendingCleared && !isDryRun) saveOwnership(docsDir, ownership); // drop the stale marker only
    console.log(
      `\nℹ No changes to apply: docs/components/${dirName} already matches. Nothing was written; ownership unchanged (owner: ${ownerLabel}).`
    );
    printManualReview(manualReviewList);
    return;
  }

  // 9. Ownership gate: taking a page away from sync-docs must be explicit.
  const takeoverMessage =
    `docs/components/${dirName} is owned by '${ownerLabel}'. Applying this update hands it to the` +
    `\n    add/update workflow, after which sync-docs stops regenerating it from the component library.` +
    `\n    To hand it back later: node scripts/sync-docs.js --force=${dirName}`;
  if (needsTakeover && !takeOwnership) {
    if (isDryRun) {
      console.log(`\n⚠️  Ownership: ${takeoverMessage}\n    A real run requires --take-ownership.`);
    } else {
      console.error(`\n❌ Ownership: ${takeoverMessage}`);
      console.error(`    Nothing was written. Re-run with --take-ownership to confirm,`);
      console.error(`    or change the component library and run 'npm run presync' instead.`);
      exit(1);
    }
  } else if (needsTakeover) {
    console.log(`\n⚠️  Ownership: ${takeoverMessage}\n    --take-ownership given: ownership ${isDryRun ? "would be" : "will be"} transferred.`);
  }

  // 10. Apply or Dry-Run
  const modifiedFiles = [];
  const processedImages = [];

  if (isDryRun) {
    console.log(`\n================== [DRY RUN] ==================`);
    console.log(`No filesystem modifications were made.`);
    console.log(`Files that would be modified:`);
    console.log(`  • docs/components/${dirName}/index.mdx`);
    if (imageFile) {
      console.log(`Images that would be ${imageAction}:`);
      console.log(`  • docs/components/${dirName}/${imageFile}`);
    }
    console.log(`================================================\n`);
  } else {
    try {
      // Images first: a failed or unverifiable copy aborts before the page changes.
      const imageHashes = {};
      if (imageFile && imagePath && destImagePath) {
        try {
          copyImageVerified(imagePath, destImagePath);
        } catch (err) {
          console.error(`\n❌ Image copy failed; index.mdx and ownership were not modified: ${err.message}`);
          exit(1);
        }
        imageHashes[imageFile] = hashFile(destImagePath);
        processedImages.push({
          file: `docs/components/${dirName}/${imageFile}`,
          action: imageAction,
        });
      }

      crashPoint("update:after-image");

      // Two-phase ownership transfer:
      //   (1) record a pending operation; owner and hash stay the previous owner's,
      //   (2) write the page,
      //   (3) finalize: owner -> workflow, hash -> new page, pending cleared.
      // A failure or crash between steps leaves ownership unchanged and a pending
      // marker that the next run of this command detects (see step 3a above).
      setPending(ownership, dirName, {
        op: "update",
        toOwner: OWNERS.WORKFLOW,
        fromHash: hashText(existingMdxContent),
        toHash: hashText(updatedMdx),
        images: imageHashes,
        startedAt: new Date().toISOString(),
        pid: process.pid,
      });
      try {
        saveOwnership(docsDir, ownership);
      } catch (err) {
        if (err instanceof LockError) throw err;
        console.error(`\n❌ Could not save the ownership record; index.mdx was not modified: ${err.message}`);
        console.error(`   Fix the problem and re-run the same command.`);
        exit(1);
      }
      crashPoint("update:after-pending");

      try {
        safeWriteFile(mdxPath, updatedMdx, false);
      } catch (err) {
        if (err instanceof LockError) throw err;
        console.error(`\n❌ Page write failed; ownership was NOT transferred (a pending update is recorded): ${err.message}`);
        console.error(`   Fix the problem and re-run the same command.`);
        exit(1);
      }
      modifiedFiles.push(`docs/components/${dirName}/index.mdx`);
      crashPoint("update:after-page");

      recordWrite(ownership, dirName, OWNERS.WORKFLOW, updatedMdx, imageHashes); // clears pending
      try {
        saveOwnership(docsDir, ownership);
      } catch (err) {
        if (err instanceof LockError) throw err;
        console.error(`\n❌ The page was updated, but its ownership could not be finalized: ${err.message}`);
        console.error(`   Re-run the same command to complete it.`);
        exit(1);
      }

      console.log(`\n🎉 Successfully updated component documentation!`);
      console.log(`Modified files:`);
      modifiedFiles.forEach((f) => console.log(`  • ${f}`));

      if (processedImages.length > 0) {
        console.log(`Images processed:`);
        processedImages.forEach((img) => console.log(`  • ${img.file} (${img.action})`));
      }

      console.log(`\nStaged files retained in update/:`);
      console.log(`  • update/${sourceFile}`);
      if (imageFile) console.log(`  • update/${imageFile}`);
      console.log(`(You may inspect and remove staged files when satisfied)`);
    } catch (err) {
      if (err instanceof CommandExit || err instanceof LockError) throw err;
      console.error(`\n❌ Error applying updates: ${err.message}`);
      exit(1);
    }
  }

  printManualReview(manualReviewList);
}

function printManualReview(manualReviewList) {
  if (manualReviewList.length > 0) {
    console.log(`\n⚠️  Manual Review Required for the following items:`);
    manualReviewList.forEach((item) => console.log(`  • ${item}`));
  }
}

runCli(main);
