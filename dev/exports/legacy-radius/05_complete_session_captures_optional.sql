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
-- OPTIONAL: also includes captures OUTSIDE 100 m, but only in the selected sessions.
-- All raw captures are retained even if their legacy trees row is missing.
SELECT t.id AS legacy_capture_id, t.uuid AS legacy_capture_uuid,
  t.planter_id AS legacy_planter_id, t.planting_organization_id AS legacy_organization_id,
  t.time_created AS legacy_time_created, t.time_updated AS legacy_time_updated,
  t.lat, t.lon, ST_Y(t.estimated_geometric_location) AS geometry_lat,
  ST_X(t.estimated_geometric_location) AS geometry_lon, t.gps_accuracy, t.image_url, t.active, t.verified, t.approved,
  t.status AS legacy_status, t.rejection_reason, t.species_id AS legacy_species_id,
  t.species AS legacy_species_name, t.note,
  to_jsonb(t)->>'device_identifier' AS legacy_device_identifier,
  to_jsonb(t)->'domain_specific_data' AS domain_specific_data,
  to_jsonb(t)->'images' AS additional_images,
  r.id AS raw_capture_id, r.session_id, r.status AS raw_status,
  r.captured_at AS field_captured_at, r.created_at AS field_created_at,
  n.distance_m, (n.id IS NOT NULL) AS inside_100m,
  r.reference_id AS raw_legacy_reference_id, r.lat AS raw_lat,r.lon AS raw_lon,
  r.image_url AS raw_image_url,
  to_jsonb(r)->>'session_segment_id' AS session_segment_id,
  to_jsonb(r)->'extra_attributes' AS raw_extra_attributes
FROM field_data.raw_capture r JOIN selected_sessions x ON x.session_id=r.session_id
LEFT JOIN public.trees t ON t.id=r.reference_id
LEFT JOIN nearby n ON n.id=t.id
ORDER BY r.session_id,r.captured_at,r.id;
