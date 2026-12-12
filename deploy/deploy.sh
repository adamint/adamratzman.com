#!/usr/bin/env bash
# Full production deploy: the Spotify cache storage, api/activity through Aspire, the
# api replica cap, the static frontend on Static Web Apps, and the custom domains.
# Every step is idempotent, so rerun the whole script rather than individual commands.
#
#   deploy/deploy.sh                  # deploy everything
#   deploy/deploy.sh --delete-old-web # also delete the retired `web` container app,
#                                     # once both domains serve the new site
#
# With CLOUDFLARE_API_TOKEN set, the script also manages DNS and puts the site and
# api behind Cloudflare's proxy (see "Cloudflare" in the README for the token's
# permissions). Without it, it prints the DNS records to add and stops there.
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
CF_ZONE_NAME="adamratzman.com"
APEX_DOMAIN="adamratzman.com"
WWW_DOMAIN="www.adamratzman.com"
API_DOMAIN="api.adamratzman.com"
API_CERT_NAME="api-cloudflare-origin"
CF_API="https://api.cloudflare.com/client/v4"

DELETE_OLD_WEB=false
for arg in "$@"; do
  case "$arg" in
    --delete-old-web) DELETE_OLD_WEB=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

USE_CLOUDFLARE=false
[[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] && USE_CLOUDFLARE=true

cd "$(dirname "$0")/.."
step() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

WORKDIR=$(mktemp -d)
DEPLOYER_RULE_ADDED=false
cleanup() {
  if $DEPLOYER_RULE_ADDED; then
    az containerapp ingress access-restriction remove -n api -g "$RESOURCE_GROUP" \
      --rule-name deployer -o none 2>/dev/null \
      || echo "warning: remove the 'deployer' access restriction on api by hand" >&2
  fi
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

step "Checking prerequisites"
tools=(az aspire npm npx curl openssl)
$USE_CLOUDFLARE && tools+=(jq)
for tool in "${tools[@]}"; do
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

# Once api only accepts Cloudflare's IPs, deploying without the token would point the
# site straight at an api that refuses browsers.
if ! $USE_CLOUDFLARE; then
  restricted=$(az containerapp show -n api -g "$RESOURCE_GROUP" \
    --query "length(properties.configuration.ingress.ipSecurityRestrictions || \`[]\`)" -o tsv 2>/dev/null || echo 0)
  [[ "$restricted" == 0 ]] || die "api is already behind Cloudflare; export CLOUDFLARE_API_TOKEN"
fi

# --- Cloudflare API helpers ---------------------------------------------------------

# cf METHOD PATH [JSON]: prints the response, fails on success=false.
cf() {
  local args=(-sS -X "$1" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json')
  [[ -n "${3:-}" ]] && args+=(--data "$3")
  local response
  response=$(curl "${args[@]}" "$CF_API$2")
  if [[ "$(jq -r '.success' <<<"$response" 2>/dev/null)" != true ]]; then
    printf 'Cloudflare %s %s failed: %s\n' "$1" "$2" \
      "$(jq -c '.errors' <<<"$response" 2>/dev/null || printf '%s' "$response")" >&2
    return 1
  fi
  printf '%s' "$response"
}

# cf_record TYPE NAME CONTENT PROXIED: creates or updates the record of that type.
cf_record() {
  local type=$1 name=$2 content=$3 proxied=$4 existing id body
  existing=$(cf GET "/zones/$CF_ZONE_ID/dns_records?name=$name&per_page=100")
  if [[ "$type" == CNAME ]]; then
    # A CNAME can't share its name with address records (the old apex A record).
    for id in $(jq -r '.result[] | select(.type == "A" or .type == "AAAA") | .id' <<<"$existing"); do
      cf DELETE "/zones/$CF_ZONE_ID/dns_records/$id" >/dev/null
    done
  fi
  id=$(jq -r --arg t "$type" '[.result[] | select(.type == $t)][0].id // empty' <<<"$existing")
  body=$(jq -nc --arg t "$type" --arg n "$name" --arg c "$content" --argjson p "$proxied" \
    '{type: $t, name: $n, content: $c, proxied: $p, ttl: 1}')
  if [[ -n "$id" ]]; then
    cf PUT "/zones/$CF_ZONE_ID/dns_records/$id" "$body" >/dev/null
  else
    cf POST "/zones/$CF_ZONE_ID/dns_records" "$body" >/dev/null
  fi
  echo "  $type $name -> $content (proxied: $proxied)"
}

# cf_rule PHASE RULE_JSON: replaces the rule with the same ref in the phase entrypoint,
# leaving any other rules alone.
cf_rule() {
  local phase=$1 rule=$2 current rules
  current=$(cf GET "/zones/$CF_ZONE_ID/rulesets/phases/$phase/entrypoint" 2>/dev/null \
    || echo '{"result":{"rules":[]}}')
  rules=$(jq -c --argjson rule "$rule" \
    '[(.result.rules // [])[] | select(.ref != $rule.ref) | del(.version, .last_updated)] + [$rule]' \
    <<<"$current")
  cf PUT "/zones/$CF_ZONE_ID/rulesets/phases/$phase/entrypoint" "{\"rules\":$rules}" >/dev/null
  echo "  $phase: $(jq -r '.description' <<<"$rule")"
}

# --- Cloudflare zone settings (before anything is proxied) ----------------------------

if $USE_CLOUDFLARE; then
  step "Configuring Cloudflare zone $CF_ZONE_NAME"
  CF_ZONE_ID=$(cf GET "/zones?name=$CF_ZONE_NAME" | jq -r '.result[0].id // empty')
  [[ -n "$CF_ZONE_ID" ]] || die "the token can't see zone $CF_ZONE_NAME"
  # Static Web Apps certificates come from DigiCert. A CAA record that doesn't allow it
  # would leave both domains stuck validating.
  caa=$(cf GET "/zones/$CF_ZONE_ID/dns_records?type=CAA&per_page=100" | jq -r '.result[].content')
  if [[ -n "$caa" && "$caa" != *digicert.com* ]]; then
    die "CAA records don't allow digicert.com, which Static Web Apps needs: $caa"
  fi

  # Per-host SSL modes, so the zone-wide setting (and any other records) stay as they
  # are. Flexible would loop, because both origins redirect HTTP to HTTPS. api has a
  # Cloudflare Origin CA certificate, so it's strict. Static Web Apps manages its own
  # certificates and renews them by checking the domain resolves to it, which a proxied
  # record doesn't, so the site uses Full: still encrypted, and a lapsed renewal can't
  # take it down with a 526.
  cf_rule http_config_settings "$(jq -nc --arg a "$APEX_DOMAIN" --arg w "$WWW_DOMAIN" '{
    ref: "adamratzman_site_ssl", description: "SSL Full for the Static Web Apps site",
    expression: "(http.host in {\"\($a)\" \"\($w)\"})",
    action: "set_config", action_parameters: {ssl: "full"}}')"
  cf_rule http_config_settings "$(jq -nc --arg h "$API_DOMAIN" '{
    ref: "adamratzman_api_ssl", description: "SSL Full (strict) for api",
    expression: "(http.host eq \"\($h)\")",
    action: "set_config", action_parameters: {ssl: "strict"}}')"

  # The free plan allows one rate limiting rule, matched on path only, counted per IP
  # per data center over 10 seconds. A page makes a handful of calls (twice that with
  # CORS preflights), so 30 in 10 seconds only trips on bursts. api's own limits in
  # protection.ts still apply behind it.
  cf_rule http_ratelimit "$(jq -nc '{
    ref: "adamratzman_spotify_ratelimit", description: "Rate limit /api/spotify/",
    expression: "(http.request.uri.path contains \"/api/spotify/\")",
    action: "block",
    ratelimit: {characteristics: ["cf.colo.id", "ip.src"], period: 10,
      requests_per_period: 30, mitigation_timeout: 10}}')"

  # Challenges requests that look automated. Verified search crawlers still get through,
  # which is what robots.txt and the noindex headers are for.
  cf PUT "/zones/$CF_ZONE_ID/bot_management" '{"fight_mode":true}' >/dev/null
  echo "  Bot Fight Mode on"
fi

# --- Azure ----------------------------------------------------------------------------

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
# Only trust Cloudflare's client IP header when Cloudflare is the only way in.
if $USE_CLOUDFLARE; then
  export CLIENT_IP_HEADER=cf-connecting-ip
else
  export CLIENT_IP_HEADER=none
fi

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

API_FQDN=$(az containerapp show -n api -g "$RESOURCE_GROUP" \
  --query properties.configuration.ingress.fqdn -o tsv)
[[ -n "$API_FQDN" ]] || die "api has no ingress FQDN"
API_BASE_URL="https://$API_FQDN"

# Aspire's generated ingress has no custom domains or IP rules, so each deploy drops
# them. Like the replica cap, this reapplies them after every aspire deploy.
if $USE_CLOUDFLARE; then
  step "Putting api behind Cloudflare at $API_DOMAIN"
  API_ENV_ID=$(az containerapp show -n api -g "$RESOURCE_GROUP" --query properties.managedEnvironmentId -o tsv)
  API_ENV=${API_ENV_ID##*/}

  # Managed certificates can't be issued or renewed behind a proxy, so api uses a
  # 15-year Cloudflare Origin CA certificate, which Full (strict) trusts.
  cert_found=$(az containerapp env certificate list -g "$RESOURCE_GROUP" -n "$API_ENV" \
    --certificate "$API_CERT_NAME" --query '[0].name' -o tsv 2>/dev/null || true)
  if [[ -z "$cert_found" ]]; then
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$API_DOMAIN" \
      -keyout "$WORKDIR/api.key" -out "$WORKDIR/api.csr" 2>/dev/null
    cf POST /certificates "$(jq -nc --arg h "$API_DOMAIN" --rawfile csr "$WORKDIR/api.csr" \
      '{hostnames: [$h], requested_validity: 5475, request_type: "origin-rsa", csr: $csr}')" \
      | jq -r '.result.certificate' >"$WORKDIR/api.pem"
    pfx_password=$(openssl rand -hex 16)
    openssl pkcs12 -export -inkey "$WORKDIR/api.key" -in "$WORKDIR/api.pem" -out "$WORKDIR/api.pfx" \
      -passout "pass:$pfx_password" -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1
    az containerapp env certificate upload -g "$RESOURCE_GROUP" -n "$API_ENV" \
      --certificate-name "$API_CERT_NAME" --certificate-file "$WORKDIR/api.pfx" \
      --password "$pfx_password" -o none
    echo "  uploaded Origin CA certificate $API_CERT_NAME"
  fi

  verification_id=$(az containerapp env show --ids "$API_ENV_ID" \
    --query properties.customDomainConfiguration.customDomainVerificationId -o tsv)
  cf_record TXT "asuid.$API_DOMAIN" "$verification_id" false
  bound_cert=$(az containerapp hostname list -n api -g "$RESOURCE_GROUP" \
    --query "[?name=='$API_DOMAIN'].certificateId | [0]" -o tsv 2>/dev/null || true)
  if [[ "$bound_cert" != */certificates/"$API_CERT_NAME" ]]; then
    # Binding checks that the CNAME points at the app, which a proxied record hides.
    # Bind with it DNS-only, then turn the proxy back on.
    cf_record CNAME "$API_DOMAIN" "$API_FQDN" false
    bound=false
    for _ in $(seq 1 20); do
      if az containerapp hostname bind -n api -g "$RESOURCE_GROUP" --environment "$API_ENV" \
        --hostname "$API_DOMAIN" --certificate "$API_CERT_NAME" -o none 2>"$WORKDIR/bind.log"; then
        bound=true
        break
      fi
      echo "  bind not accepted yet (DNS may still be cached), retrying in 30s"
      sleep 30
    done
    $bound || die "couldn't bind $API_DOMAIN: $(cat "$WORKDIR/bind.log")"
  fi
  cf_record CNAME "$API_DOMAIN" "$API_FQDN" true

  # Only Cloudflare (plus this machine, for the smoke check) may reach api directly,
  # so scrapers can't go around Bot Fight Mode, the rate limit, or a spoofed
  # cf-connecting-ip header.
  step "Limiting api ingress to Cloudflare's IP ranges"
  cf_ranges=$(curl -sS "$CF_API/ips" | jq -r '.result.ipv4_cidrs[]')
  [[ -n "$cf_ranges" ]] || die "couldn't fetch Cloudflare's IP ranges"
  deployer_ip=$(curl -sS https://api.ipify.org)
  current_rules=$(az containerapp ingress access-restriction list -n api -g "$RESOURCE_GROUP" -o json)
  set_restriction() {
    local name=$1 range=$2
    if [[ "$(jq -r --arg n "$name" '.[] | select(.name == $n) | .ipAddressRange' <<<"$current_rules")" != "$range" ]]; then
      az containerapp ingress access-restriction set -n api -g "$RESOURCE_GROUP" \
        --rule-name "$name" --ip-address "$range" --action Allow -o none
    fi
  }
  index=0
  wanted=" deployer "
  for range in $cf_ranges; do
    index=$((index + 1))
    set_restriction "cloudflare-$index" "$range"
    wanted+="cloudflare-$index "
  done
  DEPLOYER_RULE_ADDED=true
  set_restriction deployer "$deployer_ip/32"
  for stale in $(jq -r '.[].name' <<<"$current_rules"); do
    [[ "$wanted" == *" $stale "* ]] && continue
    az containerapp ingress access-restriction remove -n api -g "$RESOURCE_GROUP" --rule-name "$stale" -o none
  done
  echo "  $index Cloudflare ranges allowed"
  API_BASE_URL="https://$API_DOMAIN"
fi

step "Building the frontend against $API_BASE_URL"
VITE_API_BASE_URL="$API_BASE_URL" npm run build:web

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

if $USE_CLOUDFLARE; then
  # Cloudflare may answer curl with a Bot Fight Mode challenge, which still proves the
  # request went through Cloudflare. Anything else means the proxy path is broken.
  # This machine may still have the DNS-only answer from the bind cached.
  for _ in $(seq 1 10); do
    edge=$(curl -s -o /dev/null -w '%{http_code} %header{server} %header{cf-mitigated}' \
      -A "$browser_ua" -H "Origin: https://$APEX_DOMAIN" "$API_BASE_URL/api/health" || true)
    [[ "$edge" == *" cloudflare"* ]] && break
    sleep 30
  done
  echo "api through Cloudflare: $edge"
  [[ "$edge" == "200 cloudflare"* || "$edge" == *" cloudflare challenge" ]] \
    || die "api through Cloudflare returned [$edge]"
fi

step "Binding custom domains"
domain_status() {
  az staticwebapp hostname show -n "$SWA_NAME" -g "$RESOURCE_GROUP" --hostname "$1" \
    --query status -o tsv 2>/dev/null || true
}
dns_todo=()

# TXT validation proves ownership without pointing traffic at the new site, so the old
# one keeps serving until each domain is Ready. Only then does its record move over.
bind_site_domain() {
  local host=$1 token="" status
  status=$(domain_status "$host")
  if [[ "$status" != Ready ]]; then
    az staticwebapp hostname set -n "$SWA_NAME" -g "$RESOURCE_GROUP" --hostname "$host" \
      --validation-method dns-txt-token --no-wait -o none 2>/dev/null || true
    for _ in $(seq 1 12); do
      token=$(az staticwebapp hostname show -n "$SWA_NAME" -g "$RESOURCE_GROUP" \
        --hostname "$host" --query validationToken -o tsv 2>/dev/null || true)
      [[ -n "$token" ]] && break
      sleep 10
    done
    if ! $USE_CLOUDFLARE; then
      dns_todo+=("TXT    _dnsauth.$host  ${token:-<token not issued yet, rerun>}")
      dns_todo+=("CNAME (ALIAS/flattened at the apex)  $host  ->  $SWA_HOST   once $host is Ready")
      return
    fi
    [[ -n "$token" ]] || die "Static Web Apps didn't issue a validation token for $host"
    cf_record TXT "_dnsauth.$host" "$token" false
    for _ in $(seq 1 60); do
      status=$(domain_status "$host")
      [[ "$status" == Ready ]] && break
      [[ "$status" == Failed ]] && die "Static Web Apps failed to validate $host"
      sleep 20
    done
    [[ "$status" == Ready ]] || die "$host still isn't Ready after 20 minutes ($status); rerun later"
  fi
  if $USE_CLOUDFLARE; then
    # Cloudflare flattens the apex CNAME. The proxy goes on only after validation.
    cf_record CNAME "$host" "$SWA_HOST" true
  elif [[ "$(curl -s "https://$host/robots.txt")" != *"Disallow: /projects/spotify/"* ]]; then
    dns_todo+=("CNAME (ALIAS/flattened at the apex)  $host  ->  $SWA_HOST")
  fi
}
bind_site_domain "$WWW_DOMAIN"
bind_site_domain "$APEX_DOMAIN"

echo "$WWW_DOMAIN: $(domain_status "$WWW_DOMAIN")"
echo "$APEX_DOMAIN: $(domain_status "$APEX_DOMAIN")"
for host in "$WWW_DOMAIN" "$APEX_DOMAIN"; do
  # Static Web Apps renews this certificate on its own, but it checks the domain
  # resolves to it, which a proxied record doesn't. The site keeps working (SSL Full),
  # but watch this date.
  expiry=$(openssl s_client -connect "$SWA_HOST:443" -servername "$host" </dev/null 2>/dev/null \
    | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)
  echo "$host origin certificate expires: ${expiry:-unknown}"
done

if ((${#dns_todo[@]})); then
  printf '\nDNS records still needed (or export CLOUDFLARE_API_TOKEN and rerun):\n'
  printf '  %s\n' "${dns_todo[@]}"
fi

if $DELETE_OLD_WEB; then
  step "Deleting the retired web container app"
  # The old site serves a robots.txt without the Spotify rule, so this proves each
  # domain has moved before the old app goes away.
  for host in "$WWW_DOMAIN" "$APEX_DOMAIN"; do
    served=$(curl -s -A "$browser_ua" "https://$host/robots.txt")
    [[ "$served" == *"Disallow: /projects/spotify/"* ]] \
      || die "$host isn't serving the new site yet; not deleting the old web app"
  done
  if az containerapp show -n web -g "$RESOURCE_GROUP" -o none 2>/dev/null; then
    az containerapp delete -n web -g "$RESOURCE_GROUP" --yes -o none
    echo "deleted"
  else
    echo "already gone"
  fi
fi

step "Done"
