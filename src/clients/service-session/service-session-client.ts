import { decodeJwt, decodeProtectedHeader, type JWTPayload } from 'jose';
import { correlationHeaders } from '../../auth-permission/shared/correlation-headers';
import { Logger } from '../../core/logger';
import { ServiceSessionRejectedError, ServiceSessionUnavailableError } from './service-session-errors';

const SESSION_PATH = '/auth/session';
const DEFAULT_TIMEOUT_MS = 5_000;
const SECOND_MS = 1_000;
const RENEW_FROM_FRACTION = 0.75;
const RENEW_SPREAD_FRACTION = 0.1;
const MAX_GRACE_MS = 30 * SECOND_MS;
const GRACE_FRACTION = 0.1;
const RETRY_WITH_TOKEN_MS = 60 * SECOND_MS;
const RETRY_AFTER_REJECTION_MS = 60 * SECOND_MS;
const RETRY_WITHOUT_TOKEN_MS = 5 * SECOND_MS;
const MIN_LIFETIME_S = 60;
const ACCESS_TOKEN_TYPE = 'at+jwt';
const OK = 200;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);
const instances = new Set<string>();
const FORCED_RENEWAL_INTERVAL_MS = 60 * SECOND_MS;
const UNAUTHORIZED = 401;

export interface ServiceSessionClientOptions {
  baseUrl: string;
  audience: string;
  apiKey: string;
  timeoutMs?: number;
}

type SessionError = ServiceSessionRejectedError | ServiceSessionUnavailableError;

interface Failure {
  error: SessionError;
  failedAt: number;
}

interface Session {
  token: string;
  expiresAt: number;
  renewAt: number;
  graceMs: number;
}

export class ServiceSessionClient {
  private readonly sessionUrl: string;
  private readonly audience: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private session: Session | undefined;
  private exchanging: Promise<Session> | undefined;
  private failure: Failure | undefined;
  private lastForcedAt = Number.NEGATIVE_INFINITY;

  constructor(options: ServiceSessionClientOptions) {
    this.sessionUrl = `${requireBaseUrl(options.baseUrl).replace(/\/+$/, '')}${SESSION_PATH}`;
    this.audience = requireText(options.audience, 'audience');
    this.apiKey = requireText(options.apiKey, 'apiKey');
    this.timeoutMs = requireTimeout(options.timeoutMs);
    this.warnOnSecondInstance();
  }

  async getToken(): Promise<string> {
    const now = Date.now();
    const session = this.usableSession(now);
    if (session === undefined) {
      return (await this.exchange()).token;
    }
    if (now >= session.renewAt) {
      this.renewInBackground(now);
    }
    return session.token;
  }

  async renewAfterUnauthorized(rejected: string): Promise<string> {
    if (this.exchanging !== undefined) {
      return (await this.exchanging).token;
    }
    const now = Date.now();
    const current = this.usableSession(now);
    if (current !== undefined && current.token !== rejected) {
      return current.token;
    }
    if (now - this.lastForcedAt < FORCED_RENEWAL_INTERVAL_MS) {
      return current?.token ?? rejected;
    }
    this.lastForcedAt = now;
    return (await this.exchange()).token;
  }

  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const token = await this.getToken();
    const response = await fetch(input, withBearer(init, token));
    if (response.status !== UNAUTHORIZED || !isReplayable(init.body)) {
      return response;
    }
    const renewed = await this.renewAfterUnauthorized(token);
    if (renewed === token) {
      return response;
    }
    await response.body?.cancel();
    return fetch(input, withBearer(init, renewed));
  }

  private warnOnSecondInstance(): void {
    const instance = `${this.sessionUrl} ${this.audience}`;
    if (instances.has(instance)) {
      Logger.warn('More than one ServiceSessionClient for the same Auth API and audience', {
        url: this.sessionUrl,
        audience: this.audience,
      });
    }
    instances.add(instance);
  }

  private usableSession(now: number): Session | undefined {
    const session = this.session;
    return session !== undefined && now < session.expiresAt - session.graceMs ? session : undefined;
  }

  private renewInBackground(now: number): void {
    if (this.exchanging !== undefined || this.coolingDown(now)) {
      return;
    }
    this.exchange().catch(() => undefined);
  }

  private coolingDown(now: number): boolean {
    if (this.failure === undefined) {
      return false;
    }
    const delay = this.failure.error instanceof ServiceSessionRejectedError
      ? RETRY_AFTER_REJECTION_MS
      : this.usableSession(now) === undefined ? RETRY_WITHOUT_TOKEN_MS : RETRY_WITH_TOKEN_MS;
    return now < this.failure.failedAt + delay;
  }

  private exchange(): Promise<Session> {
    if (this.exchanging !== undefined) {
      return this.exchanging;
    }
    if (this.failure !== undefined && this.coolingDown(Date.now())) {
      return Promise.reject(this.failure.error);
    }
    this.exchanging = this.requestSession()
      .then(
        (session) => {
          this.session = session;
          this.failure = undefined;
          return session;
        },
        (cause: unknown) => {
          const error = asSessionError(cause);
          this.recordFailure(error);
          throw error;
        },
      )
      .finally(() => {
        this.exchanging = undefined;
      });
    return this.exchanging;
  }

  private recordFailure(error: SessionError): void {
    const now = Date.now();
    const keepsCurrentToken = this.usableSession(now) !== undefined;
    const rejected = error instanceof ServiceSessionRejectedError;
    this.failure = { error, failedAt: now };
    const metadata = {
      url: this.sessionUrl,
      audience: this.audience,
      status: error.status,
      reason: error.reason,
      keepsCurrentToken,
    };
    if (rejected) {
      Logger.error('Service session rejected by the Auth API', metadata);
    } else {
      Logger.warn('Service session exchange failed', metadata);
    }
  }

  private async requestSession(): Promise<Session> {
    const response = await this.post();
    const status = response.status;
    if (status === TOO_MANY_REQUESTS || status >= SERVER_ERROR) {
      await response.body?.cancel();
      throw new ServiceSessionUnavailableError(`${this.sessionUrl} responded ${status}`, status);
    }
    if (status !== OK) {
      await response.body?.cancel();
      throw new ServiceSessionRejectedError(`${this.sessionUrl} responded ${status}`, status);
    }
    const token = await readToken(response);
    const lifetimeMs = this.lifetimeOf(token) * SECOND_MS;
    const receivedAt = Date.now();
    const renewFraction = RENEW_FROM_FRACTION + Math.random() * RENEW_SPREAD_FRACTION;
    return {
      token,
      expiresAt: receivedAt + lifetimeMs,
      renewAt: receivedAt + lifetimeMs * renewFraction,
      graceMs: Math.min(MAX_GRACE_MS, lifetimeMs * GRACE_FRACTION),
    };
  }

  private lifetimeOf(token: string): number {
    const { header, claims } = decode(token);
    if (!isAccessTokenType(header)) {
      throw rejectedToken('the session token is not typ at+jwt');
    }
    if (!audienceIncludes(claims.aud, this.audience)) {
      throw rejectedToken(`the session token is not for the ${this.audience} audience`);
    }
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') {
      throw rejectedToken('the session token carries no numeric iat and exp');
    }
    const lifetime = claims.exp - claims.iat;
    if (lifetime < MIN_LIFETIME_S) {
      throw rejectedToken(`the session token lives ${lifetime} s, under ${MIN_LIFETIME_S} s`);
    }
    return lifetime;
  }

  private async post(): Promise<Response> {
    try {
      return await fetch(this.sessionUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          ...correlationHeaders(),
        },
        body: JSON.stringify({ audience: this.audience }),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new ServiceSessionUnavailableError(`${this.sessionUrl} - ${describeFailure(cause)}`);
    }
  }
}

const requireBaseUrl = (baseUrl: unknown): string => {
  const url = typeof baseUrl === 'string' ? parseUrl(baseUrl) : undefined;
  const allowed = url !== undefined &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)));
  if (!allowed) {
    throw new Error('ServiceSessionClient requires baseUrl to be an absolute https URL');
  }
  return baseUrl as string;
};

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

const requireText = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`ServiceSessionClient requires a non-empty ${name}`);
  }
  return value;
};

const requireTimeout = (timeoutMs: unknown): number => {
  if (timeoutMs === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('ServiceSessionClient requires timeoutMs to be a positive number');
  }
  return timeoutMs;
};

const withBearer = (init: RequestInit, token: string): RequestInit => {
  const headers = new Headers(init.headers);
  headers.delete('x-api-key');
  headers.set('authorization', `Bearer ${token}`);
  return { ...init, headers };
};

const isReplayable = (body: RequestInit['body']): boolean =>
  body === undefined ||
  body === null ||
  typeof body === 'string' ||
  body instanceof URLSearchParams ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  body instanceof Blob ||
  body instanceof FormData;

const readToken = async (response: Response): Promise<string> => {
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    throw new ServiceSessionUnavailableError(`the session response was cut off - ${describeFailure(cause)}`, OK);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw rejectedToken('the session response is not JSON');
  }
  const token = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined;
  if (typeof token !== 'string') {
    throw rejectedToken('the session response carries no token');
  }
  return token;
};

const decode = (token: string): { header: { typ?: unknown }; claims: JWTPayload } => {
  try {
    return { header: decodeProtectedHeader(token), claims: decodeJwt(token) };
  } catch {
    throw rejectedToken('the session token is not a JWT');
  }
};

const isAccessTokenType = ({ typ }: { typ?: unknown }): boolean =>
  typeof typ === 'string' && typ.toLowerCase().replace(/^application\//, '') === ACCESS_TOKEN_TYPE;

const audienceIncludes = (aud: JWTPayload['aud'], audience: string): boolean =>
  Array.isArray(aud) ? aud.includes(audience) : aud === audience;

const rejectedToken = (reason: string): ServiceSessionRejectedError =>
  new ServiceSessionRejectedError(reason, OK);

const asSessionError = (cause: unknown): SessionError =>
  cause instanceof ServiceSessionRejectedError || cause instanceof ServiceSessionUnavailableError
    ? cause
    : new ServiceSessionUnavailableError(describeFailure(cause));

const describeFailure = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown transport failure';
