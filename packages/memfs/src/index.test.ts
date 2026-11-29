import { describe, expect, it } from "bun:test";
import { MEMFS_LAYOUT_VERSION, MEMFS_SCHEMA_VERSION } from "./index.ts";

describe("@gizzi/memfs bootstrap", () => {
  it("exports MemFS v2 version constants", () => {
    expect(MEMFS_SCHEMA_VERSION).toBe(1);
    expect(MEMFS_LAYOUT_VERSION).toBe(2);
  });
});
