// Dev-only import. Credentials and prepared source data are supplied externally.
// Defaults to a rollback rehearsal. Never overwrites existing business records.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const batch = 'legacy-radius-33223-20261214-v1';
const org = 'a7030f40-e681-4c86-9bbb-0d3a538b67d7';
function id(key) {
  const h = createHash('sha256')
    .update(batch + ':' + key)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(
    17,
    20,
  )}-${h.slice(20, 32)}`;
}
async function run(pool, data, apply = false) {
  assert.equal(data.batch, batch);
  assert.equal(data.organization_id, org);
  assert(data.captures.length > 0 && data.captures.length <= 50000);
  assert.equal(
    data.captures.length,
    new Set(data.captures.map((r) => r.id)).size,
  );
  assert.equal(
    data.captures.length,
    new Set(data.captures.map((r) => r.reference_id)).size,
  );
  assert(
    data.captures.every(
      (r) =>
        r.reference_id < 0 &&
        ['approved', 'rejected', 'unprocessed'].includes(r.status),
    ),
  );
  const db = await pool.connect();
  let stage = 'identity and staging';
  try {
    const identity = (
      await db.query(
        'select current_database() db,inet_server_addr()::text server',
      )
    ).rows[0];
    assert.equal(identity.db, 'treetracker');
    assert.equal(
      identity.server,
      '64.227.49.124/32',
      'Only verified dev is allowed',
    );
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout='3s'");
    await db.query("SET LOCAL statement_timeout='60s'");
    await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
      batch,
    ]);
    const owner = (
      await db.query(
        "select org_name from stakeholder.stakeholder where id=$1 and active and lower(type)='organization'",
        [org],
      )
    ).rows[0];
    assert.equal(owner?.org_name, '00ESEA');
    assert.equal(
      (
        await db.query(
          'select 1 from stakeholder.project where id=$1 or (organization_id=$2 and code=$3)',
          [data.project_id, org, data.project_code],
        )
      ).rowCount,
      0,
      'Import/project already exists; never overwrite later edits',
    );
    const definition = `id uuid,reference_id bigint,source_key text,image_url text,raw_image_url text,lat numeric,lon numeric,raw_lat numeric,raw_lon numeric,gps_accuracy numeric,processed_gps_accuracy smallint,note text,status text,source_rejection_reason text,session_id uuid,grower_id uuid,device_id uuid,captured_at timestamptz,created_at timestamptz,metadata jsonb,audit_id uuid,request_id uuid,request_hash text`;
    await db.query(
      `create temp table import_capture_rows on commit drop as select * from jsonb_to_recordset('[]'::jsonb) r(${definition})`,
    );
    for (let offset = 0; offset < data.captures.length; offset += 1000) {
      const chunk = data.captures.slice(offset, offset + 1000).map((r) => ({
        ...r,
        audit_id: id('approval:' + r.id),
        request_id: id('approval-request:' + r.id),
        request_hash: createHash('sha256')
          .update(batch + ':' + r.source_key)
          .digest('hex'),
      }));
      await db.query(
        `insert into import_capture_rows select * from jsonb_to_recordset($1::jsonb) r(${definition})`,
        [JSON.stringify(chunk)],
      );
    }
    stage = 'capture collision checks';
    await db.query(
      'create unique index on import_capture_rows(id); create unique index on import_capture_rows(reference_id); analyze import_capture_rows',
    );
    console.log('Prepared import staging table');
    assert.equal(
      (
        await db.query(
          'select 1 from field_data.raw_capture where reference_id between $1 and $2 limit 1',
          [
            Math.min(...data.captures.map((r) => r.reference_id)),
            Math.max(...data.captures.map((r) => r.reference_id)),
          ],
        )
      ).rowCount,
      0,
      'Raw capture identity collision',
    );
    assert.equal(
      (
        await db.query(
          'select 1 from treetracker.capture where reference_id between $1 and $2 limit 1',
          [
            Math.min(...data.captures.map((r) => r.reference_id)),
            Math.max(...data.captures.map((r) => r.reference_id)),
          ],
        )
      ).rowCount,
      0,
      'Processed capture identity collision',
    );
    stage = 'project and identity records';
    console.log('Import stage: ' + stage);
    const first = data.captures.map((r) => r.captured_at).sort()[0];
    await db.query(
      `insert into stakeholder.project(id,organization_id,code,name,description,starts_on) values($1,$2,$3,$4,$5,$6::timestamptz::date)`,
      [
        data.project_id,
        org,
        data.project_code,
        data.project_name,
        `Imported real capture sample around legacy tree 33223; complete source batches included. Original capture dates/locations and review status retained. Source upload batches are NOT confirmed tracking sessions: missing start times, multi-year spans and mixed growers are recorded as provenance; mixed batches split per grower. All assigned to 00ESEA by user request. No physical tree matches inferred. Batch: ${batch}`,
        first,
      ],
    );
    await db.query(
      `insert into treetracker.grower_account(id,wallet,organization_id,first_name,last_name,image_url,first_registration_at,lat,lon,bulk_pack_file_name,about)
   select id,wallet,$2,first_name,last_name,'',registered_at,lat,lon,$3::text,'Anonymized legacy planter '||source_id||'; registration provenance: '||registration_provenance||'; '||$3::text
   from jsonb_to_recordset($1::jsonb) r(id uuid,wallet text,first_name text,last_name text,registered_at timestamptz,lat numeric,lon numeric,source_id text,registration_provenance text)`,
      [JSON.stringify(data.growers), org, batch],
    );
    const memberships = data.growers.map((g) => ({
      id: id('member:' + g.id),
      grower: g.id,
    }));
    await db.query(
      `insert into treetracker.grower_account_org(id,grower_account_id,organization_id) select id,grower,$2 from jsonb_to_recordset($1::jsonb) r(id uuid,grower uuid)`,
      [JSON.stringify(memberships), org],
    );
    await db.query(
      `insert into stakeholder.project_grower(project_id,grower_account_id) select $2,id from jsonb_to_recordset($1::jsonb) r(id uuid)`,
      [JSON.stringify(data.growers), data.project_id],
    );
    await db.query(
      `insert into field_data.device_configuration(id,device_identifier,brand,model,device,serial,hardware,manufacturer,app_build,app_version,os_version,sdk_version,logged_at,bulk_pack_file_name)
   select id,device_identifier,'not exported','not exported','imported source device','anonymized','not exported','not exported',app_build,app_version,os_version,'not exported',logged_at,$2 from jsonb_to_recordset($1::jsonb) r(id uuid,device_identifier text,app_build text,app_version text,os_version text,logged_at timestamptz)`,
      [JSON.stringify(data.devices), batch],
    );
    await db.query(
      `insert into field_data.wallet_registration(id,wallet,user_photo_url,grower_account_id,first_name,last_name,lat,lon,registered_at,bulk_pack_file_name)
   select id,wallet,'',grower_id,first_name,last_name,lat,lon,registered_at,$2 from jsonb_to_recordset($1::jsonb) r(id uuid,wallet text,grower_id uuid,first_name text,last_name text,lat numeric,lon numeric,registered_at timestamptz)`,
      [JSON.stringify(data.wallets), batch],
    );
    await db.query(
      `insert into field_data.session(id,device_configuration_id,originating_wallet_registration_id,target_wallet,organization,organization_id,project_id,start_time,created_at,processed_at,re_tracking,bulk_pack_file_name)
   select id,device_id,wallet_id,wallet,'00ESEA',$2,$3,start_at,created_at,processed_at,re_tracking,$4 from jsonb_to_recordset($1::jsonb) r(id uuid,device_id uuid,wallet_id uuid,wallet text,start_at timestamptz,created_at timestamptz,processed_at timestamptz,re_tracking boolean)`,
      [JSON.stringify(data.sessions), org, data.project_id, batch],
    );
    stage = 'raw captures';
    console.log('Import stage: ' + stage);
    await db.query(
      `insert into field_data.raw_capture(id,reference_id,image_url,lat,lon,gps_accuracy,note,extra_attributes,status,rejection_reason,captured_at,created_at,updated_at,session_id,bulk_pack_file_name)
   select id,reference_id,raw_image_url,raw_lat,raw_lon,gps_accuracy,note,metadata,status,source_rejection_reason,captured_at,created_at,transaction_timestamp(),session_id,$1 from import_capture_rows`,
      [batch],
    );
    stage = 'approved captures';
    console.log('Import stage: ' + stage);
    await db.query(
      `insert into treetracker.capture(id,reference_id,image_url,lat,lon,gps_accuracy,note,attributes,domain_specific_data,estimated_geographic_location,estimated_geometric_location,device_configuration_id,session_id,grower_account_id,planting_organization_id,captured_at,updated_at,token_issued)
   select id,reference_id,image_url,lat,lon,processed_gps_accuracy,note,metadata,NULL,ST_SetSRID(ST_MakePoint(lon::float8,lat::float8),4326)::geography,ST_SetSRID(ST_MakePoint(lon::float8,lat::float8),4326),device_id,session_id,grower_id,$1,captured_at,transaction_timestamp(),false from import_capture_rows where status='approved'`,
      [org],
    );
    stage = 'review import audit';
    console.log('Import stage: ' + stage);
    await db.query(
      `insert into field_data.capture_verification(id,request_id,request_hash,capture_id,organization_id,reviewer_id,decision,rejection_reason,annotations,previous_updated_at)
   select audit_id,request_id,request_hash,id,$1,$2,status,case when status='rejected' then coalesce(nullif(btrim(source_rejection_reason),''),'Imported rejected status; source rejection reason unavailable') else null end,
   jsonb_build_object('event_kind','imported_source_review_snapshot','import_batch',$3::text,'actor','dev sample importer, not original verifier','original_reviewer','unknown','original_review_time','unknown','original_rejection_reason',source_rejection_reason),created_at from import_capture_rows where status in ('approved','rejected')`,
      [org, id('import-system'), batch],
    );
    stage = 'session hulls';
    console.log('Import stage: ' + stage);
    await db.query(`create temp table import_hulls on commit drop as select session_id,ST_ConvexHull(ST_Collect(point)) hull from (
   select session_id,ST_SetSRID(ST_MakePoint(raw_lon::float8,raw_lat::float8),4326) point from import_capture_rows
   union all select session_id,estimated_geometric_location from treetracker.capture where id in (select id from import_capture_rows)) x group by session_id`);
    const segments = data.sessions.map((s) => ({
      id: id('segment:' + s.id),
      session: s.id,
      start: s.start_at,
      end: s.end_at,
    }));
    await db.query(
      `insert into field_data.session_segment(id,session_id,starts_at,ends_at,processed_at,created_at,convex_hull)
   select r.id,r.session,r.start,r."end",transaction_timestamp(),transaction_timestamp(),h.hull from jsonb_to_recordset($1::jsonb) r(id uuid,session uuid,start timestamptz,"end" timestamptz) join import_hulls h on h.session_id=r.session where ST_GeometryType(h.hull)='ST_Polygon'`,
      [JSON.stringify(segments)],
    );
    await db.query(
      `update field_data.raw_capture r set session_segment_id=s.id from field_data.session_segment s where r.id in (select id from import_capture_rows) and s.session_id=r.session_id`,
    );
    stage = 'import consistency checks';
    console.log('Import stage: ' + stage);
    const counts = (
      await db.query(
        `select count(*)::int captures,count(*) filter(where status='approved')::int approved,count(*) filter(where status='rejected')::int rejected,count(*) filter(where status='unprocessed')::int pending from field_data.raw_capture where id in(select id from import_capture_rows)`,
      )
    ).rows[0];
    assert.deepEqual(counts, {
      captures: data.stats.captures,
      approved: data.stats.statuses.approved || 0,
      rejected: data.stats.statuses.rejected || 0,
      pending: data.stats.statuses.unprocessed || 0,
    });
    assert.equal(
      (
        await db.query(
          `select count(*)::int n from treetracker.capture where id in(select id from import_capture_rows)`,
        )
      ).rows[0].n,
      counts.approved,
    );
    assert.equal(
      (
        await db.query(
          `select 1 from field_data.raw_capture r join import_capture_rows i on i.id=r.id where r.captured_at<>i.captured_at or r.lat<>i.raw_lat or r.lon<>i.raw_lon or r.image_url<>i.raw_image_url or r.status<>i.status limit 1`,
        )
      ).rowCount,
      0,
      'Raw source fields changed',
    );
    assert.equal(
      (
        await db.query(
          `select 1 from treetracker.capture c join import_capture_rows i on i.id=c.id where c.captured_at<>i.captured_at or c.lat<>i.lat or c.lon<>i.lon or c.image_url<>i.image_url or c.tree_id is not null or c.token_id is not null or coalesce(c.token_issued,false) limit 1`,
        )
      ).rowCount,
      0,
      'Processed source fields or tree/token identity changed',
    );
    assert.equal(
      (
        await db.query(
          `select 1 from field_data.raw_capture r join import_capture_rows i on i.id=r.id join field_data.session s on s.id=r.session_id join field_data.wallet_registration w on w.id=s.originating_wallet_registration_id join stakeholder.project p on p.id=s.project_id where s.organization_id<>$1::text or p.organization_id<>$1::uuid or w.grower_account_id<>i.grower_id limit 1`,
          [org],
        )
      ).rowCount,
      0,
      'Incorrect session/grower/organization scope',
    );
    assert.equal(
      (
        await db.query(
          `select 1 from field_data.raw_capture r join import_capture_rows i on i.id=r.id join field_data.session_segment s on s.id=r.session_segment_id where r.captured_at<s.starts_at or r.captured_at>s.ends_at or not ST_Covers(s.convex_hull,ST_SetSRID(ST_MakePoint(r.lon::float8,r.lat::float8),4326)) limit 1`,
        )
      ).rowCount,
      0,
      'Segment timing or hull is inconsistent',
    );
    const result = {
      batch,
      committed: apply,
      organization: owner.org_name,
      projectId: data.project_id,
      projectName: data.project_name,
      growers: data.growers.length,
      sourceBatches: data.stats.source_sessions,
      importedGrowerBatches: data.sessions.length,
      ...counts,
      physicalTreeMatchesInferred: 0,
    };
    await db.query(apply ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    e.message = stage + ': ' + e.message;
    throw e;
  } finally {
    db.release();
  }
}
module.exports = { run, batch };
