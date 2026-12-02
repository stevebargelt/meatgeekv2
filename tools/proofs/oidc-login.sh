#!/usr/bin/env bash
# Signs az in again as the dev proof identity with a fresh GitHub OIDC token
# (#660). Run inside proof.yml only. azure/login's OIDC sign-in cannot renew
# itself: once the access token it got expires (about an hour) az fails, and a
# proof runs for up to two. proof.yml runs this every few minutes during a proof,
# and before putting dev back after a run that was cut short.
# Needs: ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN (the job's id-token: write),
# DEV_PROOF_CLIENT_ID, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID.
set -euo pipefail
: "${ACTIONS_ID_TOKEN_REQUEST_URL:?needs id-token: write}"
: "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?needs id-token: write}"
: "${DEV_PROOF_CLIENT_ID:?}" "${AZURE_TENANT_ID:?}" "${AZURE_SUBSCRIPTION_ID:?}"

token="$(curl -sS --max-time 30 -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=api://AzureADTokenExchange" | jq -r '.value // empty')"
if [ -z "$token" ]; then
  echo "oidc-login: GitHub issued no OIDC token" >&2
  exit 1
fi
timeout 120 az login --service-principal -u "$DEV_PROOF_CLIENT_ID" -t "$AZURE_TENANT_ID" \
  --federated-token "$token" --allow-no-subscriptions -o none
timeout 60 az account set -s "$AZURE_SUBSCRIPTION_ID"
