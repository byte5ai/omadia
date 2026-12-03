#!/usr/bin/env bash
# Creates the Azure side of a Teams dev bot with the az CLI, for
# `idaria-dev azure-bot`. Outward-facing: it registers an Entra app, issues a
# client secret and creates an Azure Bot. Dry run by default; --yes executes.
#
#   idaria-dev azure-bot --resource-group <rg> [--location westeurope] [--name idaria-dev] [--yes]
#
# Idempotent by display name: an existing app registration and bot are reused.
# A secret is issued only when dev.env has none yet. Results are written into
# dev.env (IDARIA_DEV_TEAMS_TENANT_ID / _BOT_ID / _BOT_PASSWORD); the secret is
# never printed. Without IDARIA_DEV_PUBLIC_URL it stops after the app
# registration (the dev tunnel logs in with it); run it again once the tunnel
# URL is in dev.env to create the bot with its messaging endpoint.
set -euo pipefail

: "${CONFIG_FILE:?run through scripts/dev-env/idaria-dev}"
NAME="idaria-dev"
RG=""
LOCATION="westeurope"
EXECUTE=false
SECRET_YEARS=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --resource-group) RG="${2:?}"; shift 2 ;;
    --location) LOCATION="${2:?}"; shift 2 ;;
    --name) NAME="${2:?}"; shift 2 ;;
    --yes) EXECUTE=true; shift ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

die() { echo "[azure-bot] $*" >&2; exit 1; }
log() { echo "[azure-bot] $*"; }
[[ -n "${RG}" ]] || die "--resource-group is required (use a dedicated group, never the production one)"
command -v az >/dev/null || die "az CLI is not installed"
[[ "${NAME}" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]] || die "--name must be lowercase letters, digits and dashes"

ENDPOINT="${IDARIA_DEV_PUBLIC_URL:+${IDARIA_DEV_PUBLIC_URL%/}/api/teams/messages}"
TENANT="$(az account show --query tenantId -o tsv)"
SUBSCRIPTION="$(az account show --query name -o tsv)"
BOT_RESOURCE="bot-${NAME}"

cat <<EOF
Plan (subscription "${SUBSCRIPTION}", tenant ${TENANT}):
  1. Entra app registration "${NAME}" (single tenant) + service principal
  2. client secret (${SECRET_YEARS} year), stored only in ${CONFIG_FILE}
  3. resource group ${RG} (${LOCATION})
  4. Azure Bot ${BOT_RESOURCE} (F0, SingleTenant), endpoint ${ENDPOINT:-<skipped until IDARIA_DEV_PUBLIC_URL is set>}
  5. Microsoft Teams channel on that bot
EOF
if [[ "${EXECUTE}" != true ]]; then
  echo "Dry run. Re-run with --yes to execute."
  exit 0
fi

set_config() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -vE "^${key}=" "${CONFIG_FILE}" > "${tmp}" || true
  printf '%s=%s\n' "${key}" "${value}" >> "${tmp}"
  cat "${tmp}" > "${CONFIG_FILE}"
  rm -f "${tmp}"
}

APP_ID="$(az ad app list --display-name "${NAME}" --query '[0].appId' -o tsv)"
if [[ -z "${APP_ID}" ]]; then
  APP_ID="$(az ad app create --display-name "${NAME}" --sign-in-audience AzureADMyOrg --query appId -o tsv)"
  log "app registration created: ${APP_ID}"
else
  log "app registration exists: ${APP_ID}"
fi
az ad sp show --id "${APP_ID}" >/dev/null 2>&1 || az ad sp create --id "${APP_ID}" >/dev/null
set_config IDARIA_DEV_TEAMS_TENANT_ID "${TENANT}"
set_config IDARIA_DEV_TEAMS_BOT_ID "${APP_ID}"

if grep -qE '^IDARIA_DEV_TEAMS_BOT_PASSWORD=.+' "${CONFIG_FILE}"; then
  log "dev.env already holds a bot secret; not issuing a new one"
else
  SECRET="$(az ad app credential reset --id "${APP_ID}" --append --display-name "${NAME}-local" \
    --years "${SECRET_YEARS}" --query password -o tsv)"
  set_config IDARIA_DEV_TEAMS_BOT_PASSWORD "${SECRET}"
  unset SECRET
  log "client secret issued and stored in ${CONFIG_FILE}"
fi

if [[ -z "${ENDPOINT}" ]]; then
  log "app registration ready; set IDARIA_DEV_PUBLIC_URL (idaria-dev tunnel setup) and run azure-bot again for the bot"
  exit 0
fi

az group show -n "${RG}" >/dev/null 2>&1 || az group create -n "${RG}" -l "${LOCATION}" -o none
if az bot show -g "${RG}" -n "${BOT_RESOURCE}" >/dev/null 2>&1; then
  az bot update -g "${RG}" -n "${BOT_RESOURCE}" --endpoint "${ENDPOINT}" -o none
  log "bot ${BOT_RESOURCE} exists; endpoint set to ${ENDPOINT}"
else
  az bot create -g "${RG}" -n "${BOT_RESOURCE}" --app-type SingleTenant --appid "${APP_ID}" \
    --tenant-id "${TENANT}" --endpoint "${ENDPOINT}" --sku F0 -o none
  log "bot ${BOT_RESOURCE} created"
fi
az bot msteams show -g "${RG}" -n "${BOT_RESOURCE}" >/dev/null 2>&1 \
  || az bot msteams create -g "${RG}" -n "${BOT_RESOURCE}" -o none
log "Teams channel enabled. Next: idaria-dev up && idaria-dev teams && idaria-dev teams app"
