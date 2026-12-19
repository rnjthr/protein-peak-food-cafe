const SIGN_IN_ERROR = "Sign-in failed. Check your email and password, then try again.";
const SESSION_ERROR = "Could not restore your session. Please sign in again.";
const SIGN_OUT_ERROR = "Sign-out failed. Please try again.";
const LISTENER_ERROR = "Could not initialize authentication. Please reload the page.";
const RESET_SENT = "If an admin account exists for that email, a reset link has been sent.";
const RESET_REQUEST_ERROR = "Could not send a reset link right now. Please wait a minute and try again.";
const UPDATE_PASSWORD_ERROR =
  "Could not update your password. Try a different password. " +
  "If this keeps happening, request a new reset link.";

export const MIN_PASSWORD_CHARACTERS = 12;
export const MAX_PASSWORD_BYTES = 72;
const PASSWORD_TOO_SHORT = `Use at least ${MIN_PASSWORD_CHARACTERS} characters.`;
const PASSWORD_TOO_LONG =
  `Use a shorter password. The limit is ${MAX_PASSWORD_BYTES} bytes, ` +
  "which is fewer characters if you use accents, symbols or emoji.";
const PASSWORD_MISMATCH = "The passwords do not match.";

// Outcome of ending sessions after a successful password change.
export const PASSWORD_CHANGE_RESULT_MESSAGES = Object.freeze({
  all: "Password updated. You have been signed out on all devices. Sign in with your new password.",
  "this-device-only":
    "Password updated and you are signed out here, but other devices might still be signed in. " +
    "Sign in, then use Sign out to end every session.",
  "still-signed-in":
    "Password updated, but we could not sign you out. " +
    "Use Sign out now, then sign in with your new password.",
});

const RECOVERY_REDIRECT_PATH = "/admin.html";
const AUTH_ERROR_PARAMS = ["error", "error_code", "error_description"];
const RECOVERY_FLAG_VERSION = 1;
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function callAuth(operation, errorMessage) {
  try {
    const result = await operation();
    if (result.error) throw new Error();
    return result.data;
  } catch {
    throw new Error(errorMessage);
  }
}

// Signs out in this browser only, then confirms that no session remains here.
// Supabase removes the local session before contacting the server for the
// "local" scope, so a server error alone does not mean this browser is signed in.
async function signOutHereAndConfirm(auth) {
  try {
    await auth.signOut({ scope: "local" });
  } catch {
    // Checked below.
  }
  try {
    const { data, error } = await auth.getSession();
    return !error && Boolean(data) && !data.session;
  } catch {
    return false;
  }
}

export function passwordByteLength(password) {
  return new TextEncoder().encode(password).length;
}

// Returns a user-facing problem description, or null when the password is acceptable.
export function validateNewPassword(password, confirmation) {
  if (typeof password !== "string" || typeof confirmation !== "string") {
    return PASSWORD_TOO_SHORT;
  }
  if (Array.from(password).length < MIN_PASSWORD_CHARACTERS) return PASSWORD_TOO_SHORT;
  if (passwordByteLength(password) > MAX_PASSWORD_BYTES) return PASSWORD_TOO_LONG;
  if (password !== confirmation) return PASSWORD_MISMATCH;
  return null;
}

// The recovery redirect is always this deployment's own origin plus a fixed path.
// Any path, query or fragment in the input is discarded, and only HTTPS
// (or plain HTTP on localhost for local development) is accepted.
export function buildRecoveryRedirect(origin) {
  const url = new URL(String(origin));
  const isLocal =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !isLocal) {
    throw new Error("Unsupported recovery redirect origin.");
  }
  return `${url.origin}${RECOVERY_REDIRECT_PATH}`;
}

// Describes the auth callback in the current URL, if any. Provider wording
// (error_description) is never returned for display.
export function readRecoveryUrlState(location) {
  const search = new URLSearchParams((location && location.search) || "");
  const hash = new URLSearchParams(
    String((location && location.hash) || "").replace(/^#/, "")
  );
  const hasError = AUTH_ERROR_PARAMS.some((name) => search.has(name) || hash.has(name));
  const hasAuthCode = search.has("code");
  const hasLegacyRecovery = hash.has("access_token") || hash.get("type") === "recovery";
  return {
    hasError,
    hasAuthCode,
    hasLegacyRecovery,
    isAuthCallback: hasError || hasAuthCode || hasLegacyRecovery,
  };
}

function normalizeUserId(value) {
  return typeof value === "string" && USER_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function userIdOf(session) {
  return normalizeUserId(session && session.user && session.user.id);
}

// The per-tab recovery marker is bound to the user who received PASSWORD_RECOVERY.
export function serializeRecoveryFlag(userId) {
  const id = normalizeUserId(userId);
  if (!id) throw new Error("A valid user id is required.");
  return JSON.stringify({ v: RECOVERY_FLAG_VERSION, userId: id });
}

export function parseRecoveryFlag(raw) {
  if (typeof raw !== "string" || raw.length > 200) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.v !== RECOVERY_FLAG_VERSION) return null;
    return normalizeUserId(value.userId);
  } catch {
    return null;
  }
}

// Recovery state machine for the admin page.
//
// Phases:
//   awaiting-callback  URL carries an auth callback; nothing is rendered until resolved.
//   awaiting-restore   This tab was in recovery before a reload; check the session's user.
//   recovery           A verified PASSWORD_RECOVERY event was received for recoveryUserId.
//   rejecting          Production build received PASSWORD_RECOVERY; signing out locally.
//   normal             Ordinary sign-in/session behaviour.
//
// Recovery mode is entered only from a PASSWORD_RECOVERY event (emitted by
// Supabase after the server accepted the link) or from this tab's own marker
// for the same user. A session existing is never enough. The "settled" input
// only ever moves an unresolved callback to "invalid"; it never grants recovery.
export function initialRecoveryState({ recoveryEnabled, urlState, flagUserId } = {}) {
  const enabled = recoveryEnabled === true;
  const storedUserId = enabled ? normalizeUserId(flagUserId) : null;
  let phase = "normal";
  if (urlState && urlState.isAuthCallback) phase = "awaiting-callback";
  else if (storedUserId) phase = "awaiting-restore";
  return { phase, recoveryEnabled: enabled, recoveryUserId: null, flagUserId: storedUserId };
}

export function reduceRecoveryState(state, input) {
  const next = { ...state };
  const actions = [];
  const toNormal = () => {
    next.phase = "normal";
    next.recoveryUserId = null;
    next.flagUserId = null;
  };
  const invalidLinkMessage = () => {
    if (state.recoveryEnabled) actions.push({ type: "show-invalid" });
  };

  switch (input && input.type) {
    case "auth-event": {
      const session = input.session || null;
      if (input.event === "PASSWORD_RECOVERY") {
        const userId = userIdOf(session);
        if (!userId) break;
        if (!state.recoveryEnabled) {
          if (state.phase === "rejecting") break;
          toNormal();
          next.phase = "rejecting";
          actions.push(
            { type: "clear-flag" },
            { type: "show-unavailable" },
            { type: "sign-out-local" }
          );
          break;
        }
        if (state.phase === "recovery" && state.recoveryUserId === userId) break;
        next.phase = "recovery";
        next.recoveryUserId = userId;
        next.flagUserId = userId;
        actions.push({ type: "store-flag", userId }, { type: "show-reset" });
        break;
      }
      if (state.phase === "normal") {
        // The event lets the admin gate re-check access on TOKEN_REFRESHED.
        actions.push({ type: "render-session", session, event: input.event });
      } else if (state.phase === "recovery") {
        const userId = userIdOf(session);
        if (!userId) {
          toNormal();
          actions.push({ type: "clear-flag" }, { type: "render-session", session: null });
          invalidLinkMessage();
        } else if (userId !== state.recoveryUserId) {
          toNormal();
          actions.push({ type: "clear-flag" }, { type: "render-session", session });
        }
      }
      // awaiting-callback, awaiting-restore and rejecting render nothing.
      break;
    }

    case "initialized": {
      if (state.phase === "awaiting-callback") {
        if (input.error) {
          // The link failed (expired, reused, invalid). Supabase keeps any
          // existing session, which is rendered normally.
          toNormal();
          actions.push({ type: "clear-flag" }, { type: "clean-url" }, { type: "render-current" });
          invalidLinkMessage();
        } else {
          actions.push({ type: "schedule-settle" });
        }
      } else if (state.phase === "awaiting-restore") {
        actions.push({ type: "clean-url" }, { type: "check-restore" });
      } else if (state.phase === "normal") {
        actions.push({ type: "clean-url" }, { type: "render-current" });
      } else {
        actions.push({ type: "clean-url" });
      }
      break;
    }

    case "settled": {
      if (state.phase === "awaiting-callback") {
        // Initialization finished and the library's deferred events have run,
        // but no PASSWORD_RECOVERY arrived: not a usable recovery link here
        // (malformed, reused, or opened in another browser).
        toNormal();
        actions.push({ type: "clear-flag" }, { type: "clean-url" }, { type: "render-current" });
        invalidLinkMessage();
      } else {
        actions.push({ type: "clean-url" });
      }
      break;
    }

    case "restored-session": {
      if (state.phase !== "awaiting-restore") break;
      const userId = userIdOf(input.session);
      if (userId && userId === state.flagUserId) {
        next.phase = "recovery";
        next.recoveryUserId = userId;
        actions.push({ type: "show-reset" });
      } else {
        toNormal();
        actions.push(
          { type: "clear-flag" },
          { type: "render-session", session: input.session || null }
        );
        if (!userId) invalidLinkMessage();
      }
      break;
    }

    case "leave-recovery": {
      toNormal();
      actions.push({ type: "clear-flag" });
      break;
    }

    case "rejection-finished": {
      if (state.phase === "rejecting") {
        next.phase = "normal";
        actions.push({ type: "render-current" });
      }
      break;
    }

    default:
      break;
  }

  return { state: next, actions };
}

// Result of asking the server whether the signed-in user is an administrator.
// The server decides; the browser only uses the answer to choose what to show.
export const ADMIN_ACCESS = Object.freeze({
  GRANTED: "granted",
  DENIED: "denied",
  UNAUTHENTICATED: "unauthenticated",
  UNAVAILABLE: "unavailable",
});

export const ADMIN_SESSION_PATH = "/api/admin/session";
const ADMIN_ACCESS_TIMEOUT_MS = 10000;

// Calls GET /api/admin/session with the user's access token. Resolves to
// { status } (an ADMIN_ACCESS value) and, when granted, { user: { id, email } }.
// Never rejects. Any unexpected answer is treated as "unavailable", never as
// granted, and a response for a different user than expected is rejected.
export async function checkAdminAccess({
  accessToken,
  expectedUserId,
  fetchImpl,
  timeoutMs = ADMIN_ACCESS_TIMEOUT_MS,
  signal,
} = {}) {
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    return { status: ADMIN_ACCESS.UNAUTHENTICATED };
  }
  if (typeof fetchImpl !== "function" || (signal && signal.aborted)) {
    return { status: ADMIN_ACCESS.UNAVAILABLE };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // A caller can cancel a check that a newer one has replaced.
  const abortFromCaller = () => controller.abort();
  if (signal) signal.addEventListener("abort", abortFromCaller, { once: true });
  try {
    const response = await fetchImpl(ADMIN_SESSION_PATH, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    });

    if (response.status === 401) return { status: ADMIN_ACCESS.UNAUTHENTICATED };
    if (response.status === 403) return { status: ADMIN_ACCESS.DENIED };
    if (response.status !== 200) return { status: ADMIN_ACCESS.UNAVAILABLE };

    const body = await response.json();
    const user = body && body.user;
    if (
      !body
      || body.ok !== true
      || !user
      || typeof user.id !== "string"
      || user.id.length === 0
      || (expectedUserId !== undefined && user.id !== expectedUserId)
    ) {
      return { status: ADMIN_ACCESS.UNAVAILABLE };
    }
    return {
      status: ADMIN_ACCESS.GRANTED,
      user: { id: user.id, email: typeof user.email === "string" ? user.email : null },
    };
  } catch {
    return { status: ADMIN_ACCESS.UNAVAILABLE };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abortFromCaller);
  }
}

// Decides when to ask the server about admin access and what the page shows.
// The authorized state exists only after a successful server check for the
// current user, and it is checked again whenever the token is refreshed.
//
// checkAccess({ accessToken, expectedUserId, signal }) resolves to a
// checkAdminAccess() result. signOutLocal() ends the session in this browser.
// view: { showChecking(), showGranted(user, message), showDenied(),
//         showExpired(), showUnavailable(message), showSignedOut() }.
//
// render(session, { event, message, recheck }) returns a promise that settles
// once the page reflects this session (immediately when no request is
// needed). recheck: true asks the server again even for a confirmed user, for
// example after an admin API request was refused.
export function createAdminAccessGate({ checkAccess, signOutLocal, view }) {
  let generation = 0;
  let verifiedUser = null;
  let pending = null; // { userId, accessToken, message, controller, promise }

  function apply(result, message) {
    switch (result && result.status) {
      case ADMIN_ACCESS.GRANTED:
        verifiedUser = result.user;
        view.showGranted(result.user, message);
        break;
      case ADMIN_ACCESS.DENIED:
        view.showDenied();
        Promise.resolve().then(signOutLocal).catch(() => {});
        break;
      case ADMIN_ACCESS.UNAUTHENTICATED:
        view.showExpired();
        Promise.resolve().then(signOutLocal).catch(() => {});
        break;
      default:
        // Fail closed but keep the session, so the user can retry.
        view.showUnavailable(message);
        break;
    }
  }

  function render(session, { event, message, recheck = false } = {}) {
    const userId = session && session.user && session.user.id;
    const accessToken = session && session.access_token;

    if (!session) {
      generation += 1;
      if (pending) pending.controller.abort();
      pending = null;
      verifiedUser = null;
      view.showSignedOut();
      return Promise.resolve();
    }

    // The same check is already running: wait for it instead of starting another.
    if (pending && pending.userId === userId && pending.accessToken === accessToken) {
      if (message) pending.message = message;
      return pending.promise;
    }

    const confirmed = verifiedUser && verifiedUser.id === userId;
    if (confirmed && event !== "TOKEN_REFRESHED" && !recheck) {
      view.showGranted(verifiedUser, message);
      return Promise.resolve();
    }

    // New user, unconfirmed user or refreshed token: ask the server again.
    // Any older check is cancelled and its answer will be ignored.
    generation += 1;
    const checkGeneration = generation;
    if (pending) pending.controller.abort();
    verifiedUser = null;
    view.showChecking();

    const controller = new AbortController();
    const check = {
      userId,
      accessToken,
      message,
      controller,
      promise: null,
    };
    check.promise = Promise.resolve()
      .then(() => checkAccess({ accessToken, expectedUserId: userId, signal: controller.signal }))
      .catch(() => ({ status: ADMIN_ACCESS.UNAVAILABLE }))
      .then((result) => {
        if (checkGeneration !== generation) return; // stale: a newer render won
        pending = null;
        apply(result, check.message);
      });
    pending = check;
    return check.promise;
  }

  return {
    render,
    isAuthorized: () => verifiedUser !== null,
  };
}

export function createAdminAuth(auth) {
  return {
    async signIn(email, password) {
      const data = await callAuth(
        () => auth.signInWithPassword({ email, password }),
        SIGN_IN_ERROR
      );
      if (!data.session) throw new Error(SIGN_IN_ERROR);
      return data.session;
    },

    async getSession() {
      const data = await callAuth(() => auth.getSession(), SESSION_ERROR);
      return data.session;
    },

    // Resolves true when Supabase finished initializing without an error
    // (including any auth callback in the URL), false otherwise.
    async waitForInitialization() {
      try {
        const result = await auth.initialize();
        return !(result && result.error);
      } catch {
        return false;
      }
    },

    onAuthStateChange(callback) {
      try {
        const { data, error } = auth.onAuthStateChange((event, session) => {
          callback(session, event);
        });
        if (error) throw new Error();
        return () => data.subscription.unsubscribe();
      } catch {
        throw new Error(LISTENER_ERROR);
      }
    },

    async signOut() {
      await callAuth(() => auth.signOut(), SIGN_OUT_ERROR);
    },

    async signOutLocal() {
      await callAuth(() => auth.signOut({ scope: "local" }), SIGN_OUT_ERROR);
    },

    // Returns true only when no session remains in this browser.
    async cancelRecoverySession() {
      return signOutHereAndConfirm(auth);
    },

    // After a password change: try to end every session; if that fails, end
    // this browser's session; report honestly which of these happened.
    async endSessionsAfterPasswordChange() {
      try {
        await callAuth(() => auth.signOut({ scope: "global" }), SIGN_OUT_ERROR);
        return "all";
      } catch {
        return (await signOutHereAndConfirm(auth)) ? "this-device-only" : "still-signed-in";
      }
    },

    async requestPasswordReset(email, origin) {
      let redirectTo;
      try {
        redirectTo = buildRecoveryRedirect(origin);
      } catch {
        throw new Error(RESET_REQUEST_ERROR);
      }
      await callAuth(
        () => auth.resetPasswordForEmail(email, { redirectTo }),
        RESET_REQUEST_ERROR
      );
      return RESET_SENT;
    },

    async updatePassword(password) {
      const problem = validateNewPassword(password, password);
      if (problem) throw new Error(problem);
      await callAuth(() => auth.updateUser({ password }), UPDATE_PASSWORD_ERROR);
    },
  };
}
