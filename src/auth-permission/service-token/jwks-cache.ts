import { createLocalJWKSet, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

const FETCH_TIMEOUT_MS = 5_000;

export class JwksUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'JwksUnavailableError';
  }
}

export class JwksCache {
  private keySet: ReturnType<typeof createLocalJWKSet> | undefined;
  private inFlight: Promise<void> | undefined;
  private lastFailure = 'no fetch attempted yet';

  constructor(private readonly url: URL) {
    void this.refresh();
  }

  readonly getKey: JWTVerifyGetKey = async (header, token) => {
    const keySet = await this.currentKeySet();
    return keySet(header, token);
  };

  private async currentKeySet(): Promise<ReturnType<typeof createLocalJWKSet>> {
    if (this.keySet === undefined && this.inFlight !== undefined) {
      await this.inFlight;
    }
    if (this.keySet === undefined) {
      throw new JwksUnavailableError(`no JWKS from ${this.url.href} yet: ${this.lastFailure}`);
    }
    return this.keySet;
  }

  private refresh(): Promise<void> {
    this.inFlight ??= this.fetchOnce().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchOnce(): Promise<void> {
    try {
      this.keySet = createLocalJWKSet(await this.download());
    } catch (cause) {
      this.lastFailure = describeFailure(cause);
    }
  }

  private async download(): Promise<JSONWebKeySet> {
    const response = await fetch(this.url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      throw new Error(`JWKS answered ${response.status}`);
    }
    const body = (await response.json()) as Partial<JSONWebKeySet>;
    if (!Array.isArray(body.keys) || body.keys.length === 0) {
      throw new Error('JWKS body carries no keys');
    }
    return body as JSONWebKeySet;
  }
}

const describeFailure = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown failure';
