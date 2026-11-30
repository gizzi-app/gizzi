interface DiffLine {
  readonly text: string;
  readonly hasNewline: boolean;
}

type DiffOpKind = "equal" | "delete" | "insert";

interface DiffOp {
  readonly kind: DiffOpKind;
  readonly text: string;
  readonly hasNewline: boolean;
}

const MAX_LCS_CELLS = 2_000_000;
const CONTEXT_LINES = 3;

function splitForDiff(text: string): DiffLine[] {
  if (text.length === 0) {
    return [];
  }
  const endsWithNewline = text.endsWith("\n");
  const body = endsWithNewline ? text.slice(0, -1) : text;
  const rawLines = body.split("\n");
  return rawLines.map((line, index) => ({
    text: line,
    hasNewline: index < rawLines.length - 1 || endsWithNewline,
  }));
}

function linesEqual(a: DiffLine | undefined, b: DiffLine | undefined): boolean {
  if (a === undefined || b === undefined) {
    return false;
  }
  return a.text === b.text && a.hasNewline === b.hasNewline;
}

function diffLines(
  oldLines: readonly DiffLine[],
  newLines: readonly DiffLine[],
): DiffOp[] {
  // Trim identical prefix and suffix (including EOF newline state) to keep DP tiny
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && linesEqual(oldLines[prefix], newLines[prefix])) {
    prefix += 1;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    linesEqual(oldLines[oldEnd - 1], newLines[newEnd - 1])
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    const line = oldLines[i];
    if (line !== undefined) {
      ops.push({ kind: "equal", text: line.text, hasNewline: line.hasNewline });
    }
  }

  const midOld = oldLines.slice(prefix, oldEnd);
  const midNew = newLines.slice(prefix, newEnd);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0) {
    for (const line of midNew) {
      ops.push({
        kind: "insert",
        text: line.text,
        hasNewline: line.hasNewline,
      });
    }
  } else if (n === 0) {
    for (const line of midOld) {
      ops.push({
        kind: "delete",
        text: line.text,
        hasNewline: line.hasNewline,
      });
    }
  } else if (m * n > MAX_LCS_CELLS) {
    // Bounded fallback for very large files to protect Worker isolate memory/CPU
    for (const line of midOld) {
      ops.push({
        kind: "delete",
        text: line.text,
        hasNewline: line.hasNewline,
      });
    }
    for (const line of midNew) {
      ops.push({
        kind: "insert",
        text: line.text,
        hasNewline: line.hasNewline,
      });
    }
  } else {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const a = midOld[i];
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (linesEqual(a, midNew[j])) {
          dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRowOffset + j] ?? 0;
          const right = dp[rowOffset + j + 1] ?? 0;
          dp[rowOffset + j] = Math.max(down, right);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      const oldLine = midOld[i];
      const newLine = midNew[j];
      if (
        oldLine !== undefined &&
        newLine !== undefined &&
        linesEqual(oldLine, newLine)
      ) {
        ops.push({
          kind: "equal",
          text: oldLine.text,
          hasNewline: oldLine.hasNewline,
        });
        i += 1;
        j += 1;
      } else if (
        (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)
      ) {
        if (oldLine !== undefined) {
          ops.push({
            kind: "delete",
            text: oldLine.text,
            hasNewline: oldLine.hasNewline,
          });
        }
        i += 1;
      } else {
        if (newLine !== undefined) {
          ops.push({
            kind: "insert",
            text: newLine.text,
            hasNewline: newLine.hasNewline,
          });
        }
        j += 1;
      }
    }
    while (i < m) {
      const oldLine = midOld[i];
      if (oldLine !== undefined) {
        ops.push({
          kind: "delete",
          text: oldLine.text,
          hasNewline: oldLine.hasNewline,
        });
      }
      i += 1;
    }
    while (j < n) {
      const newLine = midNew[j];
      if (newLine !== undefined) {
        ops.push({
          kind: "insert",
          text: newLine.text,
          hasNewline: newLine.hasNewline,
        });
      }
      j += 1;
    }
  }

  for (let i = oldEnd; i < oldLines.length; i += 1) {
    const line = oldLines[i];
    if (line !== undefined) {
      ops.push({ kind: "equal", text: line.text, hasNewline: line.hasNewline });
    }
  }

  return ops;
}

function formatRange(start: number, count: number): string {
  if (count === 1) {
    return `${start}`;
  }
  return `${start},${count}`;
}

function formatDiffPath(prefix: "a" | "b", relPath: string): string {
  const full = `${prefix}/${relPath}`;
  if (!/[\s"\\]/.test(full)) {
    return full;
  }
  const escaped = full.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Generate a standard Git-compatible unified diff for a single file without invoking external `git`/`diff`.
 * Preserves empty-file creation/deletion mode headers, EOF newline changes, and trailing patch newlines.
 * Returns `""` when `oldText === newText`.
 */
export function generateUnifiedDiff(
  path: string,
  oldText: string | null,
  newText: string | null,
): string {
  if (oldText === newText) {
    return "";
  }

  const aPath = formatDiffPath("a", path);
  const bPath = formatDiffPath("b", path);
  const gitHeader: string[] = [`diff --git ${aPath} ${bPath}`];
  if (oldText === null) {
    gitHeader.push("new file mode 100644");
  } else if (newText === null) {
    gitHeader.push("deleted file mode 100644");
  }

  const oldLabel = oldText === null ? "/dev/null" : aPath;
  const newLabel = newText === null ? "/dev/null" : bPath;

  const oldLines = oldText === null ? [] : splitForDiff(oldText);
  const newLines = newText === null ? [] : splitForDiff(newText);

  const ops = diffLines(oldLines, newLines);

  // Track 1-based line numbers for each op so we can form minimal hunks
  const indexed = ops.map((op) => ({ ...op, oldLineNo: 0, newLineNo: 0 }));
  let oldCursor = 1;
  let newCursor = 1;
  for (const item of indexed) {
    item.oldLineNo = oldCursor;
    item.newLineNo = newCursor;
    if (item.kind === "equal") {
      oldCursor += 1;
      newCursor += 1;
    } else if (item.kind === "delete") {
      oldCursor += 1;
    } else {
      newCursor += 1;
    }
  }

  const changedIndices: number[] = [];
  for (let i = 0; i < indexed.length; i += 1) {
    if (indexed[i]?.kind !== "equal") {
      changedIndices.push(i);
    }
  }

  const firstChanged = changedIndices[0];
  if (firstChanged === undefined) {
    return `${gitHeader.join("\n")}\n`;
  }

  const header = [...gitHeader, `--- ${oldLabel}`, `+++ ${newLabel}`];

  // Group changed indices into hunks separated by more than 2 * CONTEXT_LINES equal lines
  const hunkRanges: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, firstChanged - CONTEXT_LINES);
  let hunkEnd = Math.min(indexed.length - 1, firstChanged + CONTEXT_LINES);

  for (let c = 1; c < changedIndices.length; c += 1) {
    const idx = changedIndices[c];
    if (idx === undefined) {
      continue;
    }
    const nextStart = Math.max(0, idx - CONTEXT_LINES);
    const nextEnd = Math.min(indexed.length - 1, idx + CONTEXT_LINES);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd;
    } else {
      hunkRanges.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunkRanges.push({ start: hunkStart, end: hunkEnd });

  const out: string[] = [...header];
  for (const range of hunkRanges) {
    const slice = indexed.slice(range.start, range.end + 1);
    const first = slice[0];
    if (first === undefined) {
      continue;
    }
    let oldCount = 0;
    let newCount = 0;
    for (const item of slice) {
      if (item.kind !== "insert") {
        oldCount += 1;
      }
      if (item.kind !== "delete") {
        newCount += 1;
      }
    }

    const oldStart =
      oldCount === 0 ? Math.max(0, first.oldLineNo - 1) : first.oldLineNo;
    const newStart =
      newCount === 0 ? Math.max(0, first.newLineNo - 1) : first.newLineNo;
    out.push(
      `@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`,
    );

    for (const item of slice) {
      const prefix =
        item.kind === "equal" ? " " : item.kind === "delete" ? "-" : "+";
      out.push(`${prefix}${item.text}`);
      if (!item.hasNewline) {
        out.push("\\ No newline at end of file");
      }
    }
  }

  return `${out.join("\n")}\n`;
}
