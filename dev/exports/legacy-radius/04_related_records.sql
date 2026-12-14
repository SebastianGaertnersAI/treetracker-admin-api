-- Read-only SELECT export. Anchor legacy ID 33223; radius 100 metres; all dates/statuses.
WITH anchor AS (
  SELECT COALESCE(
    estimated_geometric_location,
    CASE WHEN lat BETWEEN -90 AND 90 AND lon BETWEEN -180 AND 180
      THEN ST_SetSRID(ST_MakePoint(lon::float8, lat::float8),4326) END
  ) AS geom
  FROM public.trees WHERE id = 33223
), bounds AS (
  SELECT geom::geography AS center,
    ST_Envelope(ST_Buffer(geom::geography,110)::geometry) AS box
  FROM anchor WHERE geom IS NOT NULL
), nearby AS (
  -- Bounding box can use the legacy geometry index; exact distance is in metres.
  SELECT t.id, ST_Distance(t.estimated_geometric_location::geography,b.center) AS distance_m
  FROM public.trees t CROSS JOIN bounds b
  WHERE t.estimated_geometric_location && b.box
    AND ST_DWithin(t.estimated_geometric_location::geography,b.center,100)
  UNION ALL
  -- Retain captures whose geometry is missing but numeric coordinates are usable.
  SELECT t.id, ST_Distance(ST_SetSRID(ST_MakePoint(t.lon::float8,t.lat::float8),4326)::geography,b.center)
  FROM public.trees t CROSS JOIN bounds b
  WHERE t.estimated_geometric_location IS NULL
    AND t.lat BETWEEN -90 AND 90 AND t.lon BETWEEN -180 AND 180
    AND t.lat BETWEEN ST_YMin(b.box) AND ST_YMax(b.box)
    AND t.lon BETWEEN ST_XMin(b.box) AND ST_XMax(b.box)
    AND ST_DWithin(ST_SetSRID(ST_MakePoint(t.lon::float8,t.lat::float8),4326)::geography,b.center,100)
), selected_sessions AS (
  SELECT DISTINCT r.session_id
  FROM nearby n JOIN field_data.raw_capture r ON r.reference_id=n.id
  WHERE r.session_id IS NOT NULL
)
-- One CSV, with record_type and a JSON record. No phone/email/name/photo credentials.
SELECT 'wallet_registration'::text AS record_type, w.id::text AS source_id,
  jsonb_build_object('id',w.id,'grower_account_id',w.grower_account_id,
    'wallet','demo-wallet-'||w.id::text,
    'first_name','Grower','last_name','Demo',
    'registered_at',w.registered_at,'lat',w.lat,'lon',w.lon) AS record
FROM field_data.wallet_registration w
WHERE w.id IN (SELECT s.originating_wallet_registration_id FROM field_data.session s JOIN selected_sessions x ON x.session_id=s.id)
UNION ALL
SELECT 'device_configuration',d.id::text,
  jsonb_build_object('id',d.id,'device_identifier','demo-device-'||d.id::text,
    'app_version',to_jsonb(d)->>'app_version','app_build',to_jsonb(d)->>'app_build',
    'os_version',to_jsonb(d)->>'os_version','logged_at',to_jsonb(d)->>'logged_at')
FROM field_data.device_configuration d
WHERE d.id IN (SELECT s.device_configuration_id FROM field_data.session s JOIN selected_sessions x ON x.session_id=s.id)
UNION ALL
SELECT 'session_segment',seg.id::text,
  jsonb_build_object('id',seg.id,'session_id',seg.session_id,
    'starts_at',seg.starts_at,'ends_at',seg.ends_at)
FROM field_data.session_segment seg JOIN selected_sessions x ON x.session_id=seg.session_id
UNION ALL
SELECT 'tree_attribute',a.id::text,
  jsonb_build_object('id',a.id,'tree_id',a.tree_id,'key',a.key,'value',a.value)
FROM public.tree_attributes a WHERE a.tree_id IN (
 SELECT id FROM nearby
 UNION SELECT r.reference_id FROM field_data.raw_capture r JOIN selected_sessions x ON x.session_id=r.session_id
)
UNION ALL
SELECT 'organization',e.id::text,
  jsonb_build_object('id',e.id,'name',to_jsonb(e)->>'name',
    'stakeholder_uuid',to_jsonb(e)->>'stakeholder_uuid')
FROM public.entity e WHERE e.id IN (
 SELECT t.planting_organization_id FROM public.trees t WHERE t.id IN (
  SELECT id FROM nearby UNION SELECT r.reference_id FROM field_data.raw_capture r JOIN selected_sessions x ON x.session_id=r.session_id)
 UNION
 SELECT p.organization_id FROM public.planter p JOIN public.trees t ON t.planter_id=p.id WHERE t.id IN (
  SELECT id FROM nearby UNION SELECT r.reference_id FROM field_data.raw_capture r JOIN selected_sessions x ON x.session_id=r.session_id)
)
ORDER BY record_type,source_id;
