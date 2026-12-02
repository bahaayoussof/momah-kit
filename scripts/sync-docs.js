const fs = require("fs");
const path = require("path");
const {
  OWNERS,
  getDocsRoot,
  getComponentDocsDir,
  sameText,
  sameBytes,
  hashText,
  writeTextIfChanged,
  copyFileIfChanged,
  loadOwnership,
  saveOwnership,
  getOwner,
  recordWrite,
  getImageHash,
  getPending,
  hashFile,
} = require("./docs-ownership");
const { exit, acquireDocsLock, runCli } = require("./docs-lock");

// Flags:
//   --force=<Name>[,<Name>]  regenerate only the named pages (and their images) from the
//                            component library, overwriting conflicts and reclaiming
//                            pages owned by the add/update workflow.
//   --force-all              the same for every component.
//   --force                  (bare) rejected: name the components or use --force-all.
//   --dry-run                print the plan; write nothing.
//   --strict                 exit 1 when anything was not synchronized (page or image
//                            conflict, or a page owned by the add/update workflow).
// Forced overwrites and reclaims are printed before anything is written.
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const STRICT = args.includes("--strict");
const FORCE_ALL = args.includes("--force-all");
const forceArgs = args.filter((a) => a.startsWith("--force="));
const FORCE_NAMES = new Set(
  forceArgs
    .flatMap((a) => a.slice("--force=".length).split(","))
    .map((n) => n.trim().replace(/^_/, ""))
    .filter(Boolean),
);

function failUsage(message) {
  console.error(`❌ ${message}`);
  console.error("   Use --force=<Name>[,<Name>] for specific components, or --force-all for every component.");
  console.error("   Nothing was written.");
  exit(1);
}
const isForced = (docName) => FORCE_ALL || FORCE_NAMES.has(docName);

const docSiteDir = getDocsRoot();
const targetDocsDir = getComponentDocsDir(docSiteDir);
const playgroundFile = path.join(docSiteDir, "src/components/Playground/generated.js");
const PLAYGROUND_STUB = `export const generatedComponents = {};`;

function resolveComponentsDir() {
  if (process.env.MOMAH_COMPONENTS_DIR) {
    const dir = path.resolve(process.env.MOMAH_COMPONENTS_DIR);
    if (!fs.existsSync(dir)) {
      console.error(`❌ MOMAH_COMPONENTS_DIR does not exist: ${dir}`);
      exit(1);
    }
    return dir;
  }
  // A redirected docs root (tests) must never fall back to the real sibling folders.
  if (process.env.MOMAH_DOCS_ROOT) return undefined;
  const candidateDirs = [
    path.join(__dirname, "../../components"),
    path.join(__dirname, "../../designes/component/components"),
    path.join(__dirname, "../designes/component/components"),
    path.join(docSiteDir, "../designes/component/components"),
  ];
  return candidateDirs.find((d) => fs.existsSync(d));
}

// Helper to escape characters that crash the MDX parser outside of code blocks
function escapeMdxText(text) {
  const parts = text.split("```");
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      // Outside code blocks:
      // 1. GitHub alerts (> [!NOTE]) are not rendered by Docusaurus -> bold prefix
      parts[i] = parts[i].replace(/^> \[!(\w+)\]\s*\r?\n> /gm, "> **$1:** ");
      // 2. Escape { } and any < not followed by a valid HTML tag name.
      //    Inline `code` spans are matched first and left as-is (MDX renders them literally).
      parts[i] = parts[i].replace(
        /`[^`\n]*`|[{}]|<(?!\/?(?:a|b|i|p|br|span|div|strong|em|img|code|pre|details|summary|h[1-6]|ul|ol|li|table|thead|tbody|tr|th|td)(?=\s|>|\/|\b))/gi,
        (m) => (m.length > 1 ? m : { "<": "&lt;", "{": "&#123;", "}": "&#125;" }[m]),
      );
    }
  }
  return parts.join("```");
}

// DEFERRED (Playground): its output is currently discarded (see the end of this
// file). Kept on purpose so the Playground can be reactivated later.
// Convert Cshtml/Razor markup to JS Template literal
function convertCshtmlToJsTemplate(content, componentName) {
  // Remove top blocks and ViewData style/asset registers
  let text = content.replace(/@\*[\s\S]*?\*@/g, "");

  function removeViewDataBlocks(str) {
    let s = str;
    while (true) {
      const match = s.match(
        /@if\s*\(!?Html\.(ViewData|ViewContext)[\s\S]*?\{/gi,
      );
      if (!match) break;

      const startIdx = s.indexOf(match[0]);
      let braceCount = 1;
      let j = startIdx + match[0].length;
      while (j < s.length && braceCount > 0) {
        if (s[j] === "{") braceCount++;
        else if (s[j] === "}") braceCount--;
        j++;
      }

      if (braceCount === 0) {
        const inner = s.substring(startIdx + match[0].length, j - 1);
        const cleanInner = inner
          .replace(/Html\.(ViewData|ViewContext)[\s\S]*?;/gi, "")
          .trim();
        s = s.substring(0, startIdx) + cleanInner + s.substring(j);
      } else {
        break;
      }
    }
    return s;
  }

  text = removeViewDataBlocks(text);

  text = text.replace(/@using\s+[\w\.]+;?/g, "");
  text = text.replace(/@model\s+[^\r\n]+/gi, "");

  // Replace ASP.NET Core path shortcuts (tilde prefix) in src/href attributes
  text = text.replace(/src=["']~\/([^"']+)["']/gi, 'src="/$1"');
  text = text.replace(/href=["']~\/([^"']+)["']/gi, 'href="/$1"');

  // Remove C# @await Html.PartialAsync lines
  text = text.replace(/@await\s+Html\.PartialAsync\s*\([^)]*\);?/gi, "");

  // Remove C# blocks like @{ ... }
  // We match matching braces to support blocks with braces inside
  let braceCount = 0;
  let inBlock = false;
  let blockStart = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "@" && text[i + 1] === "{") {
      if (!inBlock) {
        inBlock = true;
        blockStart = i;
        braceCount = 0;
      }
    }
    if (inBlock) {
      if (text[i] === "{") braceCount++;
      if (text[i] === "}") {
        braceCount--;
        if (braceCount === 0) {
          text =
            text.substring(0, blockStart) +
            " ".repeat(i - blockStart + 1) +
            text.substring(i + 1);
          inBlock = false;
        }
      }
    }
  }

  // Extract styles & scripts
  let css = "";
  text = text.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (match, p1) => {
    css += p1.trim() + "\n";
    return "";
  });

  let js = "";
  text = text.replace(/<script[^>]*>([\s\S]*?)<\/script>/gi, (match, p1) => {
    js += p1.trim() + "\n";
    return "";
  });

  let markup = text.trim();

  // Perform replacements on markup and js
  function replaceRazor(str) {
    let s = str;

    // Clean up Html.Raw (keeping @ prefix)
    s = s.replace(/@Html\.Raw\(([^)]+)\)/g, "@$1");

    // Replace C# conditionals with balanced brace parser
    let index = 0;
    while (true) {
      const match = s.match(/@if\s*\(([^)]+(?:\([^)]*\)[^)]*)*)\)\s*\{/);
      if (!match) break;

      const startIdx = s.indexOf(match[0]);
      const cond = match[1].trim();

      let braceCount = 1;
      let j = startIdx + match[0].length;
      while (j < s.length && braceCount > 0) {
        if (s[j] === "{") braceCount++;
        else if (s[j] === "}") braceCount--;
        j++;
      }

      if (braceCount === 0) {
        const inner = s.substring(startIdx + match[0].length, j - 1);

        let jsCond = "";
        if (
          cond.includes("IsNullOrWhiteSpace") ||
          cond.includes("IsNullOrEmpty")
        ) {
          const varName = cond
            .split("(")
            .pop()
            .replace(/[)]/g, "")
            .replace("Model.", "")
            .trim();
          const cleanVar = varName.charAt(0).toLowerCase() + varName.slice(1);
          const hasNegation = cond.startsWith("!");
          jsCond = hasNegation ? `props.${cleanVar}` : `!props.${cleanVar}`;
        } else {
          const cleanCond = cond.replace(/^!/, "").trim();
          const varName = cleanCond.replace("Model.", "").trim();
          const cleanVar =
            varName === "Dot"
              ? "dot"
              : varName.charAt(0).toLowerCase() + varName.slice(1);
          jsCond = `props.${cleanVar}`;
          if (cond.startsWith("!")) {
            jsCond = "!" + jsCond;
          }
        }

        // Clean up common C# string helper methods inside jsCond
        jsCond = jsCond.replace(/\.Trim\(\)/gi, ".trim()");
        jsCond = jsCond.replace(/\.StartsWith\(([^)]+)\)/gi, ".startsWith($1)");
        jsCond = jsCond.replace(/\.EndsWith\(([^)]+)\)/gi, ".endsWith($1)");
        jsCond = jsCond.replace(/\.Length/g, ".length");

        // Check if there is a trailing else block
        let elseInner = "";
        let endJ = j;
        const nextSearch = s.substring(j);
        const elseMatch = nextSearch.match(/^\s*else\s*\{/);
        if (elseMatch) {
          const elseStart = j + elseMatch[0].length;
          let elseBraceCount = 1;
          let k = elseStart;
          while (k < s.length && elseBraceCount > 0) {
            if (s[k] === "{") elseBraceCount++;
            else if (s[k] === "}") elseBraceCount--;
            k++;
          }
          if (elseBraceCount === 0) {
            elseInner = s.substring(elseStart, k - 1);
            endJ = k;
          }
        }

        const cleanInner = inner.replace(/`/g, "\\`").trim();
        let replacement = "";
        if (elseInner) {
          const cleanElse = elseInner.replace(/`/g, "\\`").trim();
          replacement = `\${${jsCond} ? \`${cleanInner}\` : \`${cleanElse}\`}`;
        } else {
          replacement = `\${${jsCond} ? \`${cleanInner}\` : ''}`;
        }

        s = s.substring(0, startIdx) + replacement + s.substring(endJ);
      } else {
        break;
      }
    }

    // Replace other attribute ternaries robustly (ignoring whitespaces)
    s = s.replace(
      /@\(Required\s*\?\s*["']\s*required-field\s*["']\s*:\s*["']\s*["']\s*\)/gi,
      "${props.required ? ' required-field' : ''}",
    );
    s = s.replace(
      /@\(Required\s*\?\s*["']\s*required-field\s*["']\s*:\s*["']\s*["']\s*\)/gi,
      "${props.required ? 'required-field' : ''}",
    );
    s = s.replace(
      /@\(Required\s*\?\s*["']\s*required\s+data-required=['"]true['"]\s*["']\s*:\s*["']\s*["']\s*\)/gi,
      "${props.required ? 'required data-required=\"true\"' : ''}",
    );
    s = s.replace(
      /@\(Required\s*\?\s*["']\s*required\s*["']\s*:\s*["']\s*["']\s*\)/gi,
      "${props.required ? 'required' : ''}",
    );
    s = s.replace(
      /@\(readOnly\s*\?\s*["']\s*true\s*["']\s*:\s*["']\s*false\s*["']\s*\)/gi,
      "${props.readonly ? 'true' : 'false'}",
    );

    // Replace dateType script ternaries
    s = s.replace(
      /@\(DateType\s*==\s*["']gregorian["']\s*\?\s*["']gregorian["']\s*:\s*["']ummalqura["']\)/gi,
      "${props.dateType === 'gregorian' ? 'gregorian' : 'ummalqura'}",
    );
    s = s.replace(
      /@\(DateType\s*==\s*["']gregorian["']\s*\?\s*["']["']\s*:\s*DateType\)/gi,
      "${props.dateType === 'gregorian' ? '' : props.dateType}",
    );

    // Replace C# local variables
    s = s.replace(
      /@fontSize/g,
      "${props.fs ? 'font-size: ' + props.fs + ';' : 'font-size: 12px;'}",
    );
    s = s.replace(
      /@fontWeight/g,
      "${props.fw ? 'font-weight: ' + props.fw + ';' : ''}",
    );
    s = s.replace(/@DisplayName/g, "${props.fileName || ''}");
    s = s.replace(
      /@FileType/g,
      "${props.fileId ? props.fileId.split('.').pop().toLowerCase() : 'other'}",
    );
    s = s.replace(/@titleColor/g, "${props.titleColor || ''}");
    s = s.replace(/@borderColor/g, "${props.borderColor || ''}");
    s = s.replace(/@contentClass/g, "${props.isSmall ? 'small' : ''}");
    s = s.replace(/@alreadyWritten/g, "true");
    s = s.replace(/@cssAlreadyWritten/g, "true");

    // Replace standard Razor props
    if (componentName === "Badge") {
      s = s.replace(/@Content/g, "${props.label}");
    }
    if (componentName === "LabelTip") {
      s = s.replace(/props\.hasTooltip/g, "!!props.tooltip");
      s = s.replace(/@wrapperClass/g, "${props.cssClass}");
    }
    if (componentName === "Tooltip") {
      s = s.replace(
        /props\.canRender/g,
        "((!!props.label || !!props.icon) && !!props.content)",
      );
      s = s.replace(/props\.hasLabel/g, "!!props.label");
      s = s.replace(/props\.hasIcon/g, "!!props.icon");
      s = s.replace(/@tooltipId\b/g, "tip-demo");
      s = s.replace(
        /@\(!hasLabel\s*\?\s*["']\s*tt-icon-only\s*["']\s*:\s*["']\s*["']\s*\)/gi,
        "${!props.label ? ' tt-icon-only' : ''}",
      );
      s = s.replace(/@icon\b/g, "${props.icon}");
      s = s.replace(/@content\b/g, "${props.content}");
    }
    if (componentName === "FileUpload") {
      s = s.replace(
        /@\(maxFiles\.HasValue\s*\?\s*maxFiles\.Value\s*:\s*["']null["']\)/gi,
        "${props.multiple ? props.maxFiles : 'null'}",
      );
      s = s.replace(
        /@\(allowedFileTypes\s*!=\s*null\s*\?\s*Html\.Raw\(Json\.Serialize\(allowedFileTypes\)\)\s*:\s*["']null["']\)/gi,
        "${props.allowedExtensions ? JSON.stringify(props.allowedExtensions.split(',').map(e => e.trim())) : 'null'}",
      );
      s = s.replace(
        /@maxFileSizeDouble\.ToString\([^)]+\)/gi,
        "${props.maxSizeMb}",
      );
      s = s.replace(
        /@\(friendlyTypes\)/gi,
        "${props.allowedExtensions ? '، وصيغ الملفات المدعومة تشمل ' + props.allowedExtensions : ''}",
      );
      s = s.replace(/@maxFileSize\b/gi, "${props.maxSizeMb}");
      s = s.replace(/@maxFiles\b/gi, "${props.multiple ? props.maxFiles : ''}");
    }
    s = s.replace(/@(Model\.)?TitleColor/g, "${props.titleColor}");
    s = s.replace(/@(Model\.)?BorderColor/g, "${props.borderColor}");
    s = s.replace(/@(Model\.)?Title/g, "${props.title}");
    s = s.replace(/@(Model\.)?Content/g, "${props.content}");
    s = s.replace(/@(Model\.)?Icon/g, "${props.icon}");
    s = s.replace(/@(Model\.)?IsSmall/g, "${props.isSmall}");
    s = s.replace(/@(Model\.)?Label/g, "${props.label}");
    s = s.replace(/@(Model\.)?Required/g, "${props.required}");
    s = s.replace(/@(Model\.)?Id/g, "${props.id}");
    s = s.replace(/@(Model\.)?Placeholder/g, "${props.placeholder}");
    s = s.replace(/@(Model\.)?DateType/g, "${props.dateType}");
    s = s.replace(/@(Model\.)?OnSelect/g, "${props.onSelect}");
    s = s.replace(/@(Model\.)?FileId/g, "${props.fileId}");
    s = s.replace(/@(Model\.)?FileName/g, "${props.fileName}");
    s = s.replace(/@(Model\.)?Details/g, "${props.details}");
    s = s.replace(/@(Model\.)?actionUrl/g, "${props.actionUrl}");
    s = s.replace(/@placement/g, "${props.placement}");
    s = s.replace(/@maxHeight/g, "${props.maxHeight}");
    s = s.replace(/@cssClass/g, "${props.cssClass}");
    s = s.replace(/@BgColor/g, "${props.bgColor}");
    s = s.replace(/@Color/g, "${props.labelColor}");
    s = s.replace(/@Radius/g, "${props.radius}");
    s = s.replace(/@fs/g, "${props.fs}");
    s = s.replace(/@fw/g, "${props.fw}");
    s = s.replace(/@tooltip\b/g, "${props.tooltip}");

    // Lowercase local variables
    s = s.replace(/@label\b/g, "${props.label}");
    s = s.replace(/@id\b/g, "${props.id}");
    s = s.replace(/@placeholder\b/g, "${props.placeholder}");
    s = s.replace(/@type\b/g, '${props.type || "text"}');
    s = s.replace(/@value\b/g, '${props.value || ""}');

    return s;
  }

  markup = replaceRazor(markup);
  js = replaceRazor(js);

  return {
    markup,
    css,
    js,
  };
}

/** Build a component page (Guide tab from the .md, one tab per source file). */
function buildComponentMdx(targetComponentName, componentSrcDir, mdFile, codeFiles) {
    let mdContent = fs.readFileSync(path.join(componentSrcDir, mdFile), "utf8");

    // Run escaping on markdown content to prevent MDX compilation errors
    mdContent = escapeMdxText(mdContent);

    // Replace relative image references e.g. ![Alt](image.png) -> ![Alt](./image.png)
    // Make sure we only prepend ./ if it doesn't already start with ./, ../, /, or http
    mdContent = mdContent.replace(
      /!\[([^\]]*)\]\((?!https?:\/\/|\/|\.\/|\.\.\/)([^)]+)\)/g,
      "![$1](./$2)",
    );

    // Generate MDX content with Tabs
    let mdxContent = `---
sidebar_label: "${targetComponentName}"
title: "${targetComponentName}"
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

<Tabs lazy>
<TabItem value="guide" label="Guide" default>
${mdContent}
</TabItem>


`;

    // Add Code Tabs
    codeFiles.forEach((codeFile) => {
      const codeContent = fs.readFileSync(
        path.join(componentSrcDir, codeFile),
        "utf8",
      );
      const ext = path.extname(codeFile).toLowerCase();
      let lang = "cshtml";
      if (ext === ".js") lang = "javascript";
      if (ext === ".css") lang = "css";

      mdxContent += `<TabItem value="${codeFile}" label="${codeFile}">

\`\`\`${lang}
${codeContent}
\`\`\`

</TabItem>
`;
    });

    mdxContent += `</Tabs>\n`;
    return mdxContent;
}

/* ============================== main ============================== */
// Everything that reads or writes documentation state runs inside main(), under
// runCli(), so the tooling lock is released in a `finally` on every exit path.
function main() {
  if (args.includes("--force")) {
    failUsage("Bare --force is no longer supported because it overwrote every page.");
  }
  if (forceArgs.length && FORCE_NAMES.size === 0) {
    failUsage("--force= needs at least one component name.");
  }
  if (FORCE_ALL && FORCE_NAMES.size) {
    failUsage("Use either --force=<Name> or --force-all, not both.");
  }

  const componentsDir = resolveComponentsDir();

  // Lock before reading any state this run may modify. Dry runs write nothing
  // and do not lock (so `npm run docs:check` works while a writer is running).
  if (!DRY_RUN) acquireDocsLock(docSiteDir, "sync-docs");

  if (!componentsDir) {
    if (FORCE_ALL || FORCE_NAMES.size) {
      failUsage("Cannot force: the component library was not found.");
    }
    console.log(
      "⚠️ Source components folder not found (running in CI/Vercel or standalone repo).",
    );
    console.log(
      "Skipping docs sync and using committed docs in docs/components/.",
    );

    if (!DRY_RUN && !fs.existsSync(playgroundFile)) {
      writeTextIfChanged(playgroundFile, PLAYGROUND_STUB);
    }
    return;
  }

  let ownership;
  try {
    ownership = loadOwnership(targetDocsDir);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    exit(1);
  }

  /**
   * Phase 1 builds a plan without writing anything. Each entry:
   *   { docName, srcName, destMdx, mdx (null when the component has no .md guide),
   *     action, images: [{ img, src, dest, action }] }
   * Phase 2 prints forced overwrites/reclaims; phase 3 applies the plan.
   */
  const plan = [];
  const PAGE_WRITES = new Set(["create", "regenerate", "forced", "reclaim"]);

  /**
   * Page decision. Content-based only:
   *  forced component (--force=Name / --force-all):
   *    missing -> create; differs -> forced; identical but not sync-owned -> reclaim;
   *    identical and sync-owned -> unchanged
   *  otherwise:
   *    owned by the add/update workflow -> owned-by-workflow (never written)
   *    missing                          -> create
   *    identical to generated output    -> unchanged (no write)
   *    differs, sync wrote it last      -> regenerate
   *    differs, changed by anything else or never recorded -> conflict (untouched)
   */
  function decidePage(docName, currentContent, generated) {
    const owner = getOwner(ownership, docName);
    if (isForced(docName)) {
      if (currentContent === null) return "create";
      if (!sameText(currentContent, generated)) return "forced";
      return owner === OWNERS.WORKFLOW ? "reclaim" : "unchanged";
    }
    // An update was interrupted: only update-component may resolve it.
    if (getPending(ownership, docName)) return "pending";
    if (owner === OWNERS.WORKFLOW) return "owned-by-workflow";
    if (currentContent === null) return "create";
    if (sameText(currentContent, generated)) return "unchanged";
    const entry = ownership.components[docName];
    if (owner === OWNERS.SYNC && entry.hash === hashText(currentContent)) return "regenerate";
    return "conflict";
  }

  /**
   * Image decision for a page sync may write. An image in docs that differs from
   * the library is only replaced when sync wrote those exact bytes last (recorded
   * hash); otherwise it was changed independently and is kept as a conflict.
   */
  function decideImage(docName, src, dest) {
    if (!fs.existsSync(dest)) return "copy";
    if (!fs.statSync(dest).isFile()) return isForced(docName) ? "forced" : "conflict";
    if (sameBytes(src, dest)) return "same";
    if (isForced(docName)) return "forced";
    const recorded = getOwner(ownership, docName) === OWNERS.SYNC ? getImageHash(ownership, docName, path.basename(dest)) : null;
    return recorded && recorded === hashFile(dest) ? "copy" : "conflict";
  }

  // Read all directories in components folder
  const items = fs.readdirSync(componentsDir, { withFileTypes: true });
  const generatedComponents = {};

  items.forEach((item) => {
    if (!item.isDirectory()) return;
    const name = item.name;

    // Filter for component directories (start with _ or is momah-table)
    if (!name.startsWith("_") && name !== "momah-table") return;

    // Excluded components: SelectInput and StatusModal
    if (name === "_SelectInput" || name === "_StatusModal" || name === "SelectInput" || name === "StatusModal") return;

    const componentSrcDir = path.join(componentsDir, name);
    const targetComponentName = name.startsWith("_") ? name.substring(1) : name;
    const componentDestDir = path.join(targetDocsDir, targetComponentName);

    const destMdx = path.join(componentDestDir, "index.mdx");

    // Find all files in the component folder
    const files = fs.readdirSync(componentSrcDir);
    let mdFile = null;
    const codeFiles = [];
    const images = [];

    files.forEach((file) => {
      const ext = path.extname(file).toLowerCase();
      if (ext === ".md") {
        mdFile = file;
      } else if ([".cshtml", ".js", ".css"].includes(ext)) {
        codeFiles.push(file);
      } else if ([".png", ".jpg", ".jpeg", ".gif", ".svg"].includes(ext)) {
        images.push(file);
      }
    });

    // Image decisions, only for pages sync is allowed to write.
    const planImages = () =>
      images.map((img) => {
        const src = path.join(componentSrcDir, img);
        const dest = path.join(componentDestDir, img);
        return { img, src, dest, action: decideImage(targetComponentName, src, dest) };
      });

    // Extract real markup if .cshtml exists
    const cshtmlFile = files.find((f) => f.endsWith(".cshtml"));
    if (cshtmlFile) {
      const cshtmlContent = fs.readFileSync(
        path.join(componentSrcDir, cshtmlFile),
        "utf8",
      );
      try {
        generatedComponents[targetComponentName] = convertCshtmlToJsTemplate(
          cshtmlContent,
          targetComponentName,
        );
      } catch (e) {
        console.error(`Failed parsing cshtml for ${name}:`, e);
      }
    }

    if (mdFile) {
      const mdxContent = buildComponentMdx(targetComponentName, componentSrcDir, mdFile, codeFiles);

      const currentContent = fs.existsSync(destMdx) ? fs.readFileSync(destMdx, "utf8") : null;
      const action = decidePage(targetComponentName, currentContent, mdxContent);
      const writable = PAGE_WRITES.has(action) || action === "unchanged";
      plan.push({
        docName: targetComponentName,
        srcName: name,
        destMdx,
        mdx: mdxContent,
        action,
        ownedDiffers:
          action === "owned-by-workflow" && (currentContent === null || !sameText(currentContent, mdxContent)),
        images: writable ? planImages() : [],
      });
    } else {
      // No guide (.md): previous behaviour was to copy images only (never for workflow-owned pages).
      const owned = getOwner(ownership, targetComponentName) === OWNERS.WORKFLOW && !isForced(targetComponentName);
      plan.push({
        docName: targetComponentName,
        srcName: name,
        destMdx,
        mdx: null,
        action: owned ? "owned-by-workflow" : "images-only",
        ownedDiffers: false,
        images: owned ? [] : planImages(),
      });
    }
  });

  /* ---------------- Phase 2: validate and report before writing ---------------- */

  const knownNames = new Set(plan.map((p) => p.docName));
  const unknown = [...FORCE_NAMES].filter((n) => !knownNames.has(n));
  if (unknown.length) {
    failUsage(
      `Unknown component(s) for --force: ${unknown.join(", ")}. Known: ${[...knownNames].sort().join(", ")}.`,
    );
  }

  const forcedPages = plan.filter((p) => p.action === "forced").map((p) => p.docName);
  // Any forced write to a page the add/update workflow owns also takes ownership back.
  const reclaimedPages = plan
    .filter(
      (p) =>
        isForced(p.docName) &&
        getOwner(ownership, p.docName) === OWNERS.WORKFLOW &&
        (PAGE_WRITES.has(p.action) || p.action === "images-only"),
    )
    .map((p) => p.docName);
  const forcedImages = plan.flatMap((p) => p.images.filter((i) => i.action === "forced").map((i) => `${p.docName}/${i.img}`));
  const discardedPending = plan
    .filter((p) => isForced(p.docName) && getPending(ownership, p.docName) && p.action !== "images-only")
    .map((p) => p.docName);
  if (forcedPages.length || reclaimedPages.length || forcedImages.length || discardedPending.length) {
    console.log(`⚠️  Forced plan${DRY_RUN ? " (dry run, not applied)" : " (applying next)"}:`);
    if (forcedPages.length) console.log(`    pages overwritten: ${forcedPages.join(", ")}`);
    if (reclaimedPages.length) console.log(`    ownership reclaimed from add/update: ${reclaimedPages.join(", ")}`);
    if (forcedImages.length) console.log(`    images overwritten: ${forcedImages.join(", ")}`);
    if (discardedPending.length) console.log(`    interrupted updates discarded: ${discardedPending.join(", ")}`);
  } else if (FORCE_ALL || FORCE_NAMES.size) {
    console.log("ℹ Forced plan: nothing to overwrite or reclaim.");
  }

  /* ---------------- Phase 3: apply (images first, then the page) ---------------- */

  const report = {
    created: [],
    regenerated: [],
    forced: [],
    reclaimed: [],
    unchanged: [],
    ownedByWorkflow: [],
    conflicts: [],
    pending: [],
    imagesCopied: [],
    imageConflicts: [],
  };

  if (!DRY_RUN && !fs.existsSync(targetDocsDir)) {
    fs.mkdirSync(targetDocsDir, { recursive: true });
  }

  for (const entry of plan) {
    const { docName, srcName, action } = entry;

    if (action === "owned-by-workflow") {
      report.ownedByWorkflow.push({ name: docName, differs: entry.ownedDiffers });
      continue;
    }
    if (action === "conflict") {
      report.conflicts.push(docName);
      continue;
    }
    if (action === "pending") {
      report.pending.push(docName);
      continue;
    }

    // Images first, so a page is never written pointing at an image that failed to copy.
    const imageHashes = {};
    for (const image of entry.images) {
      const label = `${docName}/${image.img}`;
      if (image.action === "conflict") {
        report.imageConflicts.push(label);
        continue;
      }
      if (image.action === "copy" || image.action === "forced") {
        report.imagesCopied.push(label);
        if (DRY_RUN) continue;
        copyFileIfChanged(image.src, image.dest);
      }
      imageHashes[image.img] = hashFile(image.src);
    }

    if (action === "images-only") continue;

    if (PAGE_WRITES.has(action)) {
      if (!DRY_RUN) writeTextIfChanged(entry.destMdx, entry.mdx);
      const bucket = { create: report.created, regenerate: report.regenerated, forced: report.forced, reclaim: report.reclaimed };
      bucket[action].push(docName);
      console.log(`${DRY_RUN ? "[dry-run] would sync" : "Synced"} ${srcName} -> docs/components/${docName} (${action})`);
    } else {
      report.unchanged.push(docName);
    }
    // Confirms or transfers ownership to sync, with the image bytes it wrote/confirmed.
    recordWrite(ownership, docName, OWNERS.SYNC, entry.mdx, imageHashes);
  }

  if (!DRY_RUN) {
    try {
      saveOwnership(targetDocsDir, ownership);
    } catch (err) {
      console.error(`❌ Pages were written but the ownership record could not be saved: ${err.message}`);
      console.error("   Fix the problem and re-run: pages identical to the generated output are re-adopted,");
      console.error("   anything else is reported as a conflict and left untouched.");
      exit(1);
    }
  }

  // Output all parsed templates for playground use (disabled - output empty object)
  if (!DRY_RUN) writeTextIfChanged(playgroundFile, PLAYGROUND_STUB);
  console.log("Playground templates generation bypassed (disabled).");

  // ---- Summary: nothing is skipped silently ----
  console.log(
    `\nDocs sync${DRY_RUN ? " (dry run)" : ""}: ${report.created.length} created, ` +
      `${report.regenerated.length} regenerated, ${report.forced.length} forced, ` +
      `${report.reclaimed.length} reclaimed, ${report.unchanged.length} unchanged, ` +
      `${report.ownedByWorkflow.length} owned by add/update, ${report.conflicts.length} conflicts, ` +
      `${report.imagesCopied.length} images copied, ${report.imageConflicts.length} image conflicts.`,
  );
  const ownedDiffering = report.ownedByWorkflow.filter((o) => o.differs).map((o) => o.name);
  if (ownedDiffering.length) {
    console.log(
      `⚠️  Not synchronized (owned by add/update workflow, component library differs): ${ownedDiffering.join(", ")}` +
        `\n    Update them with 'npm run update', or hand one back with 'node scripts/sync-docs.js --force=<Name>'.`,
    );
  }
  if (report.conflicts.length) {
    console.log(
      `⚠️  CONFLICT, left untouched (page was edited outside sync-docs): ${report.conflicts.join(", ")}` +
        `\n    Review the edits, then either move them into the component library or run --force=<Name> to overwrite.`,
    );
  }
  if (report.imageConflicts.length) {
    console.log(
      `⚠️  IMAGE CONFLICT, kept as is (changed outside sync-docs): ${report.imageConflicts.join(", ")}` +
        `\n    Copy the image into the component library, or run --force=<Name> to replace it.`,
    );
  }
  if (report.pending.length) {
    console.log(
      `⚠️  INTERRUPTED UPDATE, left untouched: ${report.pending.join(", ")}` +
        `\n    Re-run the same 'npm run update -- <Name> ...' command to complete or resume it.`,
    );
  }
  if (
    STRICT &&
    (report.conflicts.length || ownedDiffering.length || report.imageConflicts.length || report.pending.length)
  ) {
    exit(1);
  }
}

runCli(main);
