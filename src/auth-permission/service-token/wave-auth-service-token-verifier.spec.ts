import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import {
  generateKeyPair,
  exportJWK,
  exportSPKI,
  SignJWT,
  base64url,
  type JWK,
  type JWTPayload,
  type CryptoKey,
} from 'jose';
import { WaveAuthServiceTokenVerifier } from './wave-auth-service-token-verifier';
import { SessionTokenInvalidError } from '../errors/session-token-invalid-error';

const BASE_URL = 'https://auth.internal.example';
const ISSUER = 'https://api.example.com/auth';
const AUDIENCE = 'wave-usage-api';
const KID = 'signing-key';

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let publicJwk: JWK;
let publicPem: string;

const validPayload = (): JWTPayload => ({
  iss: ISSUER,
  aud: AUDIENCE,
  sub: 'key-1',
  client_id: 'key-1',
  jti: '7d4c0f5e-1111-4a2b-9c3d-000000000001',
  brokers: ['sabesp'],
  scope: 'usage.a usage.b',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 7200,
});

interface SignOptions {
  header?: Record<string, unknown>;
  payload?: JWTPayload;
  without?: string[];
  key?: CryptoKey;
}

function sign(options: SignOptions = {}): Promise<string> {
  const payload = { ...validPayload(), ...options.payload };
  for (const claim of options.without ?? []) {
    delete payload[claim];
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'at+jwt', ...options.header })
    .sign(options.key ?? privateKey);
}

function unsigned(header: Record<string, unknown>): string {
  const encode = (value: unknown): string => base64url.encode(JSON.stringify(value));
  return `${encode(header)}.${encode(validPayload())}.`;
}

function verifier(issuer = ISSUER): WaveAuthServiceTokenVerifier {
  return new WaveAuthServiceTokenVerifier({ baseUrl: BASE_URL, issuer, audience: AUDIENCE });
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  otherPrivateKey = (await generateKeyPair('RS256')).privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
  publicPem = await exportSPKI(pair.publicKey);
});

beforeEach(() => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WaveAuthServiceTokenVerifier', () => {
  it('returns sub, client id, brokers and the scope split into entries', async () => {
    const claims = await verifier().verify(await sign());

    expect(claims).toEqual({
      sub: 'key-1',
      clientId: 'key-1',
      brokers: ['sabesp'],
      scope: ['usage.a', 'usage.b'],
    });
  });

  it('returns an empty scope for a token whose scope is an empty string', async () => {
    const claims = await verifier().verify(await sign({ payload: { scope: '' } }));

    expect(claims.scope).toEqual([]);
  });

  it.each([
    ['AT+JWT'],
    ['application/at+jwt'],
  ])('accepts the media type %s as the access token type', async (typ) => {
    await expect(verifier().verify(await sign({ header: { typ } }))).resolves.toBeDefined();
  });

  it('accepts an audience array that contains the configured audience', async () => {
    const token = await sign({ payload: { aud: [AUDIENCE, 'another-api'] } });

    await expect(verifier().verify(token)).resolves.toBeDefined();
  });

  it.each([
    ['baseUrl', { baseUrl: '' }],
    ['issuer', { issuer: ' ' }],
    ['audience', { audience: '' }],
  ])('refuses to be created with an empty %s', (option, override) => {
    const options = { baseUrl: BASE_URL, issuer: ISSUER, audience: AUDIENCE, ...override };

    expect(() => new WaveAuthServiceTokenVerifier(options)).toThrow(new RegExp(`non-empty ${option}`));
  });

  describe('refuses with SessionTokenInvalidError', () => {
    it.each<[string, () => Promise<string>]>([
      ['a user token typed JWT', () => sign({ header: { typ: 'JWT' } })],
      ['a token with no typ', () => sign({ header: { typ: undefined } })],
      ['another issuer', () => sign({ payload: { iss: 'https://other.example.com/auth' } })],
      ['no issuer', () => sign({ without: ['iss'] })],
      ['another audience', () => sign({ payload: { aud: 'wave-auth-api' } })],
      ['no audience', () => sign({ without: ['aud'] })],
      ['a signature by another key under the same kid', () => sign({ key: otherPrivateKey })],
      ['an expired token', () => sign({ payload: { exp: Math.floor(Date.now() / 1000) - 1 } })],
      ['no exp', () => sign({ without: ['exp'] })],
      ['no sub', () => sign({ without: ['sub'] })],
      ['no client_id', () => sign({ without: ['client_id'] })],
      ['no jti', () => sign({ without: ['jti'] })],
      ['no scope', () => sign({ without: ['scope'] })],
      ['a scope given as an array', () => sign({ payload: { scope: ['usage.a'] } })],
      ['brokers given as a string', () => sign({ payload: { brokers: 'sabesp' } })],
      [
        'HS256 keyed with the public key',
        () =>
          new SignJWT(validPayload())
            .setProtectedHeader({ alg: 'HS256', kid: KID, typ: 'at+jwt' })
            .sign(new TextEncoder().encode(publicPem)),
      ],
      ['alg none', () => Promise.resolve(unsigned({ alg: 'none', kid: KID, typ: 'at+jwt' }))],
      ['a string that is not a JWT', () => Promise.resolve('not-a-jwt')],
    ])('%s', async (description, token) => {
      const rejection = verifier().verify(await token());
      await expect(rejection).rejects.toBeInstanceOf(SessionTokenInvalidError);
    });

    it('a token whose issuer lacks the trailing slash the configured issuer has', async () => {
      await expect(verifier(`${ISSUER}/`).verify(await sign())).rejects.toBeInstanceOf(
        SessionTokenInvalidError,
      );
    });
  });
});
