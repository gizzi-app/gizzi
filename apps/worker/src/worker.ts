import {
  OAuthProvider,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import {
  DEFAULT_MCP_ORIGIN,
  DEFAULT_SITE_ORIGIN,
  GIZZI_OAUTH_SCOPES,
  GIZZI_REQUIRED_SCOPES,
  type OAuthGrantProps,
  resolveOrigin,
  type WorkerEnv,
} from "./env.ts";
import {
  createDefaultHandler,
  createTokenExchangeCallback,
  type GitHubClientFactory,
  handleStaticOrHealthRequest,
} from "./oauth-flow.ts";
import { applySecurityHtmlHeaders, renderErrorPage } from "./pages.ts";
import { validateDcrRegistration } from "./redirect-policy.ts";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const REFRESH_TOKEN_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days sliding while active
const CLIENT_REGISTRATION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

/**
 * Authenticated `/mcp` resource handler seam wired in Layer 3 (`worker/mcp-tools`).
 */
export interface McpApiHandler {
  fetch(
    request: Request,
    env: WorkerEnv,
    ctx: OAuthResourceContext<OAuthGrantProps>,
  ): Response | Promise<Response>;
}

export interface CreateWorkerAppOptions {
  readonly mcpHandler?: McpApiHandler;
  readonly createGitHubClient?: GitHubClientFactory;
  readonly now?: () => number;
}

const DEFAULT_STUB_MCP_HANDLER: McpApiHandler = {
  fetch(): Response {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32601,
          message:
            "MCP JSON-RPC tool dispatch is wired in Layer 3 (worker/mcp-tools).",
        },
      }),
      {
        status: 501,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  },
};

function buildOAuthProvider(
  mcpOrigin: string,
  options: CreateWorkerAppOptions,
): OAuthProvider<WorkerEnv> {
  const flowDeps = {
    ...(options.createGitHubClient !== undefined
      ? { createGitHubClient: options.createGitHubClient }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };

  const apiHandler = options.mcpHandler ?? DEFAULT_STUB_MCP_HANDLER;

  return new OAuthProvider<WorkerEnv>({
    apiRoute: `${mcpOrigin}/mcp`,
    apiHandler: {
      fetch(
        request: Request,
        env: WorkerEnv,
        ctx: ExecutionContext,
      ): Response | Promise<Response> {
        return apiHandler.fetch(
          request,
          env,
          ctx as OAuthResourceContext<OAuthGrantProps>,
        );
      },
    },
    defaultHandler: createDefaultHandler(flowDeps),
    authorizeEndpoint: `${mcpOrigin}/authorize`,
    tokenEndpoint: `${mcpOrigin}/oauth/token`,
    clientRegistrationEndpoint: `${mcpOrigin}/oauth/register`,
    scopesSupported: [...GIZZI_OAUTH_SCOPES],
    requiredScopes: [...GIZZI_REQUIRED_SCOPES],
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_TTL_SECONDS,
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationCallback: ({ clientMetadata }) =>
      validateDcrRegistration(clientMetadata),
    tokenExchangeCallback: createTokenExchangeCallback(flowDeps),
    resourceMetadata: {
      resource: `${mcpOrigin}/mcp`,
      authorization_servers: [mcpOrigin],
      bearer_methods_supported: ["header"],
      resource_name: "Gizzi Memory MCP",
    },
  });
}

export interface GizziWorkerApp {
  fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<Response>;
  scheduled(
    controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void>;
}

/**
 * Create the Cloudflare Worker entrypoint routing `gizzi.app` static pages
 * strictly separately from `mcp.gizzi.app` OAuth 2.1 + MCP endpoints.
 */
export function createWorkerApp(
  options: CreateWorkerAppOptions = {},
): GizziWorkerApp {
  const providerCache = new Map<string, OAuthProvider<WorkerEnv>>();

  function getProvider(mcpOrigin: string): OAuthProvider<WorkerEnv> {
    let provider = providerCache.get(mcpOrigin);
    if (provider === undefined) {
      provider = buildOAuthProvider(mcpOrigin, options);
      providerCache.set(mcpOrigin, provider);
    }
    return provider;
  }

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      const mcpOrigin = resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN);
      const siteOrigin = resolveOrigin(env.SITE_ORIGIN, DEFAULT_SITE_ORIGIN);

      // Strict host isolation: gizzi.app serves only static pages and /healthz.
      if (url.origin === siteOrigin && siteOrigin !== mcpOrigin) {
        const staticResp = handleStaticOrHealthRequest(request, env);
        if (staticResp !== null) {
          return staticResp;
        }
        const headers = applySecurityHtmlHeaders(new Headers());
        return new Response(
          renderErrorPage({
            title: "Not Found",
            message: "The requested page does not exist on this host.",
            siteOrigin,
          }),
          { status: 404, headers },
        );
      }

      // Reject unknown Host origins rather than minting metadata for arbitrary hosts.
      if (url.origin !== mcpOrigin) {
        const headers = applySecurityHtmlHeaders(new Headers());
        return new Response(
          renderErrorPage({
            title: "Not Found",
            message: "Unknown service host.",
            siteOrigin,
          }),
          { status: 404, headers },
        );
      }

      const provider = getProvider(mcpOrigin);
      return await provider.fetch(request, env, ctx);
    },

    async scheduled(
      _controller: ScheduledController,
      env: WorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<void> {
      const mcpOrigin = resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN);
      const provider = getProvider(mcpOrigin);
      let cursor: string | undefined;
      for (let batch = 0; batch < 5; batch += 1) {
        const result = await provider.purgeExpiredData(
          env,
          cursor !== undefined ? { cursor } : undefined,
        );
        if (result.done || result.cursor === undefined) {
          break;
        }
        cursor = result.cursor;
      }
    },
  };
}

export default createWorkerApp();
