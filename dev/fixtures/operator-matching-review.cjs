// Five labelled synthetic observations for testing the real operator UI safely.
const assert = require('node:assert/strict'),
  { createHash } = require('node:crypto');
const batch = 'operator-matching-review-20261216-v1',
  org = 'a7030f40-e681-4c86-9bbb-0d3a538b67d7';
function id(key) {
  const h = createHash('sha256')
    .update(batch + ':' + key)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(
    17,
    20,
  )}-${h.slice(20, 32)}`;
}
async function seed(pool, apply = false) {
  const db = await pool.connect();
  try {
    const env = (
      await db.query(
        'select current_database() db,inet_server_addr()::text server',
      )
    ).rows[0];
    assert.equal(env.db, 'treetracker');
    assert.equal(env.server, '64.227.49.124/32');
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout='3s'");
    await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
      batch,
    ]);
    const project = id('project');
    assert.equal(
      (
        await db.query('select 1 from stakeholder.project where id=$1', [
          project,
        ])
      ).rowCount,
      0,
      'Demo already exists; never reset operator decisions',
    );
    const source = (
      await db.query(
        `select s.device_configuration_id,s.originating_wallet_registration_id,w.grower_account_id,w.wallet from field_data.session s join field_data.wallet_registration w on w.id=s.originating_wallet_registration_id where s.id='51f1bbe7-81ec-472e-8e00-ac59baba9c03' and s.organization_id=$1::text`,
        [org],
      )
    ).rows[0];
    assert(
      source,
      'Existing fictional Matching 4 Demo ESEA fixture is required',
    );
    const a = (
      await db.query(
        `select image_url,estimated_geographic_location from treetracker.capture where grower_account_id=$1 and attributes->>'fixture_batch'='synthetic-annual-matching-20261209-v1' and attributes->>'observation'='baseline' order by captured_at,id limit 1`,
        [source.grower_account_id],
      )
    ).rows[0];
    assert(a);
    const b = (
      await db.query(
        `select image_url from treetracker.capture where attributes->>'fixture_batch'='synthetic-matching-distractors-20261210-v1' and image_url<>$1 order by id limit 1`,
        [a.image_url],
      )
    ).rows[0];
    assert(b, 'Visually different demo distractor photo required');
    await db.query(
      `insert into stakeholder.project(id,organization_id,code,name,description,starts_on,target_trees,target_captures) values($1,$2,'DEMO-OPERATOR-MATCH','Demo · Matching workflow check',$3,'2025-12-01',3,5)`,
      [
        project,
        org,
        'Synthetic operator-test controls: register baseline A, compare later A against true A and visibly different B, leave unrelated C for later. Photographs reused; locations and identities are synthetic. ' +
          batch,
      ],
    );
    await db.query(
      "insert into stakeholder.project_grower(project_id,grower_account_id,joined_at) values($1,$2,'2025-12-01')",
      [project, source.grower_account_id],
    );
    const controls = [
      {
        key: 'baseline-a',
        at: '2025-12-12T08:00:00Z',
        group: 'baseline',
        offset_m: 0,
        photo: a.image_url,
      },
      {
        key: 'distractor-b',
        at: '2025-12-12T08:01:00Z',
        group: 'baseline',
        offset_m: 4.5,
        photo: b.image_url,
        tree: id('tree-b'),
      },
      {
        key: 'revisit-a',
        at: '2026-12-12T08:00:00Z',
        group: 'revisit-1',
        offset_m: 1.5,
        photo: a.image_url,
      },
      {
        key: 'revisit-a-followup',
        at: '2026-12-13T08:00:00Z',
        group: 'revisit-2',
        offset_m: 3,
        photo: a.image_url,
      },
      {
        key: 'unrelated-c',
        at: '2026-12-14T08:00:00Z',
        group: 'unrelated',
        offset_m: 30,
        photo: b.image_url,
      },
    ];
    const sessions = [...new Set(controls.map((c) => c.group))].map((group) => {
      const at = controls
        .filter((c) => c.group === group)
        .map((c) => c.at)
        .sort()[0];
      return {
        id: id('session:' + group),
        start: at,
        created: new Date(Date.parse(at) + 3600000).toISOString(),
      };
    });
    await db.query(
      `insert into field_data.session(id,device_configuration_id,originating_wallet_registration_id,target_wallet,organization,organization_id,project_id,start_time,created_at,processed_at,re_tracking,bulk_pack_file_name) select id,$2,$3,$4,'00ESEA',$5,$6,start,created,created,false,$7 from jsonb_to_recordset($1::jsonb) r(id uuid,start timestamptz,created timestamptz)`,
      [
        JSON.stringify(sessions),
        source.device_configuration_id,
        source.originating_wallet_registration_id,
        source.wallet,
        org,
        project,
        batch,
      ],
    );
    const rows = controls.map((c, i) => ({
      id: id(c.key),
      reference_id: -816160000000 - i,
      image_url: c.photo,
      captured_at: c.at,
      session_id: id('session:' + c.group),
      offset_m: c.offset_m,
      tree_id: c.tree || null,
      metadata: {
        synthetic: true,
        fixture_batch: batch,
        control: c.key,
        expected_physical_tree:
          c.key === 'distractor-b' ? 'B' : c.key === 'unrelated-c' ? 'C' : 'A',
        photo_is_reused: true,
      },
    }));
    const input = `jsonb_to_recordset($1::jsonb) r(id uuid,reference_id bigint,image_url text,captured_at timestamptz,session_id uuid,offset_m float8,tree_id uuid,metadata jsonb)`;
    await db.query(
      `insert into field_data.raw_capture(id,reference_id,image_url,lat,lon,gps_accuracy,note,status,captured_at,created_at,updated_at,session_id,extra_attributes,bulk_pack_file_name) select r.id,r.reference_id,r.image_url,ST_Y(p::geometry),ST_X(p::geometry),4,'Synthetic operator workflow control','approved',r.captured_at,r.captured_at+interval '1 hour',r.captured_at+interval '2 hours',r.session_id,r.metadata,$3 from ${input} cross join lateral(select ST_Project(ST_Project($2::geography,1000,0),r.offset_m,pi()/2) p) geo`,
      [JSON.stringify(rows), a.estimated_geographic_location, batch],
    );
    await db.query(
      `insert into treetracker.capture(id,reference_id,image_url,lat,lon,gps_accuracy,note,attributes,estimated_geographic_location,estimated_geometric_location,device_configuration_id,session_id,grower_account_id,planting_organization_id,captured_at,updated_at) select r.id,r.reference_id,r.image_url,r.lat,r.lon,r.gps_accuracy,r.note,r.extra_attributes,ST_SetSRID(ST_MakePoint(r.lon::float8,r.lat::float8),4326)::geography,ST_SetSRID(ST_MakePoint(r.lon::float8,r.lat::float8),4326),$2,r.session_id,$3,$4,r.captured_at,r.updated_at from field_data.raw_capture r where r.bulk_pack_file_name=$1`,
      [batch, source.device_configuration_id, source.grower_account_id, org],
    );
    const baseline = rows.find((c) => c.tree_id);
    await db.query(
      `insert into treetracker.tree(id,latest_capture_id,image_url,lat,lon,estimated_geographic_location,estimated_geometric_location,created_at,updated_at,attributes) select $2,id,image_url,lat,lon,estimated_geographic_location,estimated_geometric_location,captured_at,updated_at,attributes from treetracker.capture where id=$1`,
      [baseline.id, baseline.tree_id],
    );
    await db.query('update treetracker.capture set tree_id=$2 where id=$1', [
      baseline.id,
      baseline.tree_id,
    ]);
    const audits = rows.map((r) => ({
      id: id('audit:' + r.id),
      request: id('request:' + r.id),
      capture: r.id,
      hash: createHash('sha256')
        .update(batch + r.id)
        .digest('hex'),
    }));
    await db.query(
      `insert into field_data.capture_verification(id,request_id,request_hash,capture_id,organization_id,reviewer_id,decision,annotations,previous_updated_at,created_at) select a.id,a.request,a.hash,r.id,$2,$3,'approved',jsonb_build_object('synthetic',true,'fixture_batch',$4::text,'actor','synthetic fixture generator'),r.created_at,r.updated_at from jsonb_to_recordset($1::jsonb) a(id uuid,request uuid,capture uuid,hash text) join field_data.raw_capture r on r.id=a.capture`,
      [JSON.stringify(audits), org, id('synthetic-reviewer'), batch],
    );
    const targets = (
      await db.query(
        `select c.id,count(t.id)::int candidates from treetracker.capture c left join treetracker.tree t on t.id=$2 and ST_DWithin(t.estimated_geographic_location,c.estimated_geographic_location,6) and t.created_at+interval '30 days'<=c.captured_at where c.id=any($1::uuid[]) group by c.id`,
        [rows.map((r) => r.id), baseline.tree_id],
      )
    ).rows;
    assert.equal(targets.find((t) => t.id === id('baseline-a')).candidates, 0);
    assert.equal(targets.find((t) => t.id === id('revisit-a')).candidates, 1);
    assert.equal(targets.find((t) => t.id === id('unrelated-c')).candidates, 0);
    await db.query(apply ? 'COMMIT' : 'ROLLBACK');
    return {
      batch,
      committed: apply,
      projectId: project,
      projectName: 'Demo · Matching workflow check',
      baselineCaptureId: id('baseline-a'),
      revisitCaptureId: id('revisit-a'),
      followupCaptureId: id('revisit-a-followup'),
      captures: 5,
      sessions: sessions.length,
    };
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
module.exports = { seed };
