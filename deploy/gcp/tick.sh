#!/usr/bin/env bash
# One pass of the VALOR loop for a hosted workspace. Cloud Scheduler runs this job every few minutes.
#   1. clone the workspace repo fresh (merged corrections, goals and plays apply without a rebuild)
#   2. read new rows from each source listed in deploy/polls (mailbox replies, agent mail), each once
#   3. valor tick
#   4. push the records and STATE.md files VALOR's code committed
# Env: WORKSPACE_REPO (https URL), GITHUB_TOKEN (contents read/write on that repo only),
#      VALOR_DATABASE_URL (Postgres ledger), GOOGLE_CLOUD_PROJECT. Everything else comes from Secret Manager.
set -euo pipefail
: "${WORKSPACE_REPO:?set WORKSPACE_REPO}"
WS=/work/workspace
mkdir -p /work && ln -sfn "${VALOR_PLAYBOOKS:-/opt/valor-playbooks}" /work/valor-playbooks
URL="${WORKSPACE_REPO/https:\/\//https://x-access-token:${GITHUB_TOKEN:-}@}"
rm -rf "$WS" && git clone -q --depth 50 "$URL" "$WS"
cd "$WS"
git config user.name "VALOR" && git config user.email "valor@users.noreply.github.com"

if [ -f deploy/polls ]; then
  # lines: "poll <source> <query>" (listeners) or "email-in <source> <query>" (agent replies); # comments
  while read -r cmd src q; do
    [ -z "${cmd:-}" ] || [ "${cmd:0:1}" = "#" ] && continue
    case "$cmd" in
      poll) valor poll "$src" "$q" >/dev/null || echo "poll $src.$q failed" >&2 ;;
      email-in) valor email-in "$q" --source "$src" >/dev/null || echo "email-in $src.$q failed" >&2 ;;
    esac
  done < deploy/polls
fi

valor tick

# VALOR's code commits what it writes; push it, rebasing over anything merged meanwhile.
for i in 1 2 3 4; do
  git push -q origin HEAD && break
  git pull -q --rebase origin HEAD || { git rebase --abort; break; }
  sleep $((i * 2))
done
