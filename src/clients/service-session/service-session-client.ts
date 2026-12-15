import { decodeJwt } from 'jose';
import { correlationHeaders } from '../../auth-permission/shared/correlation-headers';
import { ServiceSessionUnavailableError } from './service-session-errors';

const SESSION_PATH = '/auth/session';
const DEFAULT_TIMEOUT_MS = 5_000;
const SECOND_MS = 1_000;

export interface ServiceSessionClientOptions {
  baseUrl: string;
  audience: string;
  apiKey: string;
  timeoutMs?: number;
}

interface Session {
  token: string;
  expiresAt: number;
}

export class ServiceSessionClient {
  private readonly sessionUrl: string;
  private readonly audience: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private session: Session | undefined;
  private exchanging: Promise<Session> | undefined;

  constructor(options: ServiceSessionClientOptions) {
    this.sessionUrl = `${options.baseUrl.replace(/\/+$/, '')}${SESSION_PATH}`;
    this.audience = options.audience;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async getToken(): Promise<string> {
    const session = this.session;
    if (session !== undefined && Date.now() < session.expiresAt) {
      return session.token;
    }
    return (await this.exchange()).token;
  }

  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const token = await this.getToken();
    return fetch(input, withBearer(init, token));
  }

  private exchange(): Promise<Session> {
    this.exchanging ??= this.requestSession()
      .then((session) => {
        this.session = session;
        return session;
      })
      .finally(() => {
        this.exchanging = undefined;
      });
    return this.exchanging;
  }

  private async requestSession(): Promise<Session> {
    const response = await this.post();
    if (!response.ok) {
      throw new ServiceSessionUnavailableError(`${this.sessionUrl} responded ${response.status}`, response.status);
    }
    const token = await readToken(response);
    const claims = decodeJwt(token);
    const lifetimeMs = (Number(claims.exp) - Number(claims.iat)) * SECOND_MS;
    return { token, expiresAt: Date.now() + lifetimeMs };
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

const withBearer = (init: RequestInit, token: string): RequestInit => {
  const headers = new Headers(init.headers);
  headers.delete('x-api-key');
  headers.set('authorization', `Bearer ${token}`);
  return { ...init, headers };
};

const readToken = async (response: Response): Promise<string> => {
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null || typeof (body as { token?: unknown }).token !== 'string') {
    throw new ServiceSessionUnavailableError('the session response carries no token');
  }
  return (body as { token: string }).token;
};

const describeFailure = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown transport failure';
