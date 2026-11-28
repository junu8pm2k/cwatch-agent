export interface WebFailureDiagnostics {
  upstreamCode?: string | number;
  upstreamHttpStatus?: number;
  upstreamMessage?: string;
}

export class WebFailure extends Error {
  readonly protocolMismatch?: boolean;
  readonly diagnostics?: WebFailureDiagnostics;
  constructor(
    readonly code: 'unsupported' | 'unavailable' | 'auth_failed' | 'rate_limited' | 'parse_failed' | 'unknown',
    message: string,
    options?: { protocolMismatch?: boolean; diagnostics?: WebFailureDiagnostics },
  ) {
    super(message);
    if (options?.protocolMismatch) this.protocolMismatch = true;
    if (options?.diagnostics && Object.keys(options.diagnostics).length) this.diagnostics = options.diagnostics;
  }
}
