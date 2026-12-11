const test = require("node:test");
const assert = require("node:assert/strict");

const { hasLinuxMailtoHandler } = require("../../src/helpers/linuxMailtoHandler");

// Stands in for child_process.execFile: answers with an exit code and stdout.
function fakeExecFile(code, stdout, calls = []) {
  return (file, args, _options, callback) => {
    calls.push([file, ...args]);
    const error = code === 0 ? null : Object.assign(new Error("xdg-mime failed"), { code });
    callback(error, stdout, "");
  };
}

test("the Linux mail-app probe refuses only a clear 'no default'", async () => {
  const probe = (code, stdout, env = {}) =>
    hasLinuxMailtoHandler({ execFile: fakeExecFile(code, stdout), env });

  assert.equal(await probe(0, "thunderbird.desktop\n"), true);
  assert.equal(await probe(0, "\n"), false);
  // KDE 5's xdg-mime exits 4 with nothing to say when no default is set.
  assert.equal(await probe(4, ""), false);
  // Any other failure (xdg-mime missing, a timeout, a syntax error) lets the
  // open go ahead and report itself.
  assert.equal(await probe("ENOENT", ""), true);
  assert.equal(await probe(null, ""), true);
  assert.equal(await probe(1, ""), true);
});

test("inside Flatpak the probe doesn't ask xdg-mime", async () => {
  const calls = [];
  const result = await hasLinuxMailtoHandler({
    execFile: fakeExecFile(0, "", calls),
    env: { FLATPAK_ID: "com.openwhispr.App" },
  });
  assert.equal(result, true);
  assert.deepEqual(calls, []);

  await hasLinuxMailtoHandler({ execFile: fakeExecFile(0, "", calls), env: {} });
  assert.deepEqual(calls, [["xdg-mime", "query", "default", "x-scheme-handler/mailto"]]);
});
