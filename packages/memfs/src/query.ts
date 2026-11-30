import { extractFileDescription } from "./frontmatter.ts";
import {
  baseName,
  hasGitMetadataSegment,
  isIgnoredMemoryPath,
  isSkillPath,
  MEMFS_CONFIG_PATH,
  MEMORY_INDEX_FILENAME,
  pathDepth,
  utf8ByteLength,
} from "./paths.ts";
import { type CompiledLinearRegex, compileLinearRegex } from "./safe-regex.ts";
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
    if (hasGitMetadataSegment(relPath)) {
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

function isAsciiOnly(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 128) {
      return false;
    }
  }
  return true;
}

/**
 * Whole-string Unicode case folding: preserves contextual lowercasing rules
 * (such as Greek word-final sigma) and normalizes final sigma (`ς` -> `σ`)
 * per Unicode CaseFolding so medial/final sigma match consistently.
 */
function foldCase(text: string): string {
  return text.toLowerCase().replace(/ς/g, "σ");
}

/**
 * Find the 0-based UTF-16 index in `lineText` of a case-insensitive literal match
 * for `needleFolded` (`foldCase(query)`), preserving both whole-string contextual
 * case folding and exact original offsets when lowercasing expands characters (e.g. `'İ'`).
 */
function findCaseInsensitiveIndex(
  lineText: string,
  needleFolded: string,
): number {
  if (isAsciiOnly(lineText)) {
    return lineText.toLowerCase().indexOf(needleFolded);
  }

  const folded = foldCase(lineText);
  const origIndices: number[] = [];

  for (let i = 0; i < lineText.length; ) {
    const cp = lineText.codePointAt(i);
    if (cp === undefined) {
      break;
    }
    const step = cp > 0xffff ? 2 : 1;
    const chunk = step === 2 ? lineText.slice(i, i + 2) : (lineText[i] ?? "");
    const lowerLen = chunk.toLowerCase().length;
    for (let j = 0; j < lowerLen; j += 1) {
      origIndices.push(i);
    }
    i += step;
  }

  let searchFrom = 0;
  while (searchFrom <= folded.length - needleFolded.length) {
    const idx = folded.indexOf(needleFolded, searchFrom);
    if (idx === -1) {
      return -1;
    }
    const startOk = idx === 0 || origIndices[idx] !== origIndices[idx - 1];
    const endIdx = idx + needleFolded.length;
    const endOk =
      endIdx === folded.length ||
      origIndices[endIdx] !== origIndices[endIdx - 1];
    if (startOk && endOk) {
      return origIndices[idx] ?? -1;
    }
    searchFrom = idx + 1;
  }

  return -1;
}

/**
 * Search across memory files (and optionally `skills/**`) using literal substring
 * or guaranteed linear-time Thompson NFA regular expression matching.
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

  let matcher: CompiledLinearRegex | null = null;
  if (options.regex) {
    const compiled = compileLinearRegex(query, caseSensitive);
    if (compiled.error !== null || compiled.regex === null) {
      return {
        matches: [],
        truncated: false,
        error: compiled.error ?? "Invalid regular expression.",
      };
    }
    matcher = compiled.regex;
  }

  const needle = caseSensitive ? query : foldCase(query);
  const matches: SearchMatch[] = [];
  let truncated = false;

  for (const relPath of Object.keys(tree).sort()) {
    if (hasGitMetadataSegment(relPath)) {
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
        const idx = matcher.findFirstMatch(lineText);
        if (idx !== -1) {
          col = idx + 1;
        }
      } else {
        const idx = caseSensitive
          ? lineText.indexOf(needle)
          : findCaseInsensitiveIndex(lineText, needle);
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
