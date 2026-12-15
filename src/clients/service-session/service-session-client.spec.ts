import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { ServiceSessionClient } from './service-session-client';
import { ServiceSessionUnavailableError } from './service-session-errors';
import { setHookContext, setHookCorrelationId } from '../../core';

const BASE_URL = 'https://auth.internal.example';
const SESSION_URL = `${BASE_URL}/auth/session`;
const USAGE_URL = 'https://usage.internal.example/api/private/consumptions';
const AUDIENCE = 'wave-usage-api';
const API_KEY = 'svc-key-not-a-real-secret';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TWO_HOURS_S = 7_200;
const SIGNING_SECRET = new TextEncoder().encode('test-signing-secret-of-enough-length');

interface TokenShape {
  typ?: string;
  aud?: unknown;
  lifetimeSeconds?: number;
  issuedAtSeconds?: number;
}

let issued = 0;

async function serviceToken(shape: TokenShape = {}): Promise<string> {
  issued += 1;
  const iat = shape.issuedAtSeconds ?? Math.floor(Date.now() / SECOND);
  const payload: Record<string, unknown> = {
    sub: 'key-1',
    client_id: 'key-1',
    jti: `jti-${issued}`,
    scope: 'usage.provider_consumption.create',
    iat,
    exp: iat + (shape.lifetimeSeconds ?? TWO_HOURS_S),
    aud: 'aud' in shape ? shape.aud : AUDIENCE,
  };
  if (payload.aud === undefined) {
    delete payload.aud;
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', ...(shape.typ === undefined ? { typ: 'at+jwt' } : { typ: shape.typ }) })
    .sign(SIGNING_SECRET);
}

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
  redirect: RequestRedirect | undefined;
}

type Responder = (call: Call) => Promise<Response>;

const issuing = (shape: TokenShape = {}): Responder => async () =>
  new Response(JSON.stringify({ token: await serviceToken(shape) }), { status: 200 });

const answering = (status: number): Responder => () => Promise.resolve(new Response('{}', { status }));

class Network {
  sessionCalls: Call[] = [];
  usageCalls: Call[] = [];
  authApi: Responder = issuing();
  usageApi: Responder = answering(200);

  readonly fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
      redirect: init.redirect,
    };
    if (call.url === SESSION_URL) {
      this.sessionCalls.push(call);
      return this.authApi(call);
    }
    this.usageCalls.push(call);
    return this.usageApi(call);
  };

  bearers(): string[] {
    return this.usageCalls.map((call) => call.headers.get('authorization') ?? '');
  }
}

const createClient = (baseUrl = BASE_URL): ServiceSessionClient =>
  new ServiceSessionClient({ baseUrl, audience: AUDIENCE, apiKey: API_KEY });

let network: Network;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T00:15:00Z'));
  network = new Network();
  vi.stubGlobal('fetch', network.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ServiceSessionClient - one token per instance', () => {
  it('asks the Auth API for a session with the key and audience, then calls with the bearer', async () => {
    const client = createClient();

    await client.fetch(USAGE_URL, { method: 'POST', body: '{"a":1}' });

    expect(network.sessionCalls).toHaveLength(1);
    const [exchange] = network.sessionCalls;
    expect(exchange.method).toBe('POST');
    expect(exchange.headers.get('x-api-key')).toBe(API_KEY);
    expect(exchange.headers.get('content-type')).toBe('application/json');
    expect(exchange.body).toBe('{"audience":"wave-usage-api"}');
    expect(exchange.redirect).toBe('manual');
    const token = await client.getToken();
    expect(network.bearers()).toEqual([`Bearer ${token}`]);
  });

  it('joins a base url with a trailing slash with a single slash', async () => {
    await createClient(`${BASE_URL}/`).getToken();

    expect(network.sessionCalls.map((call) => call.url)).toEqual([SESSION_URL]);
  });

  it('propagates the correlation id of the request in flight to the exchange', async () => {
    const client = createClient();

    await setHookContext(async () => {
      setHookCorrelationId('corr-abc-123');
      await client.getToken();
    });

    expect(network.sessionCalls[0].headers.get('x-correlation-id')).toBe('corr-abc-123');
  });

  it('reuses the token for every call while it is fresh', async () => {
    const client = createClient();

    for (let call = 0; call < 1_000; call += 1) {
      vi.setSystemTime(Date.now() + 3_600);
      await client.fetch(USAGE_URL);
    }

    expect(network.sessionCalls).toHaveLength(1);
    expect(new Set(network.bearers()).size).toBe(1);
  });

  it('shares a single exchange among concurrent calls without a token', async () => {
    const client = createClient();

    await Promise.all(Array.from({ length: 50 }, () => client.fetch(USAGE_URL)));

    expect(network.sessionCalls).toHaveLength(1);
    expect(network.usageCalls).toHaveLength(50);
    expect(new Set(network.bearers()).size).toBe(1);
  });

  it('hands the same error to every concurrent call when the shared exchange fails', async () => {
    network.authApi = answering(503);
    const client = createClient();

    const results = await Promise.allSettled(Array.from({ length: 10 }, () => client.getToken()));

    expect(network.sessionCalls).toHaveLength(1);
    const reasons = results.map((result) => (result.status === 'rejected' ? result.reason : undefined));
    expect(reasons[0]).toBeInstanceOf(ServiceSessionUnavailableError);
    expect(new Set(reasons).size).toBe(1);
  });

  it('counts the token lifetime from its receipt, not from exp against the instance clock', async () => {
    const instanceAheadBy = 10 * MINUTE;
    const issuedAtSeconds = Math.floor((Date.now() - instanceAheadBy) / SECOND);
    network.authApi = issuing({ issuedAtSeconds });
    const client = createClient();
    const first = await client.getToken();

    vi.setSystemTime(Date.now() + 115 * MINUTE);
    await client.fetch(USAGE_URL);

    expect(network.bearers()).toEqual([`Bearer ${first}`]);
  });

  it('adds only the bearer to the caller request, replacing its authorization and never sending a key', async () => {
    const client = createClient();

    await client.fetch(USAGE_URL, {
      method: 'PUT',
      body: 'payload',
      headers: { authorization: 'Basic old', 'x-api-key': 'caller-key', 'x-tenant-id': 'sabesp' },
    });

    const [call] = network.usageCalls;
    expect(call.method).toBe('PUT');
    expect(call.body).toBe('payload');
    expect(call.headers.get('authorization')).toBe(`Bearer ${await client.getToken()}`);
    expect(call.headers.get('x-api-key')).toBeNull();
    expect(call.headers.get('x-tenant-id')).toBe('sabesp');
  });
});
