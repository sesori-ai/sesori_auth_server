import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { OAuthClient } from "../../clients/auth/oauth-client.js";
import { OAuthProviderName } from "../../types/oauth.js";
import type { Config } from "../../config.js";
import { BadRequestError } from "../../lib/errors.js";
import { isAllowedRedirectUri } from "../../lib/redirect-uri.js";
import type { StateStore } from "../../lib/state-store.js";
import type {
  OAuthInitQuery,
  OAuthInitReply,
  OAuthCallbackBody,
  AuthTokensReply,
  OAuthPendingInitReply,
} from "../../models/api.js";
import type { AuthService } from "../../services/auth-service.js";
import type { PendingAuthStore } from "../../services/pending-auth-store.js";
import type { SignInStepService } from "../../services/sign-in-step-service.js";
import {
  createOAuthPendingInitReply,
  createPendingOAuthInit,
  getProviderCallbackRedirectUri,
  parseOAuthPendingInitBody,
  parseSessionTokenHeader,
} from "./init.js";
import { handleProviderCallbackRedirect, registerProviderConfirmRoute } from "./provider-callback.js";

const githubInitQuerySchema = z.object({
  redirect_uri: z.string().min(1),
  code_challenge: z.string().regex(/^[A-Za-z0-9\-._~]{43,128}$/, "Invalid PKCE code_challenge"),
  code_challenge_method: z.literal("S256").default("S256"),
});

const githubCallbackBodySchema = z.object({
  code: z.string().min(1),
  codeVerifier: z.string().min(1),
  state: z.string().min(1),
  redirectUri: z.string().min(1),
});

export type GithubRouteOptions = {
  config: Config;
  authService: AuthService;
  stateStore: StateStore;
  githubClient: OAuthClient;
  pendingAuthStore: PendingAuthStore;
  signInStepService: SignInStepService;
};

export const githubRoutes: FastifyPluginAsync<GithubRouteOptions> = async (fastify, opts) => {
  const { config, authService, stateStore, githubClient, pendingAuthStore, signInStepService } = opts;

  fastify.get<{ Querystring: OAuthInitQuery; Reply: OAuthInitReply }>("/auth/github", async (request) => {
    const queryResult = githubInitQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      throw new BadRequestError({ debugMessage: "Invalid query parameters", nestedError: queryResult.error.issues });
    }

    const { redirect_uri, code_challenge, code_challenge_method } = queryResult.data;
    if (!isAllowedRedirectUri(redirect_uri, config.ALLOWED_REDIRECT_URIS)) {
      throw new BadRequestError({ debugMessage: "Redirect URI not allowed" });
    }

    const state = stateStore.createState();
    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", config.GITHUB_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", redirect_uri);
    authUrl.searchParams.set("scope", "read:user");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", code_challenge);
    authUrl.searchParams.set("code_challenge_method", code_challenge_method);

    return {
      authUrl: authUrl.toString(),
      state,
    };
  });

  fastify.post<{ Body: unknown; Reply: OAuthPendingInitReply }>("/auth/github/init", async (request) => {
    const { clientType, device } = parseOAuthPendingInitBody(request.body);

    const sessionToken = parseSessionTokenHeader(request.headers["x-sesori-session-token"]);
    const { session, codeChallenge } = createPendingOAuthInit({
      provider: OAuthProviderName.Github,
      pendingAuthStore,
      sessionToken,
      clientType,
      device,
    });

    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", config.GITHUB_CLIENT_ID);
    authUrl.searchParams.set(
      "redirect_uri",
      getProviderCallbackRedirectUri(config.AUTH_BASE_URL, OAuthProviderName.Github),
    );
    authUrl.searchParams.set("scope", "read:user");
    authUrl.searchParams.set("state", session.state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    return createOAuthPendingInitReply({ session, authUrl });
  });

  fastify.post<{ Body: OAuthCallbackBody; Reply: AuthTokensReply }>("/auth/github/callback", async (request) => {
    const bodyResult = githubCallbackBodySchema.safeParse(request.body);
    if (!bodyResult.success) {
      throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
    }

    const { code, codeVerifier, state, redirectUri } = bodyResult.data;
    if (!isAllowedRedirectUri(redirectUri, config.ALLOWED_REDIRECT_URIS)) {
      throw new BadRequestError({ debugMessage: "Redirect URI not allowed" });
    }

    if (!stateStore.validateState(state)) {
      throw new BadRequestError({ debugMessage: "Invalid or expired state" });
    }

    const result = await authService.authenticateOAuth(OAuthProviderName.Github, githubClient, {
      code,
      codeVerifier,
      redirectUri,
      clientId: config.GITHUB_CLIENT_ID,
      clientSecret: config.GITHUB_CLIENT_SECRET,
    });

    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user,
    };
  });

  fastify.get("/auth/github/callback", async (request, reply) => {
    return await handleProviderCallbackRedirect({
      request,
      reply,
      deps: {
        providerName: OAuthProviderName.Github,
        providerClient: githubClient,
        authService,
        pendingAuthStore,
        signInStepService,
        clientId: config.GITHUB_CLIENT_ID,
        clientSecret: config.GITHUB_CLIENT_SECRET,
        callbackRedirectUri: getProviderCallbackRedirectUri(config.AUTH_BASE_URL, OAuthProviderName.Github),
      },
    });
  });

  await registerProviderConfirmRoute(fastify, {
    providerName: OAuthProviderName.Github,
    authService,
    pendingAuthStore,
    signInStepService,
  });
};
