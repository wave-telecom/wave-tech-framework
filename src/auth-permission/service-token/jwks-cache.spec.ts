import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, type JWK, type CryptoKey } from 'jose';
import { WaveAuthServiceTokenVerifier } from './wave-auth-service-token-verifier';
import { SessionTokenInvalidError } from '../errors/session-token-invalid-error';
import { PermissionValidatorUnavailableError } from '../errors/permission-validator-unavailable-error';
import { Logger } from '../../core/logger';

const BASE_URL = 'https://auth.internal.example';
const JWKS_URL = `${BASE_URL}/.well-known/jwks.json`;
const ISSUER = 'https://api.example.com/auth';
const AUDIENCE = 'wave-usage-api';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

let current: SigningKey;
let next: SigningKey;

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await generateKeyPair('RS256');
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: { ...(await exportJWK(pair.publicKey)), kid, alg: 'RS256', use: 'sig' },
  };
}

function tokenSignedBy(key: SigningKey): Promise<string> {
  return new SignJWT({ client_id: 'key-1', brokers: ['sabesp'], scope: 'usage.a' })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid, typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject('key-1')
    .setJti('7d4c0f5e-1111-4a2b-9c3d-000000000001')
    .setIssuedAt()
    .setExpirationTime('12h')
    .sign(key.privateKey);
}

type Responder = () => Promise<Response>;

const publishing = (...keys: SigningKey[]): Responder => () => {
  const body = JSON.stringify({ keys: keys.map((key) => key.publicJwk) });
  return Promise.resolve(new Response(body, { status: 200 }));
};

const failingWith = (status: number): Responder => () => Promise.resolve(new Response('', { status }));

const hanging: Responder = () => new Promise<Response>(() => undefined);

class JwksEndpoint {
  public calls = 0;

  constructor(public responder: Responder) {}

  readonly fetch = (input: unknown): Promise<Response> => {
    expect(String(input)).toBe(JWKS_URL);
    this.calls += 1;
    return this.responder();
  };
}

const createVerifier = (): WaveAuthServiceTokenVerifier =>
  new WaveAuthServiceTokenVerifier({ baseUrl: BASE_URL, issuer: ISSUER, audience: AUDIENCE });

beforeAll(async () => {
  current = await signingKey('current');
  next = await signingKey('next');
});

describe('WaveAuthServiceTokenVerifier JWKS cache', () => {
  let endpoint: JwksEndpoint;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date('2026-12-14T03:00:00Z'),
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    endpoint = new JwksEndpoint(publishing(current));
    vi.stubGlobal('fetch', endpoint.fetch);
    warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fetches the JWKS on creation, before any token arrives', async () => {
    createVerifier();
    await vi.advanceTimersByTimeAsync(0);

    expect(endpoint.calls).toBe(1);
  });

  it('shares one fetch among verifications that arrive while it is in flight', async () => {
    const verifier = createVerifier();
    const token = await tokenSignedBy(current);

    const results = await Promise.all(Array.from({ length: 50 }, () => verifier.verify(token)));

    expect(results).toHaveLength(50);
    expect(endpoint.calls).toBe(1);
  });

  describe('a kid missing from the copy', () => {
    it('refetches once when the last attempt is a minute old, then accepts the new key', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = publishing(current, next);
      await vi.advanceTimersByTimeAsync(61 * SECOND);

      await expect(verifier.verify(await tokenSignedBy(next))).resolves.toBeDefined();
      expect(endpoint.calls).toBe(2);
    });

    it('refuses with 401 without fetching when the last attempt is under a minute old', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = publishing(current, next);
      await vi.advanceTimersByTimeAsync(30 * SECOND);

      await expect(verifier.verify(await tokenSignedBy(next))).rejects.toBeInstanceOf(
        SessionTokenInvalidError,
      );
      expect(endpoint.calls).toBe(1);
    });

    it('fetches once for two unknown kids ten seconds apart', async () => {
      const unknown = await signingKey('unknown');
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);

      await expect(verifier.verify(await tokenSignedBy(unknown))).rejects.toBeInstanceOf(
        SessionTokenInvalidError,
      );
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      await expect(verifier.verify(await tokenSignedBy(unknown))).rejects.toBeInstanceOf(
        SessionTokenInvalidError,
      );

      expect(endpoint.calls).toBe(2);
    });
  });

  describe('scheduled refresh', () => {
    it('refreshes ten minutes after a successful fetch', async () => {
      createVerifier();
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(10 * MINUTE - SECOND);
      expect(endpoint.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(SECOND);
      expect(endpoint.calls).toBe(2);
    });

    it('verifies with the copy in memory while a refresh is still in flight', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = hanging;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      await expect(verifier.verify(await tokenSignedBy(current))).resolves.toBeDefined();
      expect(endpoint.calls).toBe(2);
    });

    it('replaces the whole copy, so a kid the new JWKS drops is refused', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = publishing(next);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      await expect(verifier.verify(await tokenSignedBy(current))).rejects.toBeInstanceOf(
        SessionTokenInvalidError,
      );
      await expect(verifier.verify(await tokenSignedBy(next))).resolves.toBeDefined();
    });
  });

  describe('a failed fetch with a copy in memory', () => {
    it.each<[string, Responder]>([
      ['a 503', failingWith(503)],
      ['a 200 whose body is not JSON', () => Promise.resolve(new Response('<html>'))],
      ['a JWKS with no keys', () => Promise.resolve(new Response('{"keys":[]}', { status: 200 }))],
      ['a JWKS whose only key is not a key', () => Promise.resolve(new Response('{"keys":[{"foo":"bar"}]}'))],
      [
        'a JWKS whose only RSA key lacks its modulus',
        () => Promise.resolve(new Response('{"keys":[{"kty":"RSA","kid":"x"}]}')),
      ],
      ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ])('keeps the last good copy after %s', async (description, responder) => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = responder;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      await expect(verifier.verify(await tokenSignedBy(current))).resolves.toBeDefined();
      expect(endpoint.calls).toBe(2);
    });

    it('keeps accepting tokens through a three hour outage, trying at most once a minute', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = failingWith(503);
      const token = await tokenSignedBy(current);

      for (let elapsed = 0; elapsed < 180; elapsed += 1) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        await expect(verifier.verify(token)).resolves.toBeDefined();
      }

      expect(endpoint.calls).toBeGreaterThan(150);
      expect(endpoint.calls).toBeLessThanOrEqual(1 + 180);
    });

    it('retries a minute after the failure', async () => {
      createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = failingWith(503);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(endpoint.calls).toBe(2);

      await vi.advanceTimersByTimeAsync(MINUTE - SECOND);
      expect(endpoint.calls).toBe(2);
      await vi.advanceTimersByTimeAsync(SECOND);
      expect(endpoint.calls).toBe(3);
    });

    it('logs a warning with the JWKS url and the reason, never the token', async () => {
      const verifier = createVerifier();
      await vi.advanceTimersByTimeAsync(0);
      endpoint.responder = failingWith(503);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      const token = await tokenSignedBy(current);
      await verifier.verify(token);

      expect(warn).toHaveBeenCalledWith(
        'JWKS fetch failed',
        expect.objectContaining({ url: JWKS_URL, reason: expect.stringContaining('503') }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    });
  });

  describe('a failed fetch with no copy yet', () => {
    it('answers 503 until a retry five seconds later succeeds', async () => {
      endpoint.responder = failingWith(503);
      const verifier = createVerifier();
      const token = await tokenSignedBy(current);

      await expect(verifier.verify(token)).rejects.toBeInstanceOf(
        PermissionValidatorUnavailableError,
      );
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await expect(verifier.verify(token)).rejects.toBeInstanceOf(
        PermissionValidatorUnavailableError,
      );
      expect(endpoint.calls).toBe(1);

      endpoint.responder = publishing(current);
      await vi.advanceTimersByTimeAsync(3 * SECOND);

      await expect(verifier.verify(token)).resolves.toBeDefined();
      expect(endpoint.calls).toBe(2);
    });

    it('tries at most once every five seconds however many requests arrive', async () => {
      endpoint.responder = failingWith(503);
      const verifier = createVerifier();
      const token = await tokenSignedBy(current);

      for (let elapsed = 0; elapsed < 60; elapsed += 1) {
        await verifier.verify(token).catch(() => undefined);
        await verifier.verify(token).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(SECOND);
      }

      expect(endpoint.calls).toBeLessThanOrEqual(1 + 60 / 5);
    });
  });
});
