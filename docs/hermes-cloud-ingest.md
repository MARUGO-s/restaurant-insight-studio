# Hosted Hermes → Restaurant Insight Studio

This is the one-store-at-a-time **Hermes library** writer. It does not update listings, trigger analysis, share a report or modify existing visibility. The cloud path needs Linux, Python 3.11+, OpenSSL 3, the system CA bundle and outbound HTTPS. No Supabase Management or service-role credential is installed on the runner. The separate legacy Mac script is for previously authorized operator use only.

## Setup in order

1. Apply the additive migration as the production database operator. It must start with an empty, disabled owner binding. Verify that the two new RPCs are `service_role` only and that the legacy import and library RLS/policies did not change. The private binding has no grants for API roles.
2. Keep the existing runner profile and its `ris-weekly-private` directory `0700`. Generate an Ed25519 key there as `cloud-ingest-ed25519.pem` with `0600`, under the runner's identity and a restrictive umask. Do not transport, print, or commit the private PEM. The server only needs the unpadded base64url encoding of the last 32 bytes of its Ed25519 DER SPKI public key. Configure `RIS_HERMES_INGEST_PUBLIC_KEY` in Edge or inject the public value into a private deployment build of `public-key.ts`; the tracked file intentionally defaults to `null`. Keep the gateway JWT setting for **this function only** as specified in `supabase/config.toml`; the independent app authorization is the Ed25519 signature. Do not change project Auth or existing functions.
3. Deploy `restaurant-hermes-ingest`. Unauthenticated POST must be rejected. For a valid signature while the binding is empty, preverification must fail closed and no report body may be sent for storage. Bind only the already authorized existing owner via `ris_hermes_cloud_ingest.bind_owner(uuid,text)` as `postgres` after independently verifying that account. Keep the binding operation and account identifiers private. Read back eligibility and binding match as booleans, not raw owner data. Account changes do not fall back to a different owner.
4. Install the checked `hermes-cloud-send.py` and its sibling `hermes-weekly-import.py` into the runner profile's private directory. The latter is also the shared local canonicalizer; the hosted sender never invokes the Mac script's entry point or uses its credentials. Preserve raw report files under `$HERMES_HOME/reports/weekly-gourmet/<slug>/<YYYY-MM-DD>/report.html`.
5. After source and PC/mobile display verification of the exact private copy, run:

   ```sh
   /usr/bin/python3 -ISB "$HERMES_HOME/ris-weekly-private/hermes-cloud-send.py" --store "$SLUG" --date "$ISSUE_DATE" --dry-run
   /usr/bin/python3 -ISB "$HERMES_HOME/ris-weekly-private/hermes-cloud-send.py" --store "$SLUG" --date "$ISSUE_DATE" --apply
   ```

   Success requires matching SHA-256 of independently read stored UTF-8 HTML. An identical issue is read-only on replay; a changed body creates a new revision. A write with an ambiguous result is reconciled privately before re-running; no same-run second upload on timeout. Do not substitute another slug, owner, date, or send raw unvalidated HTML.
6. Route the existing Monday job's checked, per-store output through this command only after a real signed first issue and an independent owner-scoped database readback have passed. Keep research, source reconciliation and final validation gates. Notify for each store separately; preserve local output when upload fails. The next recurring run is a separate generation+storage acceptance gate. Adding another store needs matching entries in the scheduled research, the canonicalizer, the Edge validator and database mapping.

## Stop / rotate

Stop the scheduled publishing step and have the database operator remove the single private binding to disable writes and verification without deleting any saved report. Re-provision only the same independently verified account for this runner. To rotate, generate a new private key on the runner and deploy only its public counterpart on the server; confirm unauthorized old signatures and verified new reads before restarting publication. Use a guarded one-function deployment and do not alter global JWT settings.

## Local verification

- `python3 -ISB scripts/hermes-weekly-import-test.py`
- `python3 -ISB scripts/hermes-cloud-send-test.py`
- `deno test --no-lock --no-config --node-modules-dir=none supabase/functions/restaurant-hermes-ingest/handler_test.ts`
- `DENO_BIN=deno python3 -ISB scripts/hermes-cloud-wire-test.py` (exact signed request bytes; real handler with synthetic storage, including a quote-heavy near-8-MiB JSON body; this does not prove the hosted gateway's maximum).
- `node scripts/hermes-cloud-ingest-pg-test.cjs` with standalone PostgreSQL 17 and `pg` available as documented in the test (separate native DB; no live accounts, provider calls, or application data).
