# Dev-only import of the supplied legacy radius sample

User-authorized destination: **00ESEA**, Stakeholder UUID `a7030f40-e681-4c86-9bbb-0d3a538b67d7`. Source is the user-supplied CSV export around legacy capture 33223, including complete source batches. No production credentials or production connection is used by this import.

## Prepare and rehearse

Build the API first. Supply the existing dev database/TLS environment externally. Keep source CSVs and the prepared JSON **outside Git** in a private folder. The supplied files are named `01.csv` through `06.csv`; roles are detected from headers because their numbers do not match the export-query numbering.

```bash
python3 dev/imports/prepare-legacy-radius.py /private/path/to/csvs /private/path/to/normalized.json
```

Call `run(pool, preparedData, false)` exported by `import-legacy-radius.cjs` for a full transaction rehearsal. Only `run(pool, preparedData, true)` commits. The function checks the dev database/server identity and active destination organization, takes an advisory batch lock, and refuses an existing project/batch or capture/reference collision. It never deletes source/destination records or overwrites existing business data. A failed rehearsal/import rolls back the whole transaction.

Batch: `legacy-radius-33223-20261214-v1`. Project: **Legacy sample · Tree 33223** (`LEGACY-33223-SAMPLE`).

## Mapping

- Source `01.csv`: 552 nearby captures. Source `02.csv`: 14,278 full-batch captures, all of which include a legacy/raw ID and valid coordinates/images. Nearby captures are a subset, not an extra 552 inserts.
- Source `03.csv` is a schema check, not business data. Source `04.csv` has 16 anonymized legacy growers; `05.csv` has 22 source batches; `06.csv` contains registration/device/segment/organization/attribute records.
- All imported sessions, project memberships, grower memberships and capture ownership are assigned to 00ESEA by explicit user request. Original organization IDs/names remain provenance; the nine source organizations are not copied into the organization directory.
- All source batches lack start times. Several span months/years; two contain multiple growers. The import preserves original capture timestamps, coordinates and source session IDs, but splits batches by `(source session, legacy planter)` into **28 grower-specific groups**. `start_time` is derived from the earliest capture and explicitly marked inferred. These are **historical upload batches, not authenticated tracking sessions**. No daily sessions, tracks or actual working duration are invented.
- Groups refer to 17 anonymized source devices and 27 grower-specific registration records. Source registration/grower UUIDs remain provenance; original registrations shared across mixed-grower batches are not used to relabel another grower's captures. Names are synthetic; phones, email addresses, face photos and real wallet/hardware identifiers are not imported as account fields. Unknown hardware fields say “not exported”. Registration date provenance is described in each grower's `about` field.
- 14,278 NDM raw captures retain original source status: **12,430 approved, 1,840 rejected and 8 pending**. Only the approved 12,430 create processed `treetracker.capture` rows. The raw status is authoritative when a legacy flag disagrees; original flags are retained. No review status is automatically upgraded.
- Source raw coordinates/image and processed legacy geometry/image are preserved separately. Legacy numeric species IDs, custom attributes and source review metadata stay under provenance unless an explicit NDM mapping exists. Unknown species/morphology/age are not fabricated. Retired legacy classification does not populate an active NDM field.
- Dev UUIDs and negative legacy-reference surrogates are deterministic and isolated from production IDs; original legacy/raw/session IDs and input SHA-256 hashes are retained in the prepared private manifest/provenance. Reapplication refuses to overwrite later user decisions.
- Derived convex hulls use the imported observations. A hull is only stored when it is a polygon; isolated points/lines retain NULL segment links and can be shown using capture coordinates. Source segment IDs remain provenance. This is sample coverage, not an authoritative planting boundary or actual tracked path.
- Source review outcomes get **import audit snapshots** under a clearly identified system importer, not a fabricated original human verifier. Missing rejection reasons are explicitly unknown in provenance and described as such in the required audit reason. Original review time/reviewer remain unknown.
- All approved captures start with `tree_id=NULL`. A legacy `trees.id` is an observation, not reliable proof of physical-tree identity. No spatial-only association, matching decision, token issuance, financial liability, contract/payment link, Keycloak change or publishable event is created by the importer.

The user can open this project to review real photographs and establish baseline trees before matching subsequent observations. Candidate policy still requires the same project/organization, a six-metre radius and an observation at least thirty days earlier.

## Checks before commit

The preparer verifies full source-session counts, unique IDs, complete radius/full-export overlap, source references, source status values, valid geometry/URLs, offset-aware timestamps and required dependencies. CSVs are not modified. The import checks exact raw/approved counts, unchanged dates/images/coordinates, scope and grower/session consistency, hull/time coverage, no tree/token associations and unique batch IDs. Only the new batch is written.

Raw files/locations and credentials must not be published in GitHub. Removal is a separate dependency-checked operation: do not bulk-delete by organization or grower name, and do not remove records after user matching/contract/payment activity without reconciling those references.

## Applied result — 14 December 2026

Full rollback rehearsal passed, then the verified dev import committed: **14,278 raw captures** (12,430 approved / 1,840 rejected / 8 pending), **12,430 unmatched processed captures**, **16 growers**, **28 grower-specific batch groups** from 22 source batches, **17 devices** and **27 registration records**. Exactly **552** of the observations are the original 100 m subset; the rest preserve complete-batch context.

Project UUID: `3d4e2244-b6bc-4b57-878f-065b62689903`. The anchor's imported capture is `5c95c7e8-763f-4dd8-8e41-07fcea4b2bda`, in batch/session `7ebd05f8-9086-4fe7-8c27-87b918524aec`.

Post-commit checks confirmed exact counts, visibility through the owning matching detail workflow, the imported project on the grower profile, and refusal of a repeated import. Input CSV SHA-256 hashes remain unchanged. No source records, existing dev records, schema, application code, Keycloak configuration or payment/token links were changed. The repository contains the preparer/importer and documentation only, not the private source rows or credentials. Because this is a data-only change, no Docker rebuild is needed to read it from applications connected to the same dev database.

## Subsequent Ireland cleanup — 15 December 2026

The user requested removal of Ireland captures from dev. This removed 106 observations from this sample (plus 48 older unassigned observations elsewhere in dev) and three user-established Irish trees. The sample now has **14,172 raw captures**: **12,414 approved / 1,750 rejected / 8 pending**; its original **552** within-100-metre captures are all retained. Historic import counts above describe the original 14 December operation, not the current post-cleanup state. See [maintenance details](../maintenance/README.md) for the verified country boundary, dependency checks, private recovery backup and footprint refresh. Source CSVs remain unchanged; reapplying source data after a reset must account for this separate cleanup decision.
