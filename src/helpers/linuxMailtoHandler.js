const { execFile } = require("child_process");

// Electron hands a Linux mailto link to xdg-email without waiting for it, so
// a missing mail app would still look like an opened draft. Only a clear "no
// default" answer refuses: empty output, which KDE 5's xdg-mime pairs with
// exit code 4. Any other failure lets the open go ahead and report itself.
// Inside Flatpak the sandbox's MIME database is empty and the portal picks
// the handler, so there is nothing to ask.
function hasLinuxMailtoHandler({ execFile: run = execFile, env = process.env } = {}) {
  if (env.FLATPAK_ID) return Promise.resolve(true);
  return new Promise((resolve) => {
    run(
      "xdg-mime",
      ["query", "default", "x-scheme-handler/mailto"],
      { timeout: 2000 },
      (error, stdout) => {
        const noDefault = stdout.trim() === "" && (!error || error.code === 4);
        resolve(!noDefault);
      }
    );
  });
}

module.exports = { hasLinuxMailtoHandler };
