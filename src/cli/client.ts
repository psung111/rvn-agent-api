/**
 * Operator CLI transport (v0.51.0) — stdlib-only HTTP client for the REST
 * API. Global fetch, no dependencies; the API key rides a Bearer header
 * and is never logged or echoed in any error message, so a failed run
 * cannot leak it into a shell history or a log.
 *
 * v0.52.0: a `put()` for the policy-set command (read the policy, apply
 * field overrides, PUT the merged policy back).
 */

export interface CliResponse {
  status: number;
  /** Parsed JSON body, or null when the body is not JSON. */
  body: unknown;
}

export class CliClient {
  readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(baseUrl: string, apiKey?: string) {
    // A trailing slash would double up on `${base}${path}`.
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async get(path: string): Promise<CliResponse> {
    return this.request('GET', path);
  }

  async post(path: string, body: unknown): Promise<CliResponse> {
    return this.request('POST', path, body);
  }

  async put(path: string, body: unknown): Promise<CliResponse> {
    return this.request('PUT', path, body);
  }

  private async request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<CliResponse> {
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, init);
    } catch (err) {
      // fetch throws on a refused connection / DNS failure; the message
      // names the URL so the operator can tell a wrong --api from a down
      // API, and never carries the key.
      throw new Error(
        `could not reach the API at ${this.baseUrl} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    const parsed: unknown = await res.json().catch(() => null);
    return { status: res.status, body: parsed };
  }
}
