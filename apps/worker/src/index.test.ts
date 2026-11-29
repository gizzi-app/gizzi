import { describe, expect, it } from "bun:test";
import { SUPPORTED_MEMFS_VERSION, WORKER_SERVICE_NAME } from "./index.ts";

describe("@gizzi/worker bootstrap", () => {
  it("resolves @gizzi/memfs workspace dependency", () => {
    expect(WORKER_SERVICE_NAME).toBe("gizzi-mcp-worker");
    expect(SUPPORTED_MEMFS_VERSION).toBe(2);
  });
});
