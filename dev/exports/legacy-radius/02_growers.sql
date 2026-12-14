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
 SELECT DISTINCT r.session_id FROM nearby n JOIN field_data.raw_capture r ON r.reference_id=n.id WHERE r.session_id IS NOT NULL
)
SELECT p.id AS legacy_planter_id,
  'Grower ' || p.id::text AS first_name, 'Demo'::text AS last_name,
  'legacy-grower-' || p.id::text || '@example.invalid' AS demo_wallet,
  p.organization_id AS legacy_organization_id,
  EXISTS(SELECT 1 FROM public.trees t JOIN nearby n ON n.id=t.id WHERE t.planter_id=p.id) AS has_capture_inside_100m,
  to_jsonb(p)->>'time_created' AS source_registration_time
FROM public.planter p
WHERE p.id IN (
 SELECT t.planter_id FROM public.trees t JOIN nearby n ON n.id=t.id
 UNION
 SELECT t.planter_id FROM public.trees t JOIN field_data.raw_capture r ON r.reference_id=t.id JOIN selected_sessions x ON x.session_id=r.session_id
)
ORDER BY p.id;
