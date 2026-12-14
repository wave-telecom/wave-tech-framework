import {
  createLocalJWKSet,
  errors,
  importJWK,
  type JSONWebKeySet,
  type JWK,
  type JWTVerifyGetKey,
} from 'jose';
import { Logger } from '../../core/logger';

const FETCH_TIMEOUT_MS = 5_000;
const REFRESH_INTERVAL_MS = 10 * 60_000;
const RETRY_WITH_KEYS_MS = 60_000;
const RETRY_WITHOUT_KEYS_MS = 5_000;
const SIGNING_ALGORITHM_BY_KEY_TYPE: ReadonlyMap<string, string> = new Map([
  ['RSA', 'RS256'],
  ['EC', 'ES256'],
]);

type LocalKeySet = ReturnType<typeof createLocalJWKSet>;

export class JwksUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'JwksUnavailableError';
  }
}

export class JwksCache {
  private keySet: LocalKeySet | undefined;
  private inFlight: Promise<void> | undefined;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private lastFailure = 'no fetch attempted yet';
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly url: URL) {
    void this.refresh();
  }

  readonly getKey: JWTVerifyGetKey = async (header, token) => {
    const keySet = await this.currentKeySet();
    try {
      return await keySet(header, token);
    } catch (cause) {
      const mayRefetch =
        cause instanceof errors.JWKSNoMatchingKey && this.sinceLastAttempt() >= RETRY_WITH_KEYS_MS;
      if (!mayRefetch) {
        throw cause;
      }
      await this.refresh();
      return (await this.currentKeySet())(header, token);
    }
  };

  private async currentKeySet(): Promise<LocalKeySet> {
    if (this.keySet === undefined && this.inFlight !== undefined) {
      await this.inFlight;
    }
    if (this.keySet === undefined && this.sinceLastAttempt() >= RETRY_WITHOUT_KEYS_MS) {
      await this.refresh();
    }
    if (this.keySet === undefined) {
      throw new JwksUnavailableError(`no JWKS from ${this.url.href} yet: ${this.lastFailure}`);
    }
    return this.keySet;
  }

  private sinceLastAttempt(): number {
    return Date.now() - this.lastAttemptAt;
  }

  private refresh(): Promise<void> {
    this.inFlight ??= this.fetchOnce().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchOnce(): Promise<void> {
    this.lastAttemptAt = Date.now();
    clearTimeout(this.timer);
    try {
      this.keySet = createLocalJWKSet(await this.download());
      this.schedule(REFRESH_INTERVAL_MS);
    } catch (cause) {
      this.lastFailure = describeFailure(cause);
      Logger.warn('JWKS fetch failed', {
        url: this.url.href,
        reason: this.lastFailure,
        keepsLastCopy: this.keySet !== undefined,
      });
      this.schedule(this.keySet === undefined ? RETRY_WITHOUT_KEYS_MS : RETRY_WITH_KEYS_MS);
    }
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      void this.refresh();
    }, delayMs);
    this.timer.unref();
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
    if (!Array.isArray(body.keys) || !(await hasUsableKey(body.keys))) {
      throw new Error('JWKS body carries no usable signing key');
    }
    return body as JSONWebKeySet;
  }
}

async function hasUsableKey(keys: readonly JWK[]): Promise<boolean> {
  const results = await Promise.all(keys.map(async (key) => {
    const alg = SIGNING_ALGORITHM_BY_KEY_TYPE.get(String(key.kty));
    if (alg === undefined || key.use === 'enc') {
      return false;
    }
    try {
      await importJWK(key, alg);
      return true;
    } catch {
      return false;
    }
  }));
  return results.includes(true);
}

const describeFailure = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown failure';
