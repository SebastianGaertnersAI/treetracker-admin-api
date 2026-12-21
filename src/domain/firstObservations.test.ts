import { registerFirstObservations, verifyCaptures } from './verification';
import { matchingRequest } from './matching';
import { AdminDomainService } from './service';
import { KeycloakRequest } from '../middleware/keycloakMiddleware';
jest.mock('./matching', () => ({ matchingRequest: jest.fn() }));
const id = '11111111-2222-4333-8444-555555555555';
const req = { user: { id } } as KeycloakRequest;
const forward = matchingRequest as jest.Mock;
const query = jest.fn();
const service = {
  organization: jest.fn(async () => id),
  requirePermission: jest.fn(async () => {}),
  pool: { query, connect: jest.fn() },
} as unknown as AdminDomainService;
beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [{ organization_id: id, requested: 2 }] });
});
it('retries persisted approval intent through the owner, never local tree SQL', async () => {
  forward.mockResolvedValue({ requested: 2, registered: 2, pending: 0 });
  const result = await registerFirstObservations(service, req, id, id);
  expect(result).toMatchObject({ requested: 2, registered: 2, pending: 0 });
  expect(forward).toHaveBeenCalledWith(
    req,
    '/first-observations',
    {},
    { organizationId: id, verificationRequestId: id },
  );
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][0]).not.toMatch(/INSERT|UPDATE/);
});
it('reports saved approvals as pending on an unavailable or malformed owner', async () => {
  forward
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ requested: 2, registered: 0, pending: 0 });
  for (let i = 0; i < 2; i++)
    expect(await registerFirstObservations(service, req, id, id)).toMatchObject(
      { registered: 0, pending: 2 },
    );
});
it('checks permission before exposing persisted decisions', async () => {
  (service.requirePermission as jest.Mock).mockRejectedValueOnce(
    new Error('denied'),
  );
  await expect(registerFirstObservations(service, req, id, id)).rejects.toThrow(
    'denied',
  );
  expect(query).not.toHaveBeenCalled();
});
it('requires a capable matching owner before saving a flagged approval', async () => {
  forward.mockResolvedValue({});
  await expect(
    verifyCaptures(service, req, {
      requestId: id,
      captures: [
        { id, updated_at: '2026-12-19T00:00:00Z', first_observation: true },
      ],
      decision: 'approved',
      morphology: 'seedling',
    }),
  ).rejects.toThrow('Update the matching service');
  expect(service.pool.connect).not.toHaveBeenCalled();
});
