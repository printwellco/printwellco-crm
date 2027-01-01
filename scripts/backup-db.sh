#!/bin/bash
# Print Well Co. CRM database backup — daily, keep last 14 days.
# NEW VERSION for the security fix: reads Supabase directly with the
# service-role key (the old version used the unauthenticated /api/db,
# which no longer exists). The key must come from the environment,
# never from this file:
#   SUPABASE_URL=https://rinnciixskplvracswar.supabase.co \
#   SUPABASE_SERVICE_ROLE_KEY=... bash backup-db.sh
set -e
if [ -z "$SUPABASE_URL" ] || [ -z "$SUPABASE_SERVICE_ROLE_KEY" ]; then
  echo "ERROR: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first." >&2
  exit 1
fi
BASE="$HOME/workspace/printwellco-whatsapp/backups"
DAY=$(TZ=Asia/Kolkata date +%F)
DIR="$BASE/$DAY"
mkdir -p "$DIR"
for t in crm_users crm_leads crm_followups crm_orders crm_campaigns crm_chats crm_messages crm_audit_log; do
  curl -s -f "$SUPABASE_URL/rest/v1/$t?select=*&order=id.asc" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
    -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -o "$DIR/$t.json"
done
cp -f "$HOME/workspace/printwellco-whatsapp/crm-ui/index.html" "$DIR/crm-index.html" 2>/dev/null || true
tar -czf "$BASE/backup-$DAY.tar.gz" -C "$BASE" "$DAY"
rm -rf "$DIR"
find "$BASE" -name 'backup-*.tar.gz' -mtime +14 -delete
echo "Backup done: backup-$DAY.tar.gz"
ls -1 "$BASE"
