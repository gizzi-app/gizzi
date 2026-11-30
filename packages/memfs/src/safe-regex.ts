export const MAX_REGEX_LENGTH = 256;
export const MAX_NFA_STATES = 1024;
export const MAX_REPEAT_COUNT = 100;

type AnchorKind = "start" | "end" | "wordBoundary" | "nonWordBoundary";

type NfaState =
  | { readonly kind: "split"; out1: number; out2: number }
  | { readonly kind: "anchor"; readonly anchor: AnchorKind; out: number }
  | {
      readonly kind: "match";
      readonly test: (ch: string) => boolean;
      out: number;
    }
  | { readonly kind: "accept" };

interface Fragment {
  readonly start: number;
  readonly outs: number[];
}

export interface CompiledLinearRegex {
  readonly stateCount: number;
  /** Return 0-based leftmost match index in `line`, or `-1` when no match exists. */
  findFirstMatch(line: string): number;
}

export interface CompileRegexResult {
  readonly regex: CompiledLinearRegex | null;
  readonly error: string | null;
}

function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined || ch.length === 0) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string): boolean {
  return isDigit(ch) || isAsciiLetter(ch);
}

function hexDigitValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
}

const SINGLE_CHAR_WHITESPACE_RE = /^\s$/;

function isWhitespace(ch: string): boolean {
  return ch.length === 1 && SINGLE_CHAR_WHITESPACE_RE.test(ch);
}

function foldChar(ch: string): string {
  const lower = ch.toLowerCase();
  return lower === "ς" ? "σ" : lower;
}

function makeCharPredicate(
  ch: string,
  caseSensitive: boolean,
): (c: string) => boolean {
  if (caseSensitive) {
    return (c) => c === ch;
  }
  const folded = foldChar(ch);
  return (c) => foldChar(c) === folded;
}

function makeRangePredicate(
  start: string,
  end: string,
  caseSensitive: boolean,
): (c: string) => boolean {
  const lo = start.charCodeAt(0);
  const hi = end.charCodeAt(0);
  if (caseSensitive) {
    return (c) => {
      const code = c.charCodeAt(0);
      return code >= lo && code <= hi;
    };
  }
  return (c) => {
    const code = c.charCodeAt(0);
    if (code >= lo && code <= hi) {
      return true;
    }
    const lower = c.toLowerCase();
    if (lower.length === 1) {
      const lowerCode = lower.charCodeAt(0);
      if (lowerCode >= lo && lowerCode <= hi) {
        return true;
      }
    }
    const upper = c.toUpperCase();
    if (upper.length === 1) {
      const upperCode = upper.charCodeAt(0);
      if (upperCode >= lo && upperCode <= hi) {
        return true;
      }
    }
    return false;
  };
}

function makeShorthandPredicate(esc: string): ((c: string) => boolean) | null {
  switch (esc) {
    case "d":
      return isDigit;
    case "D":
      return (c) => !isDigit(c);
    case "w":
      return (c) => isWordChar(c);
    case "W":
      return (c) => !isWordChar(c);
    case "s":
      return isWhitespace;
    case "S":
      return (c) => !isWhitespace(c);
    default:
      return null;
  }
}

function unescapeControl(esc: string): string | null {
  switch (esc) {
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "f":
      return "\f";
    case "v":
      return "\v";
    default:
      return null;
  }
}

// AST nodes for safe regular expressions (no backreferences or lookarounds)
type AstNode =
  | { readonly type: "empty" }
  | { readonly type: "anchor"; readonly anchor: AnchorKind }
  | { readonly type: "char"; readonly test: (c: string) => boolean }
  | { readonly type: "concat"; readonly parts: readonly AstNode[] }
  | { readonly type: "alt"; readonly branches: readonly AstNode[] }
  | {
      readonly type: "repeat";
      readonly node: AstNode;
      readonly min: number;
      readonly max: number | null;
    };

class RegexParser {
  private pos = 0;

  constructor(
    private readonly pattern: string,
    private readonly caseSensitive: boolean,
  ) {}

  parse(): AstNode {
    const ast = this.parseAlternation();
    if (this.pos < this.pattern.length) {
      throw new SyntaxError(
        `Unexpected '${this.pattern[this.pos]}' at position ${this.pos}`,
      );
    }
    return ast;
  }

  private peek(): string | undefined {
    return this.pattern[this.pos];
  }

  private consume(): string {
    const ch = this.pattern[this.pos];
    if (ch === undefined) {
      throw new SyntaxError("Unexpected end of regular expression");
    }
    this.pos += 1;
    return ch;
  }

  private parseAlternation(): AstNode {
    const branches: AstNode[] = [this.parseConcat()];
    while (this.peek() === "|") {
      this.consume();
      branches.push(this.parseConcat());
    }
    return branches.length === 1
      ? (branches[0] ?? { type: "empty" })
      : { type: "alt", branches };
  }

  private parseConcat(): AstNode {
    const parts: AstNode[] = [];
    while (this.pos < this.pattern.length) {
      const ch = this.peek();
      if (ch === ")" || ch === "|") {
        break;
      }
      parts.push(this.parseQuantified());
    }
    if (parts.length === 0) {
      return { type: "empty" };
    }
    return parts.length === 1
      ? (parts[0] ?? { type: "empty" })
      : { type: "concat", parts };
  }

  private parseQuantified(): AstNode {
    let node = this.parseAtom();
    const ch = this.peek();
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      if (node.type === "anchor") {
        throw new SyntaxError(
          `Nothing to repeat before '${ch}' at position ${this.pos}`,
        );
      }
      if (ch === "*") {
        this.consume();
        this.consumeOptionalLazy();
        node = { type: "repeat", node, min: 0, max: null };
      } else if (ch === "+") {
        this.consume();
        this.consumeOptionalLazy();
        node = { type: "repeat", node, min: 1, max: null };
      } else if (ch === "?") {
        this.consume();
        this.consumeOptionalLazy();
        node = { type: "repeat", node, min: 0, max: 1 };
      } else {
        const { min, max } = this.parseBraceQuantifier();
        this.consumeOptionalLazy();
        node = { type: "repeat", node, min, max };
      }
      const next = this.peek();
      if (next === "*" || next === "+" || next === "?" || next === "{") {
        throw new SyntaxError(
          `Unexpected stacked quantifier '${next}' at position ${this.pos}`,
        );
      }
    }
    return node;
  }

  private consumeOptionalLazy(): void {
    if (this.peek() === "?") {
      this.consume();
    }
  }

  private parseBraceQuantifier(): { min: number; max: number | null } {
    const startPos = this.pos;
    this.consume(); // '{'
    const minStr = this.readDigits();
    if (minStr.length === 0) {
      throw new SyntaxError(`Invalid quantifier at position ${startPos}`);
    }
    const min = Number.parseInt(minStr, 10);
    let max: number | null = min;
    if (this.peek() === ",") {
      this.consume();
      const maxStr = this.readDigits();
      max = maxStr.length === 0 ? null : Number.parseInt(maxStr, 10);
    }
    if (this.peek() !== "}") {
      throw new SyntaxError(`Unclosed quantifier '{' at position ${startPos}`);
    }
    this.consume();
    if (min > MAX_REPEAT_COUNT || (max !== null && max > MAX_REPEAT_COUNT)) {
      throw new RangeError(
        `Repetition count exceeds maximum (${MAX_REPEAT_COUNT})`,
      );
    }
    if (max !== null && max < min) {
      throw new SyntaxError(`Quantifier range out of order {${min},${max}}`);
    }
    return { min, max };
  }

  private readDigits(): string {
    const start = this.pos;
    while (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos];
      if (ch === undefined || !isDigit(ch)) {
        break;
      }
      this.pos += 1;
    }
    return this.pattern.slice(start, this.pos);
  }

  private parseAtom(): AstNode {
    const ch = this.consume();
    switch (ch) {
      case "^":
        return { type: "anchor", anchor: "start" };
      case "$":
        return { type: "anchor", anchor: "end" };
      case ".":
        return {
          type: "char",
          test: (c) =>
            c !== "\n" && c !== "\r" && c !== "\u2028" && c !== "\u2029",
        };
      case "(":
        return this.parseGroup();
      case "[":
        return this.parseCharClass();
      case "\\":
        return this.parseEscapeAtom();
      case "*":
      case "+":
      case "?":
      case "{":
        throw new SyntaxError(
          `Nothing to repeat before '${ch}' at position ${this.pos - 1}`,
        );
      default:
        return {
          type: "char",
          test: makeCharPredicate(ch, this.caseSensitive),
        };
    }
  }

  private parseGroup(): AstNode {
    const startPos = this.pos - 1;
    if (this.peek() === "?") {
      this.consume();
      const next = this.peek();
      if (next === ":") {
        this.consume();
      } else {
        throw new SyntaxError(
          `Unsupported group syntax '(?${next ?? ""}' at position ${startPos} (lookarounds and inline flags are disabled for linear-time execution)`,
        );
      }
    }
    const inner = this.parseAlternation();
    if (this.peek() !== ")") {
      throw new SyntaxError(`Unclosed '(' at position ${startPos}`);
    }
    this.consume();
    return inner;
  }

  private parseHexDigits(count: number, label: string): number {
    const startPos = this.pos - 2;
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      const ch = this.pattern[this.pos];
      if (ch === undefined) {
        throw new SyntaxError(
          `Invalid ${label} escape at position ${startPos}`,
        );
      }
      const digit = hexDigitValue(ch);
      if (digit === -1) {
        throw new SyntaxError(
          `Invalid ${label} escape at position ${startPos}`,
        );
      }
      value = value * 16 + digit;
      this.pos += 1;
    }
    return value;
  }

  private parseUnicodeEscape(): string {
    if (this.peek() === "{") {
      const startPos = this.pos - 2;
      this.consume(); // '{'
      let value = 0;
      let digits = 0;
      while (this.pos < this.pattern.length && this.peek() !== "}") {
        const ch = this.consume();
        const digit = hexDigitValue(ch);
        if (digit === -1) {
          throw new SyntaxError(
            `Invalid Unicode escape at position ${startPos}`,
          );
        }
        digits += 1;
        value = value * 16 + digit;
        if (value > 0x10ffff) {
          throw new SyntaxError(
            `Unicode escape code point out of range at position ${startPos}`,
          );
        }
      }
      if (digits === 0 || this.peek() !== "}") {
        throw new SyntaxError(`Invalid Unicode escape at position ${startPos}`);
      }
      this.consume(); // '}'
      return String.fromCodePoint(value);
    }
    const codeUnit = this.parseHexDigits(4, "Unicode");
    return String.fromCharCode(codeUnit);
  }

  private parseCharEscape(esc: string, inCharClass: boolean): string {
    const ctrl = unescapeControl(esc);
    if (ctrl !== null) {
      return ctrl;
    }
    if (inCharClass && esc === "b") {
      return "\b";
    }
    if (esc === "0") {
      const next = this.peek();
      if (next !== undefined && isDigit(next)) {
        throw new SyntaxError(
          `Octal escape '\\0${next}' is not supported in linear-time regex mode`,
        );
      }
      return "\0";
    }
    if (esc === "x") {
      return String.fromCharCode(this.parseHexDigits(2, "hexadecimal"));
    }
    if (esc === "u") {
      const decoded = this.parseUnicodeEscape();
      if (inCharClass && decoded.length > 1) {
        throw new SyntaxError(
          "Astral Unicode escapes are not supported inside character classes",
        );
      }
      return decoded;
    }
    if (esc === "c") {
      const next = this.peek();
      if (next === undefined || !isAsciiLetter(next)) {
        throw new SyntaxError(
          `Invalid control escape '\\c' at position ${this.pos - 2}`,
        );
      }
      this.consume();
      return String.fromCharCode(next.charCodeAt(0) % 32);
    }
    if (isAsciiAlnum(esc)) {
      throw new SyntaxError(
        `Unsupported escape '\\${esc}' in linear-time regex mode`,
      );
    }
    return esc;
  }

  private parseEscapeAtom(): AstNode {
    if (this.pos >= this.pattern.length) {
      throw new SyntaxError("Trailing '\\' in regular expression");
    }
    const esc = this.consume();
    if (esc === "b") {
      return { type: "anchor", anchor: "wordBoundary" };
    }
    if (esc === "B") {
      return { type: "anchor", anchor: "nonWordBoundary" };
    }
    if (esc >= "1" && esc <= "9") {
      throw new SyntaxError(
        `Backreference '\\${esc}' is not supported in linear-time regex mode`,
      );
    }
    const shorthand = makeShorthandPredicate(esc);
    if (shorthand !== null) {
      return { type: "char", test: shorthand };
    }
    const resolved = this.parseCharEscape(esc, false);
    if (resolved.length === 1) {
      return {
        type: "char",
        test: makeCharPredicate(resolved, this.caseSensitive),
      };
    }
    const parts: AstNode[] = [];
    for (let i = 0; i < resolved.length; i += 1) {
      const unit = resolved[i];
      if (unit !== undefined) {
        parts.push({
          type: "char",
          test: makeCharPredicate(unit, this.caseSensitive),
        });
      }
    }
    return { type: "concat", parts };
  }

  private parseCharClass(): AstNode {
    const startPos = this.pos - 1;
    let negated = false;
    if (this.peek() === "^") {
      this.consume();
      negated = true;
    }

    const predicates: Array<(c: string) => boolean> = [];
    let first = true;

    while (this.pos < this.pattern.length) {
      const ch = this.peek();
      if (ch === "]" && !first) {
        this.consume();
        const combined = (c: string) => predicates.some((p) => p(c));
        return { type: "char", test: negated ? (c) => !combined(c) : combined };
      }
      first = false;

      const item = this.parseClassElement();
      if (
        item.literal !== null &&
        this.peek() === "-" &&
        this.pattern[this.pos + 1] !== "]"
      ) {
        this.consume(); // '-'
        const endItem = this.parseClassElement();
        if (endItem.literal === null) {
          throw new SyntaxError(
            `Invalid character class range near position ${this.pos}`,
          );
        }
        if (item.literal.charCodeAt(0) > endItem.literal.charCodeAt(0)) {
          throw new SyntaxError(
            `Character class range out of order: ${item.literal}-${endItem.literal}`,
          );
        }
        predicates.push(
          makeRangePredicate(item.literal, endItem.literal, this.caseSensitive),
        );
      } else {
        predicates.push(item.test);
      }
    }

    throw new SyntaxError(
      `Unclosed character class '[' at position ${startPos}`,
    );
  }

  private parseClassElement(): {
    literal: string | null;
    test: (c: string) => boolean;
  } {
    const ch = this.consume();
    if (ch !== "\\") {
      return { literal: ch, test: makeCharPredicate(ch, this.caseSensitive) };
    }
    if (this.pos >= this.pattern.length) {
      throw new SyntaxError("Trailing '\\' inside character class");
    }
    const esc = this.consume();
    const shorthand = makeShorthandPredicate(esc);
    if (shorthand !== null) {
      return { literal: null, test: shorthand };
    }
    const literal = this.parseCharEscape(esc, true);
    return { literal, test: makeCharPredicate(literal, this.caseSensitive) };
  }
}

class NfaBuilder {
  readonly states: NfaState[] = [];

  private add(state: NfaState): number {
    if (this.states.length >= MAX_NFA_STATES) {
      throw new RangeError(
        `Compiled regex exceeds maximum state limit (${MAX_NFA_STATES})`,
      );
    }
    const id = this.states.length;
    this.states.push(state);
    return id;
  }

  private patch(outs: readonly number[], target: number): void {
    for (const encoded of outs) {
      const stateId = encoded >> 1;
      const isSecond = (encoded & 1) === 1;
      const st = this.states[stateId];
      if (st === undefined || st.kind === "accept") {
        continue;
      }
      if (st.kind === "split") {
        if (isSecond) {
          st.out2 = target;
        } else {
          st.out1 = target;
        }
      } else {
        st.out = target;
      }
    }
  }

  compile(ast: AstNode): { start: number; states: readonly NfaState[] } {
    const frag = this.emit(ast);
    const acceptId = this.add({ kind: "accept" });
    this.patch(frag.outs, acceptId);
    return { start: frag.start, states: this.states };
  }

  private emit(node: AstNode): Fragment {
    switch (node.type) {
      case "empty": {
        const id = this.add({ kind: "split", out1: -1, out2: -1 });
        return { start: id, outs: [id << 1] };
      }
      case "anchor": {
        const id = this.add({ kind: "anchor", anchor: node.anchor, out: -1 });
        return { start: id, outs: [id << 1] };
      }
      case "char": {
        const id = this.add({ kind: "match", test: node.test, out: -1 });
        return { start: id, outs: [id << 1] };
      }
      case "concat": {
        const first = node.parts[0];
        if (first === undefined) {
          return this.emit({ type: "empty" });
        }
        let acc = this.emit(first);
        for (let i = 1; i < node.parts.length; i += 1) {
          const part = node.parts[i];
          if (part === undefined) {
            continue;
          }
          const next = this.emit(part);
          this.patch(acc.outs, next.start);
          acc = { start: acc.start, outs: next.outs };
        }
        return acc;
      }
      case "alt": {
        const first = node.branches[0];
        if (first === undefined) {
          return this.emit({ type: "empty" });
        }
        let acc = this.emit(first);
        for (let i = 1; i < node.branches.length; i += 1) {
          const branch = node.branches[i];
          if (branch === undefined) {
            continue;
          }
          const right = this.emit(branch);
          const splitId = this.add({
            kind: "split",
            out1: acc.start,
            out2: right.start,
          });
          acc = { start: splitId, outs: [...acc.outs, ...right.outs] };
        }
        return acc;
      }
      case "repeat":
        return this.emitRepeat(node.node, node.min, node.max);
    }
  }

  private emitRepeat(
    inner: AstNode,
    min: number,
    max: number | null,
  ): Fragment {
    const pieces: Fragment[] = [];
    for (let i = 0; i < min; i += 1) {
      pieces.push(this.emit(inner));
    }

    if (max === null) {
      const body = this.emit(inner);
      const splitId = this.add({ kind: "split", out1: body.start, out2: -1 });
      this.patch(body.outs, splitId);
      pieces.push({ start: splitId, outs: [(splitId << 1) | 1] });
    } else {
      for (let i = min; i < max; i += 1) {
        const body = this.emit(inner);
        const splitId = this.add({ kind: "split", out1: body.start, out2: -1 });
        pieces.push({
          start: splitId,
          outs: [...body.outs, (splitId << 1) | 1],
        });
      }
    }

    const first = pieces[0];
    if (first === undefined) {
      return this.emit({ type: "empty" });
    }
    let acc = first;
    for (let i = 1; i < pieces.length; i += 1) {
      const next = pieces[i];
      if (next === undefined) {
        continue;
      }
      this.patch(acc.outs, next.start);
      acc = { start: acc.start, outs: next.outs };
    }
    return acc;
  }
}

function anchorMatches(anchor: AnchorKind, line: string, pos: number): boolean {
  switch (anchor) {
    case "start":
      return pos === 0;
    case "end":
      return pos === line.length;
    case "wordBoundary": {
      const prev = pos > 0 ? line[pos - 1] : undefined;
      const next = pos < line.length ? line[pos] : undefined;
      return isWordChar(prev) !== isWordChar(next);
    }
    case "nonWordBoundary": {
      const prev = pos > 0 ? line[pos - 1] : undefined;
      const next = pos < line.length ? line[pos] : undefined;
      return isWordChar(prev) === isWordChar(next);
    }
  }
}

/**
 * Compile a guaranteed linear-time Thompson NFA regular expression (`O(|pattern| * |line|)`).
 * Immune to catastrophic backtracking (ReDoS) on V8 / Cloudflare Workers.
 */
export function compileLinearRegex(
  pattern: string,
  caseSensitive: boolean,
): CompileRegexResult {
  if (pattern.length === 0) {
    return { regex: null, error: "Regular expression must be non-empty." };
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return {
      regex: null,
      error: `Regex pattern exceeds maximum length (${MAX_REGEX_LENGTH}).`,
    };
  }

  let compiled: { start: number; states: readonly NfaState[] };
  try {
    const ast = new RegexParser(pattern, caseSensitive).parse();
    compiled = new NfaBuilder().compile(ast);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { regex: null, error: `Invalid regular expression: ${msg}` };
  }

  const { start, states } = compiled;
  const stateCount = states.length;

  const findFirstMatch = (line: string): number => {
    // Generation stamps avoid re-allocating visited sets and break epsilon cycles cleanly
    const visitedGen = new Int32Array(stateCount);
    const bestStartInGen = new Int32Array(stateCount);
    let gen = 0;

    let activeStates: number[] = [];
    let activeStarts: number[] = [];
    let bestMatchStart = -1;

    const addClosure = (
      initState: number,
      initStartPos: number,
      pos: number,
      outStates: number[],
      outStarts: number[],
    ): void => {
      const stack: number[] = [initState];
      while (stack.length > 0) {
        const stateId = stack.pop();
        if (stateId === undefined || stateId < 0) {
          continue;
        }
        if (visitedGen[stateId] === gen) {
          const prevStart = bestStartInGen[stateId] ?? Number.MAX_SAFE_INTEGER;
          if (initStartPos >= prevStart) {
            continue;
          }
          bestStartInGen[stateId] = initStartPos;
        } else {
          visitedGen[stateId] = gen;
          bestStartInGen[stateId] = initStartPos;
        }

        const st = states[stateId];
        if (st === undefined) {
          continue;
        }
        if (st.kind === "split") {
          if (st.out2 >= 0) {
            stack.push(st.out2);
          }
          if (st.out1 >= 0) {
            stack.push(st.out1);
          }
        } else if (st.kind === "anchor") {
          if (anchorMatches(st.anchor, line, pos) && st.out >= 0) {
            stack.push(st.out);
          }
        } else if (st.kind === "accept") {
          if (bestMatchStart === -1 || initStartPos < bestMatchStart) {
            bestMatchStart = initStartPos;
          }
        } else {
          outStates.push(stateId);
          outStarts.push(initStartPos);
        }
      }
    };

    for (let pos = 0; pos <= line.length; pos += 1) {
      gen += 1;
      const nextStates: number[] = [];
      const nextStarts: number[] = [];

      // Process carried-over states first (they always have startPos < pos)
      for (let i = 0; i < activeStates.length; i += 1) {
        const sId = activeStates[i];
        const sStart = activeStarts[i];
        if (sId === undefined || sStart === undefined) {
          continue;
        }
        if (bestMatchStart !== -1 && sStart >= bestMatchStart) {
          continue;
        }
        addClosure(sId, sStart, pos, nextStates, nextStarts);
      }

      // Only spawn a fresh match attempt at `pos` if we haven't already found an earlier match
      if (bestMatchStart === -1) {
        addClosure(start, pos, pos, nextStates, nextStarts);
      }

      // Deduplicate outStates keeping minimal startPos per state for the character step
      if (bestMatchStart !== -1) {
        let hasEarlierCandidate = false;
        for (let i = 0; i < nextStates.length; i += 1) {
          const sId = nextStates[i];
          if (
            sId !== undefined &&
            (bestStartInGen[sId] ?? pos) < bestMatchStart
          ) {
            hasEarlierCandidate = true;
            break;
          }
        }
        if (!hasEarlierCandidate) {
          return bestMatchStart;
        }
      }

      if (pos === line.length) {
        break;
      }

      const ch = line[pos] ?? "";
      const steppedStates: number[] = [];
      const steppedStarts: number[] = [];
      const seenStep = new Int32Array(stateCount);

      for (let i = 0; i < nextStates.length; i += 1) {
        const sId = nextStates[i];
        if (sId === undefined || seenStep[sId] === 1) {
          continue;
        }
        seenStep[sId] = 1;
        const sStart = bestStartInGen[sId] ?? pos;
        if (bestMatchStart !== -1 && sStart >= bestMatchStart) {
          continue;
        }
        const st = states[sId];
        if (
          st !== undefined &&
          st.kind === "match" &&
          st.test(ch) &&
          st.out >= 0
        ) {
          steppedStates.push(st.out);
          steppedStarts.push(sStart);
        }
      }

      activeStates = steppedStates;
      activeStarts = steppedStarts;
    }

    return bestMatchStart;
  };

  return { regex: { stateCount, findFirstMatch }, error: null };
}
