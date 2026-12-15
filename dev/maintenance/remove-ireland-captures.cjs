// Explicit dev-only maintenance, SELECT scope -> private backup -> rehearsal/apply.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const source =
  'https://gisco-services.ec.europa.eu/distribution/v2/countries/distribution/IE-region-01m-4326-2024.geojson';
async function remove(pool, country, backupFile, apply = false) {
  const feature = country.features.find((f) => f.properties?.CNTR_ID === 'IE');
  assert(feature, 'Expected Ireland country boundary');
  const db = await pool.connect(),
    archive = {
      action: 'remove-ireland-captures',
      actor: 'Sebastian via Codex',
      environment: 'verified-dev',
      at: new Date().toISOString(),
      countrySource: source,
      countryGeometrySha256: createHash('sha256')
        .update(JSON.stringify(feature.geometry))
        .digest('hex'),
      committed: false,
      tables: {},
    };
  try {
    const identity = (
      await db.query(
        'select current_database() db,inet_server_addr()::text server',
      )
    ).rows[0];
    assert.equal(identity.db, 'treetracker');
    assert.equal(identity.server, '64.227.49.124/32');
    await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await db.query("SET LOCAL lock_timeout='3s'");
    await db.query("SET LOCAL statement_timeout='60s'");
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('dev-remove-ireland-captures-20261215',0))",
    );
    await db.query(
      `create temp table cleanup_capture_ids(id uuid primary key) on commit drop`,
    );
    await db.query(
      `insert into cleanup_capture_ids with b as(select ST_SetSRID(ST_GeomFromGeoJSON($1),4326) g)
   select id from field_data.raw_capture r cross join b where r.lat between 51.3 and 55.5 and r.lon between -11 and -5.3 and ST_Covers(g,ST_SetSRID(ST_MakePoint(r.lon::float8,r.lat::float8),4326))
   union select id from treetracker.capture c cross join b where c.lat between 51.3 and 55.5 and c.lon between -11 and -5.3 and ST_Covers(g,c.estimated_geometric_location)`,
      [JSON.stringify(feature.geometry)],
    );
    const n = (
      await db.query('select count(*)::int n from cleanup_capture_ids')
    ).rows[0].n;
    if (!n) {
      await db.query('ROLLBACK');
      return { captures: 0, committed: false };
    }
    await db.query(
      'select r.id from field_data.raw_capture r join cleanup_capture_ids i on i.id=r.id for update of r',
    );
    await db.query(
      'select c.id from treetracker.capture c join cleanup_capture_ids i on i.id=c.id for update of c',
    );
    await db.query(
      `create temp table cleanup_tree_ids on commit drop as select distinct tree_id id from treetracker.capture where id in(select id from cleanup_capture_ids) and tree_id is not null`,
    );
    await db.query(
      'select t.id from treetracker.tree t join cleanup_tree_ids i on i.id=t.id for update of t',
    );
    assert.equal(
      (
        await db.query(
          'select 1 from treetracker.capture where tree_id in(select id from cleanup_tree_ids) and id not in(select id from cleanup_capture_ids) limit 1',
        )
      ).rowCount,
      0,
      'A tree has non-Ireland history; reconcile it before cleanup',
    );
    for (const table of ['contracts.contract_capture', 'wallet.token'])
      assert.equal(
        (
          await db.query(
            `select 1 from ${table} where capture_id in(select id from cleanup_capture_ids) limit 1`,
          )
        ).rowCount,
        0,
        'Financial/contract dependency: ' + table,
      );
    assert.equal(
      (
        await db.query(
          'select 1 from treetracker.capture where id in(select id from cleanup_capture_ids) and (token_id is not null or coalesce(token_issued,false)) limit 1',
        )
      ).rowCount,
      0,
      'A selected capture has issued tokens',
    );
    assert.equal(
      (
        await db.query(
          'select 1 from treetracker.capture_matching_event where previous_latest_capture_id in(select id from cleanup_capture_ids) and capture_id not in(select id from cleanup_capture_ids) limit 1',
        )
      ).rowCount,
      0,
      'An unrelated matching audit depends on this history',
    );
    await db.query(
      `create temp table cleanup_session_ids on commit drop as select session_id id from field_data.raw_capture where id in(select id from cleanup_capture_ids) union select session_id from treetracker.capture where id in(select id from cleanup_capture_ids)`,
    );
    await db.query(
      'select s.id from field_data.session s join cleanup_session_ids i on i.id=s.id for update of s',
    );
    await db.query(`create temp table cleanup_segment_hulls on commit drop as select seg.id,ST_ConvexHull(ST_Collect(points.geom)) hull
   from field_data.session_segment seg left join lateral(
    select ST_SetSRID(ST_MakePoint(r.lon::float8,r.lat::float8),4326) geom from field_data.raw_capture r where r.session_segment_id=seg.id and r.id not in(select id from cleanup_capture_ids)
    union all select c.estimated_geometric_location from treetracker.capture c join field_data.raw_capture r on r.id=c.id where r.session_segment_id=seg.id and c.id not in(select id from cleanup_capture_ids)
   ) points on true where seg.session_id in(select id from cleanup_session_ids) group by seg.id`);
    const badSegments =
      "select id from cleanup_segment_hulls where hull is null or ST_GeometryType(hull)<>'ST_Polygon'";
    const events =
      "payload->>'id' in(select id::text from cleanup_capture_ids union select id::text from cleanup_tree_ids) or payload->>'capture_id' in(select id::text from cleanup_capture_ids) or payload->>'latest_capture_id' in(select id::text from cleanup_capture_ids)";
    async function snapshot(table, where) {
      const geo = (
        await db.query(
          `select column_name from information_schema.columns where table_schema=$1 and table_name=$2 and udt_name in('geometry','geography')`,
          table.split('.'),
        )
      ).rows;
      const overrides = geo.map(
        (c) =>
          `jsonb_build_object('${c.column_name}',t."${c.column_name}"::text)`,
      );
      const expression =
        'to_jsonb(t)' + (overrides.length ? '||' + overrides.join('||') : '');
      const rows = (
        await db.query(
          `select ${expression} as record from ${table} t where ${where} for update of t`,
        )
      ).rows.map((r) => r.record);
      archive.tables[table] = { where, rows };
      return rows;
    }
    await snapshot(
      'field_data.raw_capture',
      `id in(select id from cleanup_capture_ids) or session_segment_id in(${badSegments})`,
    );
    await snapshot(
      'treetracker.capture',
      'id in(select id from cleanup_capture_ids)',
    );
    await snapshot(
      'treetracker.tree',
      'id in(select id from cleanup_tree_ids)',
    );
    await snapshot(
      'field_data.capture_verification',
      'capture_id in(select id from cleanup_capture_ids)',
    );
    await snapshot(
      'treetracker.capture_tag',
      'capture_id in(select id from cleanup_capture_ids)',
    );
    await snapshot(
      'treetracker.tree_tag',
      'tree_id in(select id from cleanup_tree_ids)',
    );
    await snapshot(
      'treetracker.capture_matching_event',
      'capture_id in(select id from cleanup_capture_ids) or tree_id in(select id from cleanup_tree_ids)',
    );
    for (const table of [
      'treetracker.domain_event',
      'field_data.domain_event',
    ]) {
      const rows = await snapshot(table, events);
      assert(
        rows.every((r) =>
          ['raised', 'sent', 'published', 'processed'].includes(r.status),
        ),
        'Unknown outbox status; reconcile before cleanup',
      );
    }
    await snapshot(
      'field_data.session',
      'id in(select id from cleanup_session_ids)',
    );
    await snapshot(
      'field_data.session_segment',
      'id in(select id from cleanup_segment_hulls)',
    );
    archive.counts = {
      captures: n,
      rawDeleted: (
        await db.query(
          'select count(*)::int n from field_data.raw_capture where id in(select id from cleanup_capture_ids)',
        )
      ).rows[0].n,
      processedDeleted: archive.tables['treetracker.capture'].rows.length,
      treesDeleted: archive.tables['treetracker.tree'].rows.length,
      affectedSessions: archive.tables['field_data.session'].rows.length,
    };
    // Confirm backup row types round-trip (not just JSON syntax), including EWKB geometry.
    for (const [table, value] of Object.entries(archive.tables))
      if (value.rows.length) {
        const restored = (
          await db.query(
            `select count(*)::int n from jsonb_populate_recordset(null::${table},$1::jsonb)`,
            [JSON.stringify(value.rows)],
          )
        ).rows[0].n;
        assert.equal(restored, value.rows.length);
      }
    fs.mkdirSync(path.dirname(backupFile), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(backupFile, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(archive));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const deletes = [
      'treetracker.capture_matching_event',
      'treetracker.capture_tag',
      'treetracker.tree_tag',
      'field_data.capture_verification',
      'treetracker.domain_event',
      'field_data.domain_event',
    ];
    for (const table of deletes)
      await db.query(
        `delete from ${table} where (${archive.tables[table].where})${
          table.endsWith('.domain_event') ? " and status='raised'" : ''
        }`,
      );
    await db.query(
      'delete from treetracker.capture where id in(select id from cleanup_capture_ids)',
    );
    await db.query(
      'delete from treetracker.tree where id in(select id from cleanup_tree_ids)',
    );
    await db.query(
      'delete from field_data.raw_capture where id in(select id from cleanup_capture_ids)',
    );
    await db.query(
      `update field_data.raw_capture set session_segment_id=null where session_segment_id in(${badSegments})`,
    );
    await db.query(
      `delete from field_data.session_segment where id in(${badSegments})`,
    );
    await db.query(
      `update field_data.session_segment s set convex_hull=h.hull from cleanup_segment_hulls h where h.id=s.id and ST_GeometryType(h.hull)='ST_Polygon'`,
    );
    await db.query(`update field_data.session s set start_time=(select min(r.captured_at) from field_data.raw_capture r where r.session_id=s.id)
   where s.id in(select id from cleanup_session_ids) and s.bulk_pack_file_name like 'legacy-radius-%'`);
    assert.equal(
      (
        await db.query(
          'select 1 from field_data.raw_capture where id in(select id from cleanup_capture_ids) union all select 1 from treetracker.capture where id in(select id from cleanup_capture_ids) limit 1',
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await db.query(
          'select 1 from treetracker.tree where latest_capture_id in(select id from cleanup_capture_ids) limit 1',
        )
      ).rowCount,
      0,
      'A tree still points to a removed observation',
    );
    await db.query(apply ? 'COMMIT' : 'ROLLBACK');
    const result = { ...archive.counts, committed: apply, backupFile };
    fs.writeFileSync(
      backupFile + '.result.json',
      JSON.stringify({
        ...result,
        source,
        countryGeometrySha256: archive.countryGeometrySha256,
      }),
      { mode: 0o600 },
    );
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
module.exports = { remove };
