import { loadConfig } from "./config.ts";
import { generateUnifiedDiff } from "./diff.ts";
import { runDoctor } from "./doctor.ts";
import { syncMemoryIndexes } from "./index-sync.ts";
import { cloneTree, isForbiddenWritePath, normalizeRelPath } from "./paths.ts";
import type {
  CommitPlanInput,
  CommitPlanResult,
  FileWrite,
  MemoryTree,
} from "./types.ts";

/**
 * Plan and validate an atomic MemFS v2 commit over an immutable `baseTree`.
 * Used for both `commit(dry_run=true)` previews and real commits:
 * - Validates path safety, forbidden paths, duplicate/conflicting paths, `readOnlyFiles`, and `allowConfigChange`
 * - Applies writes and deletions immutably
 * - Auto-updates `MEMORY.md` signpost indexes (unless `autoIndex === false`)
 * - Audits the resulting tree with `runDoctor()`
 * - Produces exact minimal `additions`/`deletions` and a unified diff preview
 */
export function planCommit(
  baseTree: MemoryTree,
  input: CommitPlanInput,
): CommitPlanResult {
  const { config: baseConfig } = loadConfig(baseTree);
  const inputErrors: string[] = [];
  const writeMap = new Map<string, string>();
  const deleteSet = new Set<string>();

  for (const write of input.writes ?? []) {
    const normalized = normalizeRelPath(write.path);
    if (normalized === null) {
      inputErrors.push(`Invalid write path: ${JSON.stringify(write.path)}`);
      continue;
    }
    if (isForbiddenWritePath(normalized)) {
      inputErrors.push(`${normalized}: path is forbidden for MemFS commits.`);
      continue;
    }
    if (writeMap.has(normalized)) {
      inputErrors.push(`${normalized}: duplicate write path in single commit.`);
      continue;
    }
    writeMap.set(normalized, write.content);
  }

  for (const rawDel of input.deletions ?? []) {
    const normalized = normalizeRelPath(rawDel);
    if (normalized === null) {
      inputErrors.push(`Invalid deletion path: ${JSON.stringify(rawDel)}`);
      continue;
    }
    if (isForbiddenWritePath(normalized)) {
      inputErrors.push(`${normalized}: path is forbidden for MemFS commits.`);
      continue;
    }
    if (deleteSet.has(normalized)) {
      inputErrors.push(
        `${normalized}: duplicate deletion path in single commit.`,
      );
      continue;
    }
    if (writeMap.has(normalized)) {
      inputErrors.push(
        `${normalized}: cannot both write and delete the same path in a single commit.`,
      );
      continue;
    }
    deleteSet.add(normalized);
  }

  // Apply explicit writes and deletions onto a fresh null-prototype copy
  const staged = cloneTree(baseTree);
  for (const [path, content] of writeMap.entries()) {
    staged[path] = content;
  }
  for (const path of deleteSet) {
    delete staged[path];
  }

  const allowConfigChange = input.allowConfigChange === true;
  const autoIndex = input.autoIndex !== false;

  // Auto-update MEMORY.md index signposts while respecting readOnlyFiles
  const { config: stagedConfig } = loadConfig(staged);
  let nextTree: MemoryTree = staged;
  let autoIndexedPaths: readonly string[] = [];

  if (autoIndex) {
    const effectiveSkipConfig = allowConfigChange ? stagedConfig : baseConfig;
    const synced = syncMemoryIndexes(staged, effectiveSkipConfig);
    nextTree = synced.nextTree;
    autoIndexedPaths = synced.updatedPaths;
  }

  // Compute minimal effective additions & deletions against baseTree
  const additions: FileWrite[] = [];
  const deletions: string[] = [];
  const allPaths = new Set<string>([
    ...Object.keys(baseTree),
    ...Object.keys(nextTree),
  ]);
  const sortedPaths = [...allPaths].sort();

  for (const path of sortedPaths) {
    const before = Object.hasOwn(baseTree, path) ? baseTree[path] : undefined;
    const after = Object.hasOwn(nextTree, path) ? nextTree[path] : undefined;
    if (before === after) {
      continue;
    }
    if (after !== undefined) {
      additions.push({ path, content: after });
    } else if (before !== undefined) {
      deletions.push(path);
    }
  }

  // Track every explicitly requested path AND every effective path for readOnlyFiles / config guards
  const touchedSet = new Set<string>([
    ...writeMap.keys(),
    ...deleteSet,
    ...additions.map((a) => a.path),
    ...deletions,
  ]);
  const doctor = runDoctor(nextTree, {
    touchedPaths: [...touchedSet].sort(),
    allowConfigChange,
    baseConfig,
  });

  // Build combined unified diff in deterministic path order
  const diffChunks: string[] = [];
  for (const path of sortedPaths) {
    const before = Object.hasOwn(baseTree, path) ? baseTree[path] : undefined;
    const after = Object.hasOwn(nextTree, path) ? nextTree[path] : undefined;
    if (before === after) {
      continue;
    }
    const chunk = generateUnifiedDiff(path, before ?? null, after ?? null);
    if (chunk.length > 0) {
      diffChunks.push(chunk);
    }
  }

  const errors = [...inputErrors, ...doctor.errors];
  return {
    ok: errors.length === 0,
    errors,
    doctor,
    additions,
    deletions,
    autoIndexedPaths,
    unifiedDiff: diffChunks.join("\n"),
    nextTree,
  };
}
