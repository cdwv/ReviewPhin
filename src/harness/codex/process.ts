import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";

// npm's Windows shim starts two more processes. Resolve the native executable
// directly so there is no shell quoting and the process we kill is Codex.
export function codexExecutable(
  command: string,
  platform = process.platform,
  searchPath = process.env.PATH ?? "",
) {
  if (platform !== "win32" || /\.exe$/i.test(command))
    return /[\\/]/.test(command) ? resolve(command) : command;
  const base = command.replace(/\.cmd$/i, "");
  const paths = /[\\/]/.test(base)
    ? [resolve(base)]
    : searchPath
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, base));
  for (const path of paths) {
    if (existsSync(path + ".exe")) return path + ".exe";
    if (!existsSync(path + ".cmd")) continue;
    const dir = dirname(path);
    const npm = join(dir, "node_modules/@openai/codex/bin/codex.js");
    const local = join(dir, "../@openai/codex/bin/codex.js");
    const entry = existsSync(npm) ? npm : local;
    if (!existsSync(entry)) continue;
    const pkg = createRequire(entry).resolve(
      "@openai/codex-win32-" + process.arch + "/package.json",
    );
    const target = process.arch === "arm64" ? "aarch64" : "x86_64";
    return join(
      dirname(pkg),
      "vendor",
      target + "-pc-windows-msvc/bin/codex.exe",
    );
  }
  throw new Error(
    "Codex executable not found. Set CODEX_CLI_PATH to codex.exe.",
  );
}

export function codexEnvironment(home: string | undefined) {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
    "CODEX_CA_CERTIFICATE",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (home) env.CODEX_HOME = resolve(home);
  return env;
}
