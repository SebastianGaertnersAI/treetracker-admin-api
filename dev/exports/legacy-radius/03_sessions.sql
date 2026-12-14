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
SELECT s.id AS session_id, s.device_configuration_id,
  s.originating_wallet_registration_id,
  -- Keep optional source fields without assuming that newer columns exist.
  to_jsonb(s)->>'start_time' AS start_time,
  s.created_at, to_jsonb(s)->>'processed_at' AS processed_at,
  to_jsonb(s)->>'organization_id' AS source_organization_id,
  to_jsonb(s)->>'organization' AS source_organization_name,
  to_jsonb(s)->>'re_tracking' AS re_tracking,
  (SELECT count(*) FROM field_data.raw_capture r WHERE r.session_id=s.id) AS full_session_capture_count,
  (SELECT count(*) FROM field_data.raw_capture r JOIN nearby n ON n.id=r.reference_id WHERE r.session_id=s.id) AS nearby_capture_count
FROM field_data.session s JOIN selected_sessions x ON x.session_id=s.id
ORDER BY s.created_at,s.id;
