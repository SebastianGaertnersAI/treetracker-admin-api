// Explicit verified-dev transaction fixture. Supply DATABASE_URL and PGSSLROOTCERT externally. Always rolls back.
const { randomUUID, randomInt } = require('crypto'),
  assert = require('assert/strict'),
  pool = require('../../dist/domain/router').createDomainPool(),
  { MatchingContext } = require(
    process.env.MATCHING_WORKFLOWS_PATH + '/context',
  ),
  flow = require(process.env.MATCHING_WORKFLOWS_PATH + '/workflows');
const { AdminDomainService } = require('../../dist/domain/service');
const {
  verifyCaptures,
  registerFirstObservations,
  verificationQueue,
} = require('../../dist/domain/verification');
(async () => {
  const db = await pool.connect();
  try {
    const ident = (
      await db.query(
        'select current_database() db,inet_server_addr()::text server',
      )
    ).rows[0];
    assert.equal(ident.db, 'treetracker');
    assert.equal(ident.server, '64.227.49.124/32');
    await db.query('BEGIN');
    const org = 'ae7faf5d-46e2-4944-a6f9-5e65986b2e03',
      project = randomUUID(),
      foreignProject = randomUUID(),
      grower = randomUUID(),
      wallet = randomUUID(),
      device = (
        await db.query('select id from field_data.device_configuration limit 1')
      ).rows[0].id;
    for (const p of [project, foreignProject])
      await db.query(
        'insert into stakeholder.project(id,organization_id,code,name) values($1,$2,$3,$3)',
        [p, org, 'fixture-' + p],
      );
    await db.query(
      "insert into treetracker.grower_account(id,wallet,first_name,image_url,first_registration_at) values($1,$2,'Matching rollback fixture','https://example.org/image.jpg',now())",
      [grower, 'fixture-' + grower],
    );
    await db.query(
      "insert into field_data.wallet_registration(id,wallet,user_photo_url,grower_account_id,first_name,last_name,lat,lon,registered_at) values($1,$2,'https://example.org/image.jpg',$3,'Matching','fixture',-5,39,now())",
      [wallet, 'fixture-' + wallet, grower],
    );
    let seq = 0;
    async function capture({
      age = 1,
      lat = -5,
      lon = 39,
      p = project,
      tree = null,
      approved = true,
    } = {}) {
      const session = randomUUID(),
        id = randomUUID(),
        ref = randomInt(100000000, 900000000);
      await db.query(
        "insert into field_data.session(id,device_configuration_id,originating_wallet_registration_id,organization_id,project_id,start_time) values($1,$2,$3,$4,$5,now()-($6::int*interval'1 day'))",
        [session, device, wallet, org, p, age],
      );
      await db.query(
        "insert into field_data.raw_capture(id,reference_id,image_url,lat,lon,status,captured_at,created_at,updated_at,session_id) values($1,$2,'https://example.org/image.jpg',$3,$4,$5,now()-($6::int*interval '1 day')+($8::int*interval '1 second'),now(),now(),$7)",
        [
          id,
          ref,
          lat,
          lon,
          approved ? 'approved' : 'unprocessed',
          age,
          session,
          seq++,
        ],
      );
      await db.query(
        'insert into treetracker.capture(id,reference_id,image_url,lat,lon,estimated_geographic_location,estimated_geometric_location,session_id,device_configuration_id,grower_account_id,planting_organization_id,captured_at,updated_at,tree_id) select id,reference_id,image_url,lat,lon,ST_SetSRID(ST_MakePoint(lon::float8,lat::float8),4326)::geography,ST_SetSRID(ST_MakePoint(lon::float8,lat::float8),4326),session_id,$2,$3,$4,captured_at,clock_timestamp(),$5 from field_data.raw_capture where id=$1',
        [id, device, grower, org, tree],
      );
      return id;
    }
    let n = 0,
      sp;
    const wrapped = {
        release() {},
        query(sql, args) {
          if (sql === 'BEGIN') {
            sp = 'match_' + ++n;
            return db.query('SAVEPOINT ' + sp);
          }
          if (sql === 'COMMIT') return db.query('RELEASE SAVEPOINT ' + sp);
          if (sql === 'ROLLBACK')
            return db.query('ROLLBACK TO SAVEPOINT ' + sp);
          return db.query(sql, args);
        },
      },
      context = new MatchingContext({
        query: db.query.bind(db),
        connect: async () => wrapped,
      }),
      req = {
        user: {
          id: randomUUID(),
          policy: { policies: [{ name: 'greenstand-admin' }] },
        },
      };

    const service = new AdminDomainService({
      query: db.query.bind(db),
      connect: async () => wrapped,
    });
    req.headers = { authorization: 'Bearer rollback-fixture' };
    const sourceIds = [
      await capture({ age: 2 }),
      await capture({ age: 1 }),
      await capture({ age: 0 }),
    ];
    await db.query('DELETE FROM treetracker.capture WHERE id=ANY($1::uuid[])', [
      sourceIds,
    ]);
    await db.query(
      "UPDATE field_data.raw_capture SET status='unprocessed' WHERE id=ANY($1::uuid[])",
      [sourceIds],
    );
    const inputRows = (
      await db.query(
        'SELECT id,updated_at::text FROM field_data.raw_capture WHERE id=ANY($1::uuid[])',
        [sourceIds],
      )
    ).rows;
    const versioned = (i) => inputRows.find((r) => r.id === sourceIds[i]);
    const command = {
      organizationId: org,
      requestId: randomUUID(),
      decision: 'approved',
      morphology: 'seedling',
      age: 2,
      captures: [{ ...versioned(0), first_observation: true }, versioned(1)],
    };
    const originalFetch = global.fetch;
    const oldUrl = process.env.MATCHING_SERVICE_URL;
    process.env.MATCHING_SERVICE_URL = 'http://127.0.0.1:39999';
    let offline = true;
    global.fetch = async (url, options) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/capabilities'))
        return {
          ok: true,
          json: async () => ({ firstObservationRegistration: true }),
        };
      assert(pathname.endsWith('/first-observations'));
      if (offline) throw new Error('Simulated owner outage');
      const result = await flow.firstObservations(
        context,
        req,
        JSON.parse(options.body),
      );
      return { ok: true, json: async () => result };
    };
    try {
      // Approval succeeds even if owner registration subsequently fails; intent survives.
      const approved = await verifyCaptures(service, req, command);
      assert.equal(approved.reviewed, 2);
      assert.equal(approved.first_observations.pending, 1);
      assert.equal(
        (
          await db.query(
            'SELECT tree_id FROM treetracker.capture WHERE id=$1',
            [sourceIds[0]],
          )
        ).rows[0].tree_id,
        null,
      );
      const audits = (
        await db.query(
          'SELECT capture_id,annotations FROM field_data.capture_verification WHERE request_id=$1',
          [command.requestId],
        )
      ).rows;
      assert.equal(
        audits.find((r) => r.capture_id === sourceIds[0]).annotations
          .first_observation,
        true,
      );
      assert(
        audits.find((r) => r.capture_id === sourceIds[0]).annotations
          .first_observation_capture_version,
      );
      assert.equal(
        audits.find((r) => r.capture_id === sourceIds[1]).annotations
          .first_observation,
        undefined,
      );
      const queued = await verificationQueue(service, req, {
        organizationId: org,
        status: 'approved',
        size: 100,
      });
      assert(
        queued.rows.some(
          (r) =>
            r.id === sourceIds[0] &&
            r.first_observation_request_id === command.requestId,
        ),
      );
      // Rejection ignores the new-tree flag and creates no processed capture/tree.
      const rejectedId = randomUUID();
      await verifyCaptures(service, req, {
        organizationId: org,
        requestId: rejectedId,
        decision: 'rejected',
        rejection_reason: 'Duplicate photo',
        captures: [{ ...versioned(2), first_observation: true }],
      });
      assert.equal(
        (
          await db.query('SELECT id FROM treetracker.capture WHERE id=$1', [
            sourceIds[2],
          ])
        ).rowCount,
        0,
      );
      await assert.rejects(
        flow.firstObservations(context, req, {
          organizationId: org,
          verificationRequestId: rejectedId,
        }),
        (e) => e.statusCode === 404,
      );
      // Retrying registration uses persisted intent and never re-approves anything.
      offline = false;
      const registered = await registerFirstObservations(
        service,
        req,
        command.requestId,
        org,
      );
      assert.deepEqual(
        [registered.requested, registered.registered, registered.pending],
        [1, 1, 0],
      );
      const captureRow = (
        await db.query(
          'SELECT c.tree_id,t.age FROM treetracker.capture c JOIN treetracker.tree t ON t.id=c.tree_id WHERE c.id=$1',
          [sourceIds[0]],
        )
      ).rows[0];
      assert(captureRow.tree_id);
      assert.equal(captureRow.age, 2);
      assert.equal(
        (
          await db.query(
            'SELECT tree_id FROM treetracker.capture WHERE id=$1',
            [sourceIds[1]],
          )
        ).rows[0].tree_id,
        null,
      );
      assert.equal(
        (await verifyCaptures(service, req, command)).replayed,
        true,
      );
      const otherReviewer = { ...req, user: { ...req.user, id: randomUUID() } };
      assert.equal(
        (
          await flow.firstObservations(context, otherReviewer, {
            organizationId: org,
            verificationRequestId: command.requestId,
          })
        ).registered,
        1,
      );
      assert.equal(
        (
          await db.query(
            'SELECT id FROM treetracker.capture_matching_event WHERE capture_id=$1',
            [sourceIds[0]],
          )
        ).rowCount,
        1,
      );
      assert.equal(
        (
          await db.query(
            "SELECT id FROM treetracker.domain_event WHERE payload->>'id'=$1 AND payload->>'type'='TreeCreated'",
            [captureRow.tree_id],
          )
        ).rowCount,
        1,
      );
      // A later source edit must not be silently promoted using a refreshed version.
      const staleId = await capture({ lon: 39.02 });
      await db.query('DELETE FROM treetracker.capture WHERE id=$1', [staleId]);
      await db.query(
        "UPDATE field_data.raw_capture SET status='unprocessed' WHERE id=$1",
        [staleId],
      );
      const staleRow = (
        await db.query(
          'SELECT id,updated_at::text FROM field_data.raw_capture WHERE id=$1',
          [staleId],
        )
      ).rows[0];
      const staleRequest = randomUUID();
      offline = true;
      await verifyCaptures(service, req, {
        ...command,
        requestId: staleRequest,
        captures: [{ ...staleRow, first_observation: true }],
      });
      await db.query(
        "UPDATE treetracker.capture SET updated_at=updated_at+interval '1 second' WHERE id=$1",
        [staleId],
      );
      offline = false;
      const stale = await registerFirstObservations(
        service,
        req,
        staleRequest,
        org,
      );
      assert.equal(stale.pending, 1);
      assert.equal(
        (
          await db.query(
            'SELECT tree_id FROM treetracker.capture WHERE id=$1',
            [staleId],
          )
        ).rows[0].tree_id,
        null,
      );
      console.log(
        'PASS: flagged/unflagged approval, rejection, older first observation, durable outage recovery, unchanged-source guard, same/other-reviewer retries, one tree/audit/outbox event. All fixtures rolled back.',
      );
    } finally {
      global.fetch = originalFetch;
      if (oldUrl === undefined) delete process.env.MATCHING_SERVICE_URL;
      else process.env.MATCHING_SERVICE_URL = oldUrl;
    }
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
