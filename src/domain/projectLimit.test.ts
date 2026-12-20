import { Pool } from 'pg';
import { AdminDomainService } from './service';
import * as checkout from './checkout';
import { KeycloakRequest } from '../middleware/keycloakMiddleware';
const organization = '11111111-2222-4333-8444-555555555555';
const request = {
  user: { policy: { policies: [{ name: 'org' }] } },
} as KeycloakRequest;
const body = { name: 'New project', code: 'NEW' };

describe('Subscription project limit', () => {
  afterEach(() => jest.restoreAllMocks());

  function setup(plan: string | null, existing: number) {
    const release = jest.fn();
    const client = {
      query: jest.fn(async (sql: string) => ({
        rowCount: 1,
        rows: sql.includes('count(*)') ? [{ projects: existing }] : [{}],
      })),
      release,
    };
    const pool = {
      connect: jest.fn().mockResolvedValue(client),
      query: jest.fn().mockResolvedValue({ rowCount: 1, rows: [{}] }),
    };
    const service = new AdminDomainService(pool as unknown as Pool);
    jest.spyOn(service, 'organization').mockResolvedValue(organization);
    jest.spyOn(service, 'requirePermission').mockResolvedValue(undefined);
    const access = jest
      .spyOn(checkout, 'contractAccess')
      .mockResolvedValue({ allowed: false, plan });
    const statements = () => client.query.mock.calls.map(([sql]) => sql);
    return { service, pool, access, release, statements };
  }

  it.each([
    ['Seed', 1],
    ['Root', 5],
    ['Base', 20],
    ['Crown', 100],
    [null, 1],
  ])('stops plan %s at %i projects', async (plan, limit) => {
    const full = setup(plan, limit);
    await expect(
      full.service.saveProject(request, undefined, body),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Project limit reached'),
    });
    expect(full.statements().join()).not.toContain('INSERT');
    expect(full.statements()).toContain('ROLLBACK');
    expect(full.release).toHaveBeenCalledTimes(1);

    const free = setup(plan, limit - 1);
    await free.service.saveProject(request, undefined, body);
    expect(free.statements().join()).toContain(
      'INSERT INTO stakeholder.project',
    );
    expect(free.statements()).toContain('COMMIT');
  });

  it('takes the organization lock before it counts and inserts', async () => {
    const { service, statements } = setup('Root', 2);
    await service.saveProject(request, undefined, body);
    const order = [
      'BEGIN',
      'pg_advisory_xact_lock',
      'count(*)',
      'INSERT INTO stakeholder.project',
      'COMMIT',
    ].map((part) => statements().findIndex((sql) => sql.includes(part)));
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it('applies the plan of the organization to platform administrators', async () => {
    const { service, access, statements } = setup('Seed', 1);
    const admin = {
      user: { policy: { policies: [{ name: 'greenstand-admin' }] } },
    } as KeycloakRequest;
    await expect(
      service.saveProject(admin, undefined, body),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(access).toHaveBeenCalledWith(
      service,
      admin,
      { organizationId: organization },
      false,
    );
    expect(statements().join()).not.toContain('INSERT');
  });

  it('creates nothing when the plan cannot be read', async () => {
    const { service, access, pool } = setup('Crown', 0);
    access.mockRejectedValue(new Error('Unavailable'));
    await expect(service.saveProject(request, undefined, body)).rejects.toThrow(
      'Unavailable',
    );
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('still edits a project when the organization is at the limit', async () => {
    const { service, access, pool } = setup('Seed', 1);
    await service.saveProject(request, organization, {
      ...body,
      updated_at: null,
    });
    expect(access).not.toHaveBeenCalled();
    expect(pool.query.mock.calls[0][0]).toContain('UPDATE stakeholder.project');
  });
});
