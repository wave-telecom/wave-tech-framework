import { describe, it, expect } from 'vitest';
import * as fastifyEntry from '../index';
import * as expressEntry from '../express/index';
import type { ServiceTokenClaims, ServiceTokenVerifier } from '../index';
import type {
  ServiceTokenClaims as ExpressServiceTokenClaims,
  ServiceTokenVerifier as ExpressServiceTokenVerifier,
} from '../express/index';
import { WaveAuthServiceTokenVerifier } from './wave-auth-service-token-verifier';

describe('service token exports', () => {
  it.each([
    ['@wave-tech/framework/auth-permission', fastifyEntry],
    ['@wave-tech/framework/auth-permission/express', expressEntry],
  ])('%s exports WaveAuthServiceTokenVerifier', (entry, module) => {
    expect(module.WaveAuthServiceTokenVerifier).toBe(WaveAuthServiceTokenVerifier);
  });

  it('exports the verifier contract types from both entries', async () => {
    const claims: ServiceTokenClaims = {
      sub: 'key-1',
      clientId: 'key-1',
      brokers: ['sabesp'],
      scope: ['usage.a'],
    };
    const expressClaims: ExpressServiceTokenClaims = claims;
    const verifier: ServiceTokenVerifier = { verify: () => Promise.resolve(claims) };
    const expressVerifier: ExpressServiceTokenVerifier = verifier;

    await expect(expressVerifier.verify('token')).resolves.toBe(expressClaims);
  });
});
