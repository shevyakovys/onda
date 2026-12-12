export const projectUrl = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

export function failure(error: unknown, headers: HeadersInit = {}) {
  if (error instanceof RequestError) return json({ code: error.code }, error.status, headers);
  return json({ code: "temporarily_unavailable" }, 503, headers);
}

export async function readObject(request: Request, limit: number) {
  if (!request.body) throw new RequestError(400, "invalid_payload");
  if (Number(request.headers.get("content-length")) > limit) throw new RequestError(413, "payload_too_large");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new RequestError(413, "payload_too_large");
    }
    text += decoder.decode(value, { stream: true });
  }
  let value;
  try { value = JSON.parse(text + decoder.decode()); }
  catch { throw new RequestError(400, "invalid_payload"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "invalid_payload");
  return value;
}

export async function rpc(name: string, values: object) {
  const response = await fetch(`${projectUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(values),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    if (response.status === 403) throw new RequestError(403, "forbidden");
    throw new RequestError(503, "temporarily_unavailable");
  }
  return await response.json();
}

export function bearer(request: Request) {
  return request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9._-]+)$/i)?.[1];
}

export async function userId(request: Request) {
  const token = bearer(request);
  if (!token || token.length > 5000) throw new RequestError(401, "unauthorized");
  const response = await fetch(`${projectUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000)
  });
  if (response.status >= 500) throw new RequestError(503, "temporarily_unavailable");
  if (!response.ok) throw new RequestError(401, "unauthorized");
  const { id } = await response.json();
  if (typeof id !== "string" || !uuidPattern.test(id)) throw new RequestError(401, "unauthorized");
  return id;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function newSecret() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function secretHash(secret: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
}
