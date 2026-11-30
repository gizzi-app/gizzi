import { extractFileDescription } from "./frontmatter.ts";
import {
  baseName,
  isIgnoredMemoryPath,
  isSkillPath,
  MEMFS_CONFIG_PATH,
  MEMORY_INDEX_FILENAME,
  pathDepth,
  utf8ByteLength,
} from "./paths.ts";
import type {
  ListEntry,
  ListOptions,
  MemoryTree,
  SearchMatch,
  SearchOptions,
  SearchResult,
  TreeEntryKind,
} from "./types.ts";

const DEFAULT_MAX_SEARCH_MATCHES = 100;
const MAX_REGEX_LENGTH = 256;

function classifyEntry(relPath: string): TreeEntryKind {
  if (relPath === MEMFS_CONFIG_PATH) {
    return "config";
  }
  if (isSkillPath(relPath)) {
    return "skill";
  }
  if (!isIgnoredMemoryPath(relPath) && relPath.endsWith(".md")) {
    if (baseName(relPath) === MEMORY_INDEX_FILENAME) {
      return "index";
    }
    return relPath.includes("/") ? "deferred" : "core";
  }
  return "other";
}

function isHiddenPath(relPath: string): boolean {
  return relPath.split("/").some((part) => part.startsWith("."));
}

function matchesPrefix(relPath: string, prefix: string | undefined): boolean {
  if (!prefix || prefix.length === 0) {
    return true;
  }
  const normalized = prefix.replace(/^\/+/, "");
  if (normalized.endsWith("/")) {
    return relPath.startsWith(normalized);
  }
  return relPath === normalized || relPath.startsWith(`${normalized}/`);
}

/**
 * List repository files with MemFS v2 classification, sizes, and descriptions.
 */
export function listTree(
  tree: MemoryTree,
  options: ListOptions = {},
): ListEntry[] {
  const includeSkills = options.includeSkills !== false;
  const includeHidden = options.includeHidden === true;
  const entries: ListEntry[] = [];

  for (const relPath of Object.keys(tree).sort()) {
    if (relPath === ".git" || relPath.startsWith(".git/")) {
      continue;
    }
    if (
      !includeHidden &&
      isHiddenPath(relPath) &&
      relPath !== MEMFS_CONFIG_PATH
    ) {
      continue;
    }
    if (!includeSkills && isSkillPath(relPath)) {
      continue;
    }
    if (!matchesPrefix(relPath, options.prefix)) {
      continue;
    }

    const content = tree[relPath] ?? "";
    const kind = classifyEntry(relPath);
    const description = relPath.endsWith(".md")
      ? extractFileDescription(relPath, content)
      : null;

    entries.push({
      path: relPath,
      kind,
      depth: pathDepth(relPath),
      chars: content.length,
      bytes: utf8ByteLength(content),
      description,
    });
  }

  return entries;
}

/**
 * Search across memory files (and optionally `skills/**`) using literal substring or regex matching.
 */
export function searchTree(
  tree: MemoryTree,
  options: SearchOptions,
): SearchResult {
  const query = options.query;
  if (query.length === 0) {
    return {
      matches: [],
      truncated: false,
      error: "Search query must be non-empty.",
    };
  }

  const maxMatches =
    options.maxMatches !== undefined && options.maxMatches > 0
      ? Math.floor(options.maxMatches)
      : DEFAULT_MAX_SEARCH_MATCHES;
  const caseSensitive = options.caseSensitive === true;
  const includeSkills = options.includeSkills !== false;

  let matcher: RegExp | null = null;
  if (options.regex) {
    if (query.length > MAX_REGEX_LENGTH) {
      return {
        matches: [],
        truncated: false,
        error: `Regex pattern exceeds maximum length (${MAX_REGEX_LENGTH}).`,
      };
    }
    try {
      matcher = new RegExp(query, caseSensitive ? "g" : "gi");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        matches: [],
        truncated: false,
        error: `Invalid regular expression: ${msg}`,
      };
    }
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: SearchMatch[] = [];
  let truncated = false;

  for (const relPath of Object.keys(tree).sort()) {
    if (relPath === ".git" || relPath.startsWith(".git/")) {
      continue;
    }
    if (isHiddenPath(relPath)) {
      continue;
    }
    if (!includeSkills && isSkillPath(relPath)) {
      continue;
    }
    if (!matchesPrefix(relPath, options.prefix)) {
      continue;
    }

    const lines = (tree[relPath] ?? "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? "";
      let col = -1;

      if (matcher !== null) {
        matcher.lastIndex = 0;
        const m = matcher.exec(lineText);
        if (m !== null) {
          col = m.index + 1;
        }
      } else {
        const haystack = caseSensitive ? lineText : lineText.toLowerCase();
        const idx = haystack.indexOf(needle);
        if (idx !== -1) {
          col = idx + 1;
        }
      }

      if (col !== -1) {
        if (matches.length >= maxMatches) {
          truncated = true;
          return { matches, truncated, error: null };
        }
        matches.push({
          path: relPath,
          line: i + 1,
          column: col,
          text: lineText,
        });
      }
    }
  }

  return { matches, truncated, error: null };
}
