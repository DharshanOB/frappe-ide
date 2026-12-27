"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "bundle-mac.sh");
const skip = process.platform !== "darwin" && "macOS only";
// 1x1 PNG; sips scales it.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// A fork with only what the script reads, and a cargo that writes tiny binaries.
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bundle-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, data, mode) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), data, { mode });
  };
  const zed = "my fork/crates/zed";
  write(`${zed}/RELEASE_CHANNEL`, "dev\n");
  write(`${zed}/Cargo.toml`, `[package]\nname = "zed"\nversion = "1.2.3"\n
[package.metadata.bundle-dev]\nidentifier = "dev.benchpress.ide"\nname = "Benchpress"\n
[package.metadata.bundle-stable]\nidentifier = "dev.zed.Zed"\nname = "Zed"\n`);
  write(`${zed}/resources/app-icon-benchpress@2x.png`, PNG);
  write(`${zed}/resources/info/Permissions.plist`, "<key>NSCameraUsageDescription</key>\n<string>An application in Zed wants to use the camera.</string>\n");
  write(`${zed}/resources/info/DocumentTypes.plist`, `<key>CFBundleDocumentTypes</key><array><dict>
<key>CFBundleTypeName</key><string>Zed Text Document</string>
<key>LSHandlerRank</key>\n<string>Default</string></dict></array>\n`);
  write("bin/cargo", `#!/bin/sh
echo "$PWD: $*" >> "${dir}/cargo.log"
mkdir -p "$CARGO_TARGET_DIR/debug"
for b in benchpress cli; do printf '#!/bin/sh\\necho %s\\n' $b > "$CARGO_TARGET_DIR/debug/$b"; chmod +x "$CARGO_TARGET_DIR/debug/$b"; done
`, 0o755);
  const run = (args = [], env = {}) => spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${dir}/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir, TMPDIR: dir, BENCHPRESS_FORK: path.join(dir, "my fork"),
      CARGO_TARGET_DIR: path.join(dir, "target dir"), BENCHPRESS_MIN_FREE_GB: "0", ...env,
    },
  });
  return { dir, run, app: path.join(dir, "my fork/target/Benchpress.app"), log: () => (fs.existsSync(`${dir}/cargo.log`) ? fs.readFileSync(`${dir}/cargo.log`, "utf8") : "") };
}

const plist = (app) => JSON.parse(spawnSync("plutil", ["-convert", "json", "-o", "-", path.join(app, "Contents/Info.plist")], { encoding: "utf8" }).stdout);

test("builds a debug bundle that does not compete with the official Zed", { skip }, (t) => {
  const f = setup(t);
  const r = f.run();
  assert.strictEqual(r.status, 0, r.stderr);
  const info = plist(f.app);
  assert.strictEqual(info.CFBundleIdentifier, "dev.benchpress.ide");
  assert.strictEqual(info.CFBundleName, "Benchpress");
  assert.strictEqual(info.CFBundleShortVersionString, "1.2.3");
  assert.strictEqual(info.CFBundleURLTypes, undefined);
  assert.deepStrictEqual(info.CFBundleDocumentTypes.map((d) => d.LSHandlerRank), ["Alternate"]);
  assert.doesNotMatch(JSON.stringify(info), /\bzed\b/i);
  for (const b of ["benchpress", "cli"]) {
    assert.strictEqual(spawnSync(path.join(f.app, "Contents/MacOS", b), { encoding: "utf8" }).stdout, `${b}\n`);
  }
  assert.strictEqual(info.CFBundleExecutable, "benchpress");
  assert.ok(fs.statSync(path.join(f.app, "Contents/Resources", `${info.CFBundleIconFile}.icns`)).size > 0);
  assert.doesNotMatch(f.log(), /--release/);
  assert.ok(!fs.existsSync(path.join(f.app, "Contents/_CodeSignature")));

  // Building again replaces the bundle.
  fs.writeFileSync(path.join(f.app, "Contents/stale"), "");
  assert.strictEqual(f.run().status, 0);
  assert.ok(!fs.existsSync(path.join(f.app, "Contents/stale")));
});

// Debug builds look for their assets in the first folder above the binary that has a .git.
test("the app is inside the fork, also with a shared target directory", { skip }, (t) => {
  const f = setup(t);
  assert.strictEqual(f.run().stdout.split("\n")[0], f.app);
  assert.ok(f.app.startsWith(path.join(f.dir, "my fork") + path.sep));
});

test("--no-build packages the existing binaries", { skip }, (t) => {
  const f = setup(t);
  assert.notStrictEqual(f.run(["--no-build"]).status, 0);
  assert.ok(!fs.existsSync(f.app));
  assert.strictEqual(f.run().status, 0);
  const log = f.log();
  assert.strictEqual(f.run(["--no-build"]).status, 0);
  assert.strictEqual(f.log(), log);
});

test("stops before building when the disk is nearly full", { skip }, (t) => {
  const f = setup(t);
  const r = f.run([], { BENCHPRESS_MIN_FREE_GB: "99999999" });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /free/);
  assert.strictEqual(f.log(), "");
});

test("refuses a fork whose dev bundle is still branded as Zed", { skip }, (t) => {
  const f = setup(t);
  const file = path.join(f.dir, "my fork/crates/zed/Cargo.toml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("dev.benchpress.ide", "dev.zed.Zed-Dev"));
  assert.match(f.run().stderr, /dev\.zed\.Zed-Dev/);
  assert.strictEqual(f.log(), "");
});
