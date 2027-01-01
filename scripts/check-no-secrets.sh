#!/usr/bin/env bash
# Fail if any hard-coded secret or personal number sneaks into CRM source.
# Run before every push: bash scripts/check-no-secrets.sh
set -u
cd "$(dirname "$0")/.."
fail=0
check() { # label, pattern
  if grep -rnE "$2" api index.html scripts --include='*.js' --include='*.mjs' --include='*.html' --include='*.sh' \
       | grep -v 'check-no-secrets' ; then
    echo "FAIL: $1 found above"; fail=1
  else
    echo "OK: no $1"
  fi
}
check "Meta token literal" 'EAA[A-Za-z0-9_-]{30,}'
check "Supabase JWT/key literal" 'eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{20,}'
check "personal number" '9891773857'
check "shared inbox number display" '696[0-9]{7}'
check "hard-coded access_token assignment" "access_token[[:space:]]*=[[:space:]]*['\"][^'\"]{20,}['\"]"
exit $fail
