const request = require('supertest');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

jest.mock('mysql2/promise', () => ({ createPool: jest.fn() }));
jest.mock('bcrypt', () => ({ compare: jest.fn(), hash: jest.fn() }));
const mockSendMail = jest.fn().mockResolvedValue({});
jest.mock('nodemailer', () => ({ createTransport: () => ({ sendMail: (...args) => mockSendMail(...args) }) }));

const connection = {
  query: jest.fn(),
  beginTransaction: jest.fn(),
  commit: jest.fn(),
  rollback: jest.fn(),
  release: jest.fn(),
};
const pool = { query: jest.fn(), getConnection: jest.fn() };
mysql.createPool.mockReturnValue(pool);

const app = require('./server');

const SPONSOR_ORG = { sponsor_id: 7, company_name: 'Acme Trucking', point_value: 0.01 };

// Routes each SQL statement to a canned result by the first matching substring.
function route(mock, table) {
  mock.mockImplementation(async (sql) => {
    for (const [fragment, result] of table) {
      if (sql.includes(fragment)) return typeof result === 'function' ? result(sql) : result;
    }
    return [{ affectedRows: 1 }];
  });
}

const sqlCalls = (mock, fragment) => mock.mock.calls.filter(([sql]) => sql.includes(fragment));

beforeEach(() => {
  pool.query.mockReset();
  connection.query.mockReset();
  connection.commit.mockReset();
  connection.rollback.mockReset();
  pool.getConnection.mockResolvedValue(connection);
  bcrypt.compare.mockResolvedValue(true);
  bcrypt.hash.mockResolvedValue('new-hash');
  mockSendMail.mockClear();
});

async function login(user) {
  pool.query
    .mockResolvedValueOnce([[{ password_hash: 'hash', ...user }]])
    .mockResolvedValueOnce([{}]);
  const response = await request(app).post('/api/login').send({ username: user.username, password: 'pw' });
  expect(response.statusCode).toBe(200);
  pool.query.mockReset();
  return response.body.token;
}

const loginAsSponsor = () => login({ user_id: 50, username: 'sponsor@example.com', role: 'Sponsor' });
const loginAsAdmin = () => login({ user_id: 99, username: 'admin@example.com', role: 'Admin' });
const loginAsDriver = () => login({ user_id: 12, username: 'driver@example.com', role: 'Driver' });

// ---------------------------------------------------------------- password reset

describe('password reset', () => {
  test('forgot-password stores only a hash of the emailed token', async () => {
    route(pool.query, [['FROM Users WHERE username', [[{ user_id: 12, name: 'Dana' }]]]]);

    const response = await request(app).post('/api/forgot-password').send({ email: 'Driver@Example.com ' });

    expect(response.statusCode).toBe(200);
    const [insert] = sqlCalls(pool.query, 'INSERT INTO PasswordResetTokens');
    const emailedToken = /token=([a-f0-9]{64})/.exec(mockSendMail.mock.calls[0][0].text)[1];
    expect(insert[1]).toEqual([crypto.createHash('sha256').update(emailedToken).digest('hex'), 12]);
    expect(insert[1][0]).not.toBe(emailedToken);
  });

  test('forgot-password does not reveal unknown emails', async () => {
    route(pool.query, [['FROM Users WHERE username', [[]]]]);
    const response = await request(app).post('/api/forgot-password').send({ email: 'nobody@example.com' });
    expect(response.statusCode).toBe(200);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('a valid token updates the password by user id and is consumed', async () => {
    route(connection.query, [
      ['FROM PasswordResetTokens t', [[{ user_id: 12, username: 'driver@example.com' }]]],
    ]);

    const response = await request(app).post('/api/reset-password')
      .send({ token: 'a'.repeat(64), newPassword: 'BrandNew123' });

    expect(response.statusCode).toBe(200);
    const lookup = sqlCalls(connection.query, 'FROM PasswordResetTokens t')[0];
    expect(lookup[1]).toEqual([crypto.createHash('sha256').update('a'.repeat(64)).digest('hex')]);
    expect(sqlCalls(connection.query, 'UPDATE Users SET password_hash')[0][1]).toEqual(['new-hash', 12]);
    expect(sqlCalls(connection.query, 'SET used_at')).toHaveLength(1);
    expect(connection.commit).toHaveBeenCalled();
  });

  test('an unknown, used or expired token is rejected without changes', async () => {
    route(connection.query, [['FROM PasswordResetTokens t', [[]]]]);
    const response = await request(app).post('/api/reset-password')
      .send({ token: 'b'.repeat(64), newPassword: 'BrandNew123' });
    expect(response.statusCode).toBe(400);
    expect(sqlCalls(connection.query, 'UPDATE Users')).toHaveLength(0);
  });

  test('short passwords are rejected', async () => {
    const response = await request(app).post('/api/reset-password')
      .send({ token: 'c'.repeat(64), newPassword: 'short' });
    expect(response.statusCode).toBe(400);
    expect(sqlCalls(connection.query, 'PasswordResetTokens')).toHaveLength(0);
  });

  test('a reset logs out sessions signed in with the old password', async () => {
    const token = await loginAsDriver();
    route(connection.query, [
      ['FROM PasswordResetTokens t', [[{ user_id: 12, username: 'driver@example.com' }]]],
    ]);
    await request(app).post('/api/reset-password').send({ token: 'd'.repeat(64), newPassword: 'BrandNew123' });

    const response = await request(app).get('/api/session').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------- profile

test('an Admin changing their own password must enter the current one', async () => {
  const token = await loginAsAdmin();
  route(pool.query, [
    ['SELECT username, password_hash FROM Users', [[{ username: 'admin@example.com', password_hash: 'hash' }]]],
    ['SELECT user_id FROM Users WHERE username', [[]]],
  ]);

  const response = await request(app).put('/api/profile').set('Authorization', `Bearer ${token}`)
    .send({ name: 'Admin', email: 'admin@example.com', newPassword: 'BrandNew123' });

  expect(response.statusCode).toBe(400);
  expect(response.body.message).toMatch(/current password/i);
});

// ---------------------------------------------------------------- sponsor audit logs

describe('sponsor audit logs', () => {
  test('are scoped to the sponsor organization and parse point changes', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [
      ['FROM SponsorUsers su', [[SPONSOR_ORG]]],
      ['FROM AuditLog A', [[{
        log_id: 3, event_date: '2026-11-01T10:00:00Z', username: 'driver@example.com',
        event_category: 'Point Change', status: 'Success', driver_id: 12, user_name: 'Dana', user_role: 'Driver',
        details: 'Driver ID: 12; Sponsor ID: 7; Points changed by -25; Reason: Late delivery',
      }]]],
    ]);

    const response = await request(app)
      .get('/api/sponsor/audit-logs?category=Point%20Change&startDate=2026-11-01&endDate=2026-11-30&driverId=12')
      .set('Authorization', `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body[0]).toMatchObject({ pointChange: -25, reason: 'Late delivery', driverId: 12 });
    const [sql, params] = sqlCalls(pool.query, 'FROM AuditLog A')[0];
    expect(sql).toContain('A.sponsor_id = ?');
    expect(params).toEqual([7, 7, 7, 7, 'Point Change', '2026-11-01 00:00:00', '2026-11-30 23:59:59', 12]);
  });

  test('reject invalid filters', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    for (const query of ['category=Hacking', 'startDate=11/01/2026', 'startDate=2026-12-01&endDate=2026-11-01', 'driverId=abc']) {
      const response = await request(app).get(`/api/sponsor/audit-logs?${query}`).set('Authorization', `Bearer ${token}`);
      expect(response.statusCode).toBe(400);
    }
    expect(sqlCalls(pool.query, 'FROM AuditLog')).toHaveLength(0);
  });

  test('are not available to drivers', async () => {
    const token = await loginAsDriver();
    const response = await request(app).get('/api/sponsor/audit-logs').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- sponsor purchases

describe('sponsor purchase management', () => {
  test('purchase history is hidden for drivers outside the organization', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [
      ['FROM SponsorUsers su', [[SPONSOR_ORG]]],
      ['UNION', [[]]],
    ]);
    const response = await request(app).get('/api/sponsor/drivers/44/purchases').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(404);
    expect(sqlCalls(pool.query, 'FROM DriverPurchases')).toHaveLength(0);
  });

  test('purchase history only includes purchases made with this sponsor', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [
      ['FROM SponsorUsers su', [[SPONSOR_ORG]]],
      ['UNION', [[{ found: 1 }]]],
      ['FROM DriverPurchases', [[{ purchase_id: 5, item_title: 'Mug', points_spent: 500, status: 'COMPLETED', purchased_at: '2026-11-02' }]]],
    ]);
    const response = await request(app).get('/api/sponsor/drivers/12/purchases').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(200);
    expect(response.body[0]).toMatchObject({ id: 5, pointsSpent: 500, dollarValue: 5 });
    expect(sqlCalls(pool.query, 'FROM DriverPurchases')[0][1]).toEqual([12, 7]);
  });

  test('a purchase from another sponsor cannot be updated', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    route(connection.query, [['SELECT driver_id FROM DriverPurchases', [[]]]]);
    const response = await request(app).patch('/api/sponsor/purchases/9/status')
      .set('Authorization', `Bearer ${token}`).send({ status: 'SHIPPED' });
    expect(response.statusCode).toBe(404);
    expect(sqlCalls(connection.query, 'UPDATE DriverPurchases')).toHaveLength(0);
  });

  test('shipping a purchase updates its status and alerts the driver', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    route(connection.query, [
      ['SELECT driver_id FROM DriverPurchases', [[{ driver_id: 12 }]]],
      ['UNION', [[{ found: 1 }]]],
      ['FROM DriverPurchases p', [[{ purchase_id: 5, item_title: 'Mug', points_spent: 500, status: 'COMPLETED', username: 'driver@example.com' }]]],
    ]);
    const response = await request(app).patch('/api/sponsor/purchases/5/status')
      .set('Authorization', `Bearer ${token}`).send({ status: 'SHIPPED' });
    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'UPDATE DriverPurchases')[0][1]).toEqual(['SHIPPED', 50, 5, 7]);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverPoints')).toHaveLength(0);
    expect(sqlCalls(connection.query, 'INSERT INTO UserAlerts')).toHaveLength(1);
  });

  test('cancelling a purchase refunds the points to the same sponsor', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    route(connection.query, [
      ['SELECT driver_id FROM DriverPurchases', [[{ driver_id: 12 }]]],
      ['UNION', [[{ found: 1 }]]],
      ['FROM DriverPurchases p', [[{ purchase_id: 5, item_title: 'Mug', points_spent: 500, status: 'SHIPPED', username: 'driver@example.com' }]]],
    ]);
    const response = await request(app).patch('/api/sponsor/purchases/5/status')
      .set('Authorization', `Bearer ${token}`).send({ status: 'CANCELLED' });
    expect(response.statusCode).toBe(200);
    expect(response.body.refundedPoints).toBe(500);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverPoints')[0][1].slice(0, 3)).toEqual([12, 7, 500]);
    const audit = sqlCalls(connection.query, 'INSERT INTO AuditLog')[0][1];
    expect(audit.slice(4)).toEqual([12, 7]);
  });

  test('cancelled purchases cannot be revived', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    route(connection.query, [
      ['SELECT driver_id FROM DriverPurchases', [[{ driver_id: 12 }]]],
      ['UNION', [[{ found: 1 }]]],
      ['FROM DriverPurchases p', [[{ purchase_id: 5, item_title: 'Mug', points_spent: 500, status: 'CANCELLED', username: 'd@x.com' }]]],
    ]);
    const response = await request(app).patch('/api/sponsor/purchases/5/status')
      .set('Authorization', `Bearer ${token}`).send({ status: 'SHIPPED' });
    expect(response.statusCode).toBe(409);
  });

  test('unknown statuses are rejected', async () => {
    const token = await loginAsSponsor();
    route(pool.query, [['FROM SponsorUsers su', [[SPONSOR_ORG]]]]);
    const response = await request(app).patch('/api/sponsor/purchases/5/status')
      .set('Authorization', `Bearer ${token}`).send({ status: 'STOLEN' });
    expect(response.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------- admin account deletion

describe('admin account deletion', () => {
  test('deletes a driver, keeps the point ledger, and records an audit entry', async () => {
    const token = await loginAsAdmin();
    route(connection.query, [
      ['FROM Users WHERE user_id = ? LIMIT 1 FOR UPDATE', [[{ user_id: 12, name: 'Dana', username: 'driver@example.com', role: 'Driver' }]]],
      ['FROM SponsorUsers WHERE user_id', [[]]],
    ]);
    const response = await request(app).delete('/api/admin/users/12').set('Authorization', `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'DELETE FROM Users WHERE user_id')[0][1]).toEqual([12]);
    expect(sqlCalls(connection.query, 'DELETE FROM DriverPoints')).toHaveLength(0);
    expect(sqlCalls(connection.query, 'DELETE FROM DriverPurchases')).toHaveLength(0);
    const audit = sqlCalls(connection.query, 'INSERT INTO AuditLog')[0][1];
    expect(audit[1]).toBe('Account Deletion');
    expect(connection.commit).toHaveBeenCalled();
    // Dependent rows are removed before the user row.
    const order = connection.query.mock.calls.map(([sql]) => sql);
    expect(order.findIndex((sql) => sql.includes('DELETE FROM Drivers')))
      .toBeLessThan(order.findIndex((sql) => sql.includes('DELETE FROM Users')));
  });

  test('admins cannot delete themselves or other admins', async () => {
    const token = await loginAsAdmin();
    let response = await request(app).delete('/api/admin/users/99').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(400);

    route(connection.query, [
      ['FROM Users WHERE user_id = ? LIMIT 1 FOR UPDATE', [[{ user_id: 98, name: 'Other', username: 'o@x.com', role: 'Admin' }]]],
    ]);
    response = await request(app).delete('/api/admin/users/98').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(400);
    expect(sqlCalls(connection.query, 'DELETE FROM Users')).toHaveLength(0);
  });

  test('sponsors cannot delete accounts', async () => {
    const token = await loginAsSponsor();
    const response = await request(app).delete('/api/admin/users/12').set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- admin sales reports

describe('admin sales reports', () => {
  test('summarizes sales by sponsor with dollar values', async () => {
    const token = await loginAsAdmin();
    route(pool.query, [['FROM DriverPurchases p', [[{
      sponsor_id: 7, sponsor_name: 'Acme', point_value: '0.01', driver_count: 2,
      order_count: '3', cancelled_count: '1', points: '1500',
    }]]]]);

    const response = await request(app)
      .get('/api/admin/reports/sales?groupBy=sponsor&startDate=2026-11-01&endDate=2026-11-30')
      .set('Authorization', `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.rows[0]).toMatchObject({ sponsorName: 'Acme', orderCount: 3, cancelledCount: 1, points: 1500, dollars: 15 });
    const [sql, params] = sqlCalls(pool.query, 'FROM DriverPurchases p')[0];
    expect(sql).toContain('GROUP BY p.sponsor_id');
    expect(params).toEqual(['2026-11-01 00:00:00', '2026-11-30 23:59:59']);
  });

  test('summarizes sales by driver and labels deleted drivers', async () => {
    const token = await loginAsAdmin();
    route(pool.query, [['FROM DriverPurchases p', [[{
      driver_id: 40, driver_name: null, driver_email: null, sponsor_id: 7, sponsor_name: 'Acme',
      point_value: '0.05', order_count: 1, cancelled_count: 0, points: 200,
    }]]]]);
    const response = await request(app).get('/api/admin/reports/sales?groupBy=driver&sponsorId=7')
      .set('Authorization', `Bearer ${token}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.rows[0]).toMatchObject({ driverName: 'Deleted user #40', dollars: 10 });
    expect(sqlCalls(pool.query, 'FROM DriverPurchases p')[0][1]).toEqual([7]);
  });

  test('rejects invalid options and non-admins', async () => {
    const adminToken = await loginAsAdmin();
    for (const query of ['groupBy=item', 'mode=pie', 'startDate=yesterday', 'driverId=-3']) {
      const response = await request(app).get(`/api/admin/reports/sales?${query}`).set('Authorization', `Bearer ${adminToken}`);
      expect(response.statusCode).toBe(400);
    }
    const sponsorToken = await loginAsSponsor();
    const response = await request(app).get('/api/admin/reports/sales').set('Authorization', `Bearer ${sponsorToken}`);
    expect(response.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- other fixes

test('admins cannot give points to a driver with no sponsor', async () => {
  const token = await loginAsAdmin();
  route(connection.query, [
    ['FROM Drivers d JOIN Users u', [[{ user_id: 12, sponsor_id: null, total_points: 0, username: 'd@x.com', point_alerts_enabled: 1 }]]],
  ]);
  const response = await request(app).post('/api/driver-points').set('Authorization', `Bearer ${token}`)
    .send({ driver_id: 12, point_change: 10, reason: 'Bonus' });
  expect(response.statusCode).toBe(400);
  expect(sqlCalls(connection.query, 'INSERT INTO DriverPoints')).toHaveLength(0);
});

test('point changes store driver and sponsor ids on the audit row', async () => {
  const token = await loginAsAdmin();
  route(connection.query, [
    ['FROM Drivers d JOIN Users u', [[{ user_id: 12, sponsor_id: 7, total_points: 0, username: 'd@x.com', point_alerts_enabled: 0 }]]],
    ['SELECT total_points FROM Drivers', [[{ total_points: 10 }]]],
  ]);
  const response = await request(app).post('/api/driver-points').set('Authorization', `Bearer ${token}`)
    .send({ driver_id: 12, point_change: 10, reason: 'Bonus' });
  expect(response.statusCode).toBe(200);
  expect(sqlCalls(connection.query, 'INSERT INTO AuditLog')[0][1].slice(4)).toEqual([12, 7]);
});

test('changing a driver to a sponsor keeps the driver row instead of violating foreign keys', async () => {
  const token = await loginAsAdmin();
  route(connection.query, [
    ['SELECT * FROM Users WHERE user_id', [[{ user_id: 12, name: 'Dana', username: 'd@x.com', role: 'Driver' }]]],
    ['SELECT user_id FROM Users WHERE username', [[]]],
  ]);
  const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
    .send({ role: 'Sponsor', sponsorId: 7 });
  expect(response.statusCode).toBe(200);
  expect(sqlCalls(connection.query, 'DELETE FROM Drivers')).toHaveLength(0);
  expect(sqlCalls(connection.query, 'UPDATE Drivers SET sponsor_id = NULL')).toHaveLength(1);
});

test('drivers cannot dispute purchase deductions', async () => {
  const token = await loginAsDriver();
  route(pool.query, [['FROM DriverPoints p', [[]]]]);
  await request(app).get('/api/point-disputes/removals').set('Authorization', `Bearer ${token}`);
  expect(sqlCalls(pool.query, 'FROM DriverPoints p')[0][0]).toContain('DriverPurchases dp WHERE dp.point_transaction_id = p.id');
});

// ---------------------------------------------------------------- admin account edit: driver affiliation

describe('admin edit user: driver sponsor affiliation', () => {
  const editRoutes = (existing, driverRow) => [
    ['SELECT * FROM Users WHERE user_id', [[existing]]],
    ['SELECT user_id FROM Users WHERE username', [[]]],
    ['FROM Sponsors WHERE sponsor_id', (sql) => [[{ sponsor_id: 7 }]]],
    ['SELECT sponsor_id FROM Drivers WHERE user_id', [driverRow ? [driverRow] : []]],
  ];
  const driver = { user_id: 12, name: 'Dana', username: 'd@x.com', role: 'Driver' };

  test('choosing a new sponsor assigns the driver like Assign does', async () => {
    const token = await loginAsAdmin();
    route(connection.query, editRoutes(driver, { sponsor_id: 3 }));
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Dana', email: 'd@x.com', role: 'Driver', sponsorId: 7 });

    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'UPDATE Drivers SET sponsor_id = ?')[0][1]).toEqual([7, 12]);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverSponsorships')[0][1]).toEqual([12, 7]);
    const audit = sqlCalls(connection.query, 'INSERT INTO AuditLog')[0][1];
    expect(audit.slice(1, 3)).toEqual(['Driver Application', 'ACCEPTED']);
    expect(audit.slice(4)).toEqual([12, 7]);
    expect(connection.commit).toHaveBeenCalled();
  });

  test('editing only the name keeps the current sponsor and writes no assignment', async () => {
    const token = await loginAsAdmin();
    route(connection.query, [
      ...editRoutes(driver, { sponsor_id: 7 }),
      ['INSERT INTO DriverSponsorships', [{ affectedRows: 0 }]],
    ]);
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Dana R', email: 'd@x.com', role: 'Driver', sponsorId: 7 });

    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'INSERT INTO AuditLog')).toHaveLength(0);
  });

  test('clearing the sponsor is sent to Drop instead of silently unassigning', async () => {
    const token = await loginAsAdmin();
    route(connection.query, editRoutes(driver, { sponsor_id: 7 }));
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ role: 'Driver', sponsorId: null });

    expect(response.statusCode).toBe(400);
    expect(response.body.message).toMatch(/Drop Driver/);
    expect(connection.rollback).toHaveBeenCalled();
    expect(connection.commit).not.toHaveBeenCalled();
  });

  test('restoring a revoked user as a driver creates the sponsorship membership', async () => {
    const token = await loginAsAdmin();
    route(connection.query, editRoutes({ ...driver, role: 'None' }, { sponsor_id: null }));
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ role: 'Driver', sponsorId: 7 });

    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverSponsorships')[0][1]).toEqual([12, 7]);
  });

  test('a user with no driver row gets one when made a driver', async () => {
    const token = await loginAsAdmin();
    route(connection.query, editRoutes({ ...driver, role: 'Sponsor' }, null));
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ role: 'Driver', sponsorId: '' });

    expect(response.statusCode).toBe(200);
    expect(sqlCalls(connection.query, 'INSERT INTO Drivers')[0][1]).toEqual([12, null]);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverSponsorships')).toHaveLength(0);
  });

  test('sponsor users must keep an organization', async () => {
    const token = await loginAsAdmin();
    route(connection.query, editRoutes({ ...driver, role: 'Sponsor' }, null));
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ role: 'Sponsor', sponsorId: '' });
    expect(response.statusCode).toBe(400);
  });

  test('an unknown sponsor organization is rejected', async () => {
    const token = await loginAsAdmin();
    route(connection.query, [['FROM Sponsors WHERE sponsor_id', [[]]], ...editRoutes(driver, { sponsor_id: 3 })]);
    const response = await request(app).put('/api/admin/users/12').set('Authorization', `Bearer ${token}`)
      .send({ role: 'Driver', sponsorId: 4040 });
    expect(response.statusCode).toBe(400);
    expect(sqlCalls(connection.query, 'INSERT INTO DriverSponsorships')).toHaveLength(0);
  });
});
