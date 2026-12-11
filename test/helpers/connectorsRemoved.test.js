const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// preload.js in a VM with a recording ipcRenderer, as preloadAuthBridge.test.js does.
function loadPreloadApi() {
  let exposedApi;
  const channels = new Set();
  const record = (channel) => {
    channels.add(channel);
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_name, api) => {
        exposedApi = api;
      },
    },
    ipcRenderer: {
      invoke: async (channel) => record(channel),
      on: record,
      removeListener: () => {},
      send: record,
      sendSync: record,
    },
    webUtils: {},
  };
  vm.runInNewContext(read("preload.js"), {
    require: (specifier) => {
      if (specifier === "electron") return electron;
      throw new Error(`Unexpected preload dependency: ${specifier}`);
    },
    process,
  });
  return { api: exposedApi, channels };
}

// Connectors (Gmail, Slack, Linear, GitHub, Salesforce) were removed from this
// build. These pin the three places that would have to come back for one to
// act again: the renderer bridge, the main-process channels and the manager.
test("the renderer bridge exposes no connector call or connector event", () => {
  const { api } = loadPreloadApi();
  const connectorKeys = Object.keys(api).filter((key) => /connector/i.test(key));
  assert.deepEqual(connectorKeys, []);
  assert.equal(api.agentWindowRequestStarted, undefined);
});

test("the preload script names no connector channel", () => {
  assert.doesNotMatch(read("preload.js"), /["']connector-[a-z-]+["']/);
  assert.doesNotMatch(read("preload.js"), /agent-window-request-started/);
});

test("the main process builds no connector manager and registers no connector channel", () => {
  for (const file of ["main.js", "src/helpers/ipcHandlers.js", "src/helpers/agentWindowManager.js"]) {
    const source = read(file);
    assert.doesNotMatch(source, /connectorManager|registerConnectorIpc/, file);
    assert.doesNotMatch(source, /["']connector-[a-z-]+["']/, file);
    assert.doesNotMatch(source, /slackWindowTitle|agent-window-request-started/, file);
  }
  const ipc = require("../../src/helpers/connectors/connectorIpc");
  assert.deepEqual(Object.keys(ipc).sort(), [
    "POLICY_TIMEOUT_MS",
    "createConnectorAuthLookup",
    "createConnectorPolicyResolver",
  ]);
});

test("no connector implementation ships in the main process", () => {
  assert.deepEqual(fs.readdirSync(path.join(root, "src/helpers/connectors")).sort(), [
    "connectorIpc.js",
    "connectorPolicy.js",
    "contactSearch.js",
    "emailCompose.js",
    "outgoingText.js",
  ]);
});
