import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { registerReportRoutes } from './reportRoutes.js';

const requestedImei = '490154203237518';

const createReportSubmissionHandler = ({ quick = false } = {}) => {
  let handler;
  let insertedReport;
  const app = {
    post(path, ...routeHandlers) {
      if (path === '/api/report-lost-phone') {
        handler = routeHandlers[routeHandlers.length - 1];
      }
    },
    get() {}
  };
  const supabase = {
    from(table) {
      let operation = 'select';
      let insertedRows = [];
      const query = {
        select() {
          return this;
        },
        insert(rows) {
          operation = 'insert';
          insertedRows = rows;
          return this;
        },
        eq() {
          return this;
        },
        is() {
          return this;
        },
        order() {
          return this;
        },
        single() {
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve, reject) {
          let data = [];
          if (table === 'phone_reports' && operation === 'insert') {
            insertedReport = insertedRows[0];
            data = insertedRows;
          }
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        }
      };
      return query;
    }
  };

  registerReportRoutes({
    app,
    supabase,
    verifyJwtToken: (_req, _res, next) => next(),
    decryptField: (value) => value,
    encryptAES: (value) => ({ encryptedData: value, iv: 'iv', authTag: 'tag' }),
    hashPasswordForStorage: (value) => value,
    sendError: (_res, status, message) => ({ status, message }),
    logAudit: () => {},
    sendFCMNotificationV1: () => {},
    resend: {},
    crypto
  });

  return async () => {
    const response = {
      statusCode: 200,
      body: null,
      status(statusCode) {
        this.statusCode = statusCode;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      }
    };

    await handler({
      user: { id: 'user-1', role: 'user' },
      body: {
        imei: requestedImei,
        ...(quick ? { report_mode: 'quick' } : { receipt_image_url: 'phone_reports/receipt.jpg' }),
        status: 'active'
      },
      headers: {},
      ip: '127.0.0.1'
    }, response);
    return { response, insertedReport };
  };
};

const createAvailabilityHandler = (quickReports) => {
  let handler;
  const app = {
    post(path, ...routeHandlers) {
      if (path === '/api/check-quick-report-availability') {
        handler = routeHandlers[routeHandlers.length - 1];
      }
    },
    get() {}
  };
  const supabase = {
    from() {
      const filters = {};
      const query = {
        select() {
          return this;
        },
        eq(column, value) {
          filters[column] = value;
          return this;
        },
        is(column, value) {
          filters[column] = value;
          return this;
        },
        then(resolve, reject) {
          const data = filters.report_mode === 'quick' ? quickReports : [];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        }
      };
      return query;
    }
  };

  registerReportRoutes({
    app,
    supabase,
    verifyJwtToken: (_req, _res, next) => next(),
    decryptField: (value) => value,
    encryptAES: (value) => value,
    hashPasswordForStorage: (value) => value,
    sendError: (_res, status, message) => ({ status, message }),
    logAudit: () => {},
    sendFCMNotificationV1: () => {},
    resend: {},
    crypto
  });

  return async (imei) => {
    const response = {
      statusCode: 200,
      body: null,
      status(statusCode) {
        this.statusCode = statusCode;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      }
    };

    await handler({ user: { id: 'user-1', role: 'user' }, body: { imei } }, response);
    return response;
  };
};

test('new permanent reports enter review as pending regardless of client status', async () => {
  const submitReport = createReportSubmissionHandler();

  const { response, insertedReport } = await submitReport();

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.equal(insertedReport.status, 'pending');
});

test('new quick reports enter review as pending regardless of client status', async () => {
  const submitReport = createReportSubmissionHandler({ quick: true });

  const { response, insertedReport } = await submitReport();

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.equal(insertedReport.report_mode, 'quick');
  assert.equal(insertedReport.status, 'pending');
});

test('a quick report for another IMEI does not block this user for 90 days', async () => {
  const checkAvailability = createAvailabilityHandler([{
    id: 'recent-other-device',
    user_id: 'user-1',
    imei: '490154203237519',
    status: 'rejected',
    report_mode: 'quick',
    report_date: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
  }]);

  const response = await checkAvailability(requestedImei);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true, available: true, reason: null });
});

test('a quick report for this IMEI blocks it during the 90-day cooldown', async () => {
  const checkAvailability = createAvailabilityHandler([{
    id: 'recent-same-device',
    user_id: 'user-2',
    imei: requestedImei,
    status: 'rejected',
    report_mode: 'quick',
    report_date: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
  }]);

  const response = await checkAvailability(requestedImei);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true, available: false, reason: 'cooldown' });
});
