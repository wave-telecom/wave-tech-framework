import { request as httpRequest } from 'node:http';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, type JWK, type CryptoKey } from 'jose';
import { registerPermissionAuth, API_KEY_HEADER, AUTHORIZATION_HEADER, BROKER_ID_HEADER } from './register-permission-auth';
import { requireBrokerContext } from '../broker-context';
import { WaveAuthServiceTokenVerifier } from '../service-token/wave-auth-service-token-verifier';
import { PermissionValidatorUnauthorizedError } from '../errors/permission-validator-unauthorized-error';
import { PermissionValidatorUnavailableError } from '../errors/permission-validator-unavailable-error';
import { PermissionDeniedError } from '../errors/permission-denied-error';
import { MalformedBrokerHeaderError } from '../errors/malformed-broker-header-error';
import { AmbiguousBrokerTargetError } from '../errors/ambiguous-broker-target-error';
import { SessionTokenInvalidError } from '../errors/session-token-invalid-error';
import type {
  PermissionValidationRequest,
  PermissionValidationResult,
  PermissionValidator,
} from '../api-key/permission-validator';
import type { RouteProperties } from '../route-properties';

const BASE_URL = 'https://auth.internal.example';
const ISSUER = 'https://api.example.com/auth';
const AUDIENCE = 'wave-usage-api';
const KID = 'signing-key';
const PERMISSION = 'usage.consumption.create';

let privateKey: CryptoKey;
let publicJwk: JWK;

class RecordingValidator implements PermissionValidator {
  public readonly calls: PermissionValidationRequest[] = [];

  constructor(private readonly brokers: string[] = ['sabesp']) {}

  validate(request: PermissionValidationRequest): Promise<PermissionValidationResult> {
    this.calls.push(request);
    return Promise.resolve({ authorized: true, brokers: this.brokers });
  }
}

interface TokenOverrides {
  scope?: string;
  brokers?: string[];
}

function signServiceToken(overrides: TokenOverrides = {}): Promise<string> {
  return new SignJWT({
    client_id: 'key-1',
    brokers: overrides.brokers ?? ['sabesp'],
    scope: overrides.scope ?? PERMISSION,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject('key-1')
    .setJti('7d4c0f5e-1111-4a2b-9c3d-000000000001')
    .setIssuedAt()
    .setExpirationTime('2h')
    .sign(privateKey);
}

function errorHandler(error: Error, request: unknown, reply: FastifyReply): void {
  const statusByError: [new (...args: never[]) => Error, number][] = [
    [PermissionValidatorUnauthorizedError, 401],
    [SessionTokenInvalidError, 401],
    [PermissionDeniedError, 403],
    [MalformedBrokerHeaderError, 400],
    [AmbiguousBrokerTargetError, 400],
    [PermissionValidatorUnavailableError, 503],
  ];
  const status = statusByError.find(([type]) => error instanceof type)?.[1] ?? 500;
  reply.status(status).send({ error: error.name });
}

function buildApp(
  validator: PermissionValidator,
  routes: Record<string, RouteProperties>,
): FastifyInstance {
  const app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  registerPermissionAuth(app, {
    validator,
    serviceTokenVerifier: new WaveAuthServiceTokenVerifier({
      baseUrl: BASE_URL,
      issuer: ISSUER,
      audience: AUDIENCE,
    }),
    routes,
  });
  app.post('/consumptions', (request) => ({ scope: requireBrokerContext(request).scope }));
  app.get('/tenant-wide', (request) => ({ hasBrokerContext: request.brokerContext !== undefined }));
  app.get('/listing', (request) => ({ scope: requireBrokerContext(request).scope }));
  return app;
}

const bearer = (token: string): Record<string, string> => ({ [AUTHORIZATION_HEADER]: `Bearer ${token}` });

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
});

describe('registerPermissionAuth with acceptsServiceToken', () => {
  let app: FastifyInstance;
  let validator: RecordingValidator;
  const routes: Record<string, RouteProperties> = {
    'POST /consumptions': { permissionName: PERMISSION, acceptsServiceToken: true },
    'GET /tenant-wide': { permissionName: PERMISSION, acceptsServiceToken: true, brokerScoped: false },
    'GET /listing': { permissionName: PERMISSION, acceptsServiceToken: true, singleBroker: false },
  };

  beforeEach(() => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })),
    );
    validator = new RecordingValidator();
    app = buildApp(validator, routes);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  it('reaches the handler with the token brokers as scope, without asking the validator', async () => {
    const token = await signServiceToken({ scope: 'usage.other usage.consumption.create' });

    const res = await app.inject({ method: 'POST', url: '/consumptions', headers: bearer(token) });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ scope: ['sabesp'] });
    expect(validator.calls).toHaveLength(0);
  });

  it.each([
    ['a longer name sharing the prefix', 'usage.consumption.created', 403],
    ['a shorter prefix of the name', 'usage.consumption', 403],
    ['the name in another case', 'USAGE.CONSUMPTION.CREATE', 403],
    ['the name after a double space', 'usage.other  usage.consumption.create', 200],
  ])('matches the scope by whole entry: %s', async (description, scope, status) => {
    const res = await app.inject({
      method: 'POST',
      url: '/consumptions',
      headers: bearer(await signServiceToken({ scope })),
    });

    expect(res.statusCode).toBe(status);
  });

  it.each([
    ['an empty scope', ''],
    ['a scope holding only other permissions', 'usage.other'],
  ])('denies %s with 403', async (description, scope) => {
    const res = await app.inject({
      method: 'POST',
      url: '/consumptions',
      headers: bearer(await signServiceToken({ scope })),
    });

    expect(res.statusCode).toBe(403);
  });

  it('answers 401 to an invalid service token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/consumptions',
      headers: bearer('not-a-jwt'),
    });

    expect(res.statusCode).toBe(401);
  });

  it('answers 401 to a bearer-only request on a route that accepts no bearer token', async () => {
    await app.close();
    app = buildApp(validator, { ...routes, 'GET /listing': { permissionName: PERMISSION } });

    const res = await app.inject({
      method: 'GET',
      url: '/listing',
      headers: bearer(await signServiceToken()),
    });

    expect(res.statusCode).toBe(401);
    expect(validator.calls).toHaveLength(0);
  });

  it('takes the x-api-key path when an API key is also sent, ignoring the bearer token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/consumptions',
      headers: { ...bearer(await signServiceToken({ scope: '' })), [API_KEY_HEADER]: 'secret' },
    });

    expect(res.statusCode).toBe(200);
    expect(validator.calls).toHaveLength(1);
  });

  it.each([
    ['narrows to the broker the header selects', ['sabesp', 'tim'], { [BROKER_ID_HEADER]: 'sabesp' }, '/listing', 200, { scope: ['sabesp'] }],
    ['selects a broker the token repeats', ['sabesp', 'sabesp', 'tim'], { [BROKER_ID_HEADER]: 'sabesp' }, '/consumptions', 200, { scope: ['sabesp'] }],
    ['denies a broker the token does not carry', ['sabesp', 'tim'], { [BROKER_ID_HEADER]: 'other' }, '/listing', 403, undefined],
    ['denies a token with no broker', [], {}, '/consumptions', 403, undefined],
    ['asks to pick one of two brokers on a single-broker route', ['sabesp', 'tim'], {}, '/consumptions', 400, undefined],
    ['leaves the broker context unset on a route that is not broker scoped', ['sabesp'], {}, '/tenant-wide', 200, { hasBrokerContext: false }],
  ])('%s', async (description, brokers, headers, url, status, body) => {
    const res = await app.inject({
      method: url === '/consumptions' ? 'POST' : 'GET',
      url,
      headers: { ...bearer(await signServiceToken({ brokers })), ...headers },
    });

    expect(res.statusCode).toBe(status);
    if (body !== undefined) {
      expect(res.json()).toEqual(body);
    }
  });

  it('refuses an x-broker-id header sent twice with 400', async () => {
    const token = await signServiceToken({ brokers: ['sabesp', 'tim'] });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected the Fastify server to bind to a TCP port.');
    }

    const statusCode = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        {
          method: 'GET',
          host: '127.0.0.1',
          port: address.port,
          path: '/listing',
          headers: { ...bearer(token), [BROKER_ID_HEADER]: ['sabesp', 'tim'] },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(statusCode).toBe(400);
  });
});

describe('registerPermissionAuth registration with acceptsServiceToken', () => {
  let app: FastifyInstance;
  const verifier = (): WaveAuthServiceTokenVerifier =>
    new WaveAuthServiceTokenVerifier({ baseUrl: BASE_URL, issuer: ISSUER, audience: AUDIENCE });

  beforeEach(() => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })),
    );
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  it('throws naming the route when no serviceTokenVerifier is given', () => {
    expect(() =>
      registerPermissionAuth(app, {
        validator: new RecordingValidator(),
        routes: { 'POST /consumptions': { permissionName: PERMISSION, acceptsServiceToken: true } },
      }),
    ).toThrow(/POST \/consumptions sets acceptsServiceToken .*serviceTokenVerifier/);
  });

  it('throws naming the route when the API key is read from the authorization header', () => {
    expect(() =>
      registerPermissionAuth(app, {
        validator: new RecordingValidator(),
        serviceTokenVerifier: verifier(),
        apiKeyHeader: 'authorization',
        routes: { 'POST /consumptions': { permissionName: PERMISSION, acceptsServiceToken: true } },
      }),
    ).toThrow(/POST \/consumptions sets acceptsServiceToken .*authorization header/);
  });

  it('throws naming the route when it also accepts the session token', () => {
    expect(() =>
      registerPermissionAuth(app, {
        validator: new RecordingValidator(),
        serviceTokenVerifier: verifier(),
        sessionTokenVerifier: { verify: () => Promise.resolve({ sub: 'k', brokers: [] }) },
        routes: {
          'POST /consumptions': {
            permissionName: PERMISSION,
            acceptsServiceToken: true,
            acceptsSessionToken: true,
          },
        },
      }),
    ).toThrow(/POST \/consumptions sets both acceptsServiceToken and acceptsSessionToken/);
  });

  it('applies the service token path to an ad hoc route given to assertHasPermission', async () => {
    const assertHasPermission = registerPermissionAuth(app, {
      validator: new RecordingValidator(),
      serviceTokenVerifier: verifier(),
      routes: {},
      publicPaths: ['/webhook'],
    });
    app.post('/webhook', async (request) => {
      await assertHasPermission(request, { permissionName: 'usage.webhook', acceptsServiceToken: true });
      return { scope: requireBrokerContext(request).scope };
    });

    const granted = await app.inject({
      method: 'POST',
      url: '/webhook',
      headers: bearer(await signServiceToken({ scope: 'usage.webhook' })),
    });
    const denied = await app.inject({
      method: 'POST',
      url: '/webhook',
      headers: bearer(await signServiceToken({ scope: PERMISSION })),
    });

    expect(granted.statusCode).toBe(200);
    expect(granted.json()).toEqual({ scope: ['sabesp'] });
    expect(denied.statusCode).toBe(403);
  });
});
