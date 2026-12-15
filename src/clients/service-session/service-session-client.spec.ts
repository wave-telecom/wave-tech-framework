import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { ServiceSessionClient } from './service-session-client';
import { ServiceSessionUnavailableError } from './service-session-errors';
import { setHookContext, setHookCorrelationId } from '../../core';
import { Logger } from '../../core/logger';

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
  rawBody: RequestInit['body'];
  redirect: RequestRedirect | undefined;
}

type Responder = (call: Call) => Promise<Response>;

const issuing = (shape: TokenShape = {}): Responder => async () =>
  new Response(JSON.stringify({ token: await serviceToken(shape) }), { status: 200 });

const hanging: Responder = () => new Promise<Response>(() => undefined);

const flush = (): Promise<void> => new Promise((resolve) => {
  setImmediate(resolve);
});

const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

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
      rawBody: init.body,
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

describe('ServiceSessionClient - renewal before expiry', () => {
  it.each([
    [0, TWO_HOURS_S, 5_400],
    [0.999_999, TWO_HOURS_S, 6_120],
    [0, 600, 450],
    [0.999_999, 600, 510],
  ])('draws the renewal point from 75%% to 85%% of the lifetime (random %s, %ss token -> %ss)',
    async (random, lifetimeSeconds, renewAtSeconds) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      network.authApi = issuing({ lifetimeSeconds });
      const client = createClient();
      await client.getToken();

      advance(renewAtSeconds * SECOND - 2 * SECOND);
      await client.getToken();
      await flush();
      expect(network.sessionCalls).toHaveLength(1);

      advance(2 * SECOND);
      await client.getToken();
      await flush();
      expect(network.sessionCalls).toHaveLength(2);
    });

  it('keeps answering with the current token while one background renewal runs', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const client = createClient();
    const first = await client.getToken();
    network.authApi = hanging;

    advance(5_400 * SECOND);
    for (let call = 0; call < 20; call += 1) {
      await client.fetch(USAGE_URL);
    }

    expect(network.sessionCalls).toHaveLength(2);
    expect(network.bearers()).toEqual(Array.from({ length: 20 }, () => `Bearer ${first}`));
  });

  it('switches to the renewed token once the background renewal lands', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const client = createClient();
    const first = await client.getToken();

    advance(5_400 * SECOND);
    await client.getToken();

    await vi.waitFor(async () => {
      expect(await client.getToken()).not.toBe(first);
    });
    expect(network.sessionCalls).toHaveLength(2);
  });

  it('waits for a new token once the remaining life is within 30 s on a 2 h token', async () => {
    const client = createClient();
    const first = await client.getToken();

    advance((TWO_HOURS_S - 30) * SECOND);
    const next = await client.getToken();

    expect(next).not.toBe(first);
    expect(network.sessionCalls).toHaveLength(2);
  });

  it('scales the grace to 10% of a short token so its renewal still does not pause calls', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999_999);
    network.authApi = issuing({ lifetimeSeconds: 120 });
    const client = createClient();
    const first = await client.getToken();
    network.authApi = hanging;

    advance(107 * SECOND);
    expect(await client.getToken()).toBe(first);

    network.authApi = issuing({ lifetimeSeconds: 120 });
    const waiting = createClient();
    const firstOfWaiting = await waiting.getToken();
    advance(108 * SECOND);
    expect(await waiting.getToken()).not.toBe(firstOfWaiting);
  });

  it('keeps the current token through an Auth API outage and retries at most once a minute', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const client = createClient();
    const first = await client.getToken();
    network.authApi = answering(503);

    advance(5_400 * SECOND);
    for (let elapsed = 0; elapsed < 20 * MINUTE; elapsed += 10 * SECOND) {
      await client.fetch(USAGE_URL);
      await flush();
      advance(10 * SECOND);
    }

    expect(new Set(network.bearers())).toEqual(new Set([`Bearer ${first}`]));
    expect(network.sessionCalls.length - 1).toBeLessThanOrEqual(20);
    expect(network.sessionCalls.length - 1).toBeGreaterThanOrEqual(19);
    expect(warn).toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(first);
    expect(logged).not.toContain(API_KEY);
  });
});

const unauthorizedFor = (...rejected: string[]): Responder => (call) =>
  Promise.resolve(new Response('{}', {
    status: rejected.some((token) => call.headers.get('authorization') === `Bearer ${token}`) ? 401 : 200,
  }));

describe('ServiceSessionClient - 401 from the Usage API', () => {
  it('renews once and repeats the same call with the new token', async () => {
    const client = createClient();
    const first = await client.getToken();
    network.usageApi = unauthorizedFor(first);

    const response = await client.fetch(USAGE_URL, {
      method: 'POST',
      body: '{"reading":1}',
      headers: { 'x-tenant-id': 'sabesp' },
    });

    expect(response.status).toBe(200);
    expect(network.sessionCalls).toHaveLength(2);
    const [rejected, repeated] = network.usageCalls;
    const renewed = await client.getToken();
    expect(repeated.headers.get('authorization')).toBe(`Bearer ${renewed}`);
    expect(renewed).not.toBe(first);
    for (const call of [rejected, repeated]) {
      expect(call.url).toBe(USAGE_URL);
      expect(call.method).toBe('POST');
      expect(call.body).toBe('{"reading":1}');
      expect(call.headers.get('x-tenant-id')).toBe('sabesp');
    }
  });

  it('hands back the second 401 without another renewal', async () => {
    const client = createClient();
    network.usageApi = answering(401);

    const response = await client.fetch(USAGE_URL);

    expect(response.status).toBe(401);
    expect(network.sessionCalls).toHaveLength(2);
    expect(network.usageCalls).toHaveLength(2);
  });

  it('shares one renewal among concurrent calls rejected with the same token', async () => {
    const client = createClient();
    const first = await client.getToken();
    network.usageApi = unauthorizedFor(first);

    const responses = await Promise.all(Array.from({ length: 10 }, () => client.fetch(USAGE_URL)));

    const statuses = responses.map((response) => response.status);
    expect(statuses).toEqual(Array.from({ length: 10 }, () => 200));
    expect(network.sessionCalls).toHaveLength(2);
    const renewed = await client.getToken();
    expect(network.bearers().filter((bearer) => bearer === `Bearer ${renewed}`)).toHaveLength(10);
  });

  it('repeats with the current token without renewing when the rejected one is already replaced', async () => {
    const client = createClient();
    const first = await client.getToken();
    const second = await client.renewAfterUnauthorized(first);

    expect(await client.renewAfterUnauthorized(first)).toBe(second);
    expect(network.sessionCalls).toHaveLength(2);
  });

  it('forces at most one renewal a minute while the Usage API rejects every token', async () => {
    const client = createClient();
    network.usageApi = answering(401);

    const statuses = new Set<number>();
    for (let call = 0; call < 600; call += 1) {
      statuses.add((await client.fetch(USAGE_URL)).status);
      advance(99);
    }

    expect(statuses).toEqual(new Set([401]));
    expect(network.sessionCalls).toHaveLength(2);

    advance(MINUTE);
    await client.fetch(USAGE_URL);
    expect(network.sessionCalls).toHaveLength(3);
  });

  it.each([403, 500, 503, 429])('hands back a %s without renewing or repeating', async (status) => {
    const client = createClient();
    network.usageApi = answering(status);

    const response = await client.fetch(USAGE_URL);

    expect(response.status).toBe(status);
    expect(network.sessionCalls).toHaveLength(1);
    expect(network.usageCalls).toHaveLength(1);
  });

  it.each([
    ['no body', undefined],
    ['a string', 'text'],
    ['URLSearchParams', new URLSearchParams({ a: '1' })],
    ['a Uint8Array', new Uint8Array([1, 2])],
    ['a Blob', new Blob(['blob'])],
    ['FormData', new FormData()],
  ])('repeats a call with %s after a 401', async (label, body) => {
    const client = createClient();
    network.usageApi = unauthorizedFor(await client.getToken());

    const response = await client.fetch(USAGE_URL, { method: 'POST', body });

    expect(response.status).toBe(200);
    expect(network.usageCalls).toHaveLength(2);
    expect(network.usageCalls[1].rawBody, label).toBe(body);
  });

  it('does not repeat a call whose body is a stream', async () => {
    const client = createClient();
    network.usageApi = answering(401);
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });

    const response = await client.fetch(USAGE_URL, { method: 'POST', body, duplex: 'half' } as RequestInit);

    expect(response.status).toBe(401);
    expect(network.sessionCalls).toHaveLength(1);
    expect(network.usageCalls).toHaveLength(1);
  });
});
