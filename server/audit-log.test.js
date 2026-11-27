const missingColumn = Object.assign(new Error("Unknown column 'driver_id'"), { code: 'ER_BAD_FIELD_ERROR' });

function freshModule() {
  let mod;
  jest.isolateModules(() => { mod = require('./audit-log'); });
  return mod;
}

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test('writes driver and sponsor ids when the columns exist', async () => {
  const { insertAuditLog } = freshModule();
  const db = { query: jest.fn().mockResolvedValue([{}]) };
  await insertAuditLog(db, 'd@x.com', 'Point Change', 'Success', 'Driver ID: 12; Sponsor ID: 7; Points changed by 5');
  expect(db.query).toHaveBeenCalledTimes(1);
  expect(db.query.mock.calls[0][1]).toEqual(['d@x.com', 'Point Change', 'Success', expect.any(String), 12, 7]);
});

test('falls back to the legacy columns before migration 011 and stops retrying for a while', async () => {
  const { insertAuditLog } = freshModule();
  const db = { query: jest.fn().mockRejectedValueOnce(missingColumn).mockResolvedValue([{}]) };

  await insertAuditLog(db, 'd@x.com', 'Driver Application', 'ACCEPTED', 'Driver ID: 12; Sponsor ID: 7');
  expect(db.query).toHaveBeenCalledTimes(2);
  expect(db.query.mock.calls[1][0]).not.toContain('driver_id');
  expect(db.query.mock.calls[1][1]).toEqual(['d@x.com', 'Driver Application', 'ACCEPTED', 'Driver ID: 12; Sponsor ID: 7']);

  await insertAuditLog(db, 'd@x.com', 'Point Change', 'Success', 'Driver ID: 12');
  expect(db.query).toHaveBeenCalledTimes(3);
  expect(db.query.mock.calls[2][0]).not.toContain('driver_id');
  expect(console.warn).toHaveBeenCalledTimes(1);
});

test('retries the id columns after the recheck window (migration applied while running)', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const { insertAuditLog } = freshModule();
  const db = { query: jest.fn().mockRejectedValueOnce(missingColumn).mockResolvedValue([{}]) };
  await insertAuditLog(db, null, 'Point Change', 'Success', 'Driver ID: 1');
  now.mockReturnValue(1_000_000 + 61_000);
  await insertAuditLog(db, null, 'Point Change', 'Success', 'Driver ID: 1');
  expect(db.query.mock.calls[2][0]).toContain('driver_id');
});

test('other database errors are not swallowed', async () => {
  const { insertAuditLog } = freshModule();
  const db = { query: jest.fn().mockRejectedValue(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })) };
  await expect(insertAuditLog(db, null, 'Point Change', 'Success', '')).rejects.toThrow('down');
  expect(db.query).toHaveBeenCalledTimes(1);
});
