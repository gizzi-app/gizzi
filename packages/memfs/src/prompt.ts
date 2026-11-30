import { parseFrontmatter } from "./frontmatter.ts";
import { iterMemoryFiles, listTopLevelDeferredDirs } from "./index-sync.ts";
import { MEMORY_INDEX_FILENAME, stemName } from "./paths.ts";
import type { MemoryTree } from "./types.ts";

function sanitizeXmlTagName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "-");
  if (cleaned.length === 0 || !/^[A-Za-z_]/.test(cleaned)) {
    return `memory-${cleaned || "block"}`;
  }
  return cleaned;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Render core memory blocks and deferred-memory routing table in exact Letta MemFS v2 XML format:
 * `<human>`, `<persona>`, `<workflow>`, ..., followed by `<memory> ... <deferred-memory>`.
 */
export function renderBootPrompt(tree: MemoryTree): string {
  const { rootFiles } = iterMemoryFiles(tree);
  const blocks: string[] = [];

  for (const relPath of rootFiles) {
    if (relPath === MEMORY_INDEX_FILENAME) {
      continue;
    }
    const text = tree[relPath] ?? "";
    const parsed = parseFrontmatter(text);
    const tag = sanitizeXmlTagName(stemName(relPath));
    const description = parsed.metadata?.description?.trim() ?? "";
    const body = parsed.body.trim();

    const blockLines: string[] = [`<${tag}>`];
    if (description.length > 0) {
      blockLines.push(`<description>${description}</description>`);
    }
    if (body.length > 0) {
      blockLines.push(body);
    }
    blockLines.push(`</${tag}>`);
    blocks.push(blockLines.join("\n"));
  }

  const memLines: string[] = ["<memory>"];
  if (Object.hasOwn(tree, MEMORY_INDEX_FILENAME)) {
    const trimmed = (tree[MEMORY_INDEX_FILENAME] ?? "").trim();
    if (trimmed.length > 0) {
      memLines.push(trimmed);
    }
  }

  const deferredDirs = listTopLevelDeferredDirs(tree);
  memLines.push("<deferred-memory>");
  for (const dir of deferredDirs) {
    const dirAttr = escapeXmlAttr(`${dir}/`);
    const idxAttr = escapeXmlAttr(`${dir}/${MEMORY_INDEX_FILENAME}`);
    memLines.push(`  <directory path="${dirAttr}" index="${idxAttr}" />`);
  }
  memLines.push("</deferred-memory>");
  memLines.push("</memory>");
  blocks.push(memLines.join("\n"));

  return blocks.join("\n\n");
}
