import { createClient } from "@supabase/supabase-js";
import { createAdminAuth } from "./admin-auth.mjs";

const loginForm = document.querySelector("#login-form");
const emailInput = document.querySelector("#email");
const passwordInput = document.querySelector("#password");
const loginButton = document.querySelector("#login-button");
const logoutButton = document.querySelector("#logout-button");
const loginPanel = document.querySelector("#login-panel");
const signedInPanel = document.querySelector("#signed-in-panel");
const statusMessage = document.querySelector("#status-message");

function showSession(session) {
  const signedIn = Boolean(session);
  loginPanel.hidden = signedIn;
  signedInPanel.hidden = !signedIn;
  if (signedIn) {
    statusMessage.textContent =
      "Signed in. Admin authorization is not implemented in this step.";
  }
}

function showError(message) {
  statusMessage.textContent = message;
}

if (!__SUPABASE_URL__ || !__SUPABASE_PUBLISHABLE_KEY__) {
  loginButton.disabled = true;
  showError("Admin sign-in is unavailable because public Supabase configuration is missing.");
} else {
  const supabase = createClient(
    __SUPABASE_URL__,
    __SUPABASE_PUBLISHABLE_KEY__,
    {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    }
  );
  const adminAuth = createAdminAuth(supabase.auth);
  let submitting = false;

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
      showSession(session);
    } catch {
      showError("Sign-in failed. Check your email and password, then try again.");
    } finally {
      submitting = false;
      loginButton.disabled = false;
    }
  });

  logoutButton.addEventListener("click", async () => {
    logoutButton.disabled = true;
    showError("");
    try {
      await adminAuth.signOut();
      passwordInput.value = "";
      showSession(null);
    } catch {
      showError("Sign-out failed. Please try again.");
    } finally {
      logoutButton.disabled = false;
    }
  });

  try {
    adminAuth.onAuthStateChange(showSession);
    adminAuth.getSession()
      .then(showSession)
      .catch(() => {
        showSession(null);
        showError("Could not restore your session. Please sign in again.");
      });
  } catch {
    showSession(null);
    showError("Could not initialize authentication. Please reload the page.");
  }
}
