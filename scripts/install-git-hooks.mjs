import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const gitArgs = { cwd: root, encoding: "utf8" };

function install() {
  if (
    !existsSync(resolve(root, ".git")) ||
    !existsSync(resolve(root, ".githooks/prepare-commit-msg"))
  ) {
    return;
  }

  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], gitArgs);
  if (top.status !== 0 || resolve(top.stdout.trim()) !== resolve(root)) return;

  const configured = spawnSync(
    "git",
    ["config", "--get", "core.hooksPath"],
    gitArgs,
  );
  if (configured.status === 0) {
    if (configured.stdout.trim() !== ".githooks") {
      console.warn("Keeping the existing Git core.hooksPath.");
    }
    return;
  }
  if (configured.status !== 1) {
    console.warn("Could not read Git core.hooksPath. Hook setup skipped.");
    return;
  }

  const defaults = spawnSync(
    "git",
    ["rev-parse", "--git-path", "hooks"],
    gitArgs,
  );
  if (defaults.status !== 0) {
    console.warn("Could not locate the default Git hooks. Hook setup skipped.");
    return;
  }
  const directory = resolve(root, defaults.stdout.trim());
  let hooks;
  try {
    hooks = readdirSync(directory);
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn(
        "Could not inspect the default Git hooks. Hook setup skipped.",
      );
      return;
    }
    hooks = [];
  }
  if (hooks.some((name) => !name.endsWith(".sample"))) {
    console.warn(
      "Keeping the existing hooks in the default Git hooks directory.",
    );
    return;
  }

  const result = spawnSync(
    "git",
    ["config", "--local", "core.hooksPath", ".githooks"],
    gitArgs,
  );
  if (result.status !== 0) {
    console.warn("Could not set Git core.hooksPath. Hook setup skipped.");
  }
}

install();
