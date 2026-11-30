import { baseName, MEMORY_INDEX_FILENAME } from "./paths.ts";
import type { ParsedFrontmatter } from "./types.ts";

function unquoteYamlScalar(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'").replace(/\\'/g, "'");
  }
  return raw;
}

/**
 * Parse simple YAML frontmatter without external dependencies.
 * Matches Letta MemFS v2 scalar `key: value` frontmatter semantics.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { metadata: null, body: text, error: null };
  }

  const lines = text.split(/\r?\n/);
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return {
      metadata: null,
      body: text,
      error: "Unclosed YAML frontmatter delimiter '---'",
    };
  }

  const metadata = Object.create(null) as Record<string, string>;
  for (let i = 1; i < endIdx; i += 1) {
    const rawLine = lines[i] ?? "";
    const stripped = rawLine.trim();
    if (stripped.length === 0 || stripped.startsWith("#")) {
      continue;
    }
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx === -1) {
      return {
        metadata: null,
        body: text,
        error: `Malformed frontmatter line ${i + 1}: ${JSON.stringify(rawLine)}`,
      };
    }
    const key = rawLine.slice(0, colonIdx).trim();
    const rawVal = rawLine.slice(colonIdx + 1).trim();
    if (key.length === 0) {
      return {
        metadata: null,
        body: text,
        error: `Empty key on frontmatter line ${i + 1}`,
      };
    }
    if (Object.hasOwn(metadata, key)) {
      return {
        metadata: null,
        body: text,
        error: `Duplicate frontmatter key '${key}' on line ${i + 1}`,
      };
    }
    metadata[key] = unquoteYamlScalar(rawVal);
  }

  const body = lines
    .slice(endIdx + 1)
    .join("\n")
    .replace(/^\n+/, "");

  return { metadata, body, error: null };
}

/**
 * Validate Letta MemFS v2 frontmatter rules for a single memory `.md` file:
 * - `MEMORY.md` must NOT contain YAML frontmatter.
 * - All other memory `.md` files must contain EXACTLY `name` and `description` (both non-empty).
 */
export function validateMemoryFrontmatter(
  relPath: string,
  text: string,
): string[] {
  const parsed = parseFrontmatter(text);

  if (baseName(relPath) === MEMORY_INDEX_FILENAME) {
    if (parsed.metadata !== null || parsed.error !== null) {
      return [
        `${relPath}: MEMORY.md files must NOT contain YAML frontmatter (MemFS v2).`,
      ];
    }
    return [];
  }

  if (parsed.error !== null) {
    return [`${relPath}: ${parsed.error}`];
  }
  if (parsed.metadata === null) {
    return [
      `${relPath}: missing YAML frontmatter (MemFS v2 requires exactly 'name' and 'description').`,
    ];
  }

  const keys = Object.keys(parsed.metadata).sort();
  if (keys.length !== 2 || keys[0] !== "description" || keys[1] !== "name") {
    return [
      `${relPath}: frontmatter must contain exactly 'name' and 'description' (found: ${JSON.stringify(keys)}). Move read-only rules to .memfs.config.json readOnlyFiles.`,
    ];
  }

  const errors: string[] = [];
  if ((parsed.metadata.name ?? "").trim().length === 0) {
    errors.push(`${relPath}: frontmatter 'name' must be non-empty.`);
  }
  if ((parsed.metadata.description ?? "").trim().length === 0) {
    errors.push(`${relPath}: frontmatter 'description' must be non-empty.`);
  }
  return errors;
}

/**
 * Extract the first prose paragraph from a `MEMORY.md` file (MemFS v2 directory summary).
 */
export function extractFirstProseParagraph(mdText: string): string {
  const para: string[] = [];
  let inComment = false;

  for (const rawLine of mdText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("<!--")) {
      inComment = !trimmed.includes("-->");
      continue;
    }
    if (inComment) {
      if (trimmed.includes("-->")) {
        inComment = false;
      }
      continue;
    }
    if (trimmed.length === 0) {
      if (para.length > 0) {
        break;
      }
      continue;
    }
    if (
      trimmed.startsWith("#") ||
      trimmed.startsWith("- ") ||
      trimmed.startsWith("* ")
    ) {
      if (para.length > 0) {
        break;
      }
      continue;
    }
    para.push(trimmed);
  }

  return para.length > 0
    ? para.join(" ").slice(0, 180)
    : "(no summary paragraph)";
}

export function extractFileDescription(relPath: string, text: string): string {
  if (baseName(relPath) === MEMORY_INDEX_FILENAME) {
    return extractFirstProseParagraph(text);
  }
  const parsed = parseFrontmatter(text);
  const desc = parsed.metadata?.description?.trim();
  if (desc) {
    return desc;
  }
  return extractFirstProseParagraph(parsed.body);
}
