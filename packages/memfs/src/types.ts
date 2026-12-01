/**
 * Immutable snapshot of repository files keyed by normalized repo-relative POSIX path.
 * Example keys: `"MEMORY.md"`, `"human.md"`, `"projects/acme.md"`, `"skills/git/SKILL.md"`.
 */
export type MemoryTree = Readonly<Record<string, string>>;

export interface FileCharacterLimit {
  readonly pattern: string;
  readonly maxCharacters: number | null;
}

export interface MemfsConfig {
  readonly version: number;
  readonly maxCoreMemoryCharacters: number;
  readonly maxFileCharacters: number;
  readonly maxDepth: number;
  readonly fileCharacterLimits: readonly FileCharacterLimit[];
  readonly readOnlyFiles: readonly string[];
}

export interface ParsedFrontmatter {
  readonly metadata: Readonly<Record<string, string>> | null;
  readonly body: string;
  readonly error: string | null;
}

export interface DoctorOptions {
  /** Paths added, modified, or deleted in a proposed commit. */
  readonly touchedPaths?: readonly string[];
  /** Explicit opt-in required to modify or delete `.memfs.config.json`. */
  readonly allowConfigChange?: boolean;
  /** Base config before proposed edits (used to prevent bypassing readOnlyFiles in the same commit). */
  readonly baseConfig?: MemfsConfig;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly config: MemfsConfig;
  readonly rootChars: number;
  readonly rootMaxChars: number;
  readonly rootTokensEst: number;
  readonly rootFileCount: number;
  readonly contentFileCount: number;
  readonly totalBytes: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly info: readonly string[];
}

export interface FileWrite {
  readonly path: string;
  readonly content: string;
}

export interface CommitPlanInput {
  readonly writes?: readonly FileWrite[];
  readonly deletions?: readonly string[];
  /** Auto-update `MEMORY.md` signpost blocks when memory files/directories change (default: `true`). */
  readonly autoIndex?: boolean;
  /** Explicit opt-in required when `.memfs.config.json` is written or deleted (default: `false`). */
  readonly allowConfigChange?: boolean;
}

export interface CommitPlanResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly doctor: DoctorReport;
  readonly additions: readonly FileWrite[];
  readonly deletions: readonly string[];
  readonly autoIndexedPaths: readonly string[];
  readonly unifiedDiff: string;
  readonly nextTree: MemoryTree;
}

export type TreeEntryKind =
  | "core"
  | "deferred"
  | "index"
  | "skill"
  | "config"
  | "other";

export interface ListOptions {
  readonly prefix?: string;
  readonly includeSkills?: boolean;
  readonly includeHidden?: boolean;
}

export interface ListEntry {
  readonly path: string;
  readonly kind: TreeEntryKind;
  readonly depth: number;
  readonly chars: number;
  readonly bytes: number;
  readonly description: string | null;
}

export interface SearchOptions {
  readonly query: string;
  readonly regex?: boolean;
  readonly caseSensitive?: boolean;
  readonly prefix?: string;
  readonly includeSkills?: boolean;
  readonly maxMatches?: number;
}

export interface SearchMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
}

export interface SearchResult {
  readonly matches: readonly SearchMatch[];
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface ScaffoldOptions {
  readonly repoName?: string;
  readonly includeReadme?: boolean;
}
