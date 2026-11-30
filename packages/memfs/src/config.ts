import { MAX_GLOB_LENGTH, matchGlob } from "./glob.ts";
import { MEMFS_CONFIG_PATH } from "./paths.ts";
import type { FileCharacterLimit, MemfsConfig, MemoryTree } from "./types.ts";

export const MEMFS_SCHEMA_VERSION = 1 as const;
export const MEMFS_LAYOUT_VERSION = 2 as const;

// Letta MemFS v2 defaults when .memfs.config.json is absent
export const LETTA_DEFAULT_MAX_CORE_CHARS = 65_536;
export const LETTA_DEFAULT_MAX_FILE_CHARS = 20_000;
export const LETTA_DEFAULT_MAX_DEPTH = 2;

// Tighter scaffolded limits written by init
export const SCAFFOLD_MAX_CORE_CHARS = 12_000;
export const SCAFFOLD_MAX_FILE_CHARS = 8_000;
export const SCAFFOLD_MAX_DEPTH = 2;

export const DEFAULT_TARGET_MAX_FILES = 25;
export const DEFAULT_MAX_DIR_ENTRIES = 10;
export const DEFAULT_REPO_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB soft cap

export const LETTA_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "version",
  "maxDepth",
  "maxFileCharacters",
  "maxCoreMemoryCharacters",
  "fileCharacterLimits",
  "readOnlyFiles",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isUsableGlobPattern(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_GLOB_LENGTH
  );
}

export function normalizeFileCharacterLimits(
  raw: unknown,
): FileCharacterLimit[] {
  if (Array.isArray(raw)) {
    const out: FileCharacterLimit[] = [];
    for (const item of raw) {
      if (!isPlainRecord(item) || !isUsableGlobPattern(item.pattern)) {
        continue;
      }
      const maxChars = item.maxCharacters;
      if (maxChars === null) {
        out.push({ pattern: item.pattern, maxCharacters: null });
      } else if (isPositiveInt(maxChars)) {
        out.push({ pattern: item.pattern, maxCharacters: maxChars });
      }
    }
    return out;
  }

  // Legacy { glob: limit } object form accepted gracefully for read-only loading (flagged by validateConfigSchema)
  if (isPlainRecord(raw)) {
    const out: FileCharacterLimit[] = [];
    for (const [pattern, limit] of Object.entries(raw)) {
      if (!isUsableGlobPattern(pattern)) {
        continue;
      }
      if (limit === null) {
        out.push({ pattern, maxCharacters: null });
      } else if (isPositiveInt(limit)) {
        out.push({ pattern, maxCharacters: limit });
      }
    }
    return out;
  }

  return [];
}

export function defaultConfig(): MemfsConfig {
  return {
    version: MEMFS_SCHEMA_VERSION,
    maxCoreMemoryCharacters: LETTA_DEFAULT_MAX_CORE_CHARS,
    maxFileCharacters: LETTA_DEFAULT_MAX_FILE_CHARS,
    maxDepth: LETTA_DEFAULT_MAX_DEPTH,
    fileCharacterLimits: [],
    readOnlyFiles: [],
  };
}

/**
 * Validate raw `.memfs.config.json` text against the strict Letta Code commit schema.
 */
export function validateConfigSchema(rawText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [`${MEMFS_CONFIG_PATH}: invalid JSON (${message})`];
  }

  if (!isPlainRecord(parsed)) {
    return [`${MEMFS_CONFIG_PATH}: expected a JSON object`];
  }

  const errors: string[] = [];

  for (const key of Object.keys(parsed).sort()) {
    if (!LETTA_CONFIG_KEYS.has(key)) {
      errors.push(
        `${MEMFS_CONFIG_PATH}: unknown field '${key}' (Letta Code rejects it)`,
      );
    }
  }

  if (parsed.version !== MEMFS_SCHEMA_VERSION) {
    errors.push(
      `${MEMFS_CONFIG_PATH}: "version" must be ${MEMFS_SCHEMA_VERSION} (Letta Code rejects commits otherwise)`,
    );
  }

  if (
    parsed.maxCoreMemoryCharacters !== undefined &&
    !isPositiveInt(parsed.maxCoreMemoryCharacters)
  ) {
    errors.push(
      `${MEMFS_CONFIG_PATH}: "maxCoreMemoryCharacters" must be a positive integer`,
    );
  }

  if (
    parsed.maxFileCharacters !== undefined &&
    !isPositiveInt(parsed.maxFileCharacters)
  ) {
    errors.push(
      `${MEMFS_CONFIG_PATH}: "maxFileCharacters" must be a positive integer`,
    );
  }

  if (parsed.maxDepth !== undefined && !isNonNegativeInt(parsed.maxDepth)) {
    errors.push(
      `${MEMFS_CONFIG_PATH}: "maxDepth" must be a non-negative integer`,
    );
  }

  if (parsed.fileCharacterLimits !== undefined) {
    if (!Array.isArray(parsed.fileCharacterLimits)) {
      errors.push(
        `${MEMFS_CONFIG_PATH}: "fileCharacterLimits" must be an array of {"pattern", "maxCharacters"} objects`,
      );
    } else {
      for (let i = 0; i < parsed.fileCharacterLimits.length; i += 1) {
        const entry = parsed.fileCharacterLimits[i];
        if (!isPlainRecord(entry)) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: fileCharacterLimits[${i}] must be an object`,
          );
          continue;
        }
        const entryKeys = Object.keys(entry).filter(
          (k) => k !== "pattern" && k !== "maxCharacters",
        );
        if (entryKeys.length > 0) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: fileCharacterLimits[${i}] contains unknown field(s): ${entryKeys.sort().join(", ")}`,
          );
        }
        if (
          typeof entry.pattern !== "string" ||
          entry.pattern.trim().length === 0
        ) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: fileCharacterLimits[${i}].pattern must be a non-empty string`,
          );
        } else if (entry.pattern.length > MAX_GLOB_LENGTH) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: fileCharacterLimits[${i}].pattern exceeds maximum glob length (${MAX_GLOB_LENGTH})`,
          );
        }
        if (
          entry.maxCharacters !== null &&
          !isPositiveInt(entry.maxCharacters)
        ) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: fileCharacterLimits[${i}].maxCharacters must be a positive integer or null`,
          );
        }
      }
    }
  }

  if (parsed.readOnlyFiles !== undefined) {
    if (!Array.isArray(parsed.readOnlyFiles)) {
      errors.push(
        `${MEMFS_CONFIG_PATH}: "readOnlyFiles" must be an array of glob strings`,
      );
    } else {
      for (let i = 0; i < parsed.readOnlyFiles.length; i += 1) {
        const pat = parsed.readOnlyFiles[i];
        if (typeof pat !== "string" || pat.trim().length === 0) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: readOnlyFiles[${i}] must be a non-empty string`,
          );
        } else if (pat.length > MAX_GLOB_LENGTH) {
          errors.push(
            `${MEMFS_CONFIG_PATH}: readOnlyFiles[${i}] exceeds maximum glob length (${MAX_GLOB_LENGTH})`,
          );
        }
      }
    }
  }

  return errors;
}

export function loadConfig(tree: MemoryTree): {
  config: MemfsConfig;
  errors: string[];
} {
  if (!Object.hasOwn(tree, MEMFS_CONFIG_PATH)) {
    return { config: defaultConfig(), errors: [] };
  }
  const rawText = tree[MEMFS_CONFIG_PATH];
  if (rawText === undefined) {
    return { config: defaultConfig(), errors: [] };
  }

  const errors = validateConfigSchema(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { config: defaultConfig(), errors };
  }

  if (!isPlainRecord(parsed)) {
    return { config: defaultConfig(), errors };
  }

  const base = defaultConfig();
  const readOnlyFiles = Array.isArray(parsed.readOnlyFiles)
    ? parsed.readOnlyFiles.filter(isUsableGlobPattern)
    : [];

  const config: MemfsConfig = {
    version: typeof parsed.version === "number" ? parsed.version : base.version,
    maxCoreMemoryCharacters: isPositiveInt(parsed.maxCoreMemoryCharacters)
      ? parsed.maxCoreMemoryCharacters
      : base.maxCoreMemoryCharacters,
    maxFileCharacters: isPositiveInt(parsed.maxFileCharacters)
      ? parsed.maxFileCharacters
      : base.maxFileCharacters,
    maxDepth: isNonNegativeInt(parsed.maxDepth)
      ? parsed.maxDepth
      : base.maxDepth,
    fileCharacterLimits: normalizeFileCharacterLimits(
      parsed.fileCharacterLimits,
    ),
    readOnlyFiles,
  };

  return { config, errors };
}

/**
 * Resolve effective file character cap for `relPath`:
 * first matching `fileCharacterLimits` glob wins (`null` removes cap); falls back to `maxFileCharacters`.
 */
export function effectiveFileCharLimit(
  relPath: string,
  config: MemfsConfig,
): number | null {
  for (const override of config.fileCharacterLimits) {
    if (override.pattern.length > MAX_GLOB_LENGTH) {
      continue;
    }
    if (matchGlob(relPath, override.pattern)) {
      return override.maxCharacters;
    }
  }
  return config.maxFileCharacters;
}

export function isReadOnlyPath(relPath: string, config: MemfsConfig): boolean {
  return config.readOnlyFiles.some(
    (pattern) =>
      pattern.length <= MAX_GLOB_LENGTH && matchGlob(relPath, pattern),
  );
}
