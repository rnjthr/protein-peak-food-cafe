const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ApiAuthenticationError,
  createRequireAdmin,
} = require("../lib/api-auth");

const VALID_TOKEN = "eyJhbGciOi.test-token.signature";
const USER = { id: "00000000-0000-4000-8000-000000000001" };

function mockSupabase({
  userResult = { data: { user: USER }, error: null },
  userError,
  roleResult = { data: true, error: null },
  roleError,
} = {}) {
  const calls = {
    getUser: [],
    rpc: [],
    from: [],
  };
  const supabase = {
    auth: {
      async getUser(token) {
        calls.getUser.push(token);
        if (userError) throw userError;
        return userResult;
      },
    },
    async rpc(name, args) {
      calls.rpc.push({ name, args });
      if (roleError) throw roleError;
      return roleResult;
    },
    from(table) {
      calls.from.push(table);
      throw new Error("Protected data query must not run in the auth helper.");
    },
  };
  return { supabase, calls };
}

function requestWithAuthorization(authorization) {
  return { headers: { authorization } };
}

function makeError(status, message) {
  return Object.assign(new Error(message), { status });
}

test("rejects a missing Authorization header before creating a client", async () => {
  let clientCreated = false;
  const requireAdmin = createRequireAdmin(() => {
    clientCreated = true;
    return mockSupabase().supabase;
  });

  await assert.rejects(requireAdmin({ headers: {} }), (error) => {
    assert.ok(error instanceof ApiAuthenticationError);
    assert.equal(error.statusCode, 401);
    return true;
  });
  assert.equal(clientCreated, false);
});

test("rejects malformed or ambiguous Bearer headers", async () => {
  const malformedHeaders = [
    "Basic token",
    "Bearer",
    "Bearer  token",
    "Bearer token extra",
    "Bearer token ",
    ["Bearer token"],
  ];

  for (const authorization of malformedHeaders) {
    let clientCreated = false;
    const requireAdmin = createRequireAdmin(() => {
      clientCreated = true;
      return mockSupabase().supabase;
    });

    await assert.rejects(
      requireAdmin(requestWithAuthorization(authorization)),
      (error) => error.statusCode === 401
    );
    assert.equal(clientCreated, false);
  }
});

test("returns 401 for a token rejected by Supabase Auth", async () => {
  const { supabase, calls } = mockSupabase({
    userResult: {
      data: { user: null },
      error: makeError(401, "sensitive invalid-token provider detail"),
    },
  });
  const requireAdmin = createRequireAdmin(() => supabase);

  await assert.rejects(
    requireAdmin(requestWithAuthorization(`Bearer ${VALID_TOKEN}`)),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.message.includes("sensitive"), false);
      return true;
    }
  );
  assert.deepEqual(calls.getUser, [VALID_TOKEN]);
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.from, []);
});

test("returns 401 for an expired token", async () => {
  const { supabase, calls } = mockSupabase({
    userError: makeError(401, "sensitive expired-token provider detail"),
  });
  const requireAdmin = createRequireAdmin(() => supabase);

  await assert.rejects(
    requireAdmin(requestWithAuthorization(`Bearer ${VALID_TOKEN}`)),
    (error) => error.statusCode === 401
  );
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.from, []);
});

test("returns 403 for an authenticated non-admin user", async () => {
  const { supabase, calls } = mockSupabase({
    roleResult: { data: false, error: null },
  });
  const requireAdmin = createRequireAdmin(() => supabase);

  await assert.rejects(
    requireAdmin(requestWithAuthorization(`Bearer ${VALID_TOKEN}`)),
    (error) => error.statusCode === 403
  );
  assert.deepEqual(calls.getUser, [VALID_TOKEN]);
  assert.deepEqual(calls.rpc, [{ name: "is_admin", args: undefined }]);
  assert.deepEqual(calls.from, []);
});

test("returns verified user and scoped client for an authenticated admin", async () => {
  const { supabase, calls } = mockSupabase();
  let clientToken;
  const requireAdmin = createRequireAdmin((token) => {
    clientToken = token;
    return supabase;
  });

  const result = await requireAdmin(
    requestWithAuthorization(`bEaReR ${VALID_TOKEN}`)
  );

  assert.equal(clientToken, VALID_TOKEN);
  assert.equal(result.user, USER);
  assert.equal(result.supabase, supabase);
  assert.deepEqual(calls.getUser, [VALID_TOKEN]);
  assert.deepEqual(calls.rpc, [{ name: "is_admin", args: undefined }]);
  assert.deepEqual(calls.from, []);
});

test("returns 503 for an Auth provider failure without exposing details", async () => {
  const { supabase, calls } = mockSupabase({
    userError: makeError(503, "sensitive provider outage detail"),
  });
  const requireAdmin = createRequireAdmin(() => supabase);

  await assert.rejects(
    requireAdmin(requestWithAuthorization(`Bearer ${VALID_TOKEN}`)),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.message.includes("sensitive"), false);
      return true;
    }
  );
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.from, []);
});

test("returns 503 when the is_admin RPC fails", async () => {
  const { supabase, calls } = mockSupabase({
    roleResult: {
      data: null,
      error: { message: "sensitive database detail" },
    },
  });
  const requireAdmin = createRequireAdmin(() => supabase);

  await assert.rejects(
    requireAdmin(requestWithAuthorization(`Bearer ${VALID_TOKEN}`)),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.message.includes("sensitive"), false);
      return true;
    }
  );
  assert.deepEqual(calls.getUser, [VALID_TOKEN]);
  assert.deepEqual(calls.from, []);
});
