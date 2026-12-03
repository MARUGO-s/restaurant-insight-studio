# Register an already authored Hermes integrated report

Use this path for one previous saved **統合版** and one independent **Hermes**
original, from the same registered branch and designated existing account.
It adds a private report to **保存したレポート → 統合版**. It neither queues an
analysis nor publishes a link. **Hermes** weekly ingestion and the browser's
AI synthesis button are separate. The existing integrated report and original
remain unchanged. The signed route is for the authorized report runner, not
an anonymous upload button or a browser service-role credential.

## Install and verify

1. Review and apply the additive merge-save database migration. The RPCs are
   service-role-only and use the cloud Hermes binding to resolve the already
   authorized owner. The packet cannot override that owner. Verify the
   previous app tables, ACLs, and shares have not changed. On a deployment
   that already has the separate owner-lineage overlay, apply the guarded
   Marugo S exact slug/title mapping migration too. Verify that both the
   generic owner lineage RPC and the selected original resolve the new branch.
   Before enabling this writer, verify ownership-only sections are removed by
   the actual shared reader and question-context pipelines. On a live deployment
   that has a separate database overlay, pin its deployed Edge version and
   confirm both routes reach the live server-side projection; do not overwrite
   that bundle with a baseline build missing the overlay. Verify with a
   synthetic owner-only chapter and no published report or provider call.
2. Generate a **separate Ed25519 signing key** in the existing private runner
   directory as `cloud-merge-ed25519.pem`, mode 0600, with a restrictive umask.
   Do not export or transfer the private key. Inject only the unpadded base64url
   of its 32-byte raw public key into the deployment bundle for
   `restaurant-hermes-merge-save`, or set `RIS_HERMES_MERGE_SAVE_PUBLIC_KEY` on the
   function environment. The checked-in public key fallback is intentionally
   null. Keep `verify_jwt=false` scoped to this function; the mandatory
   signature is checked before the private RPCs. Install `hermes-merge-send.py`
   into the same private runner directory, then test unsigned rejection before
   attempting a real packet. Leave the existing `restaurant-hermes-ingest`
   function, environment, signing key, and schedule unchanged.
3. Confirm the exact same-branch, same-owner original references and body
   digests independently. Pin prior `report` UTF-8 bytes and exact saved Hermes
   `report_html` UTF-8 bytes in the private lineage ledger. Do not re-use a
   Hermes original already in that prior report's lineage. Build a 0600 JSON
   file with exactly `schema: 1`, `prior_id`, `hermes_id`, `prior_sha256`,
   `hermes_sha256`, `report_sha256`, and `report`. `report` is the exact complete
   UTF-8 JSON text, not a nested JSON object or the HTML preview. Do not
   reserialize it or change line endings. The body pins `[prior_id, hermes_id]`
   in `merge.sourceReportIds` and contains exactly one owner-only
   `owner-merge-lineage-v1` section in `detailSections`.
4. Run authoring checks, evidence checks and actual PC and mobile render tests.
   Read the intended app scope and confirm the final hash **before** submitting.

   ```sh
   /usr/bin/python3 -ISB "$HERMES_HOME/ris-weekly-private/hermes-merge-send.py" --packet "$PRIVATE_PACKET" --dry-run
   /usr/bin/python3 -ISB "$HERMES_HOME/ris-weekly-private/hermes-merge-send.py" --packet "$PRIVATE_PACKET" --apply
   ```

5. The sender pre-verifies, sends at most one save, and separately reads back
   the matching receipt. Exact replay is read-only; a conflict or ambiguous
   receipt is investigated without a second write. Confirm the saved body hash,
   owner, branch, ordered input IDs, active row count, prior hash, original
   revision/hash and absence of new shares independently before marking the
   lineage receipt saved. Do not substitute a different account, use direct
   table writes, invoke AI synthesis, or claim the owner's real browser was
   checked if only database or local display evidence was available.

When adding a branch, register the exact Hermes slug/title, saved single-branch
URL and owner-lineage mapping. Matching a name or group domain is not enough.
Disable independently by removing the merge-specific signing public key from
that function (including any injected fallback) or taking that endpoint down.
Do not disable the shared owner binding unless weekly ingestion should also stop.
