#!/usr/bin/env bash
# Sets up one VALOR workspace on Google Cloud: a Cloud Run job that runs `valor tick`, a Cloud Scheduler trigger,
# Secret Manager secrets (names only; values are added by the owner), and a versioned GCS bucket for evidence.
#
# It PRINTS the commands by default and changes nothing. Read them, then run with --apply.
#   deploy/setup.sh            # print the plan
#   deploy/setup.sh --apply    # run it
# Settings come from deploy/deploy.env (copy deploy.env.example).
set -euo pipefail
cd "$(dirname "$0")"
[ -f deploy.env ] || { echo "copy deploy.env.example to deploy.env and fill it in" >&2; exit 1; }
# shellcheck disable=SC1091
source deploy.env
APPLY=false; [ "${1:-}" = "--apply" ] && APPLY=true
run() { if $APPLY; then echo "+ $*"; "$@"; else printf '%q ' "$@"; echo; fi; }

SA="valor-runner@${PROJECT}.iam.gserviceaccount.com"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/valor/${JOB}:latest"

echo "# 1. APIs"
run gcloud services enable run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
  storage.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com --project "$PROJECT"

echo "# 2. One service account for the build and the loop: read secrets, push the image, write logs"
run gcloud iam service-accounts create valor-runner --display-name "VALOR loop" --project "$PROJECT"
for role in roles/secretmanager.secretAccessor roles/artifactregistry.writer roles/logging.logWriter; do
  run gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$role" --condition None
done

echo "# 3. Evidence bucket: versioned, uniform access, objects kept ${RETENTION_DAYS} days at least"
run gcloud storage buckets create "gs://${BUCKET}" --project "$PROJECT" --location "$REGION" --uniform-bucket-level-access
run gcloud storage buckets update "gs://${BUCKET}" --versioning --retention-period "${RETENTION_DAYS}d"
run gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" --member "serviceAccount:$SA" --role roles/storage.objectCreator
run gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" --member "serviceAccount:$SA" --role roles/storage.objectViewer

echo "# 4. Secrets: created empty. The owner adds each value:  printf '%s' VALUE | gcloud secrets versions add NAME --data-file=-"
for s in valor-database-url valor-github-token $SECRETS; do
  run gcloud secrets create "$s" --replication-policy automatic --project "$PROJECT"
done

echo "# 5. Image: core + playbooks, built by Cloud Build"
run gcloud artifacts repositories create valor --repository-format docker --location "$REGION" --project "$PROJECT"
run gcloud builds submit .. --config cloudbuild.yaml --project "$PROJECT" --service-account "projects/${PROJECT}/serviceAccounts/${SA}" \
  --substitutions "_IMAGE=${IMAGE},_CORE_REF=${CORE_REF},_PLAYBOOKS_REF=${PLAYBOOKS_REF}"

echo "# 6. The loop as a Cloud Run job"
run gcloud run jobs deploy "$JOB" --image "$IMAGE" --region "$REGION" --project "$PROJECT" \
  --service-account "$SA" --tasks 1 --max-retries 0 --task-timeout 15m \
  --set-env-vars "WORKSPACE_REPO=${WORKSPACE_REPO},GOOGLE_CLOUD_PROJECT=${PROJECT}" \
  --set-secrets "VALOR_DATABASE_URL=valor-database-url:latest,GITHUB_TOKEN=valor-github-token:latest"

echo "# 7. Run it every ${EVERY_MINUTES} minutes"
run gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/run.invoker --condition None
run gcloud scheduler jobs create http "${JOB}-schedule" --location "$REGION" --project "$PROJECT" \
  --schedule "*/${EVERY_MINUTES} * * * *" --http-method POST \
  --uri "https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run" \
  --oauth-service-account-email "$SA"

$APPLY || echo "# Nothing was changed. Run with --apply to do it."
