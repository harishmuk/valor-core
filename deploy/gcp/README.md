# Deploying a workspace on Google Cloud

The reference deployment. Every piece is an adapter, so any other cloud (or one laptop with cron) works the same way:
something runs `valor tick` on a schedule against a ledger that outlives it.

```
Cloud Scheduler (every 5 min)
  -> Cloud Run job  (image: core + playbooks; deploy/tick.sh)
       clone workspace repo -> poll sources -> valor tick -> push records
       ledger: Postgres        secrets: Secret Manager        evidence: GCS (versioned)
```

| Piece | Adapter | Set in |
|---|---|---|
| Ledger | `postgres` (any Postgres: Cloud SQL, Neon, ...) | `valor.gcp.yaml` |
| Secrets | `gcp-secret-manager` | `valor.gcp.yaml` |
| Evidence and attachments | `gcs` | `valor.gcp.yaml` |
| VALOR's mail to agents | `outbox` or `gmail` (mails registered agent addresses only) | `valor.gcp.yaml` |
| A mailbox as a source | `gmail` connector with a read-only (gmail.readonly) grant | `sources/*.yaml` |
| Schedule | Cloud Scheduler -> Cloud Run job | `deploy/setup.sh` |

## Add it to a workspace

```sh
valor init my-workspace --deploy gcp      # or copy this folder to <workspace>/deploy and valor.gcp.yaml to the root
cp deploy/deploy.env.example deploy/deploy.env   # fill in project, region, bucket, repo
deploy/setup.sh                                   # prints every gcloud command; changes nothing
deploy/setup.sh --apply                           # runs them
```

Then the owner adds secret values (`printf '%s' VALUE | gcloud secrets versions add NAME --data-file=-`):
`valor-database-url`, `valor-github-token` (contents read/write on the workspace repo only),
`valor-build-github-token` (read-only on core and playbooks), and each `secret://` a source names.
Source tokens are read-only. Agents keep their own credentials to act; VALOR never holds them.

## Running it from Claude Code

Nothing here needs an app. Point the CLI at the same ledger and work from the workspace checkout:

```sh
export VALOR_PROFILE=gcp VALOR_DATABASE_URL=...   # the hosted ledger
valor inbox                                       # what is waiting on the owner
valor approve <id>                                # writes corrections/…yaml; commit it signed and merge
valor doctor                                      # what stands between this workspace and going live
```

Approvals count only from the owner's identity: on a hosted loop that is a signed commit merged into the workspace
repo (set `signing_keys` for the owner and leave `local_cli_principal` off).

## Rehearsal first

A new workspace starts with `mode: rehearsal`: plays run for real up to the go-ahead, and no go-ahead is released.
Going live is a reviewed one-line change to `valor.yaml` (`mode: live`) after `valor doctor` shows nothing left to do.
