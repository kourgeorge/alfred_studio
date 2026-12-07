#!/bin/sh
# Install a git pre-push hook that runs scripts/check.sh before every push.
set -e
cd "$(dirname "$0")/.."
hook="$(git rev-parse --git-path hooks/pre-push)"
mkdir -p "$(dirname "$hook")"
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/scripts/check.sh"\n' > "$hook"
chmod +x "$hook"
echo "Installed pre-push hook: $hook"
