#!/usr/bin/env bash
# Give Superagent on Fly.io the Azure access its Container Apps identity (sa-staging-app-id) has, with no stored key.
# Run from the repo root, signed in with `az login` as an Entra admin of both PostgreSQL servers, after the two Fly
# Machines and the app's static egress IP exist.
#
#   bash infra/fly_identity.sh            # show what would change (read-only)
#   bash infra/fly_identity.sh --apply    # make the changes (idempotent)
#
# Entra trusts exact Fly subjects, <org slug>:<app>:<machine name>, one per Machine. Deploys keep machine names; if a
# Machine is destroyed and recreated, rerun this script. Nothing used by the Azure deployment is changed.
set -euo pipefail
export MSYS_NO_PATHCONV=1
FLY_APP="${FLY_APP:-superagent4u}"; NAME="${NAME:-superagent-fly}"
RG=rg-superagent-staging; KV=sa-staging-kv-vuk6xlqwo3; STORAGE=sastagingstvuk6xlqwo3ang; DOCINTEL=sa-staging-docintel-vuk6xlqwo3ang
PG_RG=rg-innopro-prod; PG=pg-innopro-3aenup   # the one PostgreSQL server kept (free allowance covers one)
PY="${PYTHON:-python}"; APPLY="${1:-}"
run() { if [ "$APPLY" = "--apply" ]; then "$@"; else echo "  would run: $*"; fi; }


MACHINES=$(fly machines list -a "$FLY_APP" --json | "$PY" -c "import sys,json; [print(m['name']) for m in json.load(sys.stdin)]" | tr -d '\r')
ISSUER="https://oidc.fly.io/${FLY_ORG_SLUG:?set FLY_ORG_SLUG (the org slug in a Machine token subject, e.g. robin-e)}"
EGRESS="${EGRESS_IP:?set EGRESS_IP to the static egress IPv4 shown by: fly ips list -a $FLY_APP}"
[ -n "$MACHINES" ] || { echo "no Machines in $FLY_APP"; exit 1; }
echo "issuer: $ISSUER   machines: $(echo $MACHINES)   egress: $EGRESS"

echo "1. app registration + service principal '$NAME' (no password)"
APPID=$(az ad app list --display-name "$NAME" --query "[?displayName=='$NAME'].appId | [0]" -o tsv | tr -d '\r')
if [ -z "$APPID" ]; then
  if [ "$APPLY" != "--apply" ]; then echo "  would create it, then steps 2-4 for it"; exit 0; fi
  APPID=$(az ad app create --display-name "$NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv | tr -d '\r')
fi
SP=$(az ad sp list --filter "appId eq '$APPID'" --query "[0].id" -o tsv | tr -d '\r')
if [ -z "$SP" ] && [ "$APPLY" = "--apply" ]; then SP=$(az ad sp create --id "$APPID" --query id -o tsv | tr -d '\r'); fi

echo "2. trust each Fly Machine"
HAVE=$(az ad app federated-credential list --id "$APPID" --query "[].subject" -o tsv | tr -d '\r')
for m in $MACHINES; do
  SUBJECT="$FLY_ORG_SLUG:$FLY_APP:$m"
  grep -qx "$SUBJECT" <<<"$HAVE" || run az ad app federated-credential create --id "$APPID" -o none \
    --parameters "{\"name\":\"fly-$m\",\"issuer\":\"$ISSUER\",\"subject\":\"$SUBJECT\",\"audiences\":[\"api://AzureADTokenExchange\"]}"
done

echo "3. Azure roles: the same three the Container Apps identity has (no registry pull needed)"
grant() { run az role assignment create --assignee-object-id "$SP" --assignee-principal-type ServicePrincipal --role "$1" --scope "$2" -o none; }
grant "Key Vault Secrets Officer" "$(az keyvault show -n "$KV" --query id -o tsv | tr -d '\r')"
grant "Storage Blob Data Contributor" "$(az storage account show -n "$STORAGE" -g "$RG" --query id -o tsv | tr -d '\r')"
grant "Cognitive Services User" "$(az cognitiveservices account show -n "$DOCINTEL" -g "$RG" --query id -o tsv | tr -d '\r')"

echo "4. PostgreSQL on $PG: allow the egress IP and create the login role '$NAME'"
SUB=$(az account show --query id -o tsv | tr -d '\r')
run az rest --method put -o none --headers "Content-Type=application/json" \
  --url "https://management.azure.com/subscriptions/$SUB/resourceGroups/$PG_RG/providers/Microsoft.DBforPostgreSQL/flexibleServers/$PG/firewallRules/FlySuperagentEgress?api-version=2024-08-01" \
  --body "{\"properties\":{\"startIpAddress\":\"$EGRESS\",\"endIpAddress\":\"$EGRESS\"}}"
ME=$(az ad signed-in-user show --query userPrincipalName -o tsv | tr -d '\r')
TOKEN_CMD="az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv"
run "$PY" - "$PG.postgres.database.azure.com" "$ME" "$NAME" "$SP" <<'PY'
import subprocess, sys, psycopg
host, admin, role, oid = sys.argv[1:5]
token = subprocess.run("az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv", shell=True,
                       capture_output=True, text=True, check=True).stdout.strip()
with psycopg.connect(host=host, dbname="postgres", user=admin, password=token, sslmode="require", autocommit=True) as c:
    if c.execute("SELECT 1 FROM pg_roles WHERE rolname=%s", (role,)).fetchone() is None:
        c.execute("SELECT * FROM pgaadauth_create_principal_with_oid(%s, %s, 'service', false, false)", (role, oid))
        print(f"  created principal {role}")
    else:
        print(f"  principal {role} exists")
PY
echo "AZURE_CLIENT_ID for fly.toml: $APPID"
