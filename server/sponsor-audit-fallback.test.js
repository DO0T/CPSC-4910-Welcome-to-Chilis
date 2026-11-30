// Sponsor audit reports must work on databases that do not have migration 011 yet.
const express = require('express');
const request = require('supertest');
const { createSponsorUsersRouter } = require('./sponsor-users');

const missingColumn = Object.assign(new Error("Unknown column 'A.sponsor_id'"), { code: 'ER_BAD_FIELD_ERROR' });

function appWith(pool) {
  const app = express();
  app.use((req, _res, next) => { req.userId = 50; req.userRole = 'Sponsor'; next(); });
  app.use('/api/sponsor', createSponsorUsersRouter(pool, jest.fn()));
  return app;
}

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test('reads driver and sponsor ids from the log text when the id columns are missing', async () => {
  const pool = {
    query: jest.fn(async (sql) => {
      if (sql.includes('FROM SponsorUsers su')) return [[{ sponsor_id: 7, company_name: 'Acme', point_value: 0.01 }]];
      if (sql.includes('A.sponsor_id')) throw missingColumn;
      return [[{
        log_id: 1, event_date: '2026-11-20', username: 'd@x.com', event_category: 'Point Change', status: 'Success',
        details: 'Driver ID: 12; Sponsor ID: 7; Points changed by -5; Reason: Late', driver_id: '12',
        user_name: 'Dana', user_role: 'Driver',
      }]];
    }),
  };

  const response = await request(appWith(pool)).get('/api/sponsor/audit-logs?category=Point%20Change&driverId=12');

  expect(response.statusCode).toBe(200);
  expect(response.body).toEqual([expect.objectContaining({ driverId: 12, pointChange: -5, reason: 'Late' })]);
  const legacy = pool.query.mock.calls.find(([sql]) => sql.includes('REGEXP_SUBSTR'));
  expect(legacy[0]).not.toMatch(/A\.(driver|sponsor)_id/);
  expect(legacy[0]).toContain("REGEXP_SUBSTR(A.details, 'Sponsor ID: [0-9]+')");
  expect(legacy[1]).toEqual([7, 7, 7, 7, 'Point Change', 12]);
});
