import { describe, expect, it } from "bun:test";
import {
  buildInitScaffold,
  compileLinearRegex,
  generateUnifiedDiff,
  planCommit,
  runDoctor,
  searchTree,
  validateConfigSchema,
} from "./index.ts";

describe("Codex PR #6 review regressions", () => {
  it("1. uses linear-time Thompson NFA regex immune to ReDoS backtracking and rejects backtracking-only syntax", () => {
    const evilLine = `${"a".repeat(120)}!`;
    const tree = {
      ...buildInitScaffold(),
      "projects/redos.md": `---\nname: redos\ndescription: Backtracking test.\n---\n\n${evilLine}\nOAuth 2.1 token_42 end\n`,
    };

    // Exponential patterns under backtracking engines complete deterministically in NFA
    for (const pattern of [
      "^(a+)+$",
      "(a+)+$",
      "(a|aa)+$",
      "^(a*)*b$",
      "^([a-z]+)+$",
    ]) {
      const res = searchTree(tree, {
        query: pattern,
        regex: true,
        prefix: "projects/redos.md",
      });
      expect(res.error).toBeNull();
      expect(res.matches).toEqual([]);
    }
    expect(
      compileLinearRegex("^([a-z]+)*$", true).regex?.findFirstMatch(evilLine),
    ).toBe(-1);

    // Positive NFA matching: anchors, word boundaries, character classes, quantifiers, alternation
    const pos = searchTree(tree, {
      query: "^(?:OAuth|OIDC)\\s+\\d\\.\\d\\s+\\btoken_[0-9]{2}\\b",
      regex: true,
      caseSensitive: true,
    });
    expect(pos.error).toBeNull();
    expect(pos.matches).toEqual([
      {
        path: "projects/redos.md",
        line: 7,
        column: 1,
        text: "OAuth 2.1 token_42 end",
      },
    ]);

    // Rejects lookarounds, backreferences, and excessive repetition bounds
    expect(compileLinearRegex("(?=foo)bar", true).error).toContain(
      "Unsupported group syntax",
    );
    expect(compileLinearRegex("(a)\\1", true).error).toContain("Backreference");
    expect(compileLinearRegex("a{101}", true).error).toContain(
      "exceeds maximum",
    );
  });

  it("2. rejects file/directory path collisions while allowing delete-then-recreate", () => {
    const base = buildInitScaffold();

    // Writing both a file and a descendant under it in the same commit must fail
    const sameCommit = planCommit(base, {
      writes: [
        { path: "skills/test", content: "file" },
        { path: "skills/test/SKILL.md", content: "# skill\n" },
      ],
    });
    expect(sameCommit.ok).toBe(false);
    expect(sameCommit.errors.some((e) => e.includes("collides"))).toBe(true);

    // Ancestor file already in baseTree must block descendant write
    const withAncestorFile = planCommit(base, {
      writes: [{ path: "skills/test", content: "file" }],
    });
    expect(withAncestorFile.ok).toBe(true);

    const collideWithBase = planCommit(withAncestorFile.nextTree, {
      writes: [{ path: "skills/test/SKILL.md", content: "# skill\n" }],
    });
    expect(collideWithBase.ok).toBe(false);
    expect(collideWithBase.errors.some((e) => e.includes("collides"))).toBe(
      true,
    );

    // Writing a file whose path matches an existing directory prefix must also fail
    const withDir = planCommit(base, {
      writes: [{ path: "skills/dir/SKILL.md", content: "# skill\n" }],
    });
    expect(withDir.ok).toBe(true);
    const fileOverDir = planCommit(withDir.nextTree, {
      writes: [{ path: "skills/dir", content: "file" }],
    });
    expect(fileOverDir.ok).toBe(false);
    expect(fileOverDir.errors.some((e) => e.includes("collides"))).toBe(true);

    // Deleting the ancestor file while creating its descendant in one commit is valid
    const replaceWithDir = planCommit(withAncestorFile.nextTree, {
      deletions: ["skills/test"],
      writes: [{ path: "skills/test/SKILL.md", content: "# skill\n" }],
    });
    expect(replaceWithDir.ok).toBe(true);
  });

  it("3. preserves EOF newline changes alongside earlier edits and emits marker on equal non-LF EOF lines", () => {
    // Earlier line changes AND final line gains a trailing newline
    const diffGain = generateUnifiedDiff("file.md", "a\nb", "A\nb\n");
    expect(diffGain).toBe(
      [
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "-b",
        "\\ No newline at end of file",
        "+A",
        "+b",
      ].join("\n"),
    );

    // Earlier line changes AND final line loses a trailing newline
    const diffLose = generateUnifiedDiff("file.md", "a\nb\n", "A\nb");
    expect(diffLose).toBe(
      [
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "-b",
        "+A",
        "+b",
        "\\ No newline at end of file",
      ].join("\n"),
    );

    // Earlier line changes AND both versions lack trailing newline on final equal context line
    const diffBothNoNl = generateUnifiedDiff("file.md", "a\nb", "A\nb");
    expect(diffBothNoNl).toBe(
      [
        "--- a/file.md",
        "+++ b/file.md",
        "@@ -1,2 +1,2 @@",
        "-a",
        "+A",
        " b",
        "\\ No newline at end of file",
      ].join("\n"),
    );
  });

  it("4. validates glob pattern length in config schema and never throws in runDoctor/planCommit", () => {
    const longGlob = "a".repeat(513);
    const badConfig = JSON.stringify({
      version: 1,
      maxCoreMemoryCharacters: 12000,
      maxFileCharacters: 8000,
      maxDepth: 2,
      fileCharacterLimits: [{ pattern: longGlob, maxCharacters: 4000 }],
      readOnlyFiles: [longGlob],
    });

    const schemaErrs = validateConfigSchema(badConfig);
    expect(
      schemaErrs.some((e) => e.includes("fileCharacterLimits[0].pattern")),
    ).toBe(true);
    expect(schemaErrs.some((e) => e.includes("readOnlyFiles[0]"))).toBe(true);

    const tree = { ...buildInitScaffold(), ".memfs.config.json": badConfig };
    const report = runDoctor(tree, { touchedPaths: ["human.md"] });
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("maximum glob length"))).toBe(
      true,
    );

    const plan = planCommit(tree, {
      writes: [
        {
          path: "projects/ok.md",
          content: "---\nname: ok\ndescription: Ok.\n---\n\nBody.\n",
        },
      ],
    });
    expect(plan.ok).toBe(false);
    expect(plan.errors.some((e) => e.includes("maximum glob length"))).toBe(
      true,
    );
  });

  it("5. encodes '#' and '%' in auto-generated index link targets so filenames round-trip", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/issue#123.md",
          content:
            "---\nname: issue-123\ndescription: Hash filename test.\n---\n\nDetails.\n",
        },
        {
          path: "projects/100% done (v2).md",
          content:
            "---\nname: percent\ndescription: Percent and space filename.\n---\n\nDetails.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.nextTree["projects/MEMORY.md"]).toContain(
      "projects/issue%23123.md",
    );
    expect(plan.nextTree["projects/MEMORY.md"]).toContain(
      "<projects/100%25 done (v2).md>",
    );
    expect(plan.doctor.warnings).toEqual([]);
  });

  it("6. rebases directory-relative links in copied directory summaries into root-relative links", () => {
    const base = buildInitScaffold();
    const plan = planCommit(base, {
      writes: [
        {
          path: "projects/MEMORY.md",
          content:
            "Project overview; see [notes](notes.md#arch) and [site](https://gizzi.app) for details.\n\n<!-- MEMFS_INDEX_START -->\n<!-- MEMFS_INDEX_END -->\n",
        },
        {
          path: "projects/notes.md",
          content:
            "---\nname: notes\ndescription: Detailed project notes.\n---\n\nNotes body.\n",
        },
      ],
    });

    expect(plan.ok).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.nextTree["MEMORY.md"]).toContain(
      "[notes](projects/notes.md#arch)",
    );
    expect(plan.nextTree["MEMORY.md"]).toContain("[site](https://gizzi.app)");
    expect(plan.doctor.ok).toBe(true);
  });

  it("7. preserves __proto__ as an own file entry when staging writes", () => {
    const base = buildInitScaffold();
    const protoKey = "__proto__";
    const plan = planCommit(base, {
      writes: [{ path: protoKey, content: "persist me\n" }],
    });

    expect(plan.ok).toBe(true);
    expect(plan.additions).toEqual([
      { path: protoKey, content: "persist me\n" },
    ]);
    expect(Object.hasOwn(plan.nextTree, protoKey)).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(plan.nextTree, protoKey)?.value,
    ).toBe("persist me\n");
    expect(plan.unifiedDiff).toContain("+++ b/__proto__");
  });
});
