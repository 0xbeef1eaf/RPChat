#!/usr/bin/env bash
# Run by T3 Code when it creates a worktree thread (t3.json, "Set up worktree"). Safe to run again
# by hand. Makes every commit and push from this repository use the 0xbeef1eaf identity, whatever
# the machine's global git and gh defaults are, and checks that the 0xbeef1eaf gh login is there.
set -euo pipefail

name=0xbeef1eaf
email=151461594+0xbeef1eaf@users.noreply.github.com
gh_dir="${RPCHAT_GH_CONFIG_DIR:-$HOME/.config/gh-0xbeef1eaf}"

# Repository-local config is shared by the main checkout and every worktree, so agents and
# terminals that never enter `nix develop` still commit as 0xbeef1eaf.
git config --local user.name "$name"
git config --local user.email "$email"

# Pushes and fetches to GitHub authenticate with the 0xbeef1eaf gh login (its own config dir), not
# gh's default account. The empty value first drops any helper inherited from global config.
git config --local --replace-all credential.https://github.com.helper ''
git config --local --add credential.https://github.com.helper "!GH_CONFIG_DIR='$gh_dir' gh auth git-credential"

echo "[setup] git identity: $(git config user.name) <$(git config user.email)>"

if ! command -v gh >/dev/null 2>&1; then
  echo "[setup] warning: gh is not on PATH; GitHub pushes will fail until it is (nix develop has it)" >&2
elif GH_CONFIG_DIR="$gh_dir" gh auth status --hostname github.com 2>&1 | grep -q "account $name"; then
  echo "[setup] gh: logged in as $name ($gh_dir)"
else
  echo "[setup] warning: gh is not logged in as $name in $gh_dir" >&2
  echo "[setup]          run: GH_CONFIG_DIR='$gh_dir' gh auth login" >&2
fi

# Terminals with direnv load the flake's dev shell (toolchains, GH_CONFIG_DIR) on cd.
if command -v direnv >/dev/null 2>&1 && [ -f .envrc ]; then
  direnv allow . >/dev/null 2>&1 && echo "[setup] direnv: .envrc allowed"
fi
