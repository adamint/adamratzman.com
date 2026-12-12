#!/usr/bin/env bash
# Full production deploy: the Spotify cache storage, api/activity through Aspire, the
# api replica cap, the static frontend on Static Web Apps, and the custom domains.
# Every step is idempotent, so rerun the whole script rather than individual commands.
#
#   deploy/deploy.sh                  # deploy everything
#   deploy/deploy.sh --delete-old-web # also delete the retired `web` container app,
#                                     # once both domains are Ready on Static Web Apps
set -euo pipefail

SUBSCRIPTION_ID="${Azure__SubscriptionId:-edc0dae9-ef90-4866-b762-f8629b7b7981}"
RESOURCE_GROUP="${Azure__ResourceGroup:-personal-site-rg}"
SWA_NAME="${SWA_NAME:-adamratzman-web}"
SWA_LOCATION="${SWA_LOCATION:-eastus2}"
CACHE_ACCOUNT="${SPOTIFY_CACHE_STORAGE_ACCOUNT:-adamratzmanspotifycache}"
CACHE_CONTAINER="spotify-cache"
# One replica means a scraper can't scale api out, and the upstream budget in
# services/api/src/protection.ts is a true global budget.
API_MAX_REPLICAS="${API_MAX_REPLICAS:-1}"
APEX_DOMAIN="adamratzman.com"
WWW_DOMAIN="www.adamratzman.com"

DELETE_OLD_WEB=false
for arg in "$@"; do
  case "$arg" in
    --delete-old-web) DELETE_OLD_WEB=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
step() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

step "Checking prerequisites"
for tool in az aspire npm npx curl; do
  command -v "$tool" >/dev/null || die "$tool is not installed"
done

# An unset secret makes Aspire prompt, and the answer overwrites the live value
# (that is how SPOTIFY_CLIENT_SECRET became "y"). Refuse to start without all of them.
missing=()
for name in Azure__Location AZURE_CONTAINER_REGISTRY_NAME AZURE_APPLICATION_INSIGHTS_NAME \
  VITE_SPOTIFY_CLIENT_ID SPOTIFY_CLIENT_SECRET KOMOOT_EMAIL KOMOOT_PASSWORD; do
  [[ -n "${!name:-}" ]] || missing+=("$name")
done
((${#missing[@]} == 0)) || die "export these first: ${missing[*]}"
((${#SPOTIFY_CLIENT_SECRET} > 8)) || die "SPOTIFY_CLIENT_SECRET looks wrong (too short)"

az account set -s "$SUBSCRIPTION_ID"
state=$(az account show --query state -o tsv)
[[ "$state" == "Enabled" ]] || die "subscription $SUBSCRIPTION_ID is $state, not Enabled"
az account get-access-token -o none # warm the token cache for Aspire's short CLI timeout

export Azure__SubscriptionId="$SUBSCRIPTION_ID" Azure__ResourceGroup="$RESOURCE_GROUP"

step "Ensuring the Spotify cache storage account $CACHE_ACCOUNT"
if ! az storage account show -n "$CACHE_ACCOUNT" -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
  # shellcheck disable=SC2154 # required and checked above
  az storage account create -n "$CACHE_ACCOUNT" -g "$RESOURCE_GROUP" -l "$Azure__Location" \
    --sku Standard_LRS --kind StorageV2 --access-tier Hot --min-tls-version TLS1_2 \
    --allow-blob-public-access false -o none
fi
cache_key=$(az storage account keys list -n "$CACHE_ACCOUNT" -g "$RESOURCE_GROUP" --query '[0].value' -o tsv)
az storage container create -n "$CACHE_CONTAINER" --account-name "$CACHE_ACCOUNT" \
  --account-key "$cache_key" -o none
# api treats entries older than 7 days as stale and only serves them when the Spotify
# budget is spent. Past 30 days they're deleted.
az storage account management-policy create --account-name "$CACHE_ACCOUNT" -g "$RESOURCE_GROUP" -o none \
  --policy '{"rules":[{"name":"expire-spotify-cache","enabled":true,"type":"Lifecycle","definition":{"filters":{"blobTypes":["blockBlob"],"prefixMatch":["'"$CACHE_CONTAINER"'/"]},"actions":{"baseBlob":{"delete":{"daysAfterModificationGreaterThan":30}}}}}]}'
sas_expiry=$(date -u -d '+400 days' +%Y-%m-%dT%H:%MZ 2>/dev/null || date -u -v+400d +%Y-%m-%dT%H:%MZ)
cache_sas=$(az storage container generate-sas -n "$CACHE_CONTAINER" --account-name "$CACHE_ACCOUNT" \
  --account-key "$cache_key" --permissions rcw --expiry "$sas_expiry" --https-only -o tsv)
export SPOTIFY_CACHE_BLOB_URL="https://$CACHE_ACCOUNT.blob.core.windows.net/$CACHE_CONTAINER?$cache_sas"
echo "cache SAS valid until $sas_expiry"

step "Ensuring Static Web App $SWA_NAME exists"
if ! az staticwebapp show -n "$SWA_NAME" -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
  az staticwebapp create -n "$SWA_NAME" -g "$RESOURCE_GROUP" --sku Free -l "$SWA_LOCATION" -o none
fi
SWA_HOST=$(az staticwebapp show -n "$SWA_NAME" -g "$RESOURCE_GROUP" --query defaultHostname -o tsv)
echo "Static Web Apps host: $SWA_HOST"

# Include the default hostname so the site works before and during the DNS move.
export CORS_ALLOWED_ORIGINS="${CORS_ALLOWED_ORIGINS:-https://$APEX_DOMAIN,https://$WWW_DOMAIN,https://$SWA_HOST}"
echo "CORS_ALLOWED_ORIGINS=$CORS_ALLOWED_ORIGINS"

step "Deploying api and activity with Aspire"
aspire deploy --non-interactive

# The TypeScript AppHost can only set minReplicas, so every deploy resets the
# ceiling to 10. This must run after every aspire deploy.
step "Capping api at $API_MAX_REPLICAS replica(s)"
az containerapp update -n api -g "$RESOURCE_GROUP" \
  --min-replicas 0 --max-replicas "$API_MAX_REPLICAS" -o none
scale=$(az containerapp show -n api -g "$RESOURCE_GROUP" \
  --query "properties.template.scale.[minReplicas,maxReplicas]" -o tsv | tr '\t\n' '  ')
echo "api min/max replicas: $scale"

step "Building the frontend"
API_FQDN=$(az containerapp show -n api -g "$RESOURCE_GROUP" \
  --query properties.configuration.ingress.fqdn -o tsv)
[[ -n "$API_FQDN" ]] || die "api has no ingress FQDN"
VITE_API_BASE_URL="https://$API_FQDN" npm run build:web

step "Deploying the frontend to Static Web Apps"
SWA_TOKEN=$(az staticwebapp secrets list -n "$SWA_NAME" -g "$RESOURCE_GROUP" \
  --query properties.apiKey -o tsv)
npx --yes @azure/static-web-apps-cli deploy apps/web/dist \
  --deployment-token "$SWA_TOKEN" --env production

step "Smoke checking"
browser_ua='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36'
spotify_url="https://$API_FQDN/api/spotify/categories"
site=$(curl -s -o /dev/null -w '%{http_code}' "https://$SWA_HOST/")
robots=$(curl -s "https://$SWA_HOST/robots.txt")
api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 90 -A "$browser_ua" "$spotify_url")
sleep 3 # let the background cache write land
api_cache=$(curl -s -o /dev/null -w '%{http_code} %header{x-cache}' -A "$browser_ua" "$spotify_url")
bot=$(curl -s -o /dev/null -w '%{http_code}' -A 'Mozilla/5.0 (compatible; Applebot/0.1)' "$spotify_url")
blobs=$(az storage blob list -c "$CACHE_CONTAINER" --account-name "$CACHE_ACCOUNT" \
  --account-key "$cache_key" --num-results 5 --query 'length(@)' -o tsv)
echo "site=$site api=$api api-repeat=[$api_cache] applebot=$bot cache-blobs>=$blobs"
[[ "$site" == 200 ]] || die "site returned $site"
[[ "$robots" == *"Disallow: /projects/spotify/"* ]] || die "robots.txt is missing the Spotify disallow"
[[ "$api" == 200 ]] || die "api returned $api"
[[ "$api_cache" == "200 HIT" ]] || die "repeat api call wasn't a cache hit ($api_cache)"
[[ "$bot" == 403 ]] || die "api let Applebot through ($bot)"
((blobs > 0)) || die "nothing was written to the shared cache"

step "Binding custom domains"
domain_status() {
  az staticwebapp hostname show -n "$SWA_NAME" -g "$RESOURCE_GROUP" --hostname "$1" \
    --query status -o tsv 2>/dev/null || true
}
dns_todo=()

if [[ "$(domain_status "$WWW_DOMAIN")" != "Ready" ]]; then
  if az staticwebapp hostname set -n "$SWA_NAME" -g "$RESOURCE_GROUP" \
    --hostname "$WWW_DOMAIN" -o none 2>/dev/null; then
    echo "$WWW_DOMAIN bound"
  else
    dns_todo+=("CNAME  www  ->  $SWA_HOST   (unproxied), then rerun this script")
  fi
fi

if [[ "$(domain_status "$APEX_DOMAIN")" != "Ready" ]]; then
  az staticwebapp hostname set -n "$SWA_NAME" -g "$RESOURCE_GROUP" --hostname "$APEX_DOMAIN" \
    --validation-method dns-txt-token --no-wait -o none 2>/dev/null || true
  token=""
  for _ in $(seq 1 12); do
    token=$(az staticwebapp hostname show -n "$SWA_NAME" -g "$RESOURCE_GROUP" \
      --hostname "$APEX_DOMAIN" --query validationToken -o tsv 2>/dev/null || true)
    [[ -n "$token" ]] && break
    sleep 10
  done
  dns_todo+=("TXT    @    ${token:-<token not issued yet, rerun>}")
  dns_todo+=("ALIAS/ANAME (or flattened CNAME)  @  ->  $SWA_HOST   (unproxied), then rerun this script")
fi

echo "$WWW_DOMAIN: $(domain_status "$WWW_DOMAIN")"
echo "$APEX_DOMAIN: $(domain_status "$APEX_DOMAIN")"

if ((${#dns_todo[@]})); then
  printf '\nDNS records still needed:\n'
  printf '  %s\n' "${dns_todo[@]}"
  if $DELETE_OLD_WEB; then
    echo "Not deleting the old web container app until both domains are Ready."
  fi
  exit 0
fi

if $DELETE_OLD_WEB; then
  step "Deleting the retired web container app"
  if az containerapp show -n web -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
    az containerapp delete -n web -g "$RESOURCE_GROUP" --yes -o none
    echo "deleted"
  else
    echo "already gone"
  fi
fi

step "Done"
