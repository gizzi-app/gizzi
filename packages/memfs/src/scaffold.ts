import {
  MEMFS_SCHEMA_VERSION,
  SCAFFOLD_MAX_CORE_CHARS,
  SCAFFOLD_MAX_DEPTH,
  SCAFFOLD_MAX_FILE_CHARS,
} from "./config.ts";
import { syncMemoryIndexes } from "./index-sync.ts";
import { MEMFS_CONFIG_PATH } from "./paths.ts";
import type { MemoryTree, ScaffoldOptions } from "./types.ts";

/**
 * Build a clean, valid MemFS v2 starter repository tree for the `init` tool.
 * Uses `README.markdown` (not `README.md`) so root `*.md` stays reserved for core memory.
 */
export function buildInitScaffold(options: ScaffoldOptions = {}): MemoryTree {
  const repoLabel = options.repoName?.trim() || "agent-memory";
  const includeReadme = options.includeReadme !== false;

  const configJson = `${JSON.stringify(
    {
      version: MEMFS_SCHEMA_VERSION,
      maxCoreMemoryCharacters: SCAFFOLD_MAX_CORE_CHARS,
      maxFileCharacters: SCAFFOLD_MAX_FILE_CHARS,
      maxDepth: SCAFFOLD_MAX_DEPTH,
      fileCharacterLimits: [],
      readOnlyFiles: [],
    },
    null,
    2,
  )}\n`;

  const tree: Record<string, string> = {
    [MEMFS_CONFIG_PATH]: configJson,
    "MEMORY.md": [
      "Check deferred memory before answering from assumption whenever a conversation mentions a specific repository, architecture decision, tool playbook, or past convention.",
      "",
      "<!-- MEMFS_INDEX_START -->",
      "<!-- MEMFS_INDEX_END -->",
      "",
    ].join("\n"),
    "human.md": [
      "---",
      "name: human",
      "description: Who the user is, how they think, and how they want to work together.",
      "---",
      "",
      "- Populate durable preferences during initial bootstrap and refine them in place as patterns emerge.",
      "",
    ].join("\n"),
    "persona.md": [
      "---",
      "name: persona",
      "description: Agent identity, communication posture, and core engineering principles.",
      "---",
      "",
      "- Lead with the answer and verify claims against the running system before asserting them.",
      "- Keep core memory sharp by refining existing principles rather than appending logs; move subject detail to deferred memory.",
      "",
    ].join("\n"),
    "workflow.md": [
      "---",
      "name: workflow",
      "description: Cross-project git, PR, commit signing, and review conventions.",
      "---",
      "",
      "- Preview memory edits with dry_run before committing and keep every commit focused on one durable learning.",
      "",
    ].join("\n"),
    "decisions/MEMORY.md": [
      "Architectural and cross-cutting design decisions (ADRs). Open before revisiting settled tradeoffs or designing systems that overlap prior choices.",
      "",
      "<!-- MEMFS_INDEX_START -->",
      "<!-- MEMFS_INDEX_END -->",
      "",
    ].join("\n"),
    "projects/MEMORY.md": [
      "Codebase architecture, conventions, build quirks, and gotchas per repository. Open a project file or subdirectory whenever working inside that repository.",
      "",
      "<!-- MEMFS_INDEX_START -->",
      "<!-- MEMFS_INDEX_END -->",
      "",
    ].join("\n"),
    "reference/MEMORY.md": [
      "Deep domain knowledge, debugging playbooks, and external system notes. Open when a task touches a recurring tool, protocol, or infrastructure detail.",
      "",
      "<!-- MEMFS_INDEX_START -->",
      "<!-- MEMFS_INDEX_END -->",
      "",
    ].join("\n"),
  };

  if (includeReadme) {
    tree["README.markdown"] = [
      `# ${repoLabel}`,
      "",
      "Git-backed agent memory repository following the Letta MemFS v2 layout.",
      "",
      "- Root `*.md` files (except `MEMORY.md`) are core memory loaded at session boot.",
      "- `MEMORY.md` routes to deferred memory subdirectories (`decisions/`, `projects/`, `reference/`).",
      "- `skills/` is reserved for canonical Agent Skills and is exempt from memory limits and indexing.",
      "",
    ].join("\n");
  }

  return syncMemoryIndexes(tree).nextTree;
}
