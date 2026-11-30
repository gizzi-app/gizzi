import { isReadOnlyPath } from "./config.ts";
import { extractFileDescription } from "./frontmatter.ts";
import {
  baseName,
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

export function formatMarkdownLinkTarget(target: string): string {
  if (/[()\s]/.test(target)) {
    return `<${target}>`;
  }
  return target;
}

/**
 * Extract Markdown link destinations from `mdText`, supporting `<...>` angle-bracketed
 * targets and balanced parentheses (matching canonical `memfs.py`).
 */
export function iterMarkdownLinkTargets(mdText: string): string[] {
  const targets: string[] = [];
  const n = mdText.length;
  let i = 0;

  while (i < n) {
    const idx = mdText.indexOf("](", i);
    if (idx === -1) {
      break;
    }
    let j = idx + 2;
    while (j < n && (mdText[j] === " " || mdText[j] === "\t")) {
      j += 1;
    }
    if (j < n && mdText[j] === "<") {
      const end = mdText.indexOf(">)", j + 1);
      if (end !== -1 && !mdText.slice(j + 1, end).includes("\n")) {
        const raw = (mdText.slice(j + 1, end).split("#", 1)[0] ?? "").trim();
        if (raw.length > 0) {
          targets.push(raw);
        }
        i = end + 2;
        continue;
      }
    }

    let depth = 0;
    let k = j;
    while (k < n && mdText[k] !== "\n" && mdText[k] !== "\r") {
      const ch = mdText[k];
      if (ch === undefined) {
        break;
      }
      if (ch === "\\" && k + 1 < n) {
        k += 2;
        continue;
      }
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        if (depth === 0) {
          break;
        }
        depth -= 1;
      }
      k += 1;
    }

    if (k < n && mdText[k] === ")") {
      const raw = (mdText.slice(j, k).split("#", 1)[0] ?? "")
        .trim()
        .replace(/\\\(/g, "(")
        .replace(/\\\)/g, ")");
      if (raw.length > 0) {
        targets.push(raw);
      }
      i = k + 1;
    } else {
      i = idx + 2;
    }
  }

  return targets;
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
        const idxContent = tree[idxPath];
        const desc =
          idxContent !== undefined
            ? extractFileDescription(idxPath, idxContent)
            : "(missing MEMORY.md)";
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
      const desc = extractFileDescription(filePath, tree[filePath] ?? "");
      const target = formatMarkdownLinkTarget(filePath);
      lines.push(`- [\`${stemName(filePath)}\`](${target}) — ${desc}`);
    }

    for (const sub of subdirs) {
      const idxPath = `${sub}/${MEMORY_INDEX_FILENAME}`;
      const idxContent = tree[idxPath];
      const desc =
        idxContent !== undefined
          ? extractFileDescription(idxPath, idxContent)
          : "(missing MEMORY.md)";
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
  const mutable: Record<string, string> = { ...tree };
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
