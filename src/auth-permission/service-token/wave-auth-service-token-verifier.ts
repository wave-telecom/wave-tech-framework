import { jwtVerify } from 'jose';
import { z } from 'zod';
import { SessionTokenInvalidError } from '../errors/session-token-invalid-error';
import { PermissionValidatorUnavailableError } from '../errors/permission-validator-unavailable-error';
import { JwksCache, JwksUnavailableError } from './jwks-cache';
import type { ServiceTokenClaims, ServiceTokenVerifier } from './service-token-verifier';

const JWKS_PATH = '/.well-known/jwks.json';
const ALGORITHMS = ['RS256', 'ES256'];
const TOKEN_TYPE = 'at+jwt';

const claimsSchema = z.object({
  sub: z.string().min(1),
  client_id: z.string().min(1),
  jti: z.string().min(1),
  brokers: z.array(z.string()),
  scope: z.string(),
});

export interface WaveAuthServiceTokenVerifierOptions {
  baseUrl: string;
  issuer: string;
  audience: string;
}

export class WaveAuthServiceTokenVerifier implements ServiceTokenVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly jwks: JwksCache;

  constructor(options: WaveAuthServiceTokenVerifierOptions) {
    const baseUrl = requireOption(options.baseUrl, 'baseUrl');
    this.issuer = requireOption(options.issuer, 'issuer');
    this.audience = requireOption(options.audience, 'audience');
    this.jwks = new JwksCache(new URL(`${baseUrl.replace(/\/+$/, '')}${JWKS_PATH}`));
  }

  async verify(token: string): Promise<ServiceTokenClaims> {
    const parsed = claimsSchema.safeParse(await this.verifySignature(token));
    if (!parsed.success) {
      throw new SessionTokenInvalidError(
        'the service token does not carry sub, client_id, jti, brokers and scope',
      );
    }
    return {
      sub: parsed.data.sub,
      clientId: parsed.data.client_id,
      brokers: parsed.data.brokers,
      scope: parsed.data.scope.split(' ').filter((entry) => entry.length > 0),
    };
  }

  private async verifySignature(token: string): Promise<unknown> {
    try {
      const { payload } = await jwtVerify(token, this.jwks.getKey, {
        algorithms: ALGORITHMS,
        typ: TOKEN_TYPE,
        issuer: this.issuer,
        audience: this.audience,
        requiredClaims: ['exp'],
      });
      return payload;
    } catch (cause) {
      if (cause instanceof JwksUnavailableError) {
        throw new PermissionValidatorUnavailableError(cause.message);
      }
      throw new SessionTokenInvalidError(
        `the service token failed verification — ${describeFailure(cause)}`,
      );
    }
  }
}

function requireOption(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`WaveAuthServiceTokenVerifier requires a non-empty ${name}`);
  }
  return value;
}

const describeFailure = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown verification failure';
