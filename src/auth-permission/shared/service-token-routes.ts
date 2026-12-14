import type { RouteProperties } from '../route-properties';
import type { ServiceTokenVerifier } from '../service-token/service-token-verifier';

export function assertServiceTokenRoutes(
  routes: Readonly<Record<string, RouteProperties>>,
  serviceTokenVerifier: ServiceTokenVerifier | undefined,
  registrar: string,
): void {
  for (const [routeKey, route] of Object.entries(routes)) {
    if (route.acceptsServiceToken !== true) {
      continue;
    }
    if (route.acceptsSessionToken === true) {
      throw new Error(
        `${routeKey} sets both acceptsServiceToken and acceptsSessionToken; a route accepts one bearer token type`,
      );
    }
    if (serviceTokenVerifier === undefined) {
      throw new Error(
        `${routeKey} sets acceptsServiceToken but ${registrar} was not given a serviceTokenVerifier`,
      );
    }
  }
}
