// Explicit dev-only maintenance, SELECT scope -> private backup -> rehearsal/apply.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const projectId = '3d4e2244-b6bc-4b57-878f-065b62689903';
const organizationId = 'a7030f40-e681-4c86-9bbb-0d3a538b67d7';
async function narrow(
  pool,
  backupFile,
  apply = false,
  expectedSelectionHash = null,
  validatedBackupFile = null,
) {
  const db = await pool.connect(),
    archive = {
      action: 'narrow-legacy-matching-sample',
      actor: 'Sebastian via Codex',
      environment: 'verified-dev',
      at: new Date().toISOString(),
      projectId,
      organizationId,
      rule: {
        radiusMetres: 10,
        calendarMonthsStrictlyGreaterThan: 6,
        partners:
          'active approved captures in this project; retain both endpoints',
      },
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
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SET LOCAL statement_timeout='60s'");
    await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
      'dev-narrow-matching-sample:' + projectId,
    ]);
    const project = (
      await db.query(
        'SELECT p.id,p.organization_id,p.name FROM stakeholder.project p JOIN stakeholder.stakeholder o ON o.id=p.organization_id AND o.active WHERE p.id=$1 FOR UPDATE OF p',
        [projectId],
      )
    ).rows[0];
    assert.equal(
      project?.organization_id,
      organizationId,
      'Unexpected project owner',
    );
    assert.equal(project.name, 'Legacy sample · Tree 33223');
    // Stop concurrent writes while selecting pairs and dependency-checking; short lock timeout refuses active workloads.
    await db.query(
      'LOCK TABLE field_data.session,field_data.raw_capture,treetracker.capture,treetracker.tree,treetracker.capture_matching_event,contracts.contract_capture,wallet.token IN SHARE ROW EXCLUSIVE MODE',
    );
    await db.query(
      `CREATE TEMP TABLE matching_sample ON COMMIT DROP AS
      SELECT c.id,c.captured_at,c.estimated_geographic_location AS point
      FROM treetracker.capture c JOIN field_data.raw_capture r ON r.id=c.id AND r.status='approved'
      JOIN field_data.session s ON s.id=c.session_id
      WHERE s.project_id=$1 AND c.planting_organization_id=$2 AND c.status='active'
        AND c.estimated_geographic_location IS NOT NULL AND c.captured_at IS NOT NULL`,
      [projectId, organizationId],
    );
    await db.query('CREATE INDEX ON matching_sample USING gist(point)');
    await db.query('ANALYZE matching_sample');
    await db.query(`CREATE TEMP TABLE matching_keep ON COMMIT DROP AS SELECT a.id FROM matching_sample a
      WHERE EXISTS(SELECT 1 FROM matching_sample b WHERE b.id<>a.id AND ST_DWithin(a.point,b.point,10)
        AND (b.captured_at>a.captured_at+interval '6 months' OR a.captured_at>b.captured_at+interval '6 months'))`);
    await db.query('CREATE UNIQUE INDEX ON matching_keep(id)');
    archive.retained = (
      await db.query('SELECT count(*)::int n FROM matching_keep')
    ).rows[0].n;
    assert(
      archive.retained > 0,
      'No qualifying pairs; refusing empty project cleanup',
    );
    await db.query(
      'CREATE TEMP TABLE cleanup_capture_ids(id uuid primary key) ON COMMIT DROP',
    );
    await db.query(
      `INSERT INTO cleanup_capture_ids
      SELECT r.id FROM field_data.raw_capture r JOIN field_data.session s ON s.id=r.session_id WHERE s.project_id=$1 AND r.id NOT IN(SELECT id FROM matching_keep)
      UNION SELECT c.id FROM treetracker.capture c JOIN field_data.session s ON s.id=c.session_id WHERE s.project_id=$1 AND c.id NOT IN(SELECT id FROM matching_keep)`,
      [projectId],
    );
    const selectedIds = (
      await db.query('SELECT id FROM cleanup_capture_ids ORDER BY id')
    ).rows.map((r) => r.id);
    archive.selectionSha256 = createHash('sha256')
      .update(JSON.stringify(selectedIds))
      .digest('hex');
    if (apply)
      assert.equal(
        archive.selectionSha256,
        expectedSelectionHash,
        'Selection changed since rehearsal; repeat the rehearsal',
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
      'A selected tree has retained history; reconcile it before cleanup',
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
    archive.recoverySnapshotSha256 = createHash('sha256')
      .update(JSON.stringify(archive.tables))
      .digest('hex');
    let reusable = false;
    if (validatedBackupFile) {
      const previous = JSON.parse(fs.readFileSync(validatedBackupFile));
      const proof = JSON.parse(
        fs.readFileSync(validatedBackupFile + '.types-checked.json'),
      );
      assert.equal(
        proof.backupSha256,
        createHash('sha256')
          .update(fs.readFileSync(validatedBackupFile))
          .digest('hex'),
        'Type validation backup changed',
      );
      assert.equal(
        proof.typeValidationComplete,
        true,
        'Recovery type validation is incomplete',
      );
      assert.equal(previous.action, archive.action);
      assert.equal(previous.projectId, projectId);
      assert.equal(previous.selectionSha256, archive.selectionSha256);
      reusable =
        createHash('sha256')
          .update(JSON.stringify(previous.tables))
          .digest('hex') === archive.recoverySnapshotSha256;
      if (apply)
        assert(
          reusable,
          'Affected data changed since rehearsal; repeat it before applying',
        );
      if (reusable) archive.typeValidationReusedFrom = validatedBackupFile;
    }
    if (reusable)
      console.log(
        'Recovery snapshot is byte-equivalent to the type-checked rehearsal; reusing that validation.',
      );
    else {
      // Decode exact client-serialized snapshots in bounded chunks, including EWKB geometry.
      // One unbounded jsonb_populate_recordset can exceed the dev server statement limit.
      for (const [table, value] of Object.entries(archive.tables)) {
        for (let offset = 0; offset < value.rows.length; offset += 250) {
          const batch = value.rows.slice(offset, offset + 250);
          const restored = (
            await db.query(
              `select count(*)::int n from jsonb_populate_recordset(null::${table},$1::jsonb)`,
              [JSON.stringify(batch)],
            )
          ).rows[0].n;
          assert.equal(restored, batch.length);
        }
        console.log(
          `Recovery types checked: ${table} (${value.rows.length} rows)`,
        );
      }
    }
    fs.mkdirSync(path.dirname(backupFile), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(backupFile, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(archive));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const proofFile = backupFile + '.types-checked.json';
    fs.writeFileSync(
      proofFile,
      JSON.stringify({
        backupSha256: createHash('sha256')
          .update(fs.readFileSync(backupFile))
          .digest('hex'),
        typeValidationComplete: true,
      }),
      { mode: 0o600, flag: 'wx' },
    );
    async function deleteBounded(table, predicate) {
      let count = 0;
      while (true) {
        const result =
          await db.query(`WITH batch AS (SELECT tableoid,ctid FROM ${table} WHERE ${predicate} LIMIT 500)
          DELETE FROM ${table} t USING batch b WHERE t.tableoid=b.tableoid AND t.ctid=b.ctid`);
        count += result.rowCount;
        if (result.rowCount < 500) break;
      }
      console.log(`Deleted in rehearsal/transaction: ${table} (${count} rows)`);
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
      await deleteBounded(
        table,
        `(${archive.tables[table].where})${table.endsWith('.domain_event') ? " and status='raised'" : ''}`,
      );
    await deleteBounded(
      'treetracker.capture',
      'id in(select id from cleanup_capture_ids)',
    );
    await deleteBounded(
      'treetracker.tree',
      'id in(select id from cleanup_tree_ids)',
    );
    await deleteBounded(
      'field_data.raw_capture',
      'id in(select id from cleanup_capture_ids)',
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
    assert.equal(
      (
        await db.query(
          `SELECT count(*)::int n FROM treetracker.capture c JOIN field_data.session s ON s.id=c.session_id WHERE s.project_id=$1`,
          [projectId],
        )
      ).rows[0].n,
      archive.retained,
    );
    await db.query(
      `CREATE TEMP TABLE matching_remaining ON COMMIT DROP AS SELECT c.id,c.captured_at,c.estimated_geographic_location point
      FROM treetracker.capture c JOIN field_data.session s ON s.id=c.session_id WHERE s.project_id=$1`,
      [projectId],
    );
    await db.query('CREATE INDEX ON matching_remaining USING gist(point)');
    await db.query('ANALYZE matching_remaining');
    assert.equal(
      (
        await db.query(`SELECT 1 FROM matching_remaining a WHERE NOT EXISTS(SELECT 1 FROM matching_remaining b
      WHERE b.id<>a.id AND ST_DWithin(a.point,b.point,10)
      AND (b.captured_at>a.captured_at+interval '6 months' OR a.captured_at>b.captured_at+interval '6 months')) LIMIT 1`)
      ).rowCount,
      0,
      'A retained capture lost its qualifying partner',
    );
    await db.query(apply ? 'COMMIT' : 'ROLLBACK');
    const result = {
      ...archive.counts,
      retained: archive.retained,
      selectionSha256: archive.selectionSha256,
      committed: apply,
      backupFile,
    };
    fs.writeFileSync(
      backupFile + '.result.json',
      JSON.stringify({
        ...result,
        projectId,
        rule: archive.rule,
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
module.exports = { narrow };
