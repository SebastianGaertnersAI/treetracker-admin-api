# Legacy capture export: 100 m around ID 33223

These are SELECT-only queries for a maintainer to run on the source PostgreSQL/PostGIS database. They do not require agent access, create tables, or modify production. No source credentials belong in this folder.

The centre is **`public.trees.id = 33223`**, assumed from https://map.treetracker.org/trees/33223. Confirm its location/image using `00_check_anchor.sql` before continuing. The map page could not be loaded during preparation, so the ID-to-row correspondence has not been independently verified. Require SRID 4326 for a populated geometry; otherwise share the check result before running the remaining queries.

## Run and return CSVs

In DBeaver, run each file separately against the source database and export its complete result as **UTF-8 CSV with column headers**. Export all result rows, not just the first displayed page. Preserve UUIDs, timestamps and JSON as text; avoid opening/resaving the CSV in Excel.

| File | Export / purpose |
| --- | --- |
| `00_check_anchor.sql` | Inspect the anchor and required tables first. Share results if the anchor is absent, its location is wrong, or a required table is absent. |
| `01_captures_100m.sql` | `captures_100m.csv`: every legacy observation within 100 m, across all dates and review statuses; raw/session links when present. |
| `02_growers.sql` | `growers.csv`: associated legacy planter accounts, including extra growers needed by complete-session exports. Names/wallets are synthetic; phone, email, password fields and mugshots are omitted. |
| `03_sessions.sql` | `sessions.csv`: actual sessions reached through the nearby captures' raw records. Includes counts for the whole session versus the radius. |
| `04_related_records.sql` | `related_records.csv`: linked registration/grower UUIDs, devices, segments, organizations and capture attributes, as `record_type`, `source_id`, `record` JSON. Contact information and hardware serials are omitted. |
| `05_complete_session_captures_optional.sql` | Recommended: `complete_session_captures.csv`. All raw captures in the selected sessions, including observations outside 100 m. `inside_100m` distinguishes the radius subset. This preserves a coherent session timeline. |
| `06_export_summary.sql` | `export_summary.csv`: counts and missing grower/raw/session links. |

Every export is self-contained; no temporary tables or shared editor connection is needed. The `nearby` CTE is repeated deliberately. Do not impose a date, approved-only or active-only filter: older/rejected observations are useful provenance and their actual statuses must be preserved. For a consistent snapshot, export in a single repeatable-read read-only transaction if your export tool keeps the same connection; otherwise avoid source edits during the export window.

## What the relationships mean

- A legacy `public.trees` row is an **observation/capture**, not automatically a distinct physical NDM tree.
- Its grower is `public.planter.id = public.trees.planter_id`.
- Its recorded session is reached through **`field_data.raw_capture.reference_id = public.trees.id`**, then `raw_capture.session_id = field_data.session.id`. This bridge is confirmed in the Field Data legacy-write service. Do not invent a `trees.session_id` join or derive sessions from all activity by the same grower.
- Older captures may predate recorded sessions. They remain in `captures_100m.csv` with NULL raw/session fields; the summary reports these gaps. Synthetic dev sessions can be proposed later and labelled explicitly, rather than presented as source history.
- Full-session export can include captures outside the radius, other growers or other organization allocations. They retain their source IDs; the grower/dependency exports include those relationships. Sessions with no existing legacy tree row retain their raw reference and raw coordinates/image/status in the optional capture export.
- Registration records supply source grower-account UUIDs when recorded. No email/phone matching is required. Their synthetic registration wallet and the synthetic legacy planter wallet are intentionally separate identifiers; resolve identity using capture/session references before importing, not by matching the generated wallet strings.
- Numeric legacy organization/species IDs remain provenance. Import must map them to the correct NDM Stakeholder/project/Herbarium records. Do not move capture ownership based solely on a grower's current organization, copy production payment/token/contract associations, or infer physical-tree matches from proximity.

The 100 m check uses PostGIS **geography in metres**, with a larger geometry bounding box for prefiltering/index use. Captures missing geometry can still qualify via valid lat/lon. The centre observation is included; a missing centre gives an empty result and is caught by the first check. A legacy geometry index improves runtime on large production tables; no new index is created by these scripts.

## Checks performed

All seven files were executed against a temporary, rolled-back fixture in verified dev: 99 m points included, 101 m excluded, missing-geometry fallback, missing links, grower/session closure, optional out-of-radius session observations and related records. These checks do not confirm the current production schema, anchor or permissions. Once CSVs are supplied, inspect their actual contents and prepare an NDM import plan before writing dev data.
