import {
  DEFAULT_MAX_DIR_ENTRIES,
  DEFAULT_REPO_MAX_BYTES,
  DEFAULT_TARGET_MAX_FILES,
  effectiveFileCharLimit,
  isReadOnlyPath,
  loadConfig,
} from "./config.ts";
import { validateMemoryFrontmatter } from "./frontmatter.ts";
import {
  encodeMarkdownLinkPath,
  iterMarkdownLinkTargets,
  iterMemoryFiles,
  listAllMemoryDirs,
  listDirectMemorySubdirs,
  safeDecodeUriPath,
} from "./index-sync.ts";
import {
  baseName,
  isMemoryFilePath,
  isValidRelPath,
  MEMFS_CONFIG_PATH,
  MEMORY_INDEX_FILENAME,
  parentDir,
  pathDepth,
  splitPath,
  utf8ByteLength,
} from "./paths.ts";
import type { DoctorOptions, DoctorReport, MemoryTree } from "./types.ts";

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

function targetExistsInTree(
  tree: MemoryTree,
  dirsSet: ReadonlySet<string>,
  dirPath: string,
  rawTarget: string,
): boolean {
  const cleaned = rawTarget.replace(/^\.\//, "").replace(/\/+$/, "");
  if (cleaned.length === 0) {
    return false;
  }

  const candidates = [cleaned];
  const decoded = safeDecodeUriPath(cleaned);
  if (decoded !== cleaned) {
    candidates.push(decoded);
  }

  // Per MemFS v2, links in MEMORY.md resolve root-relative first, then directory-relative
  for (const candidate of candidates) {
    if (Object.hasOwn(tree, candidate) || dirsSet.has(candidate)) {
      return true;
    }
    if (dirPath !== "") {
      const dirRelative = `${dirPath}/${candidate}`;
      if (Object.hasOwn(tree, dirRelative) || dirsSet.has(dirRelative)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Audit a MemFS v2 virtual tree for schema validity, path collisions, core/file char budgets,
 * maxDepth, exact 2-field frontmatter, readOnlyFiles/config-change gates, broken links, and defrag pressure.
 */
export function runDoctor(
  tree: MemoryTree,
  options: DoctorOptions = {},
): DoctorReport {
  const { config, errors: configErrors } = loadConfig(tree);
  const errors: string[] = [...configErrors];
  const warnings: string[] = [];
  const info: string[] = [];

  // 0. Validate every key in tree is a safe repo-relative POSIX path and check file/dir collisions
  const sortedKeys = Object.keys(tree).sort();
  for (const relPath of sortedKeys) {
    if (!isValidRelPath(relPath)) {
      errors.push(
        `${JSON.stringify(relPath)}: invalid repository-relative path.`,
      );
      continue;
    }
    const parts = splitPath(relPath);
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (Object.hasOwn(tree, ancestor)) {
        errors.push(
          `${relPath}: path collides with file '${ancestor}' (a path cannot be both a file and a directory).`,
        );
      }
    }
  }

  const { rootFiles, deferredFiles } = iterMemoryFiles(tree);
  const allMemoryFiles = [...rootFiles, ...deferredFiles];
  const contentFiles = allMemoryFiles.filter(
    (relPath) => baseName(relPath) !== MEMORY_INDEX_FILENAME,
  );

  // 1. Root MEMORY.md must exist
  if (!Object.hasOwn(tree, MEMORY_INDEX_FILENAME)) {
    errors.push("Missing root MEMORY.md index file.");
  }

  // 2. Core memory character budget
  let rootChars = 0;
  for (const relPath of rootFiles) {
    rootChars += (tree[relPath] ?? "").length;
  }

  if (rootChars > config.maxCoreMemoryCharacters) {
    errors.push(
      `Core memory exceeds maxCoreMemoryCharacters: ${formatCount(rootChars)} > ${formatCount(config.maxCoreMemoryCharacters)} chars (~${formatCount(Math.floor(rootChars / 4))} tokens). Move subject detail into deferred memory.`,
    );
  } else if (rootChars > Math.floor(config.maxCoreMemoryCharacters * 0.85)) {
    warnings.push(
      `Core memory nearing ceiling: ${formatCount(rootChars)} / ${formatCount(config.maxCoreMemoryCharacters)} chars (~${formatCount(Math.floor(rootChars / 4))} tokens).`,
    );
  }

  // 3. Per-file depth, size, and strict MemFS v2 frontmatter checks
  for (const relPath of allMemoryFiles) {
    const depth = pathDepth(relPath);
    if (depth > config.maxDepth) {
      errors.push(
        `${relPath}: depth ${depth} exceeds maxDepth=${config.maxDepth}. Flatten structure or use sibling files.`,
      );
    }

    const text = tree[relPath] ?? "";
    const size = text.length;
    const fileCap = effectiveFileCharLimit(relPath, config);
    if (fileCap !== null) {
      if (size > fileCap) {
        errors.push(
          `${relPath}: ${formatCount(size)} chars exceeds file character limit (${formatCount(fileCap)}). Split or trim.`,
        );
      } else if (size > Math.floor(fileCap * 0.85)) {
        warnings.push(
          `${relPath}: ${formatCount(size)} / ${formatCount(fileCap)} chars (nearing per-file limit).`,
        );
      }
    }

    errors.push(...validateMemoryFrontmatter(relPath, text));
  }

  // 4. Config-change and readOnlyFiles guards for touched paths
  const touchedPaths = options.touchedPaths ?? [];
  const seenConfigErr = new Set<string>();
  const seenReadOnly = new Set<string>();

  for (const touched of touchedPaths) {
    if (
      touched === MEMFS_CONFIG_PATH &&
      !options.allowConfigChange &&
      !seenConfigErr.has(touched)
    ) {
      seenConfigErr.add(touched);
      errors.push(
        `${MEMFS_CONFIG_PATH}: modifying or deleting MemFS configuration requires explicit allow_config_change: true.`,
      );
    }

    const blockedByCurrent = isReadOnlyPath(touched, config);
    const blockedByBase =
      options.baseConfig !== undefined &&
      !options.allowConfigChange &&
      isReadOnlyPath(touched, options.baseConfig);
    if ((blockedByCurrent || blockedByBase) && !seenReadOnly.has(touched)) {
      seenReadOnly.add(touched);
      errors.push(
        `${touched}: matched by .memfs.config.json readOnlyFiles and cannot be modified.`,
      );
    }
  }

  // 5. Subdirectory MEMORY.md requirement, <=10 entries guidance, broken links & child discoverability
  const memoryDirs = listAllMemoryDirs(tree);
  const allDirsSet = new Set<string>(memoryDirs);
  // Also allow links to skills/ or other existing directories in the tree
  for (const relPath of sortedKeys) {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      allDirsSet.add(parts.slice(0, i).join("/"));
    }
  }

  for (const dirPath of ["", ...memoryDirs]) {
    const idxPath =
      dirPath === ""
        ? MEMORY_INDEX_FILENAME
        : `${dirPath}/${MEMORY_INDEX_FILENAME}`;
    const dirLabel = dirPath === "" ? "." : dirPath;

    if (dirPath !== "" && !Object.hasOwn(tree, idxPath)) {
      errors.push(
        `${dirPath}/: missing MEMORY.md index (undetectable in MemFS v2 without MEMORY.md).`,
      );
      continue;
    }

    const idxText = Object.hasOwn(tree, idxPath) ? tree[idxPath] : undefined;
    if (idxText === undefined) {
      continue;
    }

    for (const target of iterMarkdownLinkTargets(idxText)) {
      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("#")
      ) {
        continue;
      }
      if (!targetExistsInTree(tree, allDirsSet, dirPath, target)) {
        errors.push(`${idxPath}: broken link -> ${target}`);
      }
    }

    const childSubdirs = listDirectMemorySubdirs(tree, dirPath);
    const childMdFiles =
      dirPath === ""
        ? []
        : sortedKeys.filter(
            (relPath) =>
              isMemoryFilePath(relPath) &&
              parentDir(relPath) === dirPath &&
              baseName(relPath) !== MEMORY_INDEX_FILENAME,
          );

    const deferredEntryCount = childSubdirs.length + childMdFiles.length;
    if (dirPath !== "" && deferredEntryCount > DEFAULT_MAX_DIR_ENTRIES) {
      warnings.push(
        `${dirPath}/ has ${deferredEntryCount} entries (MemFS v2 recommends <= ${DEFAULT_MAX_DIR_ENTRIES} per directory).`,
      );
    }

    for (const sub of childSubdirs) {
      const subName = baseName(sub);
      const encodedSub = encodeMarkdownLinkPath(sub);
      if (
        !idxText.includes(`${subName}/`) &&
        !idxText.includes(sub) &&
        !idxText.includes(encodedSub)
      ) {
        warnings.push(`${sub}/: not linked in ${dirLabel}/MEMORY.md.`);
      }
    }

    for (const filePath of childMdFiles) {
      const fileName = baseName(filePath);
      const encodedFilePath = encodeMarkdownLinkPath(filePath);
      const encodedFileName = encodeMarkdownLinkPath(fileName);
      if (
        !idxText.includes(fileName) &&
        !idxText.includes(filePath) &&
        !idxText.includes(encodedFilePath) &&
        !idxText.includes(encodedFileName)
      ) {
        warnings.push(`${filePath}: not linked in ${dirLabel}/MEMORY.md.`);
      }
    }
  }

  // 6. Content file count & total snapshot size guidance
  if (contentFiles.length > DEFAULT_TARGET_MAX_FILES) {
    warnings.push(
      `Memory has ${contentFiles.length} content files (target 15–${DEFAULT_TARGET_MAX_FILES}). Consider running defrag.`,
    );
  } else if (contentFiles.length < 2) {
    info.push(
      "Memory has fewer than 2 content files — consider running init to populate core memory.",
    );
  }

  let totalBytes = 0;
  for (const [relPath, content] of Object.entries(tree)) {
    if (relPath === ".git" || relPath.startsWith(".git/")) {
      continue;
    }
    totalBytes += utf8ByteLength(content);
  }

  if (totalBytes > DEFAULT_REPO_MAX_BYTES) {
    const mib = (totalBytes / (1024 * 1024)).toFixed(2);
    warnings.push(`Snapshot size ${mib} MiB exceeds 5.00 MiB soft cap.`);
  }

  return {
    ok: errors.length === 0,
    config,
    rootChars,
    rootMaxChars: config.maxCoreMemoryCharacters,
    rootTokensEst: Math.floor(rootChars / 4),
    rootFileCount: rootFiles.length,
    contentFileCount: contentFiles.length,
    totalBytes,
    errors,
    warnings,
    info,
  };
}
