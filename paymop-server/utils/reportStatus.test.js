import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getExpiredQuickReportIds,
  isQuickReportCooldownComplete,
  isReportCurrentlyActive
} from './reportStatus.js';

const now = Date.parse('2026-11-14T12:00:00.000Z');

test('quick report is active before its expiry', () => {
  assert.equal(isReportCurrentlyActive({
    status: 'active',
    report_mode: 'quick',
    expiry: '2026-11-14T12:00:01.000Z',
  }, now), true);
});

test('quick report is inactive at and after expiry', () => {
  assert.equal(isReportCurrentlyActive({
    status: 'active',
    report_mode: 'quick',
    expiry: '2026-11-14T12:00:00.000Z',
  }, now), false);
});

test('quick report without expiry falls back to report date plus 48 hours', () => {
  assert.equal(isReportCurrentlyActive({
    status: 'active',
    report_mode: 'quick',
    report_date: '2026-11-12T12:00:00.000Z',
  }, now), false);
});

test('regular active report is not limited by quick-report expiry', () => {
  assert.equal(isReportCurrentlyActive({
    status: 'active',
    report_mode: null,
    expiry: '2020-01-01T00:00:00.000Z',
  }, now), true);
});

test('only expired active quick reports are selected for rejection', () => {
  assert.deepEqual(getExpiredQuickReportIds([
    { id: 'expired', status: 'active', report_mode: 'quick', expiry: '2026-11-14T12:00:00.000Z' },
    { id: 'not-expired', status: 'active', report_mode: 'quick', expiry: '2026-11-14T12:00:01.000Z' },
    { id: 'permanent', status: 'active', report_mode: null, expiry: '2020-01-01T00:00:00.000Z' },
    { id: 'already-rejected', status: 'rejected', report_mode: 'quick', expiry: '2020-01-01T00:00:00.000Z' },
    { id: 'missing-date', status: 'active', report_mode: 'quick' }
  ], now), ['expired']);
});

test('legacy quick reports expire 48 hours after their report date', () => {
  assert.deepEqual(getExpiredQuickReportIds([
    { id: 'expired-legacy', status: 'active', report_mode: 'quick', report_date: '2026-11-12T12:00:00.000Z' }
  ], now), ['expired-legacy']);
});

test('quick report cooldown completes 90 days after report creation', () => {
  const report = {
    report_mode: 'quick',
    expiry: new Date(now - (90 * 24 * 60 * 60 * 1000) + (48 * 60 * 60 * 1000)).toISOString()
  };

  assert.equal(isQuickReportCooldownComplete(report, now - 1), false);
  assert.equal(isQuickReportCooldownComplete(report, now), true);
});

test('legacy quick report cooldown uses its report date', () => {
  assert.equal(isQuickReportCooldownComplete({
    report_mode: 'quick',
    report_date: new Date(now - (90 * 24 * 60 * 60 * 1000)).toISOString()
  }, now), true);
  assert.equal(isQuickReportCooldownComplete({ report_mode: 'quick' }, now), false);
});