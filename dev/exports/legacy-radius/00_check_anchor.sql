-- Read-only SELECT export. Anchor legacy ID 33223; radius 100 metres; all dates/statuses.
-- Check this before exporting. The map link is assumed to use legacy public.trees.id.
SELECT id, time_created, lat, lon, image_url,
  ST_SRID(estimated_geometric_location) AS geometry_srid,
  ST_GeometryType(estimated_geometric_location) AS geometry_type
FROM public.trees WHERE id=33223;

-- Required tables. NULL means that table is absent: stop and share this result.
SELECT to_regclass('public.trees') AS captures,
  to_regclass('public.planter') AS growers,
  to_regclass('field_data.raw_capture') AS raw_captures,
  to_regclass('field_data.session') AS sessions,
  to_regclass('field_data.wallet_registration') AS wallets,
  to_regclass('field_data.device_configuration') AS devices,
  to_regclass('field_data.session_segment') AS segments,
  to_regclass('public.tree_attributes') AS capture_attributes,
  to_regclass('public.entity') AS organizations;
