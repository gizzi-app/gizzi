export const MAX_GLOB_LENGTH = 512;

export interface CompiledGlob {
  readonly test: (relPath: string) => boolean;
}

type GlobState =
  | { readonly kind: "literal"; readonly ch: string; readonly next: number }
  | { readonly kind: "question"; readonly next: number }
  | { readonly kind: "star"; readonly next: number }
  | { readonly kind: "doubleStar"; readonly next: number }
  | {
      readonly kind: "doubleStarSlashEntry";
      readonly consume: number;
      readonly next: number;
    }
  | { readonly kind: "doubleStarSlashConsume"; readonly next: number }
  | { readonly kind: "accept" };

// Collapse redundant consecutive wildcards (`***` -> `**`, repeated `**/`)
// without altering Letta glob semantics, keeping the NFA compact.
function simplifyGlob(pattern: string): string {
  let simplified = pattern.replace(/\*{3,}/g, "**");
  let prev = "";
  while (simplified !== prev) {
    prev = simplified;
    simplified = simplified.replace(/\*\*\/\*\*\//g, "**/");
  }
  return simplified;
}

// Compile a repo-relative glob into a guaranteed linear-time O(|pattern| * |path|) NFA
// using Letta Code MemFS v2 semantics:
// - `*` and `?` never cross `/`
// - `**/` matches zero or more directories
// - bare `**` matches anything, including `/`
export function compileGlob(pattern: string): CompiledGlob {
  if (pattern.length > MAX_GLOB_LENGTH) {
    throw new RangeError(
      `Glob pattern exceeds maximum length (${MAX_GLOB_LENGTH}): ${pattern.slice(0, 64)}...`,
    );
  }

  const normalized = simplifyGlob(pattern);
  const states: GlobState[] = [];
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === undefined) {
      break;
    }
    const id = states.length;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          states.push({
            kind: "doubleStarSlashEntry",
            consume: id + 1,
            next: id + 2,
          });
          states.push({
            kind: "doubleStarSlashConsume",
            next: id + 2,
          });
          i += 3;
          continue;
        }
        states.push({ kind: "doubleStar", next: id + 1 });
        i += 2;
        continue;
      }
      states.push({ kind: "star", next: id + 1 });
      i += 1;
      continue;
    }

    if (ch === "?") {
      states.push({ kind: "question", next: id + 1 });
      i += 1;
      continue;
    }

    states.push({ kind: "literal", ch, next: id + 1 });
    i += 1;
  }

  const acceptId = states.length;
  states.push({ kind: "accept" });

  // All epsilon edges point strictly forward (target > s), so one forward pass
  // computes the exact transitive epsilon closure in O(states.length).
  const expandEpsilon = (active: Uint8Array): void => {
    for (let s = 0; s < acceptId; s += 1) {
      if (active[s] === 0) {
        continue;
      }
      const st = states[s];
      if (st === undefined) {
        continue;
      }
      if (st.kind === "star" || st.kind === "doubleStar") {
        active[st.next] = 1;
      } else if (st.kind === "doubleStarSlashEntry") {
        active[st.consume] = 1;
        active[st.next] = 1;
      }
    }
  };

  const test = (relPath: string): boolean => {
    let curr = new Uint8Array(states.length);
    let next = new Uint8Array(states.length);
    curr[0] = 1;
    expandEpsilon(curr);

    for (let p = 0; p < relPath.length; p += 1) {
      const ch = relPath[p];
      if (ch === undefined) {
        break;
      }
      next.fill(0);
      let anyActive = false;

      for (let s = 0; s < acceptId; s += 1) {
        if (curr[s] === 0) {
          continue;
        }
        const st = states[s];
        if (st === undefined) {
          continue;
        }
        switch (st.kind) {
          case "literal":
            if (ch === st.ch) {
              next[st.next] = 1;
              anyActive = true;
            }
            break;
          case "question":
            if (ch !== "/") {
              next[st.next] = 1;
              anyActive = true;
            }
            break;
          case "star":
            if (ch !== "/") {
              next[s] = 1;
              anyActive = true;
            }
            break;
          case "doubleStar":
            next[s] = 1;
            anyActive = true;
            break;
          case "doubleStarSlashConsume":
            next[s] = 1;
            if (ch === "/") {
              next[st.next] = 1;
            }
            anyActive = true;
            break;
          case "doubleStarSlashEntry":
          case "accept":
            break;
        }
      }

      if (!anyActive) {
        return false;
      }

      expandEpsilon(next);
      const swap = curr;
      curr = next;
      next = swap;
    }

    return curr[acceptId] === 1;
  };

  return { test };
}

export function matchGlob(relPath: string, pattern: string): boolean {
  return compileGlob(pattern).test(relPath);
}
