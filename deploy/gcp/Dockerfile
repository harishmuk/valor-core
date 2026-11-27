# One image per workspace: the VALOR core, the playbooks it layers on, and the workspace itself.
# Build from the workspace repo root:  gcloud builds submit --config deploy/cloudbuild.yaml
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
ARG CORE_REPO=https://github.com/harishmuk/valor-core
ARG CORE_REF=main
ARG PLAYBOOKS_REPO=https://github.com/harishmuk/valor-playbooks
ARG PLAYBOOKS_REF=main
# Private repos: Cloud Build passes a read-only token as a build secret; it is never written into a layer.
SHELL ["/bin/bash", "-c"]
RUN --mount=type=secret,id=github_token,required=false \
    T=$(cat /run/secrets/github_token 2>/dev/null || true); A=${T:+x-access-token:$T@}; \
    git clone --depth 1 --branch "$CORE_REF" "${CORE_REPO/https:\/\//https://$A}" /opt/valor-core && \
    git clone --depth 1 --branch "$PLAYBOOKS_REF" "${PLAYBOOKS_REPO/https:\/\//https://$A}" /opt/valor-playbooks && \
    git -C /opt/valor-core remote set-url origin "$CORE_REPO" && git -C /opt/valor-playbooks remote set-url origin "$PLAYBOOKS_REPO"
WORKDIR /opt/valor-core
RUN npm ci && npm run build && npm link
# The workspace is cloned fresh by tick.sh on every run, so merged corrections and edits apply without a rebuild.
COPY deploy/tick.sh /opt/tick.sh
ENV VALOR_PLAYBOOKS=/opt/valor-playbooks VALOR_PROFILE=gcp
ENTRYPOINT ["/bin/bash", "/opt/tick.sh"]
