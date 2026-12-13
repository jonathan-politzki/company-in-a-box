#!/usr/bin/env bash
# 1-line installer for Company in a Box ("Company in a Box"):
#   curl -fsSL https://raw.githubusercontent.com/jonathan-politzki/company-in-a-box/main/scripts/install.sh | bash
set -euo pipefail

REPO_URL="${COMPANYOS_REPO_URL:-https://github.com/jonathan-politzki/company-in-a-box.git}"
INSTALL_DIR="${COMPANYOS_INSTALL_DIR:-$HOME/.companyos/repo}"

echo "==> Installing Company in a Box..."

if [ -f "./pyproject.toml" ] && [ -f "./src/cli.ts" ]; then
  TARGET_DIR="$(pwd)"
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [ -d "$INSTALL_DIR/.git" ]; then
    git -C "$INSTALL_DIR" pull --ff-only
  else
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
  TARGET_DIR="$INSTALL_DIR"
fi

if command -v uv >/dev/null 2>&1; then
  uv tool install --force "$TARGET_DIR"
elif command -v pipx >/dev/null 2>&1; then
  pipx install --force "$TARGET_DIR"
elif command -v python3 >/dev/null 2>&1; then
  python3 -m pip install --user --upgrade "$TARGET_DIR"
else
  echo "Error: Python 3.9+ (or uv / pipx) is required." >&2
  exit 1
fi

export PATH="$HOME/.local/bin:$PATH"
companyos setup --yes
echo ""
echo "==> Ready! Run:  companyos up"
