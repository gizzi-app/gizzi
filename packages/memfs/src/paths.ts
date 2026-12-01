export const MEMFS_CONFIG_PATH = ".memfs.config.json" as const;
export const MEMORY_INDEX_FILENAME = "MEMORY.md" as const;

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".github",
  "node_modules",
  "__pycache__",
  ".venv",
]);

/**
 * Matches Letta MemFS v2 (`src/memory-constraints.ts`): only `skills/` is exempt
 * from memory frontmatter, depth, char limits, boot prompt rendering, and MEMORY.md indexing.
 */
export const EXEMPT_TOP_DIRS: ReadonlySet<string> = new Set(["skills"]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize a repo-relative POSIX path.
 * Rejects absolute paths, backslashes, traversal (`..`/`.`), duplicate slashes, and control characters.
 */
export function normalizeRelPath(rawPath: string): string | null {
  if (rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  if (
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("\\")
  ) {
    return null;
  }
  const parts = rawPath.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") {
      return null;
    }
  }
  return parts.join("/");
}

export function isValidRelPath(rawPath: string): boolean {
  return normalizeRelPath(rawPath) !== null;
}

export function splitPath(relPath: string): readonly string[] {
  return relPath.split("/");
}

export function parentDir(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

export function baseName(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

export function stemName(relPath: string): string {
  const base = baseName(relPath);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? base : base.slice(0, dot);
}

/**
 * Directory nesting depth between repository root and file:
 * `persona.md` = 0, `projects/MEMORY.md` = 1, `projects/acme/notes.md` = 2.
 */
export function pathDepth(relPath: string): number {
  return splitPath(relPath).length - 1;
}

export function isSkillPath(relPath: string): boolean {
  const first = splitPath(relPath)[0];
  return first !== undefined && EXEMPT_TOP_DIRS.has(first);
}

export function isIgnoredMemoryPath(relPath: string): boolean {
  const parts = splitPath(relPath);
  for (const part of parts) {
    if (part.startsWith(".") || IGNORED_DIRS.has(part)) {
      return true;
    }
  }
  return isSkillPath(relPath);
}

export function isMemoryFilePath(relPath: string): boolean {
  return relPath.endsWith(".md") && !isIgnoredMemoryPath(relPath);
}

export function isMemoryIndexPath(relPath: string): boolean {
  return (
    baseName(relPath) === MEMORY_INDEX_FILENAME && !isIgnoredMemoryPath(relPath)
  );
}

/**
 * Return true when any path component is `.git` (case-insensitive to match Git's
 * cross-platform metadata protections on macOS/Windows filesystems).
 */
export function hasGitMetadataSegment(relPath: string): boolean {
  return splitPath(relPath).some((part) => part.toLowerCase() === ".git");
}

/**
 * Paths blocked from agent writes/deletions as defense-in-depth
 * (matches GitHub App omission of `Workflows` permission and Git's own rejection
 * of `.git` metadata directories at any depth).
 */
export function isForbiddenWritePath(relPath: string): boolean {
  if (hasGitMetadataSegment(relPath)) {
    return true;
  }
  const lower = relPath.toLowerCase();
  return (
    lower === ".github/workflows" || lower.startsWith(".github/workflows/")
  );
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Create a mutable null-prototype copy of a MemoryTree so filenames like
 * `__proto__` are stored as regular own data properties instead of invoking
 * `Object.prototype.__proto__`.
 */
export function cloneTree(
  tree: Readonly<Record<string, string>>,
): Record<string, string> {
  const copy = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(tree)) {
    copy[key] = value;
  }
  return copy;
}
