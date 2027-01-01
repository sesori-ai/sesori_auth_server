import type { OAuthClient } from "../clients/auth/oauth-client.js";
import { AccountStatus } from "../types/account.js";
import {
  AUTH_PROVIDER_EMAIL,
  OAuthProviderName,
  type OAuthExchangeParams,
  type OAuthIdentity,
} from "../types/oauth.js";
import { BadGatewayError, UnauthenticatedError } from "../lib/errors.js";
import { refreshTokenPayloadSchema } from "../models/jwt.js";
import { OAuthAccountRepository } from "../repositories/oauth-account-repo.js";
import { PasswordAccountRepository } from "../repositories/password-account-repo.js";
import { UserRepository } from "../repositories/user-repo.js";
import type { OptionalEmailRecipientRepository } from "../repositories/optional-email-recipient-repo.js";
import { OptionalEmailRecipientResolutionStatus } from "../types/optional-email.js";
import type { User } from "../models/documents.js";
import type { UserProfile } from "../models/api.js";
import type { DeviceTokenRepository } from "../repositories/device-token-repo.js";
import type { BridgeService } from "./bridge-service.js";
import type { RelayConnectionService } from "./relay-connection-service.js";
import { TokenService } from "./token-service.js";
import argon2 from "argon2";
import jwt from "jsonwebtoken";

type AuthTokensResult = {
  accessToken: string;
  refreshToken: string;
  user: UserProfile;
};

type AuthResult = AuthTokensResult & {
  accountStatus: AccountStatus;
};

export class AuthService {
  readonly #tokenService: TokenService;
  readonly #userRepo: UserRepository;
  readonly #oauthAccountRepo: OAuthAccountRepository;
  readonly #passwordAccountRepo: PasswordAccountRepository;
  readonly #deviceTokenRepo?: DeviceTokenRepository;
  readonly #bridgeService: BridgeService;
  readonly #relayConnectionService: RelayConnectionService;
  readonly #emailResolver: OptionalEmailRecipientRepository;

  constructor(deps: {
    tokenService: TokenService;
    userRepo: UserRepository;
    oauthAccountRepo: OAuthAccountRepository;
    passwordAccountRepo: PasswordAccountRepository;
    deviceTokenRepo?: DeviceTokenRepository;
    bridgeService: BridgeService;
    relayConnectionService: RelayConnectionService;
    emailResolver: OptionalEmailRecipientRepository;
  }) {
    this.#tokenService = deps.tokenService;
    this.#userRepo = deps.userRepo;
    this.#oauthAccountRepo = deps.oauthAccountRepo;
    this.#passwordAccountRepo = deps.passwordAccountRepo;
    this.#deviceTokenRepo = deps.deviceTokenRepo;
    this.#bridgeService = deps.bridgeService;
    this.#relayConnectionService = deps.relayConnectionService;
    this.#emailResolver = deps.emailResolver;
  }

  // The account's address through the same validated resolver optional email
  // uses: it also reads legacy Apple accounts that hold the address only in
  // providerUsername (later Apple tokens omit the claim, so it never repairs).
  // Null when missing or ambiguous.
  async #accountEmail(args: { userId: string }): Promise<string | null> {
    const resolution = await this.#emailResolver.resolve({ userId: args.userId });
    return resolution.status === OptionalEmailRecipientResolutionStatus.Resolved ? resolution.address : null;
  }

  async authenticateOAuth(
    providerName: OAuthProviderName,
    provider: OAuthClient,
    params: OAuthExchangeParams,
  ): Promise<AuthResult> {
    try {
      const identity = await provider.authenticate(params);
      return this.#upsertFromOAuth({
        provider: providerName,
        providerUserId: identity.providerUserId,
        providerUsername: identity.providerUsername,
        email: identity.email,
      });
    } catch (error) {
      if (error instanceof BadGatewayError) throw error;
      throw new BadGatewayError({
        debugMessage: `${providerName} authentication failed`,
        nestedError: error,
      });
    }
  }

  // Caller (apple-native route) has already verified the id_token signature,
  // audience, expiration, and nonce binding via AppleNativeVerifier.
  async authenticateAppleNative(identity: OAuthIdentity): Promise<AuthResult> {
    return this.#upsertFromOAuth({
      provider: OAuthProviderName.Apple,
      providerUserId: identity.providerUserId,
      providerUsername: identity.providerUsername,
      email: identity.email,
    });
  }

  // Dummy hash for timing-equalization on unknown-email path.
  // argon2.verify may throw on malformed inputs; we catch and ignore since we only care about elapsed wall time.
  static readonly DUMMY_ARGON2_HASH =
    "$argon2id$v=19$m=65536,t=3,p=4$/R5dXiOwOc+wCU/mwiMovw$v7azh64R/DkyfBjwAUCJLLCZdVNXwKQXtvcq7+EmqLc";

  async authenticatePassword(email: string, password: string): Promise<AuthResult> {
    const account = await this.#passwordAccountRepo.findByEmail(email);

    if (!account) {
      try {
        await argon2.verify(AuthService.DUMMY_ARGON2_HASH, password);
      } catch {
        /* timing-only */
      }
      throw new UnauthenticatedError({ debugMessage: "Invalid email or password" });
    }

    const valid = await argon2.verify(account.passwordHash, password);
    if (!valid) {
      throw new UnauthenticatedError({ debugMessage: "Invalid email or password" });
    }

    if (argon2.needsRehash(account.passwordHash)) {
      const newHash = await argon2.hash(password, { type: argon2.argon2id });
      await this.#passwordAccountRepo.updatePasswordHash(account.userId.toHexString(), newHash);
    }

    const user = await this.#userRepo.findById(account.userId.toHexString());
    if (!user) {
      throw new UnauthenticatedError({ debugMessage: "Invalid email or password" });
    }

    return {
      ...this.#signTokensForUser({
        userId: account.userId.toHexString(),
        provider: AUTH_PROVIDER_EMAIL,
        providerUserId: account.userId.toHexString(),
        providerUsername: account.email,
        email: await this.#accountEmail({ userId: account.userId.toHexString() }),
        tokenVersion: user.tokenVersion ?? 0,
      }),
      accountStatus: AccountStatus.Existing,
    };
  }

  async #upsertFromOAuth(params: {
    provider: string;
    providerUserId: string;
    providerUsername: string | null;
    email: string | null;
  }): Promise<AuthResult> {
    const { account, potentialUserId } = await this.#oauthAccountRepo.upsert({
      provider: params.provider,
      providerUserId: params.providerUserId,
      providerUsername: params.providerUsername,
      email: params.email,
    });

    const accountUserId = account.userId.toHexString();
    const isNewUser = accountUserId === potentialUserId;
    let tokenVersion = 0;

    if (isNewUser) {
      await this.#userRepo.create(potentialUserId);
    } else {
      const user = await this.#userRepo.findById(accountUserId);
      tokenVersion = user?.tokenVersion ?? 0;
    }

    return {
      ...this.#signTokensForUser({
        userId: accountUserId,
        provider: params.provider,
        providerUserId: params.providerUserId,
        providerUsername: account.providerUsername,
        email: await this.#accountEmail({ userId: accountUserId }),
        tokenVersion,
      }),
      accountStatus: isNewUser ? AccountStatus.Created : AccountStatus.Existing,
    };
  }

  /** A new access token for a user this service signed in just before. */
  signAccessToken(user: UserProfile): string {
    return this.#tokenService.signAccessToken({
      userId: user.id,
      provider: user.provider,
      providerUserId: user.providerUserId,
    });
  }

  #signTokensForUser(params: {
    userId: string;
    provider: string;
    providerUserId: string;
    providerUsername: string | null;
    email: string | null;
    tokenVersion: number;
  }): AuthTokensResult {
    const accessToken = this.#tokenService.signAccessToken({
      userId: params.userId,
      provider: params.provider,
      providerUserId: params.providerUserId,
    });
    const refreshToken = this.#tokenService.signRefreshToken({
      userId: params.userId,
      tokenVersion: params.tokenVersion,
    });

    return {
      accessToken,
      refreshToken,
      user: {
        id: params.userId,
        provider: params.provider,
        providerUserId: params.providerUserId,
        providerUsername: params.providerUsername,
        email: params.email,
      },
    };
  }

  // The single refresh-token check: JWT signature and expiry, the refresh
  // payload schema (tokenType "refresh"; access tokens share the signing key,
  // issuer and audience, so this is what rejects them), and a tokenVersion
  // that still matches the user's (logout and revoke bump it). Every
  // refresh-token-authorized action goes through here.
  async verifyRefreshToken(args: { refreshToken: string }): Promise<{ userId: string; user: User }> {
    let userId: string;
    let tokenVersion: number;
    try {
      const raw = this.#tokenService.verifyRefreshToken(args.refreshToken);
      const result = refreshTokenPayloadSchema.safeParse(raw);
      if (!result.success) {
        throw new UnauthenticatedError({
          debugMessage: "Refresh token payload invalid",
          nestedError: result.error.issues,
        });
      }
      userId = result.data.userId;
      tokenVersion = result.data.tokenVersion;
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        throw new UnauthenticatedError({ debugMessage: `Refresh token expired at ${error.expiredAt.toISOString()}` });
      }

      throw new UnauthenticatedError({ debugMessage: "Refresh token verification failed", nestedError: error });
    }

    const user = await this.#userRepo.findById(userId);
    if (!user) {
      throw new UnauthenticatedError({ debugMessage: "User not found for refresh token" });
    }

    if (user.tokenVersion !== tokenVersion) {
      throw new UnauthenticatedError({ debugMessage: "Token version mismatch (revoked)" });
    }

    return { userId, user };
  }

  async refreshAuthTokens(refreshToken: string): Promise<AuthTokensResult> {
    const { userId, user } = await this.verifyRefreshToken({ refreshToken });
    const [oauthAccount, passwordAccount] = await Promise.all([
      this.#oauthAccountRepo.findByUserId(userId),
      this.#passwordAccountRepo.findByUserId(userId),
    ]);

    if (oauthAccount) {
      return this.#signTokensForUser({
        userId,
        provider: oauthAccount.provider,
        providerUserId: oauthAccount.providerUserId,
        providerUsername: oauthAccount.providerUsername,
        email: await this.#accountEmail({ userId }),
        tokenVersion: user.tokenVersion,
      });
    }

    if (passwordAccount) {
      return this.#signTokensForUser({
        userId,
        provider: AUTH_PROVIDER_EMAIL,
        providerUserId: userId,
        providerUsername: passwordAccount.email,
        email: await this.#accountEmail({ userId }),
        tokenVersion: user.tokenVersion,
      });
    }

    throw new UnauthenticatedError({ debugMessage: "Auth account not found for refresh token" });
  }

  // Ends every sign-in of the account; one device signing out alone never gets
  // here (the apps then only drop their own tokens).
  async logoutUser(userId: string): Promise<void> {
    await this.#userRepo.incrementTokenVersion(userId);
    this.#relayConnectionService.closeForAccount({ userId });
    if (this.#deviceTokenRepo) {
      await this.#deviceTokenRepo.deleteAllForUser(userId);
    }
  }

  async revoke(userId: string): Promise<void> {
    // Bridges first, deliberately: if bridge revocation throws, tokenVersion
    // has not been bumped yet, so the client still holds valid tokens and can
    // retry the whole flow without partial state. Swapping the order would
    // leave a failed revoke with dead tokens AND lingering bridges.
    // The contract is pinned by tests/auth/revoke.test.ts.
    await this.#bridgeService.revokeAllForUser(userId);
    await this.logoutUser(userId);
  }

  async findUserAuthProfile(userId: string): Promise<UserProfile | null> {
    const [user, oauthAccount, passwordAccount] = await Promise.all([
      this.#userRepo.findById(userId),
      this.#oauthAccountRepo.findByUserId(userId),
      this.#passwordAccountRepo.findByUserId(userId),
    ]);

    if (!user) {
      return null;
    }

    if (oauthAccount) {
      return {
        id: userId,
        provider: oauthAccount.provider,
        providerUserId: oauthAccount.providerUserId,
        providerUsername: oauthAccount.providerUsername,
        email: await this.#accountEmail({ userId }),
      };
    }

    if (passwordAccount) {
      return {
        id: userId,
        provider: AUTH_PROVIDER_EMAIL,
        providerUserId: userId,
        providerUsername: passwordAccount.email,
        email: await this.#accountEmail({ userId }),
      };
    }

    return null;
  }
}
