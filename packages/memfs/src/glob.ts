const REGEX_META_RE = /[.+^${}()|[\]\\]/g;
export const MAX_GLOB_LENGTH = 512;

// Collapse redundant consecutive wildcards (`***` -> `**`, repeated `**/`)
// without altering Letta glob semantics, preventing pathological regex backtracking.
function simplifyGlob(pattern: string): string {
  let simplified = pattern.replace(/\*{3,}/g, "**");
  let prev = "";
  while (simplified !== prev) {
    prev = simplified;
    simplified = simplified.replace(/\*\*\/\*\*\//g, "**/");
  }
  return simplified;
}

// Compile a repo-relative glob using Letta Code MemFS v2 semantics:
// - `*` and `?` never cross `/`
// - `**/` matches zero or more directories
// - bare `**` matches anything, including `/`
export function globToRegExp(pattern: string): RegExp {
  if (pattern.length > MAX_GLOB_LENGTH) {
    throw new RangeError(
      `Glob pattern exceeds maximum length (${MAX_GLOB_LENGTH}): ${pattern.slice(0, 64)}...`,
    );
  }

  const normalized = simplifyGlob(pattern);
  let source = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === undefined) {
      break;
    }
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 3;
          continue;
        }
        source += ".*";
        i += 2;
        continue;
      }
      source += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      source += "[^/]";
      i += 1;
      continue;
    }

    source += ch.replace(REGEX_META_RE, "\\$&");
    i += 1;
  }

  return new RegExp(`${source}$`);
}

export function matchGlob(relPath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(relPath);
}
