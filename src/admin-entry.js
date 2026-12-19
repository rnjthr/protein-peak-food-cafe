import { createClient } from "@supabase/supabase-js";
import {
  PASSWORD_CHANGE_RESULT_MESSAGES,
  checkAdminAccess,
  createAdminAccessGate,
  createAdminAuth,
  initialRecoveryState,
  parseRecoveryFlag,
  readRecoveryUrlState,
  reduceRecoveryState,
  serializeRecoveryFlag,
  validateNewPassword,
} from "./admin-auth.mjs";
import { createAdminApi } from "./admin/api-client.mjs";
import { createDashboard } from "./admin/dashboard.mjs";

// Set at build time: true for Preview/Development builds, false for Production.
const RECOVERY_ENABLED = __PASSWORD_RECOVERY_ENABLED__ === true;
const RECOVERY_FLAG_KEY = "pop-admin-password-recovery";
const RESET_COOLDOWN_MS = 60000;
const AUTH_URL_PARAMS = ["code", "error", "error_code", "error_description", "type"];

const CHECKING_ACCESS_MESSAGE = "Checking admin access…";
const ACCESS_DENIED_MESSAGE = "This account does not have admin access. You have been signed out.";
const ACCESS_EXPIRED_MESSAGE = "Your session has expired. Please sign in again.";
const ACCESS_UNAVAILABLE_MESSAGE = "Could not confirm admin access right now. Try again, or sign out.";
const SESSION_RESTORE_ERROR = "Could not restore your session. Please sign in again.";
const CHECKING_LINK_MESSAGE = "Checking your reset link…";
const RECOVERY_PROMPT = "Choose a new password for your admin account.";
const INVALID_LINK_MESSAGE = "This reset link is invalid or has expired. Request a new one.";
const RECOVERY_UNAVAILABLE_MESSAGE = "Password reset is not available here.";
const CANCEL_INCOMPLETE_MESSAGE = "Could not end the reset session. Use Sign out to finish.";

const loginForm = document.querySelector("#login-form");
const emailInput = document.querySelector("#email");
const passwordInput = document.querySelector("#password");
const loginButton = document.querySelector("#login-button");
const logoutButton = document.querySelector("#logout-button");
const loginPanel = document.querySelector("#login-panel");
const signedInPanel = document.querySelector("#signed-in-panel");
const statusMessage = document.querySelector("#status-message");
const forgotButton = document.querySelector("#forgot-button");
const forgotPanel = document.querySelector("#forgot-panel");
const forgotForm = document.querySelector("#forgot-form");
const forgotEmailInput = document.querySelector("#forgot-email");
const forgotSubmitButton = document.querySelector("#forgot-submit");
const forgotBackButton = document.querySelector("#forgot-back");
const resetPanel = document.querySelector("#reset-panel");
const resetForm = document.querySelector("#reset-form");
const newPasswordInput = document.querySelector("#new-password");
const confirmPasswordInput = document.querySelector("#confirm-password");
const resetSubmitButton = document.querySelector("#reset-submit");
const resetCancelButton = document.querySelector("#reset-cancel");
const accessErrorPanel = document.querySelector("#access-error-panel");
const accessRetryButton = document.querySelector("#access-retry");
const accessLogoutButton = document.querySelector("#access-logout");
const dashboardContent = document.querySelector("#dashboard-content");
const dashboardNav = document.querySelector("#dashboard-nav");
const dashboardUser = document.querySelector("#dashboard-user");

let currentPanel = "login";

function showPanel(name) {
  currentPanel = name;
  loginPanel.hidden = name !== "login";
  signedInPanel.hidden = name !== "signed-in";
  forgotPanel.hidden = name !== "forgot";
  resetPanel.hidden = name !== "reset";
  accessErrorPanel.hidden = name !== "access-error";
  // The full-width dashboard layout applies only while the signed-in panel shows.
  document.body.classList.toggle("dashboard-mode", name === "signed-in");
}

function showError(message) {
  statusMessage.textContent = message;
}

function readStoredRecoveryUserId() {
  try {
    return parseRecoveryFlag(window.sessionStorage.getItem(RECOVERY_FLAG_KEY));
  } catch {
    return null;
  }
}

function writeStoredRecoveryUserId(userId) {
  try {
    if (userId) window.sessionStorage.setItem(RECOVERY_FLAG_KEY, serializeRecoveryFlag(userId));
    else window.sessionStorage.removeItem(RECOVERY_FLAG_KEY);
  } catch {
    // Storage can be unavailable (for example in strict privacy modes).
  }
}

function clearResetInputs() {
  newPasswordInput.value = "";
  confirmPasswordInput.value = "";
}

function cleanAuthParamsFromUrl() {
  const url = new URL(window.location.href);
  let changed = false;
  for (const name of AUTH_URL_PARAMS) {
    if (url.searchParams.has(name)) {
      url.searchParams.delete(name);
      changed = true;
    }
  }
  if (url.hash) {
    url.hash = "";
    changed = true;
  }
  if (changed) {
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  }
}

if (!__SUPABASE_URL__ || !__SUPABASE_PUBLISHABLE_KEY__) {
  loginButton.disabled = true;
  forgotButton.hidden = true;
  showError("Admin sign-in is unavailable because public Supabase configuration is missing.");
} else {
  const supabase = createClient(
    __SUPABASE_URL__,
    __SUPABASE_PUBLISHABLE_KEY__,
    {
      auth: {
        flowType: "pkce",
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    }
  );
  const adminAuth = createAdminAuth(supabase.auth);
  const storedRecoveryUserId = RECOVERY_ENABLED ? readStoredRecoveryUserId() : null;
  let recovery = initialRecoveryState({
    recoveryEnabled: RECOVERY_ENABLED,
    urlState: readRecoveryUrlState(window.location),
    flagUserId: storedRecoveryUserId,
  });
  if (!storedRecoveryUserId) writeStoredRecoveryUserId(null);

  let uiQueue = Promise.resolve();
  let submitting = false;
  let requestingReset = false;
  let resetCooldownTimer = null;
  let updatingPassword = false;

  // Admin role gate. A session alone never shows the signed-in panel: the
  // server must confirm admin access first (GET /api/admin/session), and again
  // after every token refresh. This only decides what the page shows; every
  // admin API endpoint checks again itself.
  // Read-only dashboard. Its API requests carry the current access token; a
  // refused request (401/403) makes the gate ask the server again.
  const adminApi = createAdminApi({
    getAccessToken: async () => {
      const session = await adminAuth.getSession();
      return session ? session.access_token : null;
    },
    fetchImpl: window.fetch.bind(window),
    onAuthFailure: () => enqueueUi(() => renderCurrentSession(undefined, { recheck: true })),
  });
  const dashboard = createDashboard({
    root: dashboardContent,
    nav: dashboardNav,
    userLabel: dashboardUser,
    api: adminApi,
  });

  const accessGate = createAdminAccessGate({
    checkAccess: (options) => checkAdminAccess({ ...options, fetchImpl: window.fetch.bind(window) }),
    // Sign out in this browser only; other sessions are left alone.
    signOutLocal: () => adminAuth.signOutLocal(),
    view: {
      showChecking() {
        showPanel("checking");
        showError(CHECKING_ACCESS_MESSAGE);
      },
      showGranted(user, message) {
        showPanel("signed-in");
        showError(message || "");
        dashboard.show(user);
      },
      showDenied() {
        dashboard.destroy();
        showPanel("login");
        showError(ACCESS_DENIED_MESSAGE);
      },
      showExpired() {
        dashboard.destroy();
        showPanel("login");
        showError(ACCESS_EXPIRED_MESSAGE);
      },
      showUnavailable(message) {
        showPanel("access-error");
        showError(message ? `${ACCESS_UNAVAILABLE_MESSAGE} ${message}` : ACCESS_UNAVAILABLE_MESSAGE);
      },
      showSignedOut() {
        // Removes all order and customer data from the page.
        dashboard.destroy();
        // Keeps the current message (for example "no admin access").
        if (currentPanel !== "forgot") showPanel("login");
      },
    },
  });

  function renderSession(session, options) {
    return accessGate.render(session, options);
  }

  async function renderCurrentSession(message, options = {}) {
    let session;
    try {
      session = await adminAuth.getSession();
    } catch {
      renderSession(null);
      showError(SESSION_RESTORE_ERROR);
      return;
    }
    renderSession(session, { ...options, message });
  }

  forgotButton.hidden = !RECOVERY_ENABLED;
  if (recovery.phase === "awaiting-callback" || recovery.phase === "awaiting-restore") {
    // Render nothing session-related until the recovery state is resolved.
    showPanel("checking");
    showError(
      RECOVERY_ENABLED && recovery.phase === "awaiting-callback" ? CHECKING_LINK_MESSAGE : ""
    );
  }

  // UI updates run in order, after any earlier state-machine actions.
  function enqueueUi(task) {
    uiQueue = uiQueue.then(task).catch(() => {
      renderSession(null);
      showError(SESSION_RESTORE_ERROR);
    });
  }

  function dispatch(input) {
    const result = reduceRecoveryState(recovery, input);
    recovery = result.state;
    if (result.actions.length > 0) enqueueUi(() => runActions(result.actions));
  }

  async function runActions(actions) {
    for (const action of actions) {
      switch (action.type) {
        case "store-flag":
          writeStoredRecoveryUserId(action.userId);
          break;
        case "clear-flag":
          writeStoredRecoveryUserId(null);
          clearResetInputs();
          break;
        case "show-reset":
          showPanel("reset");
          showError(RECOVERY_PROMPT);
          newPasswordInput.focus();
          break;
        case "show-invalid":
          showError(INVALID_LINK_MESSAGE);
          break;
        case "show-unavailable":
          showPanel("login");
          showError(RECOVERY_UNAVAILABLE_MESSAGE);
          break;
        case "sign-out-local":
          adminAuth.signOutLocal()
            .catch(() => {})
            .finally(() => dispatch({ type: "rejection-finished" }));
          break;
        case "render-session":
          renderSession(action.session, { event: action.event });
          break;
        case "render-current":
          await renderCurrentSession();
          break;
        case "check-restore": {
          let session = null;
          try {
            session = await adminAuth.getSession();
          } catch {
            session = null;
          }
          dispatch({ type: "restored-session", session });
          break;
        }
        case "schedule-settle":
          // Supabase emits PASSWORD_RECOVERY from a zero-delay timer scheduled
          // during initialization; this timer is queued after it.
          window.setTimeout(() => dispatch({ type: "settled" }), 0);
          break;
        case "clean-url":
          cleanAuthParamsFromUrl();
          break;
        default:
          break;
      }
    }
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;

    submitting = true;
    loginButton.disabled = true;
    showError("");
    try {
      const session = await adminAuth.signIn(
        emailInput.value.trim(),
        passwordInput.value
      );
      passwordInput.value = "";
      if (recovery.phase === "normal") renderSession(session);
    } catch {
      showError("Sign-in failed. Check your email and password, then try again.");
    } finally {
      submitting = false;
      loginButton.disabled = false;
    }
  });

  async function handleSignOut(button) {
    button.disabled = true;
    showError("");
    try {
      await adminAuth.signOut();
      passwordInput.value = "";
      renderSession(null);
    } catch {
      showError("Sign-out failed. Please try again.");
    } finally {
      button.disabled = false;
    }
  }

  logoutButton.addEventListener("click", () => handleSignOut(logoutButton));
  accessLogoutButton.addEventListener("click", () => handleSignOut(accessLogoutButton));
  accessRetryButton.addEventListener("click", () => {
    enqueueUi(() => renderCurrentSession());
  });

  forgotButton.addEventListener("click", () => {
    if (!RECOVERY_ENABLED) return;
    forgotEmailInput.value = emailInput.value.trim();
    showPanel("forgot");
    showError("");
    forgotEmailInput.focus();
  });

  forgotBackButton.addEventListener("click", () => {
    showPanel("login");
    showError("");
  });

  forgotForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!RECOVERY_ENABLED || requestingReset || resetCooldownTimer) return;

    const email = forgotEmailInput.value.trim();
    if (!email) {
      showError("Enter your email address.");
      return;
    }

    requestingReset = true;
    forgotSubmitButton.disabled = true;
    showError("");
    try {
      // The redirect is derived from this page's own origin; it is never taken from user input.
      const message = await adminAuth.requestPasswordReset(email, window.location.origin);
      showError(message);
      forgotSubmitButton.textContent = "Reset link requested";
      resetCooldownTimer = window.setTimeout(() => {
        resetCooldownTimer = null;
        forgotSubmitButton.disabled = false;
        forgotSubmitButton.textContent = "Send reset link";
      }, RESET_COOLDOWN_MS);
    } catch (error) {
      showError(error.message);
      forgotSubmitButton.disabled = false;
    } finally {
      requestingReset = false;
    }
  });

  resetForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (recovery.phase !== "recovery" || updatingPassword) return;

    const problem = validateNewPassword(newPasswordInput.value, confirmPasswordInput.value);
    if (problem) {
      showError(problem);
      return;
    }

    updatingPassword = true;
    resetSubmitButton.disabled = true;
    resetCancelButton.disabled = true;
    showError("");
    try {
      await adminAuth.updatePassword(newPasswordInput.value);
    } catch (error) {
      showError(error.message);
      updatingPassword = false;
      resetSubmitButton.disabled = false;
      resetCancelButton.disabled = false;
      return;
    }

    dispatch({ type: "leave-recovery" });
    const outcome = await adminAuth.endSessionsAfterPasswordChange();
    passwordInput.value = "";
    enqueueUi(async () => {
      if (outcome === "still-signed-in") {
        // Still signed in: show the signed-in panel only if admin access is confirmed.
        await renderCurrentSession(PASSWORD_CHANGE_RESULT_MESSAGES[outcome]);
      } else {
        showPanel("login");
        showError(PASSWORD_CHANGE_RESULT_MESSAGES[outcome]);
      }
    });
    updatingPassword = false;
    resetSubmitButton.disabled = false;
    resetCancelButton.disabled = false;
  });

  resetCancelButton.addEventListener("click", async () => {
    if (updatingPassword || recovery.phase !== "recovery") return;
    dispatch({ type: "leave-recovery" });
    resetCancelButton.disabled = true;
    const cleared = await adminAuth.cancelRecoverySession();
    resetCancelButton.disabled = false;
    enqueueUi(async () => {
      if (cleared) {
        showPanel("login");
        showError("");
      } else {
        await renderCurrentSession(CANCEL_INCOMPLETE_MESSAGE);
      }
    });
  });

  // Register the listener synchronously, before Supabase finishes initializing,
  // so no initialization or recovery event can be missed.
  let listening = false;
  try {
    adminAuth.onAuthStateChange((session, event) => {
      dispatch({ type: "auth-event", event, session });
    });
    listening = true;
  } catch {
    writeStoredRecoveryUserId(null);
    showPanel("login");
    showError("Could not initialize authentication. Please reload the page.");
  }

  if (listening) {
    adminAuth.waitForInitialization().then((ok) => {
      dispatch({ type: "initialized", error: !ok });
    });
  }
}
