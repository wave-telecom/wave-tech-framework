export class ServiceSessionRejectedError extends Error {
  constructor(
    readonly reason: string,
    readonly status?: number,
  ) {
    super(`Service session rejected: ${reason}`);
    this.name = 'ServiceSessionRejectedError';
  }
}

export class ServiceSessionUnavailableError extends Error {
  constructor(
    readonly reason: string,
    readonly status?: number,
  ) {
    super(`Service session unavailable: ${reason}`);
    this.name = 'ServiceSessionUnavailableError';
  }
}
