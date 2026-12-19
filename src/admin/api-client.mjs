// Browser client for the read-only admin API. Every request carries the
// signed-in user's access token; the server checks admin access itself.

export const ADMIN_API_PREFIX = "/api/admin/";
const REQUEST_TIMEOUT_MS = 15000;

const SESSION_ENDED = "Your session has ended. Please sign in again.";
const ACCESS_REQUIRED = "Admin access is required.";
const LOAD_FAILED = "Could not load data. Please try again.";
const UNREACHABLE = "Could not reach the server. Check your connection and try again.";

export class AdminApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
  }
}

// Leaves out empty values so optional filters are simply not sent.
export function buildQueryString(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

// getAccessToken(): resolves the current access token (or null).
// onAuthFailure(status): called on 401/403 so the page can re-check access.
export function createAdminApi({
  getAccessToken,
  fetchImpl,
  onAuthFailure = () => {},
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  async function get(path, params) {
    if (typeof path !== "string" || !path.startsWith(ADMIN_API_PREFIX)) {
      throw new AdminApiError(0, LOAD_FAILED);
    }

    let token = null;
    try {
      token = await getAccessToken();
    } catch {
      token = null;
    }
    if (typeof token !== "string" || token === "") {
      onAuthFailure(401);
      throw new AdminApiError(401, SESSION_ENDED);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${path}${buildQueryString(params)}`, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
    } catch {
      throw new AdminApiError(0, UNREACHABLE);
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (response.status === 200 && body && body.ok === true) return body;
    if (response.status === 401 || response.status === 403) {
      onAuthFailure(response.status);
      throw new AdminApiError(response.status, response.status === 403 ? ACCESS_REQUIRED : SESSION_ENDED);
    }
    if ((response.status === 400 || response.status === 404) && body && typeof body.error === "string") {
      throw new AdminApiError(response.status, body.error);
    }
    throw new AdminApiError(response.status || 0, LOAD_FAILED);
  }

  return { get };
}
