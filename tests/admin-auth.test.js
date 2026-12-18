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
