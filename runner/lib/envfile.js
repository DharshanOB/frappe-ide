// --env-file: NAME=value lines for the runner itself, so a service can have a token without it being in the plist.
"use strict";
const fs = require("fs");

function readEnvFile(file) {
  if (typeof file !== "string") throw new Error("--env-file needs a file");
  const fd = fs.openSync(file, "r");
  let text;
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid() || s.mode & 0o077) throw new Error(`--env-file: ${file} must be your own file that nobody else can read: chmod 600 it`);
    text = fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
  const env = {};
  text.split("\n").forEach((line, i) => {
    if (/^\s*(#|$)/.test(line)) return;
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)=(.*?)\s*$/.exec(line);
    if (!m) throw new Error(`--env-file: line ${i + 1} is not NAME=value`); // never quote the line: it may be a token
    env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  });
  return env;
}

module.exports = { readEnvFile };
