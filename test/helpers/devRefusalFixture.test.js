"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_DEV_SERVER_PORT,
  REFUSAL_BOARD_URL,
  TEMP_PREFIX,
  buildFixtureElectronArgs,
  buildFixtureEnv,
  checkMainSeam,
  cleanupFixtureDir,
  createIsolatedFixturePaths,
  isSafeFixtureCleanupPath,
  parseCliArgs,
} = require("../../scripts/dev-desktop-action-refusal-fixture");

test("parseCliArgs defaults to port 5183 and parses --dev-server-port", () => {
  assert.deepEqual(parseCliArgs([], {}), {
    devServerPort: DEFAULT_DEV_SERVER_PORT,
    help: false,
  });
  assert.deepEqual(parseCliArgs([], { OPENWHISPR_DEV_SERVER_PORT: "5201" }), {
    devServerPort: 5201,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--dev-server-port", "5222"], {}), {
    devServerPort: 5222,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--dev-server-port=5223"], {}), {
    devServerPort: 5223,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--help"], {}), {
    devServerPort: DEFAULT_DEV_SERVER_PORT,
    help: true,
  });
  assert.throws(() => parseCliArgs(["--dev-server-port", "99999"], {}), /Invalid dev server port/);
  assert.throws(() => parseCliArgs(["--unknown"], {}), /Unknown argument/);
});

test("buildFixtureElectronArgs places --user-data-dir before appDir and --dev after", () => {
  const userDataDir = path.join(os.tmpdir(), `${TEMP_PREFIX}abc`, "user-data");
  const appDir = path.resolve(__dirname, "../..");
  const args = buildFixtureElectronArgs({ appDir, userDataDir });

  assert.equal(args.length, 3);
  assert.equal(args[0], `--user-data-dir=${path.resolve(userDataDir)}`);
  assert.equal(args[1], path.resolve(appDir));
  assert.equal(args[2], "--dev");
});

test("buildFixtureEnv strips board credentials and injects only isolated refusal vars", () => {
  const ledgerPath = path.join(os.tmpdir(), `${TEMP_PREFIX}xyz`, "desktop-actions-ledger.json");
  const baseEnv = {
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\example",
    ELECTRON_RUN_AS_NODE: "1",
    BOARD_URL: "https://agentboard.artificialgarden.org",
    BOARD_TOKEN: "secret-board-token",
    BOARD_PROFILE: "openwhispr-pk",
    PK_BOARD_TOKEN: "secret-pk-token",
    AGENT_BOARD_TOKEN: "secret-agent-token",
  };

  const env = buildFixtureEnv(baseEnv, { ledgerPath, devServerPort: 5183 });

  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.BOARD_URL, undefined);
  assert.equal(env.BOARD_TOKEN, undefined);
  assert.equal(env.BOARD_PROFILE, undefined);
  assert.equal(env.PK_BOARD_TOKEN, undefined);
  assert.equal(env.AGENT_BOARD_TOKEN, undefined);

  assert.equal(env.NODE_ENV, "development");
  assert.equal(env.OPENWHISPR_CHANNEL, "development");
  assert.equal(env.OPENWHISPR_DEV_SERVER_PORT, "5183");
  assert.equal(env.PK_BOARD_URL, REFUSAL_BOARD_URL);
  assert.equal(env.PK_BOARD_URL, "invalid-endpoint");
  assert.equal(env.PK_DESKTOP_ACTIONS_LEDGER_PATH, path.resolve(ledgerPath));
  // Preserves normal USERPROFILE so Bun and OMPK sidecar resolution remain intact.
  assert.equal(env.USERPROFILE, "C:\\Users\\example");
  // Does not mutate caller env object.
  assert.equal(baseEnv.BOARD_TOKEN, "secret-board-token");
});

test("createIsolatedFixturePaths and cleanupFixtureDir isolate and remove only fixture temp dirs", () => {
  const fakeTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-fixture-test-root-"));
  try {
    const paths = createIsolatedFixturePaths(fakeTmpRoot);
    assert.ok(fs.existsSync(paths.rootDir));
    assert.ok(fs.existsSync(paths.userDataDir));
    assert.equal(path.dirname(paths.rootDir), path.resolve(fakeTmpRoot));
    assert.ok(path.basename(paths.rootDir).startsWith(TEMP_PREFIX));
    assert.equal(path.dirname(paths.ledgerPath), paths.rootDir);

    // Write a disposable sentinel file inside the temp ledger path and verify cleanup removes it.
    fs.writeFileSync(paths.ledgerPath, '{"version":1,"entries":{}}', "utf8");
    assert.equal(isSafeFixtureCleanupPath(paths.rootDir, fakeTmpRoot), true);

    const res = cleanupFixtureDir(paths.rootDir, fakeTmpRoot);
    assert.equal(res.removed, true);
    assert.equal(fs.existsSync(paths.rootDir), false);

    // Safety guard refuses non-fixture paths (user profile, ~/.pk-suite, nested subpaths, tmp root).
    assert.equal(isSafeFixtureCleanupPath(fakeTmpRoot, fakeTmpRoot), false);
    assert.equal(
      isSafeFixtureCleanupPath(path.join(fakeTmpRoot, "OpenWhispr-development"), fakeTmpRoot),
      false
    );
    assert.equal(
      isSafeFixtureCleanupPath(path.join(os.homedir(), ".pk-suite"), fakeTmpRoot),
      false
    );
    assert.equal(
      isSafeFixtureCleanupPath(path.join(paths.rootDir, "user-data"), fakeTmpRoot),
      false
    );
    assert.deepEqual(cleanupFixtureDir(path.join(os.homedir(), ".pk-suite"), fakeTmpRoot), {
      removed: false,
      reason: "unsafe_path_refused",
    });
  } finally {
    fs.rmSync(fakeTmpRoot, { recursive: true, force: true });
  }
});

test("checkMainSeam detects missing and present dev-only isolation seams", () => {
  const unpatchedMain = `
function configureChannelUserDataPath() {
  if (APP_CHANNEL === "production") {
    return;
  }
  const isolatedPath = path.join(app.getPath("appData"), \`OpenWhispr-\${APP_CHANNEL}\`);
  app.setPath("userData", isolatedPath);
}
windowManager.desktopActionController = new DesktopActionController({
  client: new DesktopActionClient(),
});
`;
  const missingResult = checkMainSeam(unpatchedMain);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.missing.length, 2);

  const patchedMain = `
function configureChannelUserDataPath() {
  if (APP_CHANNEL === "production" || app.commandLine?.hasSwitch?.("user-data-dir")) {
    return;
  }
  const isolatedPath = path.join(app.getPath("appData"), \`OpenWhispr-\${APP_CHANNEL}\`);
  app.setPath("userData", isolatedPath);
}
const bridgeExtraEnv =
  !app.isPackaged && APP_CHANNEL === "development"
    ? Object.fromEntries(
        ["PK_BOARD_URL", "PK_DESKTOP_ACTIONS_LEDGER_PATH"]
          .filter((k) => process.env[k])
          .map((k) => [k, process.env[k]])
      )
    : undefined;
windowManager.desktopActionController = new DesktopActionController({
  client: new DesktopActionClient(bridgeExtraEnv ? { extraEnv: bridgeExtraEnv } : undefined),
});
`;
  const okResult = checkMainSeam(patchedMain);
  assert.deepEqual(okResult, { ok: true, missing: [] });
});
