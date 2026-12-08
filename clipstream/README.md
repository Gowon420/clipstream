# ClipStream – scalable short-video sharing (COM769 Coursework 2)

A TikTok-style vertical video feed: register/login, upload clips, like, comment (with sentiment analysis), and stream with HTTP range support.

## Architecture

```
Browser (HTML/JS feed)
   │  HTTPS
   ▼
Azure App Service (Linux, Node 22, 1–3 instances, autoscale on CPU)  ◄── GitHub Actions CI/CD
   │            │                     │
   ▼            ▼                     ▼
Blob Storage   Cosmos DB             Azure AI Language
(video media)  (users, videos,       (comment sentiment)
               comments)
```

| Concern | Choice | Scalability reasoning |
|---|---|---|
| Compute | App Service (PaaS), stateless Node API | Scale out horizontally; tokens are HMAC-signed so no session affinity needed |
| Media | Blob Storage | Effectively unlimited, cheap, range reads for streaming; CDN-ready |
| Metadata | Cosmos DB, 3 containers | Partition keys `/username`, `/id`, `/videoId` spread load; atomic `incr` patch for likes |
| Advanced feature 1 | Azure AI Language sentiment on comments | Falls back to a local lexicon if unavailable |
| Advanced feature 2 | Identity: scrypt hashing + signed bearer tokens | Stateless auth |
| Advanced feature 3 | CI/CD with GitHub Actions + autoscale rules | Tests gate every deploy |

The same code runs locally with no cloud: with no Azure settings it uses `store-local.js` (JSON file + disk). Setting `AZURE_STORAGE_CONNECTION_STRING` and `COSMOS_CONNECTION_STRING` switches to `store-azure.js`.

## Run locally

```bash
npm install     # only needed for the Azure SDKs; local mode needs nothing
npm test
npm start       # http://localhost:3000
```

## Deploy to Azure

1. `./infra/deploy.sh <suffix>` in Azure Cloud Shell (creates storage, Cosmos free tier, AI Language F0, B1 App Service plan, autoscale 1–3).
2. Push this folder to GitHub. Add the App Service publish profile as secret `AZURE_WEBAPP_PUBLISH_PROFILE` and repo variable `AZURE_WEBAPP_NAME`.
3. Push to `main`: the workflow tests, then deploys.
4. Optional: `docker build -t clipstream .` for a container version (Dockerfile included; deployable to App Service for Containers or AKS).

## Pricing estimate (UK South, indicative – verify in the Azure Pricing Calculator)

| Service | Tier | Approx. monthly |
|---|---|---|
| App Service plan | B1 (1 core, 1.75 GB), 1–3 instances | ~£10 each |
| Blob Storage | LRS hot, 50 GB | ~£1 |
| Cosmos DB | Free tier (1000 RU/s, 25 GB) | £0, then autoscale from ~£18 |
| AI Language | F0 5k text records/month | £0 |
| Total (coursework) | | **~£0–£15** |

## Performance profiling and scale evaluation

```bash
node scripts/loadtest.js https://<app>.azurewebsites.net 20 20 /api/videos
```

Run it at 1 instance, then scale out (`az appservice plan update -g rg-clipstream -n plan-clipstream --number-of-workers 3`) and rerun. Record rps, p95 latency and `distinctInstancesSeen`. `/api/metrics` exposes request counts, latency and instance id for the demo.

Optimisations in the code: range-based streaming (no full-file buffering on reads), `Cache-Control` on media, capped list sizes, stateless auth.

## Known limitations (use for the limitations slides)

- Uploads are buffered in memory (max 50 MB). Better: browser uploads directly to Blob via SAS URLs.
- No video transcoding or thumbnails (Azure Media Services / Functions would add this).
- Feed is chronological; no recommendation or pagination cursor.
- Likes are not de-duplicated per user.
- No CDN in front of Blob Storage; Azure Front Door/CDN would cut latency and egress.
- Cosmos feed query is cross-partition; a materialised "latest" view would scale better.
- Single region; no geo-redundancy.
