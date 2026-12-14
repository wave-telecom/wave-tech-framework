import type { BrokerContext } from '../broker-context';
import { PermissionDeniedError } from '../errors/permission-denied-error';
import type { RouteProperties } from '../route-properties';
import { readBrokerId, resolveBrokerScope } from '../shared/broker-scope-resolution';
import type { WaveRequest } from '../shared/wave-request';
import type { ServiceTokenVerifier } from './service-token-verifier';

export async function authenticateWithServiceToken(
  request: WaveRequest,
  route: RouteProperties,
  token: string,
  verifier: ServiceTokenVerifier,
  brokerIdHeader: string,
  brokerIdMaxLength: number,
): Promise<BrokerContext | undefined> {
  const claims = await verifier.verify(token);
  if (!claims.scope.includes(route.permissionName)) {
    throw new PermissionDeniedError(`The service token does not grant ${route.permissionName}`);
  }
  const brokerId = route.brokerScoped === false
    ? undefined
    : readBrokerId(request, brokerIdHeader, brokerIdMaxLength);
  const brokers = brokerId === undefined
    ? claims.brokers
    : claims.brokers.filter((broker) => broker === brokerId);
  return resolveBrokerScope(
    request,
    route,
    brokers,
    'The service token does not carry an authorized broker scope',
  );
}
