import { isReadOnlyPath } from "./config.ts";
import { extractFileDescription } from "./frontmatter.ts";
import {
  baseName,
  cloneTree,
  isIgnoredMemoryPath,
  isMemoryFilePath,
  MEMORY_INDEX_FILENAME,
  parentDir,
  splitPath,
  stemName,
} from "./paths.ts";
import type { MemfsConfig, MemoryTree } from "./types.ts";

export const INDEX_START = "<!-- MEMFS_INDEX_START -->" as const;
export const INDEX_END = "<!-- MEMFS_INDEX_END -->" as const;

export interface MemoryFilePartition {
  readonly rootFiles: readonly string[];
  readonly deferredFiles: readonly string[];
}

function compareAscii(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Partition memory `.md` files into root core memory files (alphabetical, `MEMORY.md` last)
 * and deferred memory files (alphabetical). Excludes dotfiles, ignored dirs, and `skills/`.
 */
export function iterMemoryFiles(tree: MemoryTree): MemoryFilePartition {
  const rootBlocks: string[] = [];
  const rootIndex: string[] = [];
  const deferredFiles: string[] = [];

  for (const relPath of Object.keys(tree).sort(compareAscii)) {
    if (!isMemoryFilePath(relPath)) {
      continue;
    }
    if (!relPath.includes("/")) {
      if (relPath === MEMORY_INDEX_FILENAME) {
        rootIndex.push(relPath);
      } else {
        rootBlocks.push(relPath);
      }
    } else {
      deferredFiles.push(relPath);
    }
  }

  rootBlocks.sort(compareAscii);
  return {
    rootFiles: [...rootBlocks, ...rootIndex],
    deferredFiles,
  };
}

/**
 * Return all unique non-ignored, non-exempt memory directory prefixes present in `tree`
 * (excluding root `""`). For example, `"projects/acme/notes.md"` yields `"projects"` and `"projects/acme"`.
 */
export function listAllMemoryDirs(tree: MemoryTree): string[] {
  const dirs = new Set<string>();
  for (const relPath of Object.keys(tree)) {
    if (isIgnoredMemoryPath(relPath)) {
      continue;
    }
    const parts = splitPath(relPath);
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  return [...dirs].sort(compareAscii);
}

/**
 * Return direct child non-ignored, non-exempt subdirectories of `dirPath` (`""` for root).
 */
export function listDirectMemorySubdirs(
  tree: MemoryTree,
  dirPath: string,
): string[] {
  const allDirs = listAllMemoryDirs(tree);
  const direct: string[] = [];
  for (const candidate of allDirs) {
    if (parentDir(candidate) === dirPath) {
      direct.push(candidate);
    }
  }
  return direct.sort(compareAscii);
}

/**
 * Return top-level deferred-memory directories that contain their own `<dir>/MEMORY.md`.
 */
export function listTopLevelDeferredDirs(tree: MemoryTree): string[] {
  return listDirectMemorySubdirs(tree, "").filter((dir) =>
    Object.hasOwn(tree, `${dir}/${MEMORY_INDEX_FILENAME}`),
  );
}

/**
 * Percent-encode reserved Markdown link delimiter characters (`%`, `#`, `<`, `>`)
 * so filenames containing literal `#` or `%` do not truncate at fragment delimiters.
 */
export function encodeMarkdownLinkPath(target: string): string {
  return target
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
}

export function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function formatMarkdownLinkTarget(target: string): string {
  const encoded = encodeMarkdownLinkPath(target);
  if (/[()\s]/.test(encoded)) {
    return `<${encoded}>`;
  }
  return encoded;
}

interface ParsedMarkdownLinkSpan {
  readonly destStart: number;
  readonly destEnd: number;
  readonly rawDestination: string;
  readonly angleBracketed: boolean;
}

function skipInlineSpaces(text: string, pos: number): number {
  let k = pos;
  while (k < text.length && (text[k] === " " || text[k] === "\t")) {
    k += 1;
  }
  return k;
}

// Parse an optional CommonMark inline link title ("...", '...', or (...)) on the same line.
// Returns the index immediately after the closing delimiter, or -1 if invalid.
function parseMarkdownLinkTitle(mdText: string, start: number): number {
  const open = mdText[start];
  const close =
    open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : null;
  if (close === null) {
    return -1;
  }
  const n = mdText.length;
  let k = start + 1;
  while (k < n) {
    const ch = mdText[k];
    if (ch === "\n" || ch === "\r") {
      return -1;
    }
    if (ch === "\\" && k + 1 < n) {
      const next = mdText[k + 1];
      if (next === "\n" || next === "\r") {
        return -1;
      }
      k += 2;
      continue;
    }
    if (open === "(" && ch === "(") {
      return -1;
    }
    if (ch === close) {
      return k + 1;
    }
    k += 1;
  }
  return -1;
}

// Consume optional whitespace + optional CommonMark link title + closing ')' after a destination.
// Returns the index immediately after ')', or -1 if not a valid inline link closure.
function parseLinkTailAfterDestination(
  mdText: string,
  destEnd: number,
): number {
  const n = mdText.length;
  let after = skipInlineSpaces(mdText, destEnd);
  const hadSeparator = after > destEnd;
  if (after < n && mdText[after] !== ")") {
    if (!hadSeparator) {
      return -1;
    }
    const titleEnd = parseMarkdownLinkTitle(mdText, after);
    if (titleEnd === -1) {
      return -1;
    }
    after = skipInlineSpaces(mdText, titleEnd);
  }
  if (after < n && mdText[after] === ")") {
    return after + 1;
  }
  return -1;
}

// Match a CommonMark opening code fence (0-3 leading spaces + >=3 backticks or tildes).
// Backtick fence info strings cannot contain '`'.
function matchOpeningFence(
  mdText: string,
  lineStart: number,
): { fenceChar: string; fenceLen: number; nextLineStart: number } | null {
  const n = mdText.length;
  let k = lineStart;
  let spaces = 0;
  while (k < n && mdText[k] === " " && spaces < 3) {
    k += 1;
    spaces += 1;
  }
  const fenceChar = mdText[k];
  if (fenceChar !== "`" && fenceChar !== "~") {
    return null;
  }
  let fenceLen = 0;
  while (k < n && mdText[k] === fenceChar) {
    k += 1;
    fenceLen += 1;
  }
  if (fenceLen < 3) {
    return null;
  }
  while (k < n && mdText[k] !== "\n") {
    if (fenceChar === "`" && mdText[k] === "`") {
      return null;
    }
    k += 1;
  }
  return {
    fenceChar,
    fenceLen,
    nextLineStart: k < n ? k + 1 : n,
  };
}

function skipFencedCodeBlock(
  mdText: string,
  contentStart: number,
  fenceChar: string,
  fenceLen: number,
): number {
  const n = mdText.length;
  let lineStart = contentStart;
  while (lineStart < n) {
    const nl = mdText.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? n : nl;
    const nextLineStart = nl === -1 ? n : nl + 1;

    let k = lineStart;
    let spaces = 0;
    while (k < lineEnd && mdText[k] === " " && spaces < 3) {
      k += 1;
      spaces += 1;
    }
    let count = 0;
    while (k < lineEnd && mdText[k] === fenceChar) {
      k += 1;
      count += 1;
    }
    if (count >= fenceLen) {
      while (
        k < lineEnd &&
        (mdText[k] === " " || mdText[k] === "\t" || mdText[k] === "\r")
      ) {
        k += 1;
      }
      if (k === lineEnd) {
        return nextLineStart;
      }
    }
    lineStart = nextLineStart;
  }
  return n;
}

function findClosingBackticks(
  mdText: string,
  startAfterOpen: number,
  tickLen: number,
  unmatchedUntil: Map<number, number>,
): number {
  const cachedLimit = unmatchedUntil.get(tickLen);
  if (cachedLimit !== undefined && startAfterOpen < cachedLimit) {
    return -1;
  }
  const n = mdText.length;
  let k = startAfterOpen;
  while (k < n) {
    const ch = mdText[k];
    if (ch === "\n") {
      let p = k + 1;
      while (
        p < n &&
        (mdText[p] === " " || mdText[p] === "\t" || mdText[p] === "\r")
      ) {
        p += 1;
      }
      if (p < n && mdText[p] === "\n") {
        unmatchedUntil.set(tickLen, p);
        return -1;
      }
      k += 1;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (k + run < n && mdText[k + run] === "`") {
        run += 1;
      }
      if (run === tickLen) {
        return k + run;
      }
      k += run;
      continue;
    }
    k += 1;
  }
  unmatchedUntil.set(tickLen, n);
  return -1;
}

function scanMarkdownLinks(mdText: string): ParsedMarkdownLinkSpan[] {
  const spans: ParsedMarkdownLinkSpan[] = [];
  const n = mdText.length;
  const unmatchedTicks = new Map<number, number>();
  let i = 0;

  while (i < n) {
    // 1. Skip fenced code blocks (``` / ~~~) at line starts
    if (i === 0 || mdText[i - 1] === "\n") {
      const fence = matchOpeningFence(mdText, i);
      if (fence !== null) {
        i = skipFencedCodeBlock(
          mdText,
          fence.nextLineStart,
          fence.fenceChar,
          fence.fenceLen,
        );
        continue;
      }
    }

    const ch = mdText[i];

    // 2. Skip HTML comments (<!-- ... -->)
    if (ch === "<" && mdText.startsWith("<!--", i)) {
      const closeComment = mdText.indexOf("-->", i + 4);
      i = closeComment === -1 ? n : closeComment + 3;
      continue;
    }

    // 3. Skip backslash-escaped punctuation outside code spans (e.g. \`, \])
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }

    // 4. Skip inline code spans (`...`, ``...``)
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < n && mdText[i + tickLen] === "`") {
        tickLen += 1;
      }
      const closeIdx = findClosingBackticks(
        mdText,
        i + tickLen,
        tickLen,
        unmatchedTicks,
      );
      i = closeIdx !== -1 ? closeIdx : i + tickLen;
      continue;
    }

    // 5. Parse inline Markdown link destinations `](...)`
    if (ch !== "]" || mdText[i + 1] !== "(") {
      i += 1;
      continue;
    }

    const idx = i;
    const j = skipInlineSpaces(mdText, idx + 2);
    if (j >= n) {
      break;
    }

    if (mdText[j] === "<") {
      let k = j + 1;
      let validAngle = false;
      while (k < n) {
        const cur = mdText[k];
        if (cur === "\n" || cur === "\r" || cur === "<") {
          break;
        }
        if (cur === "\\" && k + 1 < n) {
          const next = mdText[k + 1];
          if (next === "\n" || next === "\r") {
            break;
          }
          k += 2;
          continue;
        }
        if (cur === ">") {
          validAngle = true;
          break;
        }
        k += 1;
      }
      if (validAngle) {
        const destEnd = k + 1;
        const linkEnd = parseLinkTailAfterDestination(mdText, destEnd);
        if (linkEnd !== -1) {
          const rawDestination = mdText
            .slice(j + 1, k)
            .replace(/\\([<>\\])/g, "$1")
            .trim();
          spans.push({
            destStart: j,
            destEnd,
            rawDestination,
            angleBracketed: true,
          });
          i = linkEnd;
          continue;
        }
      }
      i = idx + 2;
      continue;
    }

    let depth = 0;
    let k = j;
    while (k < n) {
      const cur = mdText[k];
      if (
        cur === undefined ||
        cur === "\n" ||
        cur === "\r" ||
        cur === " " ||
        cur === "\t"
      ) {
        break;
      }
      if (cur === "\\" && k + 1 < n) {
        const next = mdText[k + 1];
        if (
          next === undefined ||
          next === "\n" ||
          next === "\r" ||
          next === " " ||
          next === "\t"
        ) {
          break;
        }
        k += 2;
        continue;
      }
      if (cur === "(") {
        depth += 1;
      } else if (cur === ")") {
        if (depth === 0) {
          break;
        }
        depth -= 1;
      }
      k += 1;
    }

    if (depth === 0) {
      const destEnd = k;
      const linkEnd = parseLinkTailAfterDestination(mdText, destEnd);
      if (linkEnd !== -1) {
        const rawDestination = mdText
          .slice(j, destEnd)
          .trim()
          .replace(/\\([()\\])/g, "$1");
        spans.push({
          destStart: j,
          destEnd,
          rawDestination,
          angleBracketed: false,
        });
        i = linkEnd;
        continue;
      }
    }

    i = idx + 2;
  }

  return spans;
}

/**
 * Extract Markdown link destinations (path portion before `#fragment`) from `mdText`,
 * supporting `<...>` angle-bracketed targets and balanced parentheses.
 */
export function iterMarkdownLinkTargets(mdText: string): string[] {
  const targets: string[] = [];
  for (const span of scanMarkdownLinks(mdText)) {
    const pathPart = (span.rawDestination.split("#", 1)[0] ?? "").trim();
    if (pathPart.length > 0) {
      targets.push(pathPart);
    }
  }
  return targets;
}

function buildAllTreeDirsSet(tree: MemoryTree): Set<string> {
  const dirs = new Set<string>();
  for (const relPath of Object.keys(tree)) {
    const parts = splitPath(relPath);
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  return dirs;
}

/**
 * Resolve POSIX `.` and `..` segments in `target` relative to `baseDir` (`""` for repo root).
 * Returns a normalized repo-relative POSIX path without trailing slashes, or `null` when
 * empty, root-anchored (`/...`), or traversing above the repository root.
 */
export function resolveRepoLinkPath(
  baseDir: string,
  target: string,
): string | null {
  const trimmed = target.trim();
  if (trimmed.length === 0 || trimmed.startsWith("/")) {
    return null;
  }
  const stack = baseDir === "" ? [] : baseDir.split("/");
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length === 0 ? null : stack.join("/");
}

function findExistingTreeTarget(
  tree: MemoryTree,
  allDirs: ReadonlySet<string>,
  normalizedPath: string | null,
): string | null {
  if (normalizedPath === null) {
    return null;
  }
  if (Object.hasOwn(tree, normalizedPath) || allDirs.has(normalizedPath)) {
    return normalizedPath;
  }
  const decoded = safeDecodeUriPath(normalizedPath);
  if (
    decoded !== normalizedPath &&
    (Object.hasOwn(tree, decoded) || allDirs.has(decoded))
  ) {
    return decoded;
  }
  return null;
}

/**
 * Resolve a Markdown link path from `dirPath` (`""` for root) to an existing file
 * or directory path in `tree`, handling POSIX `.` / `..` segments and URI percent-encoding.
 * Explicit `./` and `../` links resolve relative to `dirPath` first; bare paths follow
 * MemFS v2 precedence (root-relative first, then directory-relative).
 */
export function resolveExistingLinkTarget(
  tree: MemoryTree,
  allDirs: ReadonlySet<string>,
  dirPath: string,
  rawTarget: string,
): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || trimmed.startsWith("/")) {
    return null;
  }

  const explicitRelative =
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed === "." ||
    trimmed === "..";

  if (explicitRelative) {
    return findExistingTreeTarget(
      tree,
      allDirs,
      resolveRepoLinkPath(dirPath, trimmed),
    );
  }

  const atRoot = findExistingTreeTarget(
    tree,
    allDirs,
    resolveRepoLinkPath("", trimmed),
  );
  if (atRoot !== null) {
    return atRoot;
  }

  if (dirPath !== "") {
    return findExistingTreeTarget(
      tree,
      allDirs,
      resolveRepoLinkPath(dirPath, trimmed),
    );
  }

  return null;
}

/**
 * Rebase directory-relative Markdown links (including `./` and `../`) found in a
 * copied summary paragraph (from `sourceDir`) into normalized repository-relative
 * destinations so parent `MEMORY.md` files do not inherit broken relative links.
 */
export function rebaseMarkdownLinks(
  text: string,
  sourceDir: string,
  tree: MemoryTree,
): string {
  if (sourceDir === "" || !text.includes("](")) {
    return text;
  }

  const spans = scanMarkdownLinks(text);
  if (spans.length === 0) {
    return text;
  }

  const allDirs = buildAllTreeDirsSet(tree);
  let cursor = 0;
  let result = "";

  for (const span of spans) {
    result += text.slice(cursor, span.destStart);
    const rawDest = span.rawDestination;

    if (
      rawDest.startsWith("http://") ||
      rawDest.startsWith("https://") ||
      rawDest.startsWith("mailto:") ||
      rawDest.startsWith("#")
    ) {
      result += text.slice(span.destStart, span.destEnd);
      cursor = span.destEnd;
      continue;
    }

    const hashIdx = rawDest.indexOf("#");
    const pathPart = (
      hashIdx === -1 ? rawDest : rawDest.slice(0, hashIdx)
    ).trim();
    const fragment = hashIdx === -1 ? "" : rawDest.slice(hashIdx);

    const resolvedFromSource = resolveExistingLinkTarget(
      tree,
      allDirs,
      sourceDir,
      pathPart,
    );
    const resolvedFromRoot = resolveExistingLinkTarget(
      tree,
      allDirs,
      "",
      pathPart,
    );

    if (
      resolvedFromSource !== null &&
      resolvedFromRoot !== resolvedFromSource
    ) {
      const trailingSlash =
        pathPart.endsWith("/") && allDirs.has(resolvedFromSource) ? "/" : "";
      const rebasedPath = `${encodeMarkdownLinkPath(resolvedFromSource)}${trailingSlash}`;
      const rebasedFull = `${rebasedPath}${fragment}`;
      const needsAngle = span.angleBracketed || /[()\s]/.test(rebasedFull);
      result += needsAngle ? `<${rebasedFull}>` : rebasedFull;
    } else {
      result += text.slice(span.destStart, span.destEnd);
    }

    cursor = span.destEnd;
  }

  result += text.slice(cursor);
  return result;
}

/**
 * Build the managed `<!-- MEMFS_INDEX_START -->` ... `<!-- MEMFS_INDEX_END -->` block
 * for root (`""`) or a deferred subdirectory (`"projects"`, etc.).
 */
export function buildIndexBlock(tree: MemoryTree, dirPath: string): string {
  const isRoot = dirPath === "";
  const lines: string[] = [INDEX_START];
  const subdirs = listDirectMemorySubdirs(tree, dirPath);

  if (isRoot) {
    if (subdirs.length > 0) {
      for (const sub of subdirs) {
        const idxPath = `${sub}/${MEMORY_INDEX_FILENAME}`;
        const idxContent = Object.hasOwn(tree, idxPath)
          ? tree[idxPath]
          : undefined;
        const rawDesc =
          idxContent !== undefined
            ? extractFileDescription(idxPath, idxContent)
            : "(missing MEMORY.md)";
        const desc = rebaseMarkdownLinks(rawDesc, sub, tree);
        const target = formatMarkdownLinkTarget(idxPath);
        lines.push(`- [\`${sub}/\`](${target}) — ${desc}`);
      }
    } else {
      lines.push("_No deferred-memory directories yet._");
    }
  } else {
    const mdFiles = Object.keys(tree)
      .filter(
        (relPath) =>
          isMemoryFilePath(relPath) &&
          parentDir(relPath) === dirPath &&
          baseName(relPath) !== MEMORY_INDEX_FILENAME,
      )
      .sort(compareAscii);

    for (const filePath of mdFiles) {
      const rawDesc = extractFileDescription(filePath, tree[filePath] ?? "");
      const desc = rebaseMarkdownLinks(rawDesc, dirPath, tree);
      const target = formatMarkdownLinkTarget(filePath);
      lines.push(`- [\`${stemName(filePath)}\`](${target}) — ${desc}`);
    }

    for (const sub of subdirs) {
      const idxPath = `${sub}/${MEMORY_INDEX_FILENAME}`;
      const idxContent = Object.hasOwn(tree, idxPath)
        ? tree[idxPath]
        : undefined;
      const rawDesc =
        idxContent !== undefined
          ? extractFileDescription(idxPath, idxContent)
          : "(missing MEMORY.md)";
      const desc = rebaseMarkdownLinks(rawDesc, sub, tree);
      const target = formatMarkdownLinkTarget(idxPath);
      lines.push(`- [\`${baseName(sub)}/\`](${target}) — ${desc}`);
    }

    if (mdFiles.length === 0 && subdirs.length === 0) {
      lines.push("_No deferred-memory entries yet._");
    }
  }

  lines.push(INDEX_END);
  return lines.join("\n");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const INDEX_BLOCK_RE = new RegExp(
  `^${escapeRegExp(INDEX_START)}[\\s\\S]*?^${escapeRegExp(INDEX_END)}`,
  "m",
);

export function upsertIndexBlock(
  existingContent: string,
  newBlock: string,
): string {
  if (INDEX_BLOCK_RE.test(existingContent)) {
    return existingContent.replace(INDEX_BLOCK_RE, () => newBlock);
  }
  const trimmed = existingContent.trimEnd();
  if (trimmed.length === 0) {
    return `${newBlock}\n`;
  }
  return `${trimmed}\n\n${newBlock}\n`;
}

export interface SyncIndexesResult {
  readonly nextTree: MemoryTree;
  readonly updatedPaths: readonly string[];
}

/**
 * Purely synchronize `<!-- MEMFS_INDEX_START/END -->` signpost blocks across all existing
 * `MEMORY.md` files (root and deferred subdirectories), excluding `skills/` and optional `readOnlyFiles`.
 */
export function syncMemoryIndexes(
  tree: MemoryTree,
  skipReadOnlyConfig?: MemfsConfig,
): SyncIndexesResult {
  const mutable = cloneTree(tree);
  const updatedPaths: string[] = [];

  const dirDepth = (dir: string): number =>
    dir === "" ? 0 : dir.split("/").length;

  // Process deeper directories before parent directories so updated summaries propagate cleanly
  const dirs = ["", ...listAllMemoryDirs(mutable)].sort((a, b) => {
    const depthDiff = dirDepth(b) - dirDepth(a);
    if (depthDiff !== 0) {
      return depthDiff;
    }
    return compareAscii(a, b);
  });

  for (const dirPath of dirs) {
    const idxPath =
      dirPath === ""
        ? MEMORY_INDEX_FILENAME
        : `${dirPath}/${MEMORY_INDEX_FILENAME}`;
    if (!Object.hasOwn(mutable, idxPath)) {
      continue;
    }
    const existing = mutable[idxPath];
    if (existing === undefined) {
      continue;
    }
    if (skipReadOnlyConfig && isReadOnlyPath(idxPath, skipReadOnlyConfig)) {
      continue;
    }
    const nextBlock = buildIndexBlock(mutable, dirPath);
    const updated = upsertIndexBlock(existing, nextBlock);
    if (updated !== existing) {
      mutable[idxPath] = updated;
      updatedPaths.push(idxPath);
    }
  }

  updatedPaths.sort(compareAscii);
  return {
    nextTree: mutable,
    updatedPaths,
  };
}
