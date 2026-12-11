const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Point OW_PROMOTION_DIR at win-unpacked (or the install) immediately after building.
// Set OW_PROMOTION_RUNNING=1 after launching the installed Start Menu shortcut.
// OW_PROMOTION_LOCAL_MODEL additionally checks that model through the installed CLI bridge.
const target = process.env.OW_PROMOTION_DIR;
const root = path.resolve(__dirname, "../..");

test(
  "promoted Windows package contains this checkout and its freshly built renderer",
  { skip: !target },
  () => {
    const { extractFile } = require("@electron/asar");
    assert.ok(fs.statSync(path.join(target, "OpenWhispr.exe")).isFile());
    const archive = path.join(target, "resources/app.asar");
    const renderer = "src/dist";
    const files = fs
      .readdirSync(path.join(root, renderer), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
    assert.ok(
      files.includes(path.join(renderer, "index.html")) &&
        files.some((file) => file.endsWith(".js"))
    );
    for (const file of ["main.js", "preload.js", ...files]) {
      assert.ok(
        extractFile(archive, file).equals(fs.readFileSync(path.join(root, file))),
        `Stale package: ${file}`
      );
    }
  }
);

test(
  "installed shortcut targets the running packaged app and its production renderer",
  { skip: process.env.OW_PROMOTION_RUNNING !== "1" },
  async (t) => {
    assert.ok(target && process.platform === "win32");
    const expectedModel = process.env.OW_PROMOTION_LOCAL_MODEL;
    const listener = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `
    $ErrorActionPreference = 'Stop'
    $exe = (Get-Item (Join-Path $env:OW_PROMOTION_DIR OpenWhispr.exe)).FullName
    $link = Join-Path ([Environment]::GetFolderPath('Programs')) OpenWhispr.lnk
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    if ($shortcut.TargetPath -ne $exe) { throw 'Wrong Start Menu target' }
    $all = @(Get-CimInstance Win32_Process -Filter "Name='OpenWhispr.exe'" | Where-Object ExecutablePath -eq $exe)
    $main = @($all | Where-Object { $_.CommandLine -notmatch '--type=' })
    if ($main.Count -ne 1) { throw 'Expected one installed main process' }
    $profile = '--user-data-dir="' + (Join-Path $env:APPDATA OpenWhispr) + '"'
    $renderers = @($all | Where-Object { $_.ParentProcessId -eq $main[0].ProcessId -and $_.CommandLine.Contains('--type=renderer') -and $_.CommandLine.Contains($profile) })
    if (!$renderers.Count) { throw 'No installed renderer using production profile' }
    if ($env:OW_PROMOTION_LOCAL_MODEL) {
      Get-NetTCPConnection -LocalAddress 127.0.0.1 -State Listen -OwningProcess $main[0].ProcessId | Select-Object -ExpandProperty LocalPort
    }
  `,
      ],
      { windowsHide: true, timeout: 15000 }
    );
    if (!expectedModel) return;

    await t.test(
      "installed speech bridge validates input and keeps the selected model available",
      async () => {
        const file = path.join(process.env.USERPROFILE, ".openwhispr", "cli-bridge.json");
        const { port, token } = JSON.parse(fs.readFileSync(file, "utf8"));
        // Never send the bridge credential to a different app, including a running nightly.
        const ports = listener.toString().trim().split(/\s+/).map(Number);
        assert.ok(Number.isInteger(port) && ports.includes(port));
        const request = async (route, method = "GET") => {
          const res = await fetch(`http://127.0.0.1:${port}/v1/${route}`, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(8000),
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: method === "POST" ? "{}" : undefined,
          });
          assert.equal(res.status, method === "POST" ? 400 : 200, route);
          return res.json();
        };
        // Invalid input exercises the real route without opening a mic or saving a transcript.
        assert.equal((await request("transcribe", "POST")).error.code, "validation_error");
        const { data } = await request("transcribe/models");
        assert.deepEqual(
          data.filter((m) => m.default && m.downloaded && !m.error).map((m) => m.model),
          [expectedModel]
        );
        assert.equal((await request("health")).data.ok, true);
      }
    );
  }
);
