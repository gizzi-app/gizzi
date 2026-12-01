import {
  decryptSecret,
  type EncryptionKeyRing,
  encryptSecret,
} from "./crypto.ts";
import type { KVNamespaceLike } from "./env.ts";
import { GitHubApiError } from "./github.ts";

const KV_KEY_PREFIX = "gh_tok:" as const;
const RECORD_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MIN_KV_TTL_SECONDS = 60;
const DEFAULT_REFRESH_SKEW_MS = 5 * 60 * 1000; // Refresh 5 minutes before expiry

export interface GitHubTokenBundle {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string | null;
  readonly refreshTokenExpiresAt: number | null;
}

export interface TokenOwnerContext {
  readonly githubUserId: number;
  readonly repoFullName: string;
}

export type TokenAuthErrorCode =
  | "INVALID_RECORD_ID"
  | "MISSING_TOKEN"
  | "CORRUPT_TOKEN"
  | "REFRESH_EXPIRED"
  | "REFRESH_REJECTED";

export class GitHubAuthExpiredError extends Error {
  readonly code: TokenAuthErrorCode;

  constructor(code: TokenAuthErrorCode, message: string) {
    super(message);
    this.name = "GitHubAuthExpiredError";
    this.code = code;
  }
}

export interface TokenStoreOptions {
  readonly kv: KVNamespaceLike;
  readonly keyRing: EncryptionKeyRing;
  readonly refreshSkewMs?: number;
  readonly now?: () => number;
}

export interface ValidAccessTokenResult {
  readonly accessToken: string;
  readonly refreshed: boolean;
}

function assertValidRecordId(recordId: string): void {
  if (!RECORD_ID_RE.test(recordId)) {
    throw new GitHubAuthExpiredError(
      "INVALID_RECORD_ID",
      "Invalid GitHub token record identifier.",
    );
  }
}

function buildTokenAad(recordId: string, owner: TokenOwnerContext): string {
  return `gizzi:github-token:v1:${recordId}:${owner.githubUserId}:${owner.repoFullName}`;
}

function isValidTokenBundle(value: unknown): value is GitHubTokenBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.accessToken !== "string" ||
    rec.accessToken.length === 0 ||
    typeof rec.accessTokenExpiresAt !== "number" ||
    !Number.isFinite(rec.accessTokenExpiresAt)
  ) {
    return false;
  }
  if (
    rec.refreshToken !== null &&
    (typeof rec.refreshToken !== "string" || rec.refreshToken.length === 0)
  ) {
    return false;
  }
  if (
    rec.refreshTokenExpiresAt !== null &&
    (typeof rec.refreshTokenExpiresAt !== "number" ||
      !Number.isFinite(rec.refreshTokenExpiresAt))
  ) {
    return false;
  }
  if (rec.refreshToken === null && rec.refreshTokenExpiresAt !== null) {
    return false;
  }
  return true;
}

const DEFAULT_REFRESH_TTL_MS = 180 * 24 * 60 * 60 * 1000;

function computeKvTtlSeconds(bundle: GitHubTokenBundle, nowMs: number): number {
  const furthestExpiry =
    bundle.refreshToken !== null
      ? Math.max(
          bundle.refreshTokenExpiresAt ?? nowMs + DEFAULT_REFRESH_TTL_MS,
          bundle.accessTokenExpiresAt,
        )
      : bundle.accessTokenExpiresAt;
  const remainingSec = Math.ceil((furthestExpiry - nowMs) / 1000);
  if (remainingSec <= 0) {
    throw new GitHubAuthExpiredError(
      "REFRESH_EXPIRED",
      "Cannot persist an already-expired GitHub token bundle.",
    );
  }
  return Math.max(MIN_KV_TTL_SECONDS, remainingSec);
}

/**
 * AES-256-GCM encrypted GitHub user-to-server token store backed by Cloudflare KV.
 *
 * Free-tier KV budget invariant: steady-state MCP requests perform at most 1 KV read
 * and 0 KV writes; KV writes occur only during initial authorization and ~8-hour token refreshes.
 */
export class EncryptedTokenStore {
  private readonly kv: KVNamespaceLike;
  private readonly keyRing: EncryptionKeyRing;
  private readonly refreshSkewMs: number;
  private readonly now: () => number;
  private readonly inFlightRefreshes = new Map<
    string,
    Promise<GitHubTokenBundle>
  >();

  constructor(options: TokenStoreOptions) {
    this.kv = options.kv;
    this.keyRing = options.keyRing;
    this.refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async saveToken(
    recordId: string,
    owner: TokenOwnerContext,
    bundle: GitHubTokenBundle,
  ): Promise<void> {
    assertValidRecordId(recordId);
    if (!isValidTokenBundle(bundle)) {
      throw new GitHubAuthExpiredError(
        "CORRUPT_TOKEN",
        "Refusing to persist malformed GitHub token bundle.",
      );
    }

    const ttlSeconds = computeKvTtlSeconds(bundle, this.now());
    const aad = buildTokenAad(recordId, owner);
    const envelope = await encryptSecret(
      this.keyRing,
      JSON.stringify(bundle),
      aad,
    );
    await this.kv.put(`${KV_KEY_PREFIX}${recordId}`, envelope, {
      expirationTtl: ttlSeconds,
    });
  }

  async deleteToken(recordId: string): Promise<void> {
    assertValidRecordId(recordId);
    await this.kv.delete(`${KV_KEY_PREFIX}${recordId}`);
  }

  async getValidAccessToken(
    recordId: string,
    owner: TokenOwnerContext,
    refreshFn: (refreshToken: string) => Promise<GitHubTokenBundle>,
  ): Promise<ValidAccessTokenResult> {
    assertValidRecordId(recordId);
    const kvKey = `${KV_KEY_PREFIX}${recordId}`;
    const envelope = await this.kv.get(kvKey, "text");
    if (envelope === null) {
      throw new GitHubAuthExpiredError(
        "MISSING_TOKEN",
        "GitHub authorization not found; please reconnect Gizzi.",
      );
    }

    const aad = buildTokenAad(recordId, owner);
    let parsed: unknown;
    try {
      const plaintext = await decryptSecret(this.keyRing, envelope, aad);
      parsed = JSON.parse(plaintext);
    } catch {
      throw new GitHubAuthExpiredError(
        "CORRUPT_TOKEN",
        "Stored GitHub authorization could not be decrypted; please reconnect Gizzi.",
      );
    }

    if (!isValidTokenBundle(parsed)) {
      throw new GitHubAuthExpiredError(
        "CORRUPT_TOKEN",
        "Stored GitHub authorization payload is malformed; please reconnect Gizzi.",
      );
    }

    const nowMs = this.now();
    if (nowMs + this.refreshSkewMs < parsed.accessTokenExpiresAt) {
      return { accessToken: parsed.accessToken, refreshed: false };
    }

    if (
      parsed.refreshToken === null ||
      (parsed.refreshTokenExpiresAt !== null &&
        nowMs >= parsed.refreshTokenExpiresAt)
    ) {
      await this.kv.delete(kvKey);
      throw new GitHubAuthExpiredError(
        "REFRESH_EXPIRED",
        "GitHub session expired; please re-authorize Gizzi.",
      );
    }

    const flightKey = `${recordId}:${owner.githubUserId}:${owner.repoFullName}`;
    const existingFlight = this.inFlightRefreshes.get(flightKey);
    if (existingFlight !== undefined) {
      const refreshedBundle = await existingFlight;
      return { accessToken: refreshedBundle.accessToken, refreshed: true };
    }

    const refreshToken = parsed.refreshToken;
    const refreshPromise = (async (): Promise<GitHubTokenBundle> => {
      let nextBundle: GitHubTokenBundle;
      try {
        nextBundle = await refreshFn(refreshToken);
      } catch (err) {
        if (err instanceof GitHubApiError && err.code === "UNAUTHORIZED") {
          await this.kv.delete(kvKey);
          throw new GitHubAuthExpiredError(
            "REFRESH_REJECTED",
            "GitHub rejected the refresh token; please re-authorize Gizzi.",
          );
        }
        throw err;
      }

      await this.saveToken(recordId, owner, nextBundle);
      return nextBundle;
    })();

    this.inFlightRefreshes.set(flightKey, refreshPromise);
    try {
      const nextBundle = await refreshPromise;
      return { accessToken: nextBundle.accessToken, refreshed: true };
    } finally {
      this.inFlightRefreshes.delete(flightKey);
    }
  }
}
