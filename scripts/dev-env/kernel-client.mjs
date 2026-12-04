// Minimal HTTP client for the idaria kernel, used by the dev-env scripts.
// Operator routes accept only the session cookie (requireAuth), so the client
// signs in once with the local admin from IDARIA_DEV_HOME/admin.env and keeps
// the cookie. Plain Node 22, no dependencies.

const SESSION_COOKIE = 'idaria_session';

export class KernelError extends Error {
  constructor(method, path, status, body) {
    super(`${method} ${path} → ${status} ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
    this.code = body && typeof body === 'object' ? (body.code ?? body.error) : undefined;
  }
}

export function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`[idaria-dev] ${name} is not set; run the script through scripts/dev-env/idaria-dev`);
    process.exit(1);
  }
  return value;
}

export async function connect() {
  const baseUrl = requireEnv('IDARIA_DEV_KERNEL_URL');
  const email = requireEnv('IDARIA_DEV_ADMIN_EMAIL');
  const password = requireEnv('IDARIA_DEV_ADMIN_PASSWORD');
  const res = await fetch(`${baseUrl}/api/v1/auth/login/local`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new KernelError('POST', '/api/v1/auth/login/local', res.status, await readBody(res));
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!cookie) throw new Error('login answered without a session cookie');
  return new KernelClient(baseUrl, cookie);
}

async function readBody(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
}

class KernelClient {
  constructor(baseUrl, cookie) {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
  }

  async request(method, path, body, { timeoutMs = 60_000 } = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        cookie: this.cookie,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = res.status === 204 ? null : await readBody(res);
    if (!res.ok) throw new KernelError(method, path, res.status, parsed);
    return parsed;
  }

  /** Sends `bytes` as the raw request body (the avatar upload takes no JSON). */
  async postRaw(path, bytes, contentType, { timeoutMs = 60_000 } = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { cookie: this.cookie, accept: 'application/json', 'content-type': contentType },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = res.status === 204 ? null : await readBody(res);
    if (!res.ok) throw new KernelError('POST', path, res.status, parsed);
    return parsed;
  }

  get(path, opts) { return this.request('GET', path, undefined, opts); }
  post(path, body, opts) { return this.request('POST', path, body, opts); }
  put(path, body, opts) { return this.request('PUT', path, body, opts); }
  patch(path, body, opts) { return this.request('PATCH', path, body, opts); }
  delete(path, opts) { return this.request('DELETE', path, undefined, opts); }
}
