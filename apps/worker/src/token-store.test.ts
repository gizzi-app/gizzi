import { describe, expect, it } from "bun:test";
import {
  bytesToBase64,
  EncryptedTokenStore,
  GitHubApiError,
  GitHubAuthExpiredError,
  type GitHubTokenBundle,
  type KVNamespaceLike,
  type KVNamespaceListOptions,
  type KVNamespaceListResult,
  type KVNamespacePutOptions,
  parseEncryptionKeyRing,
  randomBase64Url,
} from "./index.ts";

class MemoryKv implements KVNamespaceLike {
  readonly data = new Map<
    string,
    { value: string; options: KVNamespacePutOptions | undefined }
  >();
  getCount = 0;
  putCount = 0;
  deleteCount = 0;

  async get(key: string): Promise<string | null> {
    this.getCount += 1;
    return this.data.get(key)?.value ?? null;
  }

  async put(
    key: string,
    value: string,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    this.putCount += 1;
    this.data.set(key, { value, options });
  }

  async delete(key: string): Promise<void> {
    this.deleteCount += 1;
    this.data.delete(key);
  }

  async list(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult> {
    const prefix = options?.prefix ?? "";
    const keys = [...this.data.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

describe("EncryptedTokenStore", () => {
  const owner = { githubUserId: 42, repoFullName: "kaaloo/agent-memory" };
  const otherOwner = { githubUserId: 99, repoFullName: "other/memory" };
  const baseKey = bytesToBase64(new Uint8Array(32).fill(0x3c));

  it("encrypts tokens at rest in KV, isolates AAD per record/owner, and does 0 KV writes on steady-state reads", async () => {
    const kv = new MemoryKv();
    const keyRing = await parseEncryptionKeyRing(baseKey);
    const nowMs = 1_700_000_000_000;
    const store = new EncryptedTokenStore({ kv, keyRing, now: () => nowMs });

    const recordId = randomBase64Url(24);
    const bundle: GitHubTokenBundle = {
      accessToken: "ghu_initial_token",
      accessTokenExpiresAt: nowMs + 8 * 60 * 60 * 1000,
      refreshToken: "ghr_initial_refresh",
      refreshTokenExpiresAt: nowMs + 180 * 24 * 60 * 60 * 1000,
    };

    await store.saveToken(recordId, owner, bundle);
    expect(kv.putCount).toBe(1);

    const stored = kv.data.get(`gh_tok:${recordId}`);
    expect(stored).toBeDefined();
    expect(stored?.value.startsWith("v1.k1.")).toBe(true);
    expect(stored?.value).not.toContain("ghu_initial_token");
    expect(stored?.value).not.toContain("ghr_initial_refresh");
    expect(stored?.options?.expirationTtl).toBe(180 * 24 * 60 * 60);

    // Steady-state read: 1 KV read, 0 KV writes, refreshFn not called
    let refreshCalls = 0;
    const res = await store.getValidAccessToken(recordId, owner, async () => {
      refreshCalls += 1;
      return bundle;
    });
    expect(res).toEqual({ accessToken: "ghu_initial_token", refreshed: false });
    expect(refreshCalls).toBe(0);
    expect(kv.putCount).toBe(1);

    // Wrong owner context fails AAD authentication
    await expect(
      store.getValidAccessToken(recordId, otherOwner, async () => bundle),
    ).rejects.toMatchObject({ code: "CORRUPT_TOKEN" });

    // Copying ciphertext to a different recordId fails AAD authentication
    const copiedId = randomBase64Url(24);
    await kv.put(`gh_tok:${copiedId}`, stored?.value ?? "");
    await expect(
      store.getValidAccessToken(copiedId, owner, async () => bundle),
    ).rejects.toMatchObject({ code: "CORRUPT_TOKEN" });
  });

  it("refreshes expiring tokens transparently and coalesces concurrent refreshes in-isolate", async () => {
    const kv = new MemoryKv();
    const keyRing = await parseEncryptionKeyRing(baseKey);
    let currentTime = 1_700_000_000_000;
    const store = new EncryptedTokenStore({
      kv,
      keyRing,
      now: () => currentTime,
    });

    const recordId = randomBase64Url(24);
    await store.saveToken(recordId, owner, {
      accessToken: "ghu_expiring",
      accessTokenExpiresAt: currentTime + 2 * 60 * 1000, // inside 5-min refresh skew
      refreshToken: "ghr_first",
      refreshTokenExpiresAt: currentTime + 60 * 24 * 60 * 60 * 1000,
    });

    let refreshCalls = 0;
    let releaseRefresh: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const refreshFn = async (rt: string): Promise<GitHubTokenBundle> => {
      expect(rt).toBe("ghr_first");
      refreshCalls += 1;
      await gate;
      return {
        accessToken: "ghu_rotated_2",
        accessTokenExpiresAt: currentTime + 8 * 60 * 60 * 1000,
        refreshToken: "ghr_rotated_2",
        refreshTokenExpiresAt: currentTime + 180 * 24 * 60 * 60 * 1000,
      };
    };

    // Launch 3 concurrent MCP tool calls while token is within skew window
    const p1 = store.getValidAccessToken(recordId, owner, refreshFn);
    const p2 = store.getValidAccessToken(recordId, owner, refreshFn);
    const p3 = store.getValidAccessToken(recordId, owner, refreshFn);

    // Yield microtasks so all 3 reach the single-flight refresh barrier
    await Promise.resolve();
    await Promise.resolve();
    releaseRefresh();

    const results = await Promise.all([p1, p2, p3]);
    expect(refreshCalls).toBe(1);
    for (const r of results) {
      expect(r).toEqual({ accessToken: "ghu_rotated_2", refreshed: true });
    }
    expect(kv.putCount).toBe(2); // initial save + 1 coalesced refresh write

    // Next call uses the rotated token with zero additional writes
    currentTime += 60 * 1000;
    const steady = await store.getValidAccessToken(
      recordId,
      owner,
      async () => {
        throw new Error("Should not refresh");
      },
    );
    expect(steady).toEqual({ accessToken: "ghu_rotated_2", refreshed: false });
    expect(kv.putCount).toBe(2);
  });

  it("deletes KV record on permanent UNAUTHORIZED refresh failure but preserves it on transient upstream errors", async () => {
    const kv = new MemoryKv();
    const keyRing = await parseEncryptionKeyRing(baseKey);
    const nowMs = 1_700_000_000_000;
    const store = new EncryptedTokenStore({ kv, keyRing, now: () => nowMs });

    const recordId = randomBase64Url(24);
    await store.saveToken(recordId, owner, {
      accessToken: "ghu_old",
      accessTokenExpiresAt: nowMs - 1000,
      refreshToken: "ghr_live",
      refreshTokenExpiresAt: nowMs + 86_400_000,
    });

    // Transient 502 error must NOT wipe the stored refresh token
    await expect(
      store.getValidAccessToken(recordId, owner, async () => {
        throw new GitHubApiError({
          status: 502,
          code: "UPSTREAM",
          message: "Bad gateway",
          retryable: true,
        });
      }),
    ).rejects.toMatchObject({ code: "UPSTREAM" });
    expect(kv.deleteCount).toBe(0);
    expect(kv.data.has(`gh_tok:${recordId}`)).toBe(true);

    // Permanent 401 UNAUTHORIZED revokes and deletes the stale record
    await expect(
      store.getValidAccessToken(recordId, owner, async () => {
        throw new GitHubApiError({
          status: 401,
          code: "UNAUTHORIZED",
          message: "bad_refresh_token",
        });
      }),
    ).rejects.toMatchObject({ code: "REFRESH_REJECTED" });
    expect(kv.deleteCount).toBe(1);
    expect(kv.data.has(`gh_tok:${recordId}`)).toBe(false);

    // Subsequent lookup reports MISSING_TOKEN
    await expect(
      store.getValidAccessToken(recordId, owner, async () => {
        throw new Error("unreachable");
      }),
    ).rejects.toBeInstanceOf(GitHubAuthExpiredError);
  });

  it("rejects invalid record IDs and expired token bundles", async () => {
    const kv = new MemoryKv();
    const keyRing = await parseEncryptionKeyRing(baseKey);
    const nowMs = 1_700_000_000_000;
    const store = new EncryptedTokenStore({ kv, keyRing, now: () => nowMs });

    await expect(
      store.saveToken("short", owner, {
        accessToken: "ghu_x",
        accessTokenExpiresAt: nowMs + 60_000,
        refreshToken: null,
        refreshTokenExpiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD_ID" });

    await expect(
      store.saveToken(randomBase64Url(24), owner, {
        accessToken: "ghu_dead",
        accessTokenExpiresAt: nowMs - 10_000,
        refreshToken: null,
        refreshTokenExpiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "REFRESH_EXPIRED" });
  });
});
