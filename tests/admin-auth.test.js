const test = require("node:test");
const assert = require("node:assert/strict");

function testWithAdminAuth(name, callback) {
  test(name, async () => {
    const { createAdminAuth } = await import("../src/admin-auth.mjs");
    await callback(createAdminAuth);
  });
}

function mockAuth(overrides = {}) {
  return {
    signInWithPassword: async () => ({ data: { session: null }, error: null }),
    getSession: async () => ({ data: { session: null }, error: null }),
    onAuthStateChange: () => ({
      data: { subscription: { unsubscribe() {} } },
      error: null,
    }),
    signOut: async () => ({ data: {}, error: null }),
    resetPasswordForEmail: async () => ({ data: {}, error: null }),
    updateUser: async () => ({ data: { user: {} }, error: null }),
    initialize: async () => ({ error: null }),
    ...overrides,
  };
}

testWithAdminAuth("signs in with email and password without exposing provider details", async (createAdminAuth) => {
  const session = { user: { email: "owner@example.invalid" } };
  let credentials;
  const auth = createAdminAuth(mockAuth({
    async signInWithPassword(value) {
      credentials = value;
      return { data: { session }, error: null };
    },
  }));

  assert.equal(await auth.signIn("owner@example.invalid", "test-password"), session);
  assert.deepEqual(credentials, {
    email: "owner@example.invalid",
    password: "test-password",
  });
});

testWithAdminAuth("restores the current session and subscribes to auth-state changes", async (createAdminAuth) => {
  const session = { user: { email: "owner@example.invalid" } };
  let listener;
  let unsubscribed = false;
  const auth = createAdminAuth(mockAuth({
    async getSession() {
      return { data: { session }, error: null };
    },
    onAuthStateChange(callback) {
      listener = callback;
      return {
        data: { subscription: { unsubscribe() { unsubscribed = true; } } },
        error: null,
      };
    },
  }));
  let changedSession;

  assert.equal(await auth.getSession(), session);
  const unsubscribe = auth.onAuthStateChange((value) => {
    changedSession = value;
  });
  listener("SIGNED_IN", session);
  assert.equal(changedSession, session);
  unsubscribe();
  assert.equal(unsubscribed, true);
});

testWithAdminAuth("signs out through Supabase Auth", async (createAdminAuth) => {
  let signedOut = false;
  const auth = createAdminAuth(mockAuth({
    async signOut() {
      signedOut = true;
      return { data: {}, error: null };
    },
  }));

  await auth.signOut();
  assert.equal(signedOut, true);
});

testWithAdminAuth("sanitizes login, session-restoration, and logout errors", async (createAdminAuth) => {
  const sensitiveMessage = "provider detail that must not reach the page";
  const auth = createAdminAuth(mockAuth({
    async signInWithPassword() {
      return { data: { session: null }, error: { message: sensitiveMessage } };
    },
    async getSession() {
      return { data: { session: null }, error: { message: sensitiveMessage } };
    },
    async signOut() {
      return { data: {}, error: { message: sensitiveMessage } };
    },
  }));

  await assert.rejects(auth.signIn("owner@example.invalid", "bad-password"), (error) => {
    assert.match(error.message, /Sign-in failed/);
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
  await assert.rejects(auth.getSession(), (error) => {
    assert.match(error.message, /Could not restore your session/);
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
  await assert.rejects(auth.signOut(), (error) => {
    assert.match(error.message, /Sign-out failed/);
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
});

function testWithAuthModule(name, callback) {
  test(name, async () => {
    const authModule = await import("../src/admin-auth.mjs");
    await callback(authModule);
  });
}

const VALID_PASSWORD = "correct-horse-battery";
const PREVIEW_ORIGIN = "https://pop-power-of-protein-abc123xyz-ranjith-002a.vercel.app";

testWithAdminAuth("passes the auth event name to auth-state listeners", async (createAdminAuth) => {
  let listener;
  const auth = createAdminAuth(mockAuth({
    onAuthStateChange(callback) {
      listener = callback;
      return { data: { subscription: { unsubscribe() {} } }, error: null };
    },
  }));
  const seen = [];
  auth.onAuthStateChange((session, event) => seen.push([session, event]));
  const session = { user: {} };
  listener("PASSWORD_RECOVERY", session);
  assert.deepEqual(seen, [[session, "PASSWORD_RECOVERY"]]);
});

testWithAdminAuth("requests a reset with a fixed same-origin /admin.html redirect and a generic message", async (createAdminAuth) => {
  let call;
  const auth = createAdminAuth(mockAuth({
    async resetPasswordForEmail(email, options) {
      call = { email, options };
      return { data: {}, error: null };
    },
  }));

  const message = await auth.requestPasswordReset("owner@example.invalid", PREVIEW_ORIGIN);
  assert.deepEqual(call, {
    email: "owner@example.invalid",
    options: { redirectTo: `${PREVIEW_ORIGIN}/admin.html` },
  });
  assert.match(message, /If an admin account exists/);
});

testWithAuthModule("builds the recovery redirect from the origin only, discarding path, query and fragment", async ({ buildRecoveryRedirect }) => {
  assert.equal(
    buildRecoveryRedirect(`${PREVIEW_ORIGIN}/evil/path?next=https://attacker.invalid#frag`),
    `${PREVIEW_ORIGIN}/admin.html`
  );
  assert.equal(buildRecoveryRedirect("http://localhost:3000"), "http://localhost:3000/admin.html");
  assert.equal(buildRecoveryRedirect("http://127.0.0.1:3000/x"), "http://127.0.0.1:3000/admin.html");
});

testWithAdminAuth("refuses non-HTTPS or malformed redirect origins without calling Supabase", async (createAdminAuth) => {
  let called = false;
  const auth = createAdminAuth(mockAuth({
    async resetPasswordForEmail() {
      called = true;
      return { data: {}, error: null };
    },
  }));

  for (const origin of ["http://attacker.invalid", "javascript:alert(1)", "not a url", "", undefined]) {
    await assert.rejects(auth.requestPasswordReset("owner@example.invalid", origin), (error) => {
      assert.match(error.message, /Could not send a reset link/);
      return true;
    });
  }
  assert.equal(called, false);
});

testWithAdminAuth("sanitizes reset-request and password-update errors", async (createAdminAuth) => {
  const sensitiveMessage = "provider detail that must not reach the page";
  const auth = createAdminAuth(mockAuth({
    async resetPasswordForEmail() {
      return { data: null, error: { message: sensitiveMessage, status: 429 } };
    },
    async updateUser() {
      return { data: null, error: { message: sensitiveMessage, code: "same_password" } };
    },
  }));

  await assert.rejects(auth.requestPasswordReset("owner@example.invalid", PREVIEW_ORIGIN), (error) => {
    assert.match(error.message, /Could not send a reset link/);
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
  await assert.rejects(auth.updatePassword(VALID_PASSWORD), (error) => {
    assert.match(error.message, /Could not update your password/);
    assert.equal(error.message.includes(sensitiveMessage), false);
    return true;
  });
});

testWithAdminAuth("updates the password through updateUser and rejects invalid passwords locally", async (createAdminAuth) => {
  const calls = [];
  const auth = createAdminAuth(mockAuth({
    async updateUser(attributes) {
      calls.push(attributes);
      return { data: { user: {} }, error: null };
    },
  }));

  await auth.updatePassword(VALID_PASSWORD);
  assert.deepEqual(calls, [{ password: VALID_PASSWORD }]);

  await assert.rejects(auth.updatePassword("short"), /at least 12 characters/);
  await assert.rejects(auth.updatePassword("a".repeat(73)), /72 bytes/);
  assert.equal(calls.length, 1);
});

testWithAdminAuth("signs out locally with an explicit scope", async (createAdminAuth) => {
  const scopes = [];
  const auth = createAdminAuth(mockAuth({
    async signOut(options) {
      scopes.push(options);
      return { data: {}, error: null };
    },
  }));

  await auth.signOutLocal();
  assert.deepEqual(scopes, [{ scope: "local" }]);
});

testWithAuthModule("validates minimum length in characters and confirmation match", async ({ validateNewPassword }) => {
  assert.match(validateNewPassword("a".repeat(11), "a".repeat(11)), /at least 12 characters/);
  assert.equal(validateNewPassword("a".repeat(12), "a".repeat(12)), null);
  assert.match(validateNewPassword(VALID_PASSWORD, `${VALID_PASSWORD}x`), /do not match/);
  assert.match(validateNewPassword(undefined, undefined), /at least 12 characters/);
  // 11 emoji are 22 UTF-16 code units but only 11 characters: still too short.
  assert.match(validateNewPassword("😀".repeat(11), "😀".repeat(11)), /at least 12 characters/);
  assert.equal(validateNewPassword("😀".repeat(12), "😀".repeat(12)), null);
});

testWithAuthModule("enforces the 72-byte UTF-8 limit exactly, including multi-byte characters", async ({ validateNewPassword, passwordByteLength }) => {
  const cases = [
    ["a".repeat(72), 72, true],
    ["a".repeat(73), 73, false],
    ["é".repeat(36), 72, true],          // 2 bytes each
    [`${"é".repeat(36)}a`, 73, false],
    ["₹".repeat(24), 72, true],          // 3 bytes each
    ["₹".repeat(25), 75, false],
    ["😀".repeat(18), 72, true],         // 4 bytes each
    ["😀".repeat(19), 76, false],
    [`${"a".repeat(70)}é`, 72, true],    // 71 characters, 72 bytes
    [`${"a".repeat(71)}é`, 73, false],   // 72 characters, but 73 bytes
  ];

  for (const [password, bytes, accepted] of cases) {
    assert.equal(passwordByteLength(password), bytes);
    const result = validateNewPassword(password, password);
    if (accepted) assert.equal(result, null, `expected ${bytes} bytes to be accepted`);
    else assert.match(result, /72 bytes/, `expected ${bytes} bytes to be rejected`);
  }
});

testWithAuthModule("detects recovery link errors, PKCE codes and legacy fragment links without exposing provider wording", async ({ readRecoveryUrlState }) => {
  const none = { hasError: false, hasAuthCode: false, hasLegacyRecovery: false, isAuthCallback: false };
  assert.deepEqual(
    readRecoveryUrlState({ search: "", hash: "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid" }),
    { ...none, hasError: true, isAuthCallback: true }
  );
  assert.deepEqual(
    readRecoveryUrlState({ search: "?error=access_denied&error_code=otp_expired", hash: "" }),
    { ...none, hasError: true, isAuthCallback: true }
  );
  assert.deepEqual(
    readRecoveryUrlState({ search: "?code=abc123", hash: "" }),
    { ...none, hasAuthCode: true, isAuthCallback: true }
  );
  assert.deepEqual(
    readRecoveryUrlState({ search: "", hash: "#access_token=x&refresh_token=y&expires_in=3600&token_type=bearer&type=recovery" }),
    { ...none, hasLegacyRecovery: true, isAuthCallback: true }
  );
  assert.deepEqual(
    readRecoveryUrlState({ search: "", hash: "#type=recovery" }),
    { ...none, hasLegacyRecovery: true, isAuthCallback: true }
  );
  assert.deepEqual(readRecoveryUrlState({ search: "", hash: "" }), none);
  assert.deepEqual(readRecoveryUrlState(undefined), none);
});

// ---------------------------------------------------------------------------
// Session ending after a password change, and cancel
// ---------------------------------------------------------------------------

function signOutMock({ globalError = false, localThrows = false, sessionAfter = null, getSessionError = false } = {}) {
  const calls = [];
  return {
    calls,
    overrides: {
      async signOut(options) {
        calls.push(options);
        if (options && options.scope === "global" && globalError) {
          return { data: {}, error: { message: "network" } };
        }
        if (options && options.scope === "local" && localThrows) throw new Error("storage");
        return { data: {}, error: null };
      },
      async getSession() {
        if (getSessionError) return { data: { session: null }, error: { message: "x" } };
        return { data: { session: sessionAfter }, error: null };
      },
    },
  };
}

testWithAdminAuth("reports 'all' when global sign-out succeeds after a password change", async (createAdminAuth) => {
  const mock = signOutMock();
  const auth = createAdminAuth(mockAuth(mock.overrides));
  assert.equal(await auth.endSessionsAfterPasswordChange(), "all");
  assert.deepEqual(mock.calls, [{ scope: "global" }]);
});

testWithAdminAuth("falls back to local sign-out and says other devices may remain signed in", async (createAdminAuth) => {
  const mock = signOutMock({ globalError: true, sessionAfter: null });
  const auth = createAdminAuth(mockAuth(mock.overrides));
  assert.equal(await auth.endSessionsAfterPasswordChange(), "this-device-only");
  assert.deepEqual(mock.calls, [{ scope: "global" }, { scope: "local" }]);
});

testWithAdminAuth("never reports signed-out when a session still remains in this browser", async (createAdminAuth) => {
  const stillThere = signOutMock({ globalError: true, localThrows: true, sessionAfter: { user: {} } });
  assert.equal(
    await createAdminAuth(mockAuth(stillThere.overrides)).endSessionsAfterPasswordChange(),
    "still-signed-in"
  );
  const unknown = signOutMock({ globalError: true, getSessionError: true });
  assert.equal(
    await createAdminAuth(mockAuth(unknown.overrides)).endSessionsAfterPasswordChange(),
    "still-signed-in"
  );
});

testWithAdminAuth("cancel confirms the recovery session is gone from this browser", async (createAdminAuth) => {
  const cleared = signOutMock({ sessionAfter: null });
  assert.equal(await createAdminAuth(mockAuth(cleared.overrides)).cancelRecoverySession(), true);
  assert.deepEqual(cleared.calls, [{ scope: "local" }]);
  const remaining = signOutMock({ localThrows: true, sessionAfter: { user: {} } });
  assert.equal(await createAdminAuth(mockAuth(remaining.overrides)).cancelRecoverySession(), false);
});

testWithAuthModule("has honest, distinct messages for every sign-out outcome", async ({ PASSWORD_CHANGE_RESULT_MESSAGES: messages }) => {
  assert.match(messages.all, /signed out on all devices/);
  assert.match(messages["this-device-only"], /other devices might still be signed in/);
  assert.match(messages["still-signed-in"], /could not sign you out/);
  assert.equal(messages["this-device-only"].includes("all devices"), false);
});

testWithAdminAuth("reports whether Supabase initialization (including the URL callback) succeeded", async (createAdminAuth) => {
  assert.equal(await createAdminAuth(mockAuth()).waitForInitialization(), true);
  assert.equal(
    await createAdminAuth(mockAuth({ initialize: async () => ({ error: { message: "otp_expired" } }) })).waitForInitialization(),
    false
  );
  assert.equal(
    await createAdminAuth(mockAuth({ initialize: async () => { throw new Error("boom"); } })).waitForInitialization(),
    false
  );
});

testWithAuthModule("binds the stored recovery marker to a valid user id and rejects stale or tampered values", async ({ serializeRecoveryFlag, parseRecoveryFlag }) => {
  const id = "11111111-2222-4333-8444-555555555555";
  assert.equal(parseRecoveryFlag(serializeRecoveryFlag(id)), id);
  assert.equal(parseRecoveryFlag(serializeRecoveryFlag(id.toUpperCase())), id);
  for (const raw of [null, undefined, "", "1", "{", "{\"v\":2,\"userId\":\"" + id + "\"}", "{\"v\":1,\"userId\":\"admin\"}", "{\"v\":1}", "x".repeat(500)]) {
    assert.equal(parseRecoveryFlag(raw), null, `expected ${String(raw).slice(0, 30)} to be rejected`);
  }
  assert.throws(() => serializeRecoveryFlag("not-a-uuid"));
});

// ---------------------------------------------------------------------------
// Recovery state machine: event ordering, invalid links, existing sessions,
// Production rejection
// ---------------------------------------------------------------------------

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const sessionFor = (id) => ({ user: { id } });
const callbackUrl = { hasError: false, hasAuthCode: true, hasLegacyRecovery: false, isAuthCallback: true };
const errorUrl = { hasError: true, hasAuthCode: false, hasLegacyRecovery: false, isAuthCallback: true };
const legacyUrl = { hasError: false, hasAuthCode: false, hasLegacyRecovery: true, isAuthCallback: true };
const plainUrl = { hasError: false, hasAuthCode: false, hasLegacyRecovery: false, isAuthCallback: false };

function runRecovery(mod, options, inputs) {
  let state = mod.initialRecoveryState(options);
  const steps = [];
  for (const input of inputs) {
    const result = mod.reduceRecoveryState(state, input);
    state = result.state;
    steps.push(result.actions.map((action) => action.type));
  }
  return { state, steps, all: steps.flat() };
}

const event = (name, session) => ({ type: "auth-event", event: name, session });

testWithAuthModule("valid PKCE link: recovery only after PASSWORD_RECOVERY, in either event order, never the signed-in panel", async (mod) => {
  // Library order seen in auth-js: queued PASSWORD_RECOVERY, INITIAL_SESSION, initialize() resolves, deferred PASSWORD_RECOVERY.
  const orderA = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
  ]);
  assert.equal(orderA.state.phase, "recovery");
  assert.equal(orderA.state.recoveryUserId, USER_A);
  assert.deepEqual(orderA.steps, [["store-flag", "show-reset"], [], ["clean-url"], []]);

  // Alternative order: initialize resolves first, then the event, then the settle tick.
  const orderB = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
    { type: "settled" },
  ]);
  assert.equal(orderB.state.phase, "recovery");
  assert.deepEqual(orderB.steps, [[], ["schedule-settle"], ["store-flag", "show-reset"], ["clean-url"]]);

  for (const run of [orderA, orderB]) {
    assert.equal(run.all.includes("render-session"), false);
    assert.equal(run.all.includes("render-current"), false);
    assert.equal(run.all.includes("show-invalid"), false);
  }
});

testWithAuthModule("expired or reused link (initialize error) keeps an existing normal session and never shows the reset form", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: errorUrl }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: true },
  ]);
  assert.equal(run.state.phase, "normal");
  assert.deepEqual(run.steps, [[], ["clear-flag", "clean-url", "render-current", "show-invalid"]]);
  assert.equal(run.all.includes("show-reset"), false);
});

testWithAuthModule("malformed, reused or other-browser ?code= with an existing session: invalid message, normal session kept", async (mod) => {
  // auth-js ignores a ?code= it has no verifier for and restores the existing session.
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    { type: "settled" },
  ]);
  assert.equal(run.state.phase, "normal");
  assert.deepEqual(run.steps, [[], ["schedule-settle"], ["clear-flag", "clean-url", "render-current", "show-invalid"]]);
  assert.equal(run.all.includes("show-reset"), false);
  assert.equal(run.all.includes("store-flag"), false);
});

testWithAuthModule("a session alone never enters recovery; a SIGNED_IN during a callback is not rendered early", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("SIGNED_IN", sessionFor(USER_A)),
    event("TOKEN_REFRESHED", sessionFor(USER_A)),
    { type: "initialized", error: false },
    { type: "settled" },
  ]);
  assert.equal(run.state.phase, "normal");
  assert.equal(run.all.includes("show-reset"), false);
  assert.deepEqual(run.steps.slice(0, 2), [[], []]);
});

testWithAuthModule("a verified PASSWORD_RECOVERY arriving after settle is still honoured", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    { type: "initialized", error: false },
    { type: "settled" },
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
  ]);
  assert.equal(run.state.phase, "recovery");
  assert.deepEqual(run.steps[2], ["store-flag", "show-reset"]);
});

testWithAuthModule("legacy #access_token recovery links do not flash the signed-in panel", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: legacyUrl }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
    { type: "settled" },
  ]);
  assert.equal(run.state.phase, "recovery");
  assert.deepEqual(run.steps, [[], ["schedule-settle"], ["store-flag", "show-reset"], ["clean-url"]]);
});

testWithAuthModule("PASSWORD_RECOVERY without a valid user id is ignored", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("PASSWORD_RECOVERY", null),
    event("PASSWORD_RECOVERY", { user: { id: "not-a-uuid" } }),
    { type: "initialized", error: false },
    { type: "settled" },
  ]);
  assert.equal(run.state.phase, "normal");
  assert.equal(run.all.includes("show-reset"), false);
});

testWithAuthModule("Production builds reject recovery: no reset form, local sign-out, no early signed-in panel", async (mod) => {
  for (const urlState of [callbackUrl, legacyUrl]) {
    const run = runRecovery(mod, { recoveryEnabled: false, urlState }, [
      event("INITIAL_SESSION", sessionFor(USER_A)),
      event("PASSWORD_RECOVERY", sessionFor(USER_A)),
      event("SIGNED_OUT", null),
      { type: "initialized", error: false },
      event("PASSWORD_RECOVERY", sessionFor(USER_A)),
      { type: "rejection-finished" },
    ]);
    assert.deepEqual(run.steps, [
      [],
      ["clear-flag", "show-unavailable", "sign-out-local"],
      [],
      ["clean-url"],
      [],
      ["render-current"],
    ]);
    assert.equal(run.all.includes("show-reset"), false);
    assert.equal(run.all.includes("store-flag"), false);
    assert.equal(run.state.phase, "normal");
  }
});

testWithAuthModule("Production builds ignore stored markers and show no recovery messages for error links", async (mod) => {
  const withMarker = mod.initialRecoveryState({ recoveryEnabled: false, urlState: plainUrl, flagUserId: USER_A });
  assert.equal(withMarker.phase, "normal");
  assert.equal(withMarker.flagUserId, null);

  const errorLink = runRecovery(mod, { recoveryEnabled: false, urlState: errorUrl }, [
    { type: "initialized", error: true },
  ]);
  assert.deepEqual(errorLink.steps, [["clear-flag", "clean-url", "render-current"]]);
});

testWithAuthModule("reload during recovery restores the reset form only for the same user", async (mod) => {
  const same = runRecovery(mod, { recoveryEnabled: true, urlState: plainUrl, flagUserId: USER_A }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    { type: "restored-session", session: sessionFor(USER_A) },
  ]);
  assert.equal(same.state.phase, "recovery");
  assert.deepEqual(same.steps, [[], ["clean-url", "check-restore"], ["show-reset"]]);

  const other = runRecovery(mod, { recoveryEnabled: true, urlState: plainUrl, flagUserId: USER_A }, [
    { type: "initialized", error: false },
    { type: "restored-session", session: sessionFor(USER_B) },
  ]);
  assert.equal(other.state.phase, "normal");
  assert.deepEqual(other.steps[1], ["clear-flag", "render-session"]);

  const gone = runRecovery(mod, { recoveryEnabled: true, urlState: plainUrl, flagUserId: USER_A }, [
    { type: "initialized", error: false },
    { type: "restored-session", session: null },
  ]);
  assert.equal(gone.state.phase, "normal");
  assert.deepEqual(gone.steps[1], ["clear-flag", "render-session", "show-invalid"]);
});

testWithAuthModule("leaves recovery when the session disappears or changes user", async (mod) => {
  const start = [
    { type: "initialized", error: false },
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
  ];
  const lost = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [...start, event("SIGNED_OUT", null)]);
  assert.equal(lost.state.phase, "normal");
  assert.deepEqual(lost.steps[2], ["clear-flag", "render-session", "show-invalid"]);

  const switched = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [...start, event("SIGNED_IN", sessionFor(USER_B))]);
  assert.equal(switched.state.phase, "normal");
  assert.deepEqual(switched.steps[2], ["clear-flag", "render-session"]);

  const sameUser = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [...start, event("USER_UPDATED", sessionFor(USER_A)), event("TOKEN_REFRESHED", sessionFor(USER_A))]);
  assert.equal(sameUser.state.phase, "recovery");
  assert.deepEqual(sameUser.steps.slice(2), [[], []]);
});

testWithAuthModule("leaving recovery (success or cancel) clears the marker and restores normal rendering", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: callbackUrl }, [
    event("PASSWORD_RECOVERY", sessionFor(USER_A)),
    { type: "leave-recovery" },
    event("SIGNED_OUT", null),
  ]);
  assert.equal(run.state.phase, "normal");
  assert.deepEqual(run.steps.slice(1), [["clear-flag"], ["render-session"]]);
});

testWithAuthModule("normal page loads keep the original sign-in, restore and sign-out rendering", async (mod) => {
  const run = runRecovery(mod, { recoveryEnabled: true, urlState: plainUrl }, [
    event("INITIAL_SESSION", sessionFor(USER_A)),
    { type: "initialized", error: false },
    event("SIGNED_OUT", null),
    event("SIGNED_IN", sessionFor(USER_A)),
  ]);
  assert.equal(run.state.phase, "normal");
  assert.deepEqual(run.steps, [["render-session"], ["clean-url", "render-current"], ["render-session"], ["render-session"]]);
  assert.equal(run.all.includes("show-invalid"), false);
});
