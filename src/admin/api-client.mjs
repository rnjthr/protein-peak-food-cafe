// Browser client for the admin API. Every request carries the signed-in
// user's access token; the server checks admin access itself. Reads use
// get(); the only write is post() to the order-status endpoint.

export const ADMIN_API_PREFIX = "/api/admin/";
// The only paths post() may send to.
export const ADMIN_WRITE_PATHS = Object.freeze(["/api/admin/order-status"]);
const REQUEST_TIMEOUT_MS = 15000;

const SESSION_ENDED = "Your session has ended. Please sign in again.";
const ACCESS_REQUIRED = "Admin access is required.";
const LOAD_FAILED = "Could not load data. Please try again.";
const UNREACHABLE = "Could not reach the server. Check your connection and try again.";
// A change that times out or fails may still have been saved, so the
// message never says that nothing happened.
const CHANGE_UNCONFIRMED = "Could not confirm the change. Reload the order to see its current status.";
// Statuses whose server message is shown for a change.
const CHANGE_MESSAGE_STATUSES = new Set([400, 404, 409, 415, 422]);

export class AdminApiError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.code = typeof code === "string" ? code : null;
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
  // Resolves the current token, or reports the ended session and throws.
  async function requireToken() {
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
    return token;
  }

  // Sends one request; a network failure or timeout throws offlineError.
  async function send(url, init, offlineError) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, {
        ...init,
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
    } catch {
      throw offlineError;
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (response.status === 401 || response.status === 403) {
      onAuthFailure(response.status);
      throw new AdminApiError(response.status, response.status === 403 ? ACCESS_REQUIRED : SESSION_ENDED);
    }
    return { response, body };
  }

  async function get(path, params) {
    if (typeof path !== "string" || !path.startsWith(ADMIN_API_PREFIX)) {
      throw new AdminApiError(0, LOAD_FAILED);
    }
    const token = await requireToken();
    const { response, body } = await send(`${path}${buildQueryString(params)}`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    }, new AdminApiError(0, UNREACHABLE));

    if (response.status === 200 && body && body.ok === true) return body;
    if ((response.status === 400 || response.status === 404) && body && typeof body.error === "string") {
      throw new AdminApiError(response.status, body.error);
    }
    throw new AdminApiError(response.status || 0, LOAD_FAILED);
  }

  // JSON POST to an allow-listed admin path. Never retried: the caller shows
  // the outcome and lets the administrator reload.
  async function post(path, payload) {
    if (!ADMIN_WRITE_PATHS.includes(path)) {
      throw new AdminApiError(0, CHANGE_UNCONFIRMED);
    }
    const token = await requireToken();
    const { response, body } = await send(path, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    }, new AdminApiError(0, CHANGE_UNCONFIRMED));

    if (response.status === 200 && body && body.ok === true) return body;
    if (CHANGE_MESSAGE_STATUSES.has(response.status) && body && typeof body.error === "string") {
      throw new AdminApiError(response.status, body.error, body.code);
    }
    throw new AdminApiError(response.status || 0, CHANGE_UNCONFIRMED);
  }

  return { get, post };
}
