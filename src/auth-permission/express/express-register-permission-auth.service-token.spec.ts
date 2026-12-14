import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { Server } from 'node:http';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, type JWK, type CryptoKey } from 'jose';
import {
  expressRegisterPermissionAuth,
  API_KEY_HEADER,
  AUTHORIZATION_HEADER,
  BROKER_ID_HEADER,
  type ExpressPermissionAuth,
} from './express-register-permission-auth';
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
const JWKS_URL = `${BASE_URL}/.well-known/jwks.json`;
const ISSUER = 'https://api.example.com/auth';
const AUDIENCE = 'wave-usage-api';
const KID = 'signing-key';
const PERMISSION = 'usage.consumption.read';

let privateKey: CryptoKey;
let publicJwk: JWK;
const realFetch = globalThis.fetch;

const jwksResponse = (): Promise<globalThis.Response> =>
  Promise.resolve(new globalThis.Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 }));

class RecordingValidator implements PermissionValidator {
  public readonly calls: PermissionValidationRequest[] = [];

  validate(request: PermissionValidationRequest): Promise<PermissionValidationResult> {
    this.calls.push(request);
    return Promise.resolve({ authorized: true, brokers: ['sabesp'] });
  }
}

interface TokenOverrides {
  scope?: string;
  brokers?: string[];
  typ?: string;
}

function signServiceToken(overrides: TokenOverrides = {}): Promise<string> {
  return new SignJWT({
    client_id: 'key-1',
    brokers: overrides.brokers ?? ['sabesp'],
    scope: overrides.scope ?? PERMISSION,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID, typ: overrides.typ ?? 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject('key-1')
    .setJti('7d4c0f5e-1111-4a2b-9c3d-000000000001')
    .setIssuedAt()
    .setExpirationTime('2h')
    .sign(privateKey);
}

function errorHandler(error: Error, req: Request, res: Response, next: NextFunction): void {
  const statusByError: [new (...args: never[]) => Error, number][] = [
    [PermissionValidatorUnauthorizedError, 401],
    [SessionTokenInvalidError, 401],
    [PermissionDeniedError, 403],
    [MalformedBrokerHeaderError, 400],
    [AmbiguousBrokerTargetError, 400],
    [PermissionValidatorUnavailableError, 503],
  ];
  const status = statusByError.find(([type]) => error instanceof type)?.[1] ?? 500;
  res.status(status).json({ error: error.name });
}

const serviceTokenVerifier = (): WaveAuthServiceTokenVerifier =>
  new WaveAuthServiceTokenVerifier({ baseUrl: BASE_URL, issuer: ISSUER, audience: AUDIENCE });

function buildApp(
  validator: PermissionValidator,
  routes: Record<string, RouteProperties>,
): Express {
  const app = express();
  const auth: ExpressPermissionAuth = expressRegisterPermissionAuth({
    validator,
    serviceTokenVerifier: serviceTokenVerifier(),
    routes,
  });
  app.use(auth.middleware);
  app.get('/balances', (req, res) => res.json({ scope: requireBrokerContext(req).scope }));
  app.get('/tenant-wide', (req, res) => res.json({ hasBrokerContext: req.brokerContext !== undefined }));
  app.get('/listing', (req, res) => res.json({ scope: requireBrokerContext(req).scope }));
  app.use(errorHandler);
  return app;
}

async function listen(app: Express): Promise<{ server: Server; baseUrl: string }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected the Express server to bind to a TCP port.');
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

const bearer = (token: string): Record<string, string> => ({ [AUTHORIZATION_HEADER]: `Bearer ${token}` });

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
});

describe('expressRegisterPermissionAuth with acceptsServiceToken', () => {
  let server: Server;
  let baseUrl: string;
  let validator: RecordingValidator;
  const routes: Record<string, RouteProperties> = {
    'GET /balances': { permissionName: PERMISSION, acceptsServiceToken: true },
    'GET /tenant-wide': { permissionName: PERMISSION, acceptsServiceToken: true, brokerScoped: false },
    'GET /listing': { permissionName: PERMISSION },
  };

  const get = async (path: string, headers: Record<string, string>): Promise<globalThis.Response> =>
    realFetch(`${baseUrl}${path}`, { headers });

  beforeEach(async () => {
    vi.stubGlobal('fetch', (input: string | URL | globalThis.Request, init?: RequestInit) =>
      String(input) === JWKS_URL
        ? jwksResponse()
        : realFetch(input, init),
    );
    validator = new RecordingValidator();
    ({ server, baseUrl } = await listen(buildApp(validator, routes)));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    vi.unstubAllGlobals();
  });

  it('reaches the handler with the token brokers as scope, without asking the validator', async () => {
    const res = await get('/balances', bearer(await signServiceToken({ scope: 'usage.x usage.consumption.read' })));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ scope: ['sabesp'] });
    expect(validator.calls).toHaveLength(0);
  });

  it.each([
    ['a longer name sharing the prefix', { scope: 'usage.consumption.reader' }, {}, 403],
    ['an empty scope', { scope: '' }, {}, 403],
    ['a user token typed JWT', { typ: 'JWT' }, {}, 401],
    ['a broker the token does not carry', { brokers: ['sabesp', 'tim'] }, { [BROKER_ID_HEADER]: 'other' }, 403],
    ['two brokers on a single-broker route', { brokers: ['sabesp', 'tim'] }, {}, 400],
  ])('refuses %s', async (description, overrides, headers, status) => {
    const res = await get('/balances', { ...bearer(await signServiceToken(overrides)), ...headers });

    expect(res.status).toBe(status);
  });

  it('answers 401 to a token that is not a JWT', async () => {
    expect((await get('/balances', bearer('not-a-jwt'))).status).toBe(401);
  });

  it('narrows to the broker the x-broker-id header selects', async () => {
    const token = await signServiceToken({ brokers: ['sabesp', 'tim'] });

    const res = await get('/balances', { ...bearer(token), [BROKER_ID_HEADER]: 'tim' });

    expect(await res.json()).toEqual({ scope: ['tim'] });
  });

  it('leaves the broker context unset on a route that is not broker scoped', async () => {
    const res = await get('/tenant-wide', bearer(await signServiceToken()));

    expect(await res.json()).toEqual({ hasBrokerContext: false });
  });

  it('takes the x-api-key path when an API key is also sent', async () => {
    const res = await get('/balances', { ...bearer(await signServiceToken({ scope: '' })), [API_KEY_HEADER]: 'k' });

    expect(res.status).toBe(200);
    expect(validator.calls).toHaveLength(1);
  });

  it('answers 401 to a bearer-only request on a route that accepts no bearer token', async () => {
    const res = await get('/listing', bearer(await signServiceToken()));

    expect(res.status).toBe(401);
    expect(validator.calls).toHaveLength(0);
  });
});

describe('expressRegisterPermissionAuth registration with acceptsServiceToken', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', jwksResponse);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws naming the route when no serviceTokenVerifier is given', () => {
    expect(() =>
      expressRegisterPermissionAuth({
        validator: new RecordingValidator(),
        routes: { 'GET /balances': { permissionName: PERMISSION, acceptsServiceToken: true } },
      }),
    ).toThrow(/GET \/balances sets acceptsServiceToken .*serviceTokenVerifier/);
  });

  it('throws naming the route when the API key is read from the authorization header', () => {
    expect(() =>
      expressRegisterPermissionAuth({
        validator: new RecordingValidator(),
        serviceTokenVerifier: serviceTokenVerifier(),
        apiKeyHeader: ['x-api-key', 'Authorization'],
        routes: { 'GET /balances': { permissionName: PERMISSION, acceptsServiceToken: true } },
      }),
    ).toThrow(/GET \/balances sets acceptsServiceToken .*authorization header/);
  });

  it('throws naming the route when it also accepts the session token', () => {
    expect(() =>
      expressRegisterPermissionAuth({
        validator: new RecordingValidator(),
        serviceTokenVerifier: serviceTokenVerifier(),
        sessionTokenVerifier: { verify: () => Promise.resolve({ sub: 'k', brokers: [] }) },
        routes: {
          'GET /balances': { permissionName: PERMISSION, acceptsServiceToken: true, acceptsSessionToken: true },
        },
      }),
    ).toThrow(/GET \/balances sets both acceptsServiceToken and acceptsSessionToken/);
  });

  it('applies the service token path to an ad hoc route given to assertHasPermission', async () => {
    const { assertHasPermission } = expressRegisterPermissionAuth({
      validator: new RecordingValidator(),
      serviceTokenVerifier: serviceTokenVerifier(),
      routes: {},
    });
    const request = {
      headers: { authorization: `Bearer ${await signServiceToken()}` },
      rawHeaders: ['authorization', `Bearer ${await signServiceToken()}`],
      query: {},
    } as unknown as Request;

    await assertHasPermission(request, { permissionName: PERMISSION, acceptsServiceToken: true });
    await expect(
      assertHasPermission(request, { permissionName: 'usage.other', acceptsServiceToken: true }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);

    expect(request.brokerContext?.scope).toEqual(['sabesp']);
  });

  it('throws when assertHasPermission reaches an ad hoc service token route with no verifier', async () => {
    const { assertHasPermission } = expressRegisterPermissionAuth({
      validator: new RecordingValidator(),
      routes: {},
    });
    const request = {
      headers: { authorization: `Bearer ${await signServiceToken()}` },
      rawHeaders: [],
      query: {},
    } as unknown as Request;

    await expect(
      assertHasPermission(request, { permissionName: PERMISSION, acceptsServiceToken: true }),
    ).rejects.toThrow(/no serviceTokenVerifier/);
  });
});
