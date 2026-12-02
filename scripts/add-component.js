#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const {
  validateComponentName,
  locateFiles,
  identifyComponentDoc,
  generateNewComponentMdx,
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
  hashFile,
  sameBytes,
  copyImageVerified,
} = require("./docs-ownership");
const { exit, CommandExit, LockError, acquireDocsLock, runCli } = require("./docs-lock");

function printUsage() {
  console.log(`
Usage:
  npm run add -- <component-name> [--dry-run]
  node scripts/add-component.js <component-name> [--dry-run]

Options:
  --dry-run    Preview creation without modifying the filesystem.

Examples:
  npm run add -- _NewComponent
  npm run add -- _NewComponent --dry-run
`);
}

function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printUsage();
    exit(0);
  }
  const isDryRun = rawArgs.includes("--dry-run");
  const filteredArgs = rawArgs.filter((arg) => arg !== "--dry-run" && arg !== "--help" && arg !== "-h");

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
  const addDir = path.join(rootDir, "add");
  const docsDir = getComponentDocsDir(rootDir);

  if (!fs.existsSync(addDir)) {
    console.error(`Error: Root 'add/' directory does not exist at '${addDir}'.`);
    exit(1);
  }

  // Lock before reading any documentation state this command may modify.
  // Released by runCli's finally. Dry runs write nothing and do not lock.
  if (!isDryRun) acquireDocsLock(rootDir, "add-component");

  // 1. Locate source file and optional image in add/
  console.log(`\n🔍 Searching for '${componentArg}' in '${addDir}'...`);
  const fileResult = locateFiles(addDir, componentArg);

  if (fileResult.error) {
    console.error(`Error: ${fileResult.error}`);
    exit(1);
  }

  const { sourceFile, sourcePath, imageFile, imagePath } = fileResult;
  console.log(`✔ Found source file: add/${sourceFile}`);
  if (imageFile) {
    console.log(`✔ Found accompanying image: add/${imageFile}`);
  }

  // 2. Duplicate Protection: Check if component already exists in docs/components/
  const sourceExt = path.extname(sourceFile);
  const sourceBase = path.basename(sourceFile, sourceExt);
  const targetDirName = sourceBase.startsWith("_") ? sourceBase.substring(1) : sourceBase;
  const targetComponentDir = path.join(docsDir, targetDirName);

  // Ownership record: a page that already has an owner is never re-created by add.
  let ownership;
  try {
    ownership = loadOwnership(docsDir);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    exit(1);
  }
  const existingOwner = getOwner(ownership, targetDirName);
  const targetMdxExists = fs.existsSync(path.join(targetComponentDir, "index.mdx"));
  // An add interrupted after its ownership record was saved (but before the page
  // was written) may be resumed: there is no page yet, so nothing can be overwritten.
  const resuming = existingOwner === OWNERS.WORKFLOW && !targetMdxExists;
  if (existingOwner && !resuming) {
    console.error(
      `\n❌ Duplicate Component Error: '${targetDirName}' is already registered (owner: ${existingOwner}).`
    );
    console.error(`To update an existing component, place the file in 'update/' and run:`);
    console.error(`  npm run update -- ${sourceBase}`);
    exit(1);
  }

  // A page that already exists is never re-created. (A folder without index.mdx,
  // e.g. left by an interrupted add, does not block.)
  if (targetMdxExists) {
    console.error(
      `\n❌ Duplicate Component Error: Component '${targetDirName}' already exists at 'docs/components/${targetDirName}'.`
    );
    console.error(`To update an existing component, place the file in 'update/' and run:`);
    console.error(`  npm run update -- ${sourceBase}`);
    exit(1);
  }
  if (resuming) {
    console.log(`ℹ Resuming an interrupted add for '${targetDirName}' (registered, page not yet written).`);
  }

  // Check if sourceFile is already documented anywhere under docs/components/
  const existingDocCheck = identifyComponentDoc(docsDir, sourceFile);
  if (!existingDocCheck.error && fs.existsSync(existingDocCheck.mdxPath)) {
    console.error(
      `\n❌ Duplicate Component Error: Source file '${sourceFile}' is already documented in 'docs/components/${existingDocCheck.dirName}'.`
    );
    console.error(`To update an existing component, place the file in 'update/' and run:`);
    console.error(`  npm run update -- ${sourceBase}`);
    exit(1);
  }

  // 3. Generate documentation
  console.log(`\n🔨 Generating documentation for '${targetDirName}'...`);
  const sourceContent = fs.readFileSync(sourcePath, "utf8");
  const targetMdxPath = path.join(targetComponentDir, "index.mdx");

  const newMdxContent = generateNewComponentMdx({
    componentName: targetDirName,
    sourceFileName: sourceFile,
    sourceContent,
    imageFileName: imageFile,
  });

  // Playground Integration Notice:
  // In this repository, playground template generation is deferred/disabled in sync-docs.js
  // and playground engine utilizes fallbackConfig. No manual registration is required.
  console.log(`ℹ Playground configuration: dynamic fallback config is active. No manual registration required.`);

  // 4. Apply or Dry-Run
  const createdFiles = [];
  const copiedImages = [];

  if (isDryRun) {
    console.log(`\n================== [DRY RUN] ==================`);
    console.log(`No filesystem modifications were made.`);
    console.log(`Files that would be created:`);
    console.log(`  • docs/components/${targetDirName}/index.mdx`);
    if (imageFile) {
      console.log(`Images that would be copied:`);
      console.log(`  • docs/components/${targetDirName}/${imageFile}`);
    }
    console.log(`================================================\n`);
  } else {
    try {
      // Never replace a different image that is already in the target folder.
      const destImagePath = imageFile ? path.join(targetComponentDir, imageFile) : null;
      if (destImagePath && fs.existsSync(destImagePath) && !sameBytes(imagePath, destImagePath)) {
        console.error(
          `\n❌ 'docs/components/${targetDirName}/${imageFile}' already exists with different content. Nothing was written.`
        );
        exit(1);
      }

      const dirCreated = !fs.existsSync(targetComponentDir);
      fs.mkdirSync(targetComponentDir, { recursive: true });

      // Copy and verify the image BEFORE writing the page, so a failure never
      // leaves a page that references a missing image.
      const imageHashes = {};
      if (imageFile && imagePath) {
        try {
          copyImageVerified(imagePath, destImagePath);
        } catch (err) {
          // Only an empty folder this run created is removed (non-recursive),
          // so the command can simply be re-run once the image is fixed.
          if (dirCreated) {
            try {
              fs.rmdirSync(targetComponentDir);
            } catch (_) {
              /* not empty or already gone: leave it */
            }
          }
          console.error(`\n❌ Image copy failed; no page was created: ${err.message}`);
          exit(1);
        }
        imageHashes[imageFile] = hashFile(destImagePath);
        copiedImages.push(`docs/components/${targetDirName}/${imageFile}`);
      }

      // Register ownership before writing the page; if the page write then fails,
      // re-running the same command resumes (see `resuming` above).
      // add/ workflow owns this page from now on; sync-docs will not write it.
      recordWrite(ownership, targetDirName, OWNERS.WORKFLOW, newMdxContent, imageHashes);
      try {
        saveOwnership(docsDir, ownership);
      } catch (err) {
        console.error(`\n❌ Could not save the ownership record; no page was created: ${err.message}`);
        console.error(`   Fix the problem and re-run the same command.`);
        exit(1);
      }

      // Write index.mdx
      safeWriteFile(targetMdxPath, newMdxContent, false);
      createdFiles.push(`docs/components/${targetDirName}/index.mdx`);

      console.log(`\n🎉 Successfully added new component documentation!`);
      console.log(`Created files:`);
      createdFiles.forEach((f) => console.log(`  • ${f}`));

      if (copiedImages.length > 0) {
        console.log(`Copied images:`);
        copiedImages.forEach((img) => console.log(`  • ${img}`));
      }

      console.log(`\nStaged files retained in add/:`);
      console.log(`  • add/${sourceFile}`);
      if (imageFile) console.log(`  • add/${imageFile}`);
      console.log(`(You may inspect and remove staged files when satisfied)`);
    } catch (err) {
      if (err instanceof CommandExit || err instanceof LockError) throw err;
      console.error(`\n❌ Error creating component: ${err.message}`);
      exit(1);
    }
  }
}

runCli(main);
