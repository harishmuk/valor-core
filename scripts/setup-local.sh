#!/usr/bin/env bash
# Set up VALOR on one machine: Mailpit, the valor and valor_test databases with
# their two roles, the local vault file, packages, and the ledger tables.
# Safe to run again: it keeps existing roles, databases and secrets.
#
#   ./scripts/setup-local.sh            # uses `psql` as your default (superuser) Postgres user
#   PSQL="psql -U postgres" ./scripts/setup-local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PSQL=${PSQL:-psql}
VAULT_DIR="$HOME/.valor"
VAULT="$VAULT_DIR/secrets.env"
mkdir -p "$VAULT_DIR" && chmod 700 "$VAULT_DIR"
touch "$VAULT" && chmod 600 "$VAULT"

get() { grep -E "^$1=" "$VAULT" | head -1 | cut -d= -f2- || true; }
put() { grep -qE "^$1=" "$VAULT" || echo "$1=$2" >> "$VAULT"; }

# 1. Mailpit, the local mail catcher (nothing it receives leaves the machine).
if ! command -v mailpit >/dev/null; then
  if command -v brew >/dev/null; then brew install mailpit; else echo "Install Mailpit: https://mailpit.axllent.org/docs/install/"; exit 1; fi
fi
if ! curl -s localhost:8025/api/v1/info >/dev/null; then
  (command -v brew >/dev/null && brew services start mailpit) || (nohup mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025 >"$VAULT_DIR/mailpit.log" 2>&1 &)
  sleep 2
fi
put VALOR_MAIL_SMTP smtp://127.0.0.1:1025
put VALOR_MAIL_API http://127.0.0.1:8025/api/v1

# 2. Roles: the owner owns the tables; the runtime may only insert and read.
OWNER_PW=$(get VALOR_DB_OWNER_URL | sed -E 's#.*://[^:]+:([^@]+)@.*#\1#'); OWNER_PW=${OWNER_PW:-$(openssl rand -hex 16)}
RT_PW=$(get VALOR_DB_RUNTIME_URL | sed -E 's#.*://[^:]+:([^@]+)@.*#\1#'); RT_PW=${RT_PW:-$(openssl rand -hex 16)}
$PSQL -d postgres -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='valor_owner') THEN CREATE ROLE valor_owner LOGIN PASSWORD '$OWNER_PW'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='valor_runtime') THEN CREATE ROLE valor_runtime LOGIN PASSWORD '$RT_PW'; END IF;
END\$\$;
SQL
for db in valor valor_test; do
  $PSQL -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 || $PSQL -d postgres -q -c "CREATE DATABASE $db OWNER valor_owner"
  $PSQL -d $db -q -c "REVOKE ALL ON DATABASE $db FROM PUBLIC; GRANT CONNECT ON DATABASE $db TO valor_runtime; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO valor_runtime;"
done
put VALOR_DB_OWNER_URL "postgres://valor_owner:$OWNER_PW@localhost:5432/valor"
put VALOR_DB_RUNTIME_URL "postgres://valor_runtime:$RT_PW@localhost:5432/valor"
put VALOR_TEST_DB_OWNER_URL "postgres://valor_owner:$OWNER_PW@localhost:5432/valor_test"
put VALOR_TEST_DB_RUNTIME_URL "postgres://valor_runtime:$RT_PW@localhost:5432/valor_test"

# 3. Packages and the ledger tables.
command -v pnpm >/dev/null || npm install -g pnpm
pnpm install
npx tsx src/cli/main.ts migrate
echo "Done. Secrets are in $VAULT (never in a repo). Next: pnpm test, then ./bin/valor.mjs run ../valor-example-customer --test-agents"
