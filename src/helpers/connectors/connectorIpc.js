// What is left of the connector IPC after connectors were removed: the policy
// and auth lookups other main-process features (product help, audio policy)
// still share. No connector channel is registered anywhere.
const { connectorPolicyState } = require("./connectorPolicy");

const POLICY_TIMEOUT_MS = 1500;

// A caller must tell "signed out" ({}) from "can't tell" (null). Without a
// bearer token only the sender's window can read the cookie session, so a
// window that is already gone must not read as signed out.
function createConnectorAuthLookup({ hasBearerToken, windowFor, authHeaderFor }) {
  return async (event) => {
    if (hasBearerToken()) return authHeaderFor(null);
    const win = windowFor(event);
    if (!win || win.isDestroyed()) return null;
    return authHeaderFor(win);
  };
}

function createConnectorPolicyResolver({
  getAuthHeader,
  getPolicy,
  peekPolicy,
  getAuthGeneration,
  timeoutMs = POLICY_TIMEOUT_MS,
  classifySnapshot = connectorPolicyState,
  fallbackOnUnavailable = false,
}) {
  // The deadline and the failure handling cover the whole resolution,
  // including the auth-header lookup: nothing here can hang or throw.
  return async (event) => {
    let request = null;
    const resolution = (async () => {
      // Read before the lookup: a sign-in or sign-out during it then fails
      // the policy fetch's generation check instead of passing it.
      const expectedAuthGeneration = getAuthGeneration();
      const authHeaders = await getAuthHeader(event);
      if (!authHeaders || typeof authHeaders !== "object") return "unavailable";
      // No account means no lookup (unlike screen context, where signed out
      // is allowed).
      if (!authHeaders.Authorization && !authHeaders.Cookie) return "signed_out";
      // Assigned before the fetch: the deadline's fallback peeks this request.
      request = { expectedAuthGeneration, authHeaders };
      const snapshot = await getPolicy(request);
      return expectedAuthGeneration === getAuthGeneration()
        ? classifySnapshot(snapshot)
        : "unavailable";
    })().catch(() => "unavailable");

    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      const state = await Promise.race([resolution, deadline]);
      if (state !== null && !(fallbackOnUnavailable && state === "unavailable")) return state;
      // A refresh that outlives the deadline must not override the verdict
      // already held for this account; with none held, fail closed.
      try {
        return request && request.expectedAuthGeneration === getAuthGeneration() && peekPolicy
          ? classifySnapshot(peekPolicy(request))
          : "unavailable";
      } catch {
        return "unavailable";
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = {
  POLICY_TIMEOUT_MS,
  createConnectorPolicyResolver,
  createConnectorAuthLookup,
};
