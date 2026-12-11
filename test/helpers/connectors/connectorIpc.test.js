const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/helpers/connectors/connectorIpc.js");

test("signed out refuses, a lookup that can't tell fails closed, snapshots still map", async () => {
  const { createConnectorPolicyResolver } = await load();
  const neverCalled = async () => {
    throw new Error("must not be called");
  };

  const signedOut = createConnectorPolicyResolver({
    getAuthHeader: async () => ({}),
    getPolicy: neverCalled,
    getAuthGeneration: () => 1,
  });
  assert.equal(await signedOut({}), "signed_out");

  const cannotTell = createConnectorPolicyResolver({
    getAuthHeader: async () => null,
    getPolicy: neverCalled,
    getAuthGeneration: () => 1,
  });
  assert.equal(await cannotTell({}), "unavailable");

  const blocked = createConnectorPolicyResolver({
    getAuthHeader: async () => ({ Authorization: "Bearer t" }),
    getPolicy: async () => ({
      success: true,
      managed: true,
      policy: { features: { agentEnabled: true, connectorsEnabled: false } },
    }),
    getAuthGeneration: () => 1,
  });
  assert.equal(await blocked({}), "blocked");
});

test("the auth generation is read before the header lookup", async () => {
  const { createConnectorPolicyResolver } = await load();
  let generation = 1;
  const expected = [];
  const resolver = createConnectorPolicyResolver({
    // A sign-in lands while the header lookup is running.
    getAuthHeader: async () => {
      generation = 2;
      return { Authorization: "Bearer new-session" };
    },
    getPolicy: async ({ expectedAuthGeneration }) => {
      expected.push(expectedAuthGeneration);
      return { success: false, status: "error", code: "AUTH_CONTEXT_CHANGED" };
    },
    getAuthGeneration: () => generation,
  });

  assert.equal(await resolver({}), "unavailable");
  assert.deepEqual(expected, [1]);
});

test("an auth change during lookup cannot reuse the previous account cached verdict", async () => {
  const { createConnectorPolicyResolver } = await load();
  let generation = 4;
  const peeked = [];
  const resolver = createConnectorPolicyResolver({
    getAuthHeader: async () => {
      generation = 5;
      return { Authorization: "Bearer t" };
    },
    getPolicy: () => new Promise(() => {}),
    peekPolicy: (request) => {
      peeked.push(request.expectedAuthGeneration);
      return { success: true, managed: false, policy: null };
    },
    getAuthGeneration: () => generation,
    timeoutMs: 20,
  });

  assert.equal(await resolver({}), "unavailable");
  assert.deepEqual(peeked, []);
});

test("the auth lookup never reads a destroyed window as signed out", async () => {
  const { createConnectorAuthLookup } = await load();
  const live = { isDestroyed: () => false };
  const gone = { isDestroyed: () => true };
  const lookup = (hasToken, win) =>
    createConnectorAuthLookup({
      hasBearerToken: () => hasToken,
      windowFor: () => win,
      authHeaderFor: async (w) => {
        if (hasToken) return { Authorization: "Bearer t" };
        return w === live ? {} : { Cookie: "session=1" };
      },
    });

  assert.deepEqual(await lookup(true, null)({}), { Authorization: "Bearer t" });
  assert.equal(await lookup(false, null)({}), null);
  assert.equal(await lookup(false, gone)({}), null);
  assert.deepEqual(await lookup(false, live)({}), {});
});

test("a policy lookup that hangs or throws fails closed", async () => {
  const { createConnectorPolicyResolver } = await load();
  const hanging = createConnectorPolicyResolver({
    getAuthHeader: async () => ({ Authorization: "Bearer t" }),
    getPolicy: () => new Promise(() => {}),
    getAuthGeneration: () => 1,
    timeoutMs: 20,
  });
  const started = Date.now();
  assert.equal(await hanging({}), "unavailable");
  assert.ok(Date.now() - started < 1000);

  const throwing = createConnectorPolicyResolver({
    getAuthHeader: async () => ({ Cookie: "session=1" }),
    getPolicy: async () => {
      throw new Error("offline");
    },
    getAuthGeneration: () => 1,
  });
  assert.equal(await throwing({}), "unavailable");

  const throttled = createConnectorPolicyResolver({
    getAuthHeader: async () => ({ Authorization: "Bearer t" }),
    getPolicy: async () => ({ success: false, status: "error", code: "POLICY_RETRY_THROTTLED" }),
    getAuthGeneration: () => 1,
  });
  assert.equal(await throttled({}), "unavailable");
});

test("a slow refresh falls back to the verdict already held for the account", async () => {
  const { createConnectorPolicyResolver } = await load();
  const peeked = [];
  const slowRefresh = (held) =>
    createConnectorPolicyResolver({
      getAuthHeader: async () => ({ Authorization: "Bearer t" }),
      getPolicy: () => new Promise(() => {}),
      peekPolicy: (request) => {
        peeked.push(request);
        return held;
      },
      getAuthGeneration: () => 7,
      timeoutMs: 20,
    });

  assert.equal(await slowRefresh({ success: true, managed: false, policy: null })({}), "allowed");
  assert.equal(
    await slowRefresh({
      success: true,
      managed: true,
      policy: { features: { connectorsEnabled: false } },
    })({}),
    "blocked"
  );
  // Nothing held yet (the session's first lookup): still fails closed.
  assert.equal(await slowRefresh(null)({}), "unavailable");
  assert.deepEqual(peeked[0], {
    expectedAuthGeneration: 7,
    authHeaders: { Authorization: "Bearer t" },
  });
});

test("the auth generation is read before the header lookup", async () => {
  const { createConnectorPolicyResolver } = await load();
  let generation = 4;
  const requests = [];
  const resolver = createConnectorPolicyResolver({
    getAuthHeader: async () => {
      // A sign-in lands while the cookie lookup is in flight.
      generation = 5;
      return { Cookie: "session=old" };
    },
    getPolicy: async (request) => {
      requests.push(request);
      return { success: false, status: "error", code: "AUTH_CONTEXT_CHANGED" };
    },
    getAuthGeneration: () => generation,
  });

  assert.equal(await resolver({}), "unavailable");
  assert.equal(requests[0].expectedAuthGeneration, 4);
});

test("the deadline covers the auth-header lookup too", async () => {
  const { createConnectorPolicyResolver } = await load();
  const hangingAuth = createConnectorPolicyResolver({
    getAuthHeader: () => new Promise(() => {}),
    getPolicy: async () => {
      throw new Error("must not be called");
    },
    getAuthGeneration: () => 1,
    timeoutMs: 20,
  });
  const started = Date.now();
  assert.equal(await hangingAuth({}), "unavailable");
  assert.ok(Date.now() - started < 1000);

  const throwingAuth = createConnectorPolicyResolver({
    getAuthHeader: async () => {
      throw new Error("window destroyed");
    },
    getPolicy: async () => ({ success: true, managed: false, policy: null }),
    getAuthGeneration: () => {
      throw new Error("token store unavailable");
    },
  });
  assert.equal(await throwingAuth({}), "unavailable");
});

test("a held verdict that throws on the deadline fallback fails closed", async () => {
  const { createConnectorPolicyResolver } = await load();
  const resolver = createConnectorPolicyResolver({
    getAuthHeader: async () => ({ Authorization: "Bearer t" }),
    getPolicy: () => new Promise(() => {}),
    peekPolicy: () => {
      throw new Error("cache corrupted");
    },
    getAuthGeneration: () => 1,
    timeoutMs: 20,
  });
  assert.equal(await resolver({}), "unavailable");
});
