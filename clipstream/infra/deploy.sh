#!/usr/bin/env bash
# Provision ClipStream on Azure. Run in Azure Cloud Shell (already logged in) or after `az login`.
# Usage: ./infra/deploy.sh <unique-suffix>      e.g. ./infra/deploy.sh sg2026
set -euo pipefail
S="${1:?give a short unique suffix}"
RG="rg-clipstream"; LOC="uksouth"
PLAN="plan-clipstream"; APP="clipstream-$S"
STORAGE="clipstream${S//[^a-z0-9]/}"; COSMOS="cosmos-clipstream-$S"; LANG_ACC="lang-clipstream-$S"

az group create -n "$RG" -l "$LOC"

# Storage account for video blobs
az storage account create -g "$RG" -n "$STORAGE" -l "$LOC" --sku Standard_LRS --kind StorageV2
STORAGE_CS=$(az storage account show-connection-string -g "$RG" -n "$STORAGE" --query connectionString -o tsv)

# Cosmos DB (free tier: one per subscription; remove flag if already used)
az cosmosdb create -g "$RG" -n "$COSMOS" --enable-free-tier true --locations regionName="$LOC"
COSMOS_CS=$(az cosmosdb keys list -g "$RG" -n "$COSMOS" --type connection-strings --query "connectionStrings[0].connectionString" -o tsv)

# Azure AI Language (sentiment analysis), free F0 tier
az cognitiveservices account create -g "$RG" -n "$LANG_ACC" -l "$LOC" --kind TextAnalytics --sku F0 --yes
LANG_EP=$(az cognitiveservices account show -g "$RG" -n "$LANG_ACC" --query properties.endpoint -o tsv)
LANG_KEY=$(az cognitiveservices account keys list -g "$RG" -n "$LANG_ACC" --query key1 -o tsv)

# App Service plan + web app (Linux, Node 22). B1 allows scale-out; F1 is free but cannot scale.
az appservice plan create -g "$RG" -n "$PLAN" --is-linux --sku B1
az webapp create -g "$RG" -p "$PLAN" -n "$APP" --runtime "NODE:22-lts"
az webapp config appsettings set -g "$RG" -n "$APP" --settings \
  AZURE_STORAGE_CONNECTION_STRING="$STORAGE_CS" COSMOS_CONNECTION_STRING="$COSMOS_CS" \
  AZURE_LANGUAGE_ENDPOINT="$LANG_EP" AZURE_LANGUAGE_KEY="$LANG_KEY" \
  TOKEN_SECRET="$(openssl rand -hex 32)" SCM_DO_BUILD_DURING_DEPLOYMENT=true
az webapp config set -g "$RG" -n "$APP" --startup-file "node src/server.js" --generic-configurations '{"healthCheckPath": "/health"}'

# Autoscale 1-3 instances at 60% CPU (demonstrates horizontal scaling)
az monitor autoscale create -g "$RG" --resource "$PLAN" --resource-type Microsoft.Web/serverfarms \
  --name autoscale-clipstream --min-count 1 --max-count 3 --count 1
az monitor autoscale rule create -g "$RG" --autoscale-name autoscale-clipstream \
  --condition "CpuPercentage > 60 avg 5m" --scale out 1
az monitor autoscale rule create -g "$RG" --autoscale-name autoscale-clipstream \
  --condition "CpuPercentage < 30 avg 10m" --scale in 1

echo "Deployed: https://$APP.azurewebsites.net"
echo "Next: download the publish profile and add it as GitHub secret AZURE_WEBAPP_PUBLISH_PROFILE, set repo variable AZURE_WEBAPP_NAME=$APP"
