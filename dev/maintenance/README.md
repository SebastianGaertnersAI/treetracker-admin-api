# Dev-only geographic capture cleanup

`remove-ireland-captures.cjs` removes NDM raw/processed captures located in Ireland, from any organization or review state in the **verified dev database only**. It does not access production or legacy `public.trees` tables. Ireland is country code **IE**, using the [Eurostat/GISCO country boundary](https://gisco-services.ec.europa.eu/distribution/v2/countries/distribution/IE-region-01m-4326-2024.geojson) (2024, 1:1 million, EPSG:4326). The country data is supplied externally, not bundled here.

Call `remove(pool, countryFeatureCollection, privateBackupFilename, false)` for a rollback rehearsal; only `true` commits. Credentials, country data and recovery files stay outside Git. The script validates the database/server identity and IE feature, locks selected records, and refuses contract/token references, issued tokens, non-Ireland tree history or unrelated matching history that depends on a removed observation.

Before deleting anything it writes and fsyncs a mode-600 backup of complete affected rows, including geometry as EWKB text, plus country-boundary provenance/hash. PostgreSQL row-type decoding is checked for each archived table. Matching/verification snapshots and existing derived footprints are included for recovery. The result sidecar records whether the transaction actually committed; the archive itself is the pre-change snapshot. Recovery must reconcile dependency order and any later edits before restoring rows; do not overwrite subsequent work automatically.

Cleanup removes selected raw/processed observations, their scoped tags/review/matching rows, trees whose entire observation history is selected, and only **raised** associated outbox events. Already-sent/published/processed event history is retained. Unknown event statuses stop the cleanup. No financial rows, accounts, projects, memberships or tracks are deleted.

Affected segment hulls are recalculated from remaining observations. Empty/nonpolygonal segments are removed, with surviving raw captures falling back to capture-based map previews. Imported legacy batches have their inferred start time recalculated; authentic source session times are not rewritten. Backup includes those footprint/link/start-time changes.

Run only as an explicit, reviewed maintenance operation. The default rehearsal rolls back all database changes, and a failed transaction also rolls back. Country selection is repeated inside the transaction. A dataset reset/reimport can reintroduce source Irish observations; rerun the cleanup explicitly when appropriate rather than changing the historic source export or silently classifying records during ingestion.

The original sample import and its original counts remain documented in `../imports/README.md`; any cleanup is a separate dated operation. No schema migration or application/Docker rebuild is required.

## Applied on 15 December 2026

At the user's request, a full rollback rehearsal passed, then cleanup committed: **154 unique observations** removed (154 raw rows and their 16 processed counterparts), **3 trees** containing only those observations, and dependent live review/matching/tag/pending-outbox records. Of the raw records, 106 belonged to the imported 00ESEA sample and 48 were older unassigned dev records. No financial/contract dependencies were present. Historical sent events were retained. Three sessions had their derived map footprints refreshed; accounts/projects/sessions were retained.

Post-commit verification found **0 raw and 0 processed Ireland captures**. The imported sample now contains **14,172 raw captures**: **12,414 approved, 1,750 rejected and 8 pending**. All **552** original within-100-m observations remain. Mode-600 recovery snapshots and commit receipts are held privately under `work/dev-db-tools/ireland-cleanup-private/` outside the API repository; full row types, including geometry, were validated before deletion. No private recovery rows or country GeoJSON are committed here.
