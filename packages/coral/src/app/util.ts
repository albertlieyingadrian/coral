/** Small helpers the app runtime's host and worker share. */

/** A JSON response that is never cached. */
export function jsonResponse(value: unknown, init?: number | ResponseInit): Response {
  const options: ResponseInit = typeof init === "number" ? { status: init } : { ...init };
  const headers = new Headers(options.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(value ?? null), { ...options, headers });
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === "string" ? error : String(error);
}

export function stackOf(error: unknown): string | undefined {
  return error instanceof Error && typeof error.stack === "string" ? error.stack : undefined;
}

/** A short description of a value, for a message that says what was wrong with it. */
export function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return `an object (${value.constructor?.name ?? "Object"})`;
  return `a ${typeof value}`;
}

/** A path under the app's `api/`: "items", "/items", "api/items" and "/api/items" all name `/api/items`. */
export function apiPath(path: string): string {
  const clean = path.trim().replace(/^\/+/, "");
  return clean === "api" || clean.startsWith("api/") || clean.startsWith("api?") ? `/${clean}` : `/api/${clean}`;
}
