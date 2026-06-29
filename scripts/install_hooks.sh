#!/usr/bin/env bash
# Aktiviert die versionierten Git-Hooks (.githooks/) für dieses Repo.
# Einmalig nach dem Clone laufen lassen:  bash scripts/install_hooks.sh
set -euo pipefail
cd "$(dirname "$0")/.."
git config core.hooksPath .githooks
chmod +x .githooks/* scripts/*.sh 2>/dev/null || true
echo "✓ core.hooksPath -> .githooks aktiviert. pre-push-Gate ist scharf."
echo "  Test:  bash scripts/check.sh"
