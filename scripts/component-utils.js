const fs = require("fs");
const path = require("path");
const { writeTextIfChanged, copyFileIfChanged } = require("./docs-ownership");

const SOURCE_EXTENSIONS = [".cshtml", ".js", ".css", ".jsx", ".tsx", ".html"];
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"];

/**
 * Escape characters outside code blocks that would cause MDX parse errors
 */
function escapeMdxText(text) {
  const parts = text.split("```");
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      // 1. GitHub alerts (> [!NOTE]) -> bold prefix
      parts[i] = parts[i].replace(/^> \[!(\w+)\]\s*\r?\n> /gm, "> **$1:** ");
      // 2. Escape { } and unescaped HTML-like brackets outside inline code
      parts[i] = parts[i].replace(
        /`[^`\n]*`|[{}]|<(?!\/?(?:a|b|i|p|br|span|div|strong|em|img|code|pre|details|summary|h[1-6]|ul|ol|li|table|thead|tbody|tr|th|td)(?=\s|>|\/|\b))/gi,
        (m) => (m.length > 1 ? m : { "<": "&lt;", "{": "&#123;", "}": "&#125;" }[m]),
      );
    }
  }
  return parts.join("```");
}

/**
 * Validate component name against path traversal and malicious inputs
 */
function validateComponentName(input) {
  if (!input || typeof input !== "string" || !input.trim()) {
    throw new Error("Component name argument is required.");
  }
  const trimmed = input.trim();
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(`Invalid component name '${input}': path traversal characters are forbidden.`);
  }
  if (!/^[a-zA-Z0-9_\-\.]+$/.test(trimmed)) {
    throw new Error(`Invalid component name '${input}': only alphanumeric, underscore, hyphen, and dot are allowed.`);
  }
  return trimmed;
}

/**
 * Normalize a component argument to its base name without extension
 */
function normalizeBaseName(input) {
  const validated = validateComponentName(input);
  return path.basename(validated, path.extname(validated));
}

/**
 * Locate source file and optional image file in a directory (update/ or add/)
 */
function locateFiles(dirPath, componentArg) {
  if (!fs.existsSync(dirPath)) {
    return { error: `Directory '${dirPath}' does not exist.` };
  }

  const cleanName = normalizeBaseName(componentArg);
  const rawArg = validateComponentName(componentArg);
  const files = fs.readdirSync(dirPath);

  // Look for matching source files
  // 1. Exact match with extension provided in CLI (e.g. _Badge.cshtml)
  // 2. Exact baseName match (e.g. _Badge.cshtml when arg is _Badge)
  // 3. Normalized match (e.g. arg Badge -> _Badge.cshtml or vice versa)
  const candidateSourceFiles = [];

  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    const base = path.basename(f, ext);
    if (!SOURCE_EXTENSIONS.includes(ext)) continue;

    if (f === rawArg) {
      candidateSourceFiles.push(f);
    } else if (base === cleanName) {
      candidateSourceFiles.push(f);
    } else if (
      base.replace(/^_/, "").toLowerCase() === cleanName.replace(/^_/, "").toLowerCase()
    ) {
      candidateSourceFiles.push(f);
    }
  }

  // Deduplicate candidates
  const uniqueSources = [...new Set(candidateSourceFiles)];

  if (uniqueSources.length === 0) {
    return {
      error: `No source file matching '${componentArg}' found in '${dirPath}'. Looked for extensions: ${SOURCE_EXTENSIONS.join(", ")}.`,
    };
  }

  if (uniqueSources.length > 1) {
    return {
      error: `Ambiguous source file match for '${componentArg}' in '${dirPath}'. Found multiple matches: ${uniqueSources.join(", ")}. Please specify exact name.`,
    };
  }

  const sourceFile = uniqueSources[0];
  const sourceBase = path.basename(sourceFile, path.extname(sourceFile));

  // Look for matching image
  let imageFile = null;
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    const base = path.basename(f, ext);
    if (!IMAGE_EXTENSIONS.includes(ext)) continue;

    if (base === sourceBase || base.toLowerCase() === sourceBase.toLowerCase()) {
      imageFile = f;
      break;
    }
  }

  return {
    sourceFile,
    sourcePath: path.join(dirPath, sourceFile),
    imageFile,
    imagePath: imageFile ? path.join(dirPath, imageFile) : null,
  };
}

/**
 * Identify corresponding documentation directory in docs/components/
 */
function identifyComponentDoc(docsDir, sourceFileName) {
  if (!fs.existsSync(docsDir)) {
    return { error: `Documentation directory '${docsDir}' does not exist.` };
  }

  const sourceExt = path.extname(sourceFileName);
  const sourceBase = path.basename(sourceFileName, sourceExt);
  const baseWithoutUnderscore = sourceBase.replace(/^_/, "");

  const subdirs = fs.readdirSync(docsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  // Strategy 1: Check existing index.mdx code tabs for exact TabItem value / label matching sourceFileName
  const tabMatches = [];
  for (const dirName of subdirs) {
    const mdxPath = path.join(docsDir, dirName, "index.mdx");
    if (fs.existsSync(mdxPath)) {
      const content = fs.readFileSync(mdxPath, "utf8");
      const tabPattern = new RegExp(`<TabItem\\s+[^>]*value=["']${escapeRegex(sourceFileName)}["']`, "i");
      const labelPattern = new RegExp(`<TabItem\\s+[^>]*label=["']${escapeRegex(sourceFileName)}["']`, "i");
      if (tabPattern.test(content) || labelPattern.test(content)) {
        tabMatches.push(dirName);
      }
    }
  }

  if (tabMatches.length === 1) {
    const dirName = tabMatches[0];
    return {
      dirName,
      dirPath: path.join(docsDir, dirName),
      mdxPath: path.join(docsDir, dirName, "index.mdx"),
      matchedBy: "source-tab",
    };
  }

  if (tabMatches.length > 1) {
    return {
      error: `Ambiguous component documentation: source tab '${sourceFileName}' is referenced in multiple components: ${tabMatches.join(", ")}.`,
    };
  }

  // Strategy 2: Match by directory naming convention
  // e.g. _Badge.cshtml -> Badge, momah-table.css -> momah-table, etc.
  const nameMatches = [];
  for (const dirName of subdirs) {
    if (dirName.toLowerCase() === baseWithoutUnderscore.toLowerCase()) {
      nameMatches.push(dirName);
    } else if (dirName.toLowerCase() === sourceBase.toLowerCase()) {
      nameMatches.push(dirName);
    }
  }

  const uniqueNameMatches = [...new Set(nameMatches)];
  if (uniqueNameMatches.length === 1) {
    const dirName = uniqueNameMatches[0];
    return {
      dirName,
      dirPath: path.join(docsDir, dirName),
      mdxPath: path.join(docsDir, dirName, "index.mdx"),
      matchedBy: "naming-convention",
    };
  }

  if (uniqueNameMatches.length > 1) {
    return {
      error: `Ambiguous component documentation: source file '${sourceFileName}' matches multiple directories: ${uniqueNameMatches.join(", ")}.`,
    };
  }

  return {
    error: `Could not identify documentation directory for component source '${sourceFileName}'. No matching directory found in '${docsDir}'.`,
  };
}

/**
 * Helper to escape regex special characters
 */
function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Determine code language from file extension
 */
function getLanguageForFile(filename) {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".cshtml":
      return "cshtml";
    case ".js":
    case ".jsx":
      return "javascript";
    case ".css":
      return "css";
    case ".html":
      return "html";
    default:
      return "cshtml";
  }
}

/**
 * Parse an index.mdx into its structural parts
 */
function parseMdx(content) {
  // 1. Frontmatter
  let frontmatter = "";
  let body = content;
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (fmMatch) {
    frontmatter = fmMatch[0];
    body = content.substring(frontmatter.length);
  }

  // 2. Tabs extraction
  const tabsStartMatch = body.match(/<Tabs(\s+[^>]*)?>/i);
  if (!tabsStartMatch) {
    return { frontmatter, prefix: body, guide: "", codeTabs: [], raw: content };
  }

  const tabsStartIndex = body.indexOf(tabsStartMatch[0]);
  const prefix = body.substring(0, tabsStartIndex + tabsStartMatch[0].length);
  const tabsInnerAndAfter = body.substring(tabsStartIndex + tabsStartMatch[0].length);

  const tabsEndMatch = tabsInnerAndAfter.match(/<\/Tabs>/i);
  if (!tabsEndMatch) {
    return { frontmatter, prefix: body, guide: "", codeTabs: [], raw: content };
  }

  const tabsEndIndex = tabsInnerAndAfter.indexOf(tabsEndMatch[0]);
  const tabsContent = tabsInnerAndAfter.substring(0, tabsEndIndex);
  const trailing = tabsInnerAndAfter.substring(tabsEndIndex);

  // 3. Extract Guide tab
  let guideContent = "";
  let guideRaw = "";
  const guideMatch = tabsContent.match(/<TabItem\s+value=["']guide["'][^>]*>([\s\S]*?)<\/TabItem>/i);
  if (guideMatch) {
    guideRaw = guideMatch[0];
    guideContent = guideMatch[1].trim();
  }

  // 4. Extract Code tabs
  const codeTabs = [];
  const tabItemRegex = /<TabItem\s+value=["']([^"']+)["']\s+label=["']([^"']+)["'][^>]*>([\s\S]*?)<\/TabItem>/gi;
  let match;
  while ((match = tabItemRegex.exec(tabsContent)) !== null) {
    const value = match[1];
    const label = match[2];
    const rawTab = match[0];
    const inner = match[3];

    if (value === "guide") continue;

    // Extract code block
    const codeBlockMatch = inner.match(/```(\w*)\r?\n([\s\S]*?)\r?\n```/);
    const lang = codeBlockMatch ? codeBlockMatch[1] : "";
    const code = codeBlockMatch ? codeBlockMatch[2] : inner.trim();

    codeTabs.push({
      value,
      label,
      lang,
      code,
      rawTab,
    });
  }

  return {
    frontmatter,
    prefix,
    guideContent,
    codeTabs,
    trailing,
    rawTabsContent: tabsContent,
  };
}

/**
 * Compare two source files and return summary of additions, modifications, removals
 */
function compareSources(oldSource, newSource) {
  const oldLines = oldSource.split(/\r?\n/);
  const newLines = newSource.split(/\r?\n/);

  let added = 0;
  let removed = 0;
  const changes = [];

  // Simple diff computation
  const oldSet = new Set(oldLines.map((l) => l.trim()));
  const newSet = new Set(newLines.map((l) => l.trim()));

  for (const line of newLines) {
    if (line.trim() && !oldSet.has(line.trim())) {
      added++;
    }
  }

  for (const line of oldLines) {
    if (line.trim() && !newSet.has(line.trim())) {
      removed++;
    }
  }

  const modified = Math.min(added, removed);
  const netAdded = Math.max(0, added - modified);
  const netRemoved = Math.max(0, removed - modified);

  // Generate a concise diff snippet (first 10 differences)
  const diffSnippets = [];
  const maxDiffs = 10;
  let diffCount = 0;

  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (diffCount >= maxDiffs) {
      diffSnippets.push("... (more changes)");
      break;
    }
    const o = oldLines[i];
    const n = newLines[j];
    if (o === n) {
      i++;
      j++;
    } else {
      if (o !== undefined && !newLines.includes(o)) {
        diffSnippets.push(`- ${o}`);
        i++;
        diffCount++;
      } else if (n !== undefined && !oldLines.includes(n)) {
        diffSnippets.push(`+ ${n}`);
        j++;
        diffCount++;
      } else {
        if (o !== undefined) diffSnippets.push(`- ${o}`);
        if (n !== undefined) diffSnippets.push(`+ ${n}`);
        i++;
        j++;
        diffCount += 2;
      }
    }
  }

  return {
    identical: oldSource.trim() === newSource.trim(),
    oldLineCount: oldLines.length,
    newLineCount: newLines.length,
    addedLines: netAdded,
    removedLines: netRemoved,
    modifiedLines: modified,
    diffPreview: diffSnippets.join("\n"),
  };
}

/**
 * Extract C# Razor parameter names and default values from cshtml source
 */
function extractParametersFromCshtml(cshtml) {
  const props = new Map();

  // Pattern 1: Variable declarations with default values e.g. int Radius = 4; bool Dot = true;
  const varDeclRegex = /(?:int|string|bool|double|float|decimal)\??\s+([A-Za-z0-9_]+)\s*=\s*([^;]+);/g;
  let vm;
  while ((vm = varDeclRegex.exec(cshtml)) !== null) {
    const name = vm[1];
    const defaultVal = vm[2].trim().replace(/^"|"$/g, "");
    props.set(name.toLowerCase(), {
      name,
      defaultVal,
      type: vm[0].split(/\s+/)[0].replace("?", ""),
    });
  }

  // Pattern 2: props.TryGetValue("propertyName", ...) or || props.TryGetValue("alias", ...)
  const tryGetRegex = /props\.TryGetValue\(["']([^"']+)["'],\s*out\s+(?:var\s+)?([A-Za-z0-9_]+)\)/g;
  let tm;
  while ((tm = tryGetRegex.exec(cshtml)) !== null) {
    const propKey = tm[1];
    const varName = tm[2];
    const lowerKey = propKey.toLowerCase();
    if (!props.has(lowerKey)) {
      props.set(lowerKey, {
        name: propKey,
        defaultVal: "—",
        type: "string",
      });
    }
  }

  // Pattern 3: Tuple signatures in switch (Model)
  const tupleRegex = /case\s*\(([^)]+)\):/g;
  const tupleSignatures = [];
  let tsm;
  while ((tsm = tupleRegex.exec(cshtml)) !== null) {
    tupleSignatures.push(tsm[1].trim());
  }

  return {
    props,
    tupleSignatures,
  };
}

/**
 * Check if parameter changes warrant Guide documentation updates
 */
function detectBehaviorChanges(oldSource, newSource, sourceFileName) {
  if (path.extname(sourceFileName).toLowerCase() !== ".cshtml") {
    return { hasChanges: false, notes: [] };
  }

  const oldParsed = extractParametersFromCshtml(oldSource);
  const newParsed = extractParametersFromCshtml(newSource);

  const notes = [];
  const addedProps = [];
  const removedProps = [];
  const changedDefaults = [];

  for (const [key, newVal] of newParsed.props) {
    if (!oldParsed.props.has(key)) {
      addedProps.push(newVal);
      notes.push(`Added property '${newVal.name}' (default: ${newVal.defaultVal})`);
    } else {
      const oldVal = oldParsed.props.get(key);
      if (oldVal.defaultVal !== newVal.defaultVal && newVal.defaultVal !== "—") {
        changedDefaults.push({ name: newVal.name, oldDefault: oldVal.defaultVal, newDefault: newVal.defaultVal });
        notes.push(`Changed default for '${newVal.name}' from ${oldVal.defaultVal} to ${newVal.defaultVal}`);
      }
    }
  }

  for (const [key, oldVal] of oldParsed.props) {
    if (!newParsed.props.has(key)) {
      removedProps.push(oldVal);
      notes.push(`Removed property '${oldVal.name}'`);
    }
  }

  // Tuple signature changes
  if (newParsed.tupleSignatures.length !== oldParsed.tupleSignatures.length) {
    notes.push(`Tuple signature count changed: ${oldParsed.tupleSignatures.length} -> ${newParsed.tupleSignatures.length}`);
  }

  return {
    hasChanges: notes.length > 0,
    notes,
    addedProps,
    removedProps,
    changedDefaults,
  };
}

/**
 * Update the Guide content when parameter changes occur
 */
function updateGuideContent(guideContent, behaviorChanges, manualReviewList) {
  let updated = guideContent;

  for (const change of behaviorChanges.changedDefaults) {
    // Look for parameter table row in Guide containing | `name` | ... | defaultVal |
    const rowRegex = new RegExp(`(\\|\\s*\`?${escapeRegex(change.name)}\`?\\s*\\|[^\\n]*?\\|\\s*)\`?${escapeRegex(change.oldDefault)}\`?(\\s*\\|)`, "i");
    if (rowRegex.test(updated)) {
      updated = updated.replace(rowRegex, `$1\`${change.newDefault}\`$2`);
    } else {
      manualReviewList.push(`Could not automatically update default for '${change.name}' in Guide table. Old default '${change.oldDefault}', new default '${change.newDefault}'.`);
    }
  }

  for (const removed of behaviorChanges.removedProps) {
    // Check if row exists in table
    const rowRegex = new RegExp(`^\\|\\s*\`?${escapeRegex(removed.name)}\`?\\s*\\|[^\r\n]*\r?\n`, "im");
    if (rowRegex.test(updated)) {
      updated = updated.replace(rowRegex, "");
    } else {
      manualReviewList.push(`Removed property '${removed.name}' was not found in Guide table.`);
    }
  }

  for (const added of behaviorChanges.addedProps) {
    // Check if a properties table exists to append to
    const tableHeaderMatch = updated.match(/(\|(?:\s*Property[^\n]*|\s*Tuple[^\n]*)\|\r?\n\|(?:\s*[:-]+[^\n]*)\|\r?\n)/i);
    if (tableHeaderMatch) {
      const insertionPoint = updated.indexOf(tableHeaderMatch[0]) + tableHeaderMatch[0].length;
      const newRow = `| \`${added.name}\` | — | \`${added.type || "string"}\` | No | \`${added.defaultVal}\` | ${added.name} parameter. |\n`;
      updated = updated.substring(0, insertionPoint) + newRow + updated.substring(insertionPoint);
    } else {
      manualReviewList.push(`New property '${added.name}' could not be added automatically because no Properties table was found.`);
    }
  }

  return updated;
}

/**
 * Update or add image reference in Guide content
 */
function updateImageInGuide(guideContent, imageFileName, componentTitle) {
  const imgRelPath = `./${imageFileName}`;

  // If already referenced, preserve as is
  if (guideContent.includes(imgRelPath)) {
    return { updatedGuide: guideContent, wasAdded: false };
  }

  let updated = guideContent;
  const label = componentTitle || path.basename(imageFileName, path.extname(imageFileName));

  // 1. If a UI Preview markdown table exists
  const previewTableRegex = /(##\s*UI Preview[^\n]*\r?\n+)(\|(?:\s*State[^\n]*)\|\r?\n\|(?:\s*[:-]+[^\n]*)\|\r?\n)((?:\|[^\n]*\r?\n)+)/i;
  const previewMatch = updated.match(previewTableRegex);

  if (previewMatch) {
    const tableHeader = previewMatch[1] + previewMatch[2];
    const existingRows = previewMatch[3];
    const newRow = `| Updated Preview | ![${label}](${imgRelPath}) |\n`;
    updated = updated.replace(previewMatch[0], tableHeader + existingRows + newRow);
    return { updatedGuide: updated, wasAdded: true };
  }

  // 2. If ## UI Preview exists without a table
  const uiPreviewHeaderRegex = /(##\s*UI Preview[^\n]*\r?\n)/i;
  if (uiPreviewHeaderRegex.test(updated)) {
    updated = updated.replace(uiPreviewHeaderRegex, `$1\n![${label}](${imgRelPath})\n\n`);
    return { updatedGuide: updated, wasAdded: true };
  }

  // 3. Insert after first paragraph / description
  const firstParagraphMatch = updated.match(/^([^\r\n]+(?:\r?\n[^\r\n]+)*\r?\n\r?\n)/);
  if (firstParagraphMatch) {
    const insertIdx = firstParagraphMatch[0].length;
    const previewSection = `## UI Preview\n\n![${label}](${imgRelPath})\n\n---\n\n`;
    updated = updated.substring(0, insertIdx) + previewSection + updated.substring(insertIdx);
    return { updatedGuide: updated, wasAdded: true };
  }

  // 4. Fallback prepend
  updated = `## UI Preview\n\n![${label}](${imgRelPath})\n\n---\n\n` + updated;
  return { updatedGuide: updated, wasAdded: true };
}

/**
 * Reassemble an index.mdx with updated guide content and new source code
 */
function reassembleMdx(parsed, sourceFileName, newSource, updatedGuide) {
  const lang = getLanguageForFile(sourceFileName);
  let result = parsed.frontmatter;

  // Prefix contains imports up to <Tabs lazy>
  result += parsed.prefix + "\n";

  // Guide Tab
  result += `<TabItem value="guide" label="Guide" default>\n`;
  result += (updatedGuide !== undefined ? updatedGuide : parsed.guideContent) + "\n";
  result += `</TabItem>\n\n\n`;

  // Code Tabs
  let updatedExistingTab = false;
  for (const tab of parsed.codeTabs) {
    if (tab.value === sourceFileName || tab.label === sourceFileName) {
      result += `<TabItem value="${tab.value}" label="${tab.label}">\n\n`;
      result += `\`\`\`${tab.lang || lang}\n`;
      result += newSource.trim() + "\n";
      result += `\`\`\`\n\n`;
      result += `</TabItem>\n`;
      updatedExistingTab = true;
    } else {
      result += tab.rawTab + "\n";
    }
  }

  // If sourceFileName tab was not among existing tabs, add it
  if (!updatedExistingTab) {
    result += `<TabItem value="${sourceFileName}" label="${sourceFileName}">\n\n`;
    result += `\`\`\`${lang}\n`;
    result += newSource.trim() + "\n";
    result += `\`\`\`\n\n`;
    result += `</TabItem>\n`;
  }

  result += parsed.trailing;
  return result;
}

/**
 * Generate a new complete index.mdx for an added component
 */
function generateNewComponentMdx({ componentName, sourceFileName, sourceContent, imageFileName }) {
  const lang = getLanguageForFile(sourceFileName);
  const parsedParams = path.extname(sourceFileName).toLowerCase() === ".cshtml"
    ? extractParametersFromCshtml(sourceContent)
    : { props: new Map(), tupleSignatures: [] };

  let guide = `The \`${sourceFileName}\` component is a reusable UI component.\n\n`;

  if (imageFileName) {
    guide += `## UI Preview\n\n`;
    guide += `| State | Preview |\n`;
    guide += `| :--- | :--- |\n`;
    guide += `| Default | ![${componentName}](./${imageFileName}) |\n\n`;
    guide += `---\n\n`;
  }

  guide += `## Location\n\`Views/Shared/UI/${sourceFileName}\`\n\n---\n\n`;

  guide += `## Usage Examples\n\n`;
  guide += `### Basic Usage\n\n`;
  guide += `\`\`\`cshtml\n@await Html.PartialAsync("UI/${path.basename(sourceFileName, path.extname(sourceFileName))}")\n\`\`\`\n\n`;

  if (parsedParams.props.size > 0) {
    guide += `## Properties\n\n`;
    guide += `| Property | Type | Default Value | Description |\n`;
    guide += `| :--- | :--- | :--- | :--- |\n`;
    for (const [key, p] of parsedParams.props) {
      guide += `| \`${p.name}\` | \`${p.type || "string"}\` | \`${p.defaultVal}\` | ${p.name} option. |\n`;
    }
    guide += `\n`;
  }

  const escapedGuide = escapeMdxText(guide);

  let mdx = `---
sidebar_label: "${componentName}"
title: "${componentName}"
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

<Tabs lazy>
<TabItem value="guide" label="Guide" default>
${escapedGuide}
</TabItem>


<TabItem value="${sourceFileName}" label="${sourceFileName}">

\`\`\`${lang}
${sourceContent.trim()}
\`\`\`

</TabItem>
</Tabs>
`;

  return mdx;
}

/**
 * Atomic write (temp file + rename). Skips the write when content is identical.
 * Unlike the previous `.bak` approach it never creates or deletes any file
 * other than the target and its own uniquely named temp file.
 */
function safeWriteFile(filePath, content, dryRun = false) {
  if (dryRun) {
    return { success: true, dryRun: true };
  }
  const written = writeTextIfChanged(filePath, content);
  return { success: true, written };
}

/**
 * Atomic copy. Skips the copy when the bytes are identical.
 */
function safeCopyFile(src, dest, dryRun = false) {
  if (dryRun) {
    return { success: true, dryRun: true };
  }
  const written = copyFileIfChanged(src, dest);
  return { success: true, written };
}

module.exports = {
  SOURCE_EXTENSIONS,
  IMAGE_EXTENSIONS,
  escapeMdxText,
  validateComponentName,
  normalizeBaseName,
  locateFiles,
  identifyComponentDoc,
  parseMdx,
  compareSources,
  detectBehaviorChanges,
  updateGuideContent,
  updateImageInGuide,
  reassembleMdx,
  generateNewComponentMdx,
  safeWriteFile,
  safeCopyFile,
};
