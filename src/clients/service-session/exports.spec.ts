import { describe, expect, it } from 'vitest';
import * as clients from '../index';
import type { ServiceSessionClientOptions } from '../index';
import { ServiceSessionClient } from './service-session-client';
import { ServiceSessionRejectedError, ServiceSessionUnavailableError } from './service-session-errors';

describe('@wave-tech/framework/clients service session exports', () => {
  it('exports the client and its errors', () => {
    expect(clients.ServiceSessionClient).toBe(ServiceSessionClient);
    expect(clients.ServiceSessionRejectedError).toBe(ServiceSessionRejectedError);
    expect(clients.ServiceSessionUnavailableError).toBe(ServiceSessionUnavailableError);
  });

  it('exports the options type', () => {
    const options: ServiceSessionClientOptions = {
      baseUrl: 'https://auth.exports.example',
      audience: 'wave-usage-api',
      apiKey: 'key',
    };

    expect(new clients.ServiceSessionClient(options)).toBeInstanceOf(ServiceSessionClient);
  });
});
