export interface ServiceTokenClaims {
  sub: string;
  clientId: string;
  brokers: readonly string[];
  scope: readonly string[];
}

export interface ServiceTokenVerifier {
  verify: (token: string) => Promise<ServiceTokenClaims>;
}
