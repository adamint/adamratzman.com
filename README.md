# adamratzman.com

This is my portfolio site, built as an Aspire-orchestrated application:

- a Vite and React frontend in `apps/web`;
- a Fastify API in `services/api`;
- an ASP.NET Core activity service in `services/activity`, which mirrors Komoot;
- shared API contracts in `packages/contracts`;
- a TypeScript Aspire AppHost in `apphost.mts`.

## Run locally

Install Node.js 22 or later, the .NET 10 SDK, npm, and the Aspire CLI. Set
`SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `KOMOOT_EMAIL`, and
`KOMOOT_PASSWORD`, then run:

```sh
npm install
npm run aspire:start
```

The Aspire dashboard provides the local frontend and API URLs.

## Verify

```sh
npm run typecheck
npm run lint
npm test
npm run build
```

The site includes a working Spotify PKCE authorization example.

## Agents

`.agents/skills` carries the Aspire skill set (`aspire`, `aspireify`,
`aspire-init`, `aspire-orchestration`, `aspire-deployment`, `aspire-monitoring`)
in the repository, so an agent working in this checkout picks up the AppHost
conventions and the deploy workflow without extra setup.

## Deploy

Production deploys run through one script, so no step gets skipped:

```sh
deploy/deploy.sh                  # everything below, then binds the custom domains
deploy/deploy.sh --delete-old-web # also deletes the retired `web` container app
```

It checks that the subscription is enabled and that every variable in the table
below is exported, then:

1. Creates the Spotify cache storage account, container, and 30-day cleanup policy
   if they're missing, and mints a fresh container SAS for `api`.
2. Creates the Static Web App if it's missing.
3. Runs `aspire deploy`.
4. Caps `api` at one replica.
5. Builds the frontend against `api`'s hostname and deploys it to Static Web Apps.
6. Smoke checks the site, `robots.txt`, the API, the shared cache, and crawler
   blocking.
7. Binds `www` and the apex domain. If DNS isn't pointing at Static Web Apps yet,
   it prints the records to add instead. Add them and rerun.

The rest of this section explains what the script does underneath.

The AppHost is the single source of truth for the Azure topology, so deployment
goes through the Aspire CLI rather than a separate pipeline definition.

```sh
aspire publish -o ./artifacts   # generate Bicep only, no Azure calls
aspire deploy                   # build images, provision, and deploy to Azure
```

`aspire publish` writes the generated Bicep for every resource and touches
nothing in Azure, which makes it the safe way to review an infrastructure
change. `aspire deploy` runs the same model end to end: it builds the `api` and
`activity` images, pushes them to the container registry, provisions any missing
resources, and rolls out new Azure Container Apps revisions.

The frontend isn't part of `aspire deploy`. It's a static build on Azure Static
Web Apps, deployed separately (see [Frontend](#frontend)).

Both commands read the target from the environment:

| Variable | Purpose |
| --- | --- |
| `Azure__SubscriptionId` | Target subscription |
| `Azure__ResourceGroup` | Target resource group |
| `Azure__Location` | Azure region |
| `AZURE_CONTAINER_REGISTRY_NAME` | Existing registry to reuse |
| `AZURE_APPLICATION_INSIGHTS_NAME` | Existing App Insights to reuse |
| `VITE_SPOTIFY_CLIENT_ID` | Spotify client id baked into the frontend |
| `SPOTIFY_CLIENT_SECRET` | Spotify client secret used by the API |
| `KOMOOT_EMAIL` / `KOMOOT_PASSWORD` | Komoot credentials for the activity service |
| `CORS_ALLOWED_ORIGINS` | Comma-separated origins allowed to call `api` (defaults to the apex and `www` domains; the script also adds the Static Web Apps hostname) |
| `SPOTIFY_CACHE_BLOB_URL` | Container SAS URL for the shared Spotify cache. `deploy/deploy.sh` sets it |

Deployment runs as the signed-in Azure CLI user. Aspire's credential has a short
shell timeout, so if `create-provisioning-context` fails with an authentication
timeout, run `az account get-access-token` once to warm the token cache and
retry.

Export every secret variable before deploying, not just the ones you changed.
Each is declared as `value: process.env.<NAME>` in the AppHost, so an unset
variable does not preserve whatever is already live in Azure — Aspire falls back
to prompting, and the deployment overwrites the running secret with the answer.
That is how `SPOTIFY_CLIENT_SECRET` reached production as the literal string
`y`: a prompt got answered as though it were a yes/no confirmation. The failure
is quiet, because a one-character secret passes validation and only fails later,
against Spotify.

Changing a secret out of band takes two steps, not one. Container Apps injects
secrets when a container starts, so `az containerapp secret set` alone updates
the stored value while the running replicas keep serving the old one. The
obvious follow-up, `az containerapp update` with no other arguments, does not
help: with nothing to change it is a no-op and creates no revision. Restart the
active revision instead, then poll until the endpoint recovers:

```sh
az containerapp secret set -n api -g personal-site-rg \
  --secrets spotify-client-secret=<value>
az containerapp revision restart -n api -g personal-site-rg \
  --revision "$(az containerapp show -n api -g personal-site-rg \
    --query properties.latestRevisionName -o tsv)"
```

`api` scales to zero, but the TypeScript AppHost can only set `minReplicas`, so
every deploy resets the ceiling to the Container Apps default of 10. The script
puts it back to one after each `aspire deploy`:

```sh
az containerapp update -n api -g personal-site-rg --min-replicas 0 --max-replicas 1
```

### Frontend

`apps/web` builds to plain static files and is hosted on Azure Static Web Apps
(free tier). `apps/web/public/staticwebapp.config.json` handles the deep-link
fallback to `index.html` and the crawler headers. The free tier can't proxy
`/api` to a container, so the build bakes in `api`'s own hostname:

```sh
API_FQDN=$(az containerapp show -n api -g personal-site-rg \
  --query properties.configuration.ingress.fqdn -o tsv)
VITE_API_BASE_URL="https://$API_FQDN" npm run build:web
SWA_TOKEN=$(az staticwebapp secrets list -n adamratzman-web -g personal-site-rg \
  --query properties.apiKey -o tsv)
npx @azure/static-web-apps-cli deploy apps/web/dist \
  --deployment-token "$SWA_TOKEN" --env production
```

Leave `VITE_API_BASE_URL` unset in dev. The Vite dev server proxies `/api` to
`api` instead.
### Hosting notes

The Spotify explorer got crawled hard. Track and artist pages link to each
other, so there's no end of URLs to find, and in one 30-day window ~2.9M
requests (mostly Applebot, Reflectionbot, and a distributed scraper with browser
user agents) ran the `web` container up to $112. A few layers deal with it:

- `robots.txt` disallows `/projects/spotify/` and `/api/`.
- Spotify pages get `noindex, nofollow` both as an `X-Robots-Tag` header (from
  Static Web Apps) and as a meta tag, and internal links to them are
  `rel="nofollow"`.
- The frontend is static files on Static Web Apps, so crawling the pages costs
  nothing. Only crawlers that run JavaScript reach `api`.
- Opening a Spotify detail page (artist, track, playlist, user, or category)
  straight from a link shows a Continue button before anything calls the API.
  Navigating inside the site skips it. Crawlers render each URL fresh and don't
  click, so they never get past it
  (`apps/web/src/api/spotifyVisitorGate.ts`).
- `api` (`services/api/src/protection.ts`) refuses known crawler and HTTP-library
  user agents on `/api/spotify/*` and rate limits per IP and per replica.
- Successful GETs are cached in memory for 10 minutes and in Blob Storage for 7
  days. The Blob cache survives scale-to-zero, so however many IPs a scraper
  spreads over, each URL reaches Spotify at most once a week.
- Anything that would reach Spotify spends a hard budget (60 a minute, 3,000 a
  day). Once it's gone, cached entries are served however old they are, and
  everything else gets a 503 until the budget refills.
- `api` scales to zero and is capped at one replica, so traffic can't scale it
  out.

The one thing none of this stops is requests reaching `api` at all: a rejected
request still keeps the replica awake. Dropping that traffic before Azure would
take an edge proxy. Front Door costs too much for this site, and Cloudflare's
free plan would do it, but it's a new account and a DNS move.

`api` has external ingress because the browser calls it directly. CORS only
allows the site's own origins. If you test the Static Web Apps default hostname
before DNS moves, add it to `CORS_ALLOWED_ORIGINS`. `activity` stays internal
and is reached only through `api`'s `/api/komoot` proxy.

Static Web Apps custom domains come with free managed certificates. `www`
validates with a CNAME to the Static Web Apps default hostname. The apex
validates with a TXT record and then needs an `ALIAS`/`A` record, depending on
what the DNS provider supports. The records must stay unproxied, same as before.

### The activity service

The activity service mirrors Komoot rather than proxying it. Komoot has no
public API, no webhooks, and rate limits that a per-request proxy would hit, so
the service authenticates once, crawls the full tour list on a timer, and holds
an immutable snapshot in memory. A failed refresh keeps the previous snapshot,
so a Komoot outage shows stale data instead of an empty page.

It runs with internal-only ingress and is reached solely through the API's
`/api/komoot` proxy, which allowlists two paths. Its startup probe reports
healthy only once the first crawl has completed, which is what lets a new
revision roll out without ever serving an empty response. There is deliberately
no readiness probe: readiness is a monotonic latch, so once the startup probe
passes it could never fail, and liveness watches `/health` instead. Pointing
liveness at `/ready` would kill the container during its own cold start.

This replaced a Kotlin service that ran on a separate App Service in a different
subscription. The port was verified by diffing every endpoint against the live
Kotlin service: the month endpoint matches on all 58 months and 1682 tours, with
no value differences.

Three behaviours were deliberately **preserved** rather than corrected, because
the frontend already depends on them:

- Tours are bucketed in UTC rather than a local timezone, because UTC was the
  Kotlin container's system default.
- Komoot's `hike` sport is reported as `Other`, because the original only ever
  matched the string `hiking`. `mtb` is `Other` for the same reason.
- Month names are emitted as numbers (`"8"`, not `"August"`). The Kotlin asked
  the JDK for a stand-alone month name, and because CLDR has no distinct
  stand-alone month names for English, the JDK falls back to the number. Day
  names are unaffected and are still full English words, because CLDR *does*
  have stand-alone day names. Changing this is a one-line change, but it is a
  product decision rather than a migration one.

Three were deliberately **changed**, and one of them is visible:

- Weeks now run Monday to Sunday. The Kotlin bucketed Sunday to Saturday, so
  historical weekly charts shift: activity recorded on a Sunday moves into the
  following week's bucket.
- Week boundaries are true local midnight. The Kotlin's were 380 seconds before
  midnight, from an arithmetic bug.
- The oldest week is no longer dropped, so the week endpoint returns 439 buckets
  where the Kotlin returned 438.
- Pagination clamps when `offset + limit` exceeds the total. The Kotlin threw
  and returned a 500.

The App Service was kept running through the cutover as a live rollback target,
and has since been deleted along with its B3 plan, its `appserviceacr5pjadlrxljbbk`
registry, and the abandoned `appserviceacrqt7xxbcrr5sgc` registry left behind by
an earlier App Service publish attempt. Nothing references
`adamratzmancombackend.azurewebsites.net` any more.

Rollback is therefore no longer a traffic switch. Reverting means reverting the
commit and redeploying, which rebuilds the service from source rather than
falling back to a still-warm instance.
