# Recruitment Alert Tracker — independent scanner migration

## Architecture
- 13 scanner Workers, one per organisation (no Cron Trigger on scanners).
- One central scheduler Worker with the only new `*/5 * * * *` Cron Trigger.
- One notification dispatcher Worker, using the existing D1 subscriptions table and Firebase service-account secret.
- Existing dashboard Worker and existing D1 database remain in place during migration.

## Important safety notes
- This package does not delete or recreate any D1 table, subscription, or existing Worker.
- Deploy the dispatcher first, then scanners, then scheduler.
- Do NOT enable the new scheduler until the dispatcher secret and all scanner bindings are ready.
- The scanner workers have `workers_dev = false`; they are intended to be called only through Service Bindings.
- Add the Firebase service-account JSON as a Cloudflare Secret named `FIREBASE_SERVICE_ACCOUNT` on `rat-notification-dispatcher` only. Never commit it to GitHub.
- The existing dashboard Worker still has its old Cron Trigger. After verifying a successful new scheduler cycle, remove the old dashboard Worker's Cron Trigger to prevent double scanning. Do not remove the dashboard Worker or its D1 binding.

## Cloudflare account limits
Cloudflare Free currently permits 100 Workers per account and 5 Cron Triggers per account. This design uses 13 scanner Workers + 1 dispatcher + 1 scheduler (15 new Workers) and one Cron Trigger. The existing dashboard Worker remains, for 16 total. The scheduler calls scanners using Service Bindings and limits concurrency to five.

## Staged deployment (do not deploy everything at once)

### Stage 1 — notification dispatcher
Run `bash deploy-01-dispatcher.sh` from the repository root. Then in Cloudflare Dashboard → Workers & Pages → `rat-notification-dispatcher` → Settings → Variables and Secrets, add a Secret named `FIREBASE_SERVICE_ACCOUNT` using the existing Firebase service-account JSON from your secure source. Never commit it to GitHub or paste it into chat.

### Stage 2 — 13 scanners
Run `bash deploy-02-scanners.sh`. This deploys one scanner Worker per organisation. Each has `workers_dev = false`, a D1 binding to the existing database, and a Service Binding to the dispatcher. They have no Cron Triggers.

### Stage 3 — central scheduler
Only after all 13 scanners and the dispatcher are deployed and the dispatcher secret is configured, run `bash deploy-03-scheduler.sh`. This creates the single new `*/5 * * * *` Cron Trigger and invokes the 13 scanners through Service Bindings with concurrency limited to five.

### GitHub Build UI
For each stage, temporarily set the existing Cloudflare Build Deploy command to the corresponding script (`bash deploy-01-dispatcher.sh`, then `bash deploy-02-scanners.sh`, then `bash deploy-03-scheduler.sh`) and trigger a GitHub commit/build. Restore the normal dashboard deployment command after the stages are complete. Do not run the stages concurrently.

### Cutover
1. Verify scheduler logs show a result for all 13 scanners.
2. Verify the existing dashboard displays fresh status rows for the 13 active organisations and that notices appear.
3. Test a controlled push notification.
4. Only then remove the old `*/5 * * * *` Cron Trigger from the existing dashboard Worker. Keep that Worker, its D1 binding, VAPID variable, Firebase web config, and subscriptions intact; it remains the public dashboard.

The existing dashboard may continue to display historical SSC/TNPSC scan rows until its `/api/status` query is filtered. Do not delete those database rows. This can be handled as a separate dashboard-only update after cutover.

## Cloudflare account limits
Cloudflare's current Free limits list up to 100 Workers per account and 5 Cron Triggers per account. This design adds 13 scanners + 1 dispatcher + 1 scheduler (15 new Workers) and uses one Cron Trigger. The existing dashboard Worker remains, for 16 total. Service Bindings call Workers internally. Source: https://developers.cloudflare.com/workers/platform/limits/

## Existing database
D1 database: `recruitment-alert-db`
Database ID: `47b96295-0298-4343-962a-0be5758f4947`
Existing tables are reused; schema setup in scanner code is idempotent.
