#!/bin/sh
# Run every check locally: type check, unit tests and the website build.
set -e
cd "$(dirname "$0")/.."
npm test
npm run build
