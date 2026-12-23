import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchCampaignNotificationState,
  parseNotificationMetadata
} from './notificationMetadata.js';

test('parses JSON text notification metadata', () => {
  assert.deepEqual(parseNotificationMetadata('{"campaign_id":"20"}', 'notification-1'), {
    campaign_id: '20',
  });
});

test('preserves object notification metadata', () => {
  assert.deepEqual(parseNotificationMetadata({ campaign_id: '20' }, 'notification-1'), {
    campaign_id: '20',
  });
});

test('returns an empty object for non-object metadata', () => {
  assert.deepEqual(parseNotificationMetadata('null', 'notification-1'), {});
  assert.deepEqual(parseNotificationMetadata('[]', 'notification-1'), {});
});

test('reports malformed text metadata with its notification id', () => {
  assert.throws(
    () => parseNotificationMetadata('{invalid', 'notification-1'),
    /Invalid metadata for notification notification-1/
  );
});

test('finds existing campaign notifications without JSON database operators', async () => {
  const query = {
    from(table) {
      assert.equal(table, 'notifications');
      return this;
    },
    select(columns) {
      assert.equal(columns, 'id, user_id, metadata');
      return this;
    },
    eq(column, value) {
      assert.equal(column, 'type');
      assert.equal(value, 'admin_campaign');
      return this;
    },
    range(start, end) {
      assert.equal(start, 0);
      assert.equal(end, 999);
      return Promise.resolve({
        data: [
          { id: '1', user_id: 'user-1', metadata: '{"campaign_id":"20"}' },
          { id: '2', user_id: 'user-2', metadata: { campaign_id: 'other' } },
          { id: '3', user_id: 'user-3', metadata: { campaign_id: '20' } },
        ],
        error: null,
      });
    },
  };

  assert.deepEqual(await fetchCampaignNotificationState(query, '20'), {
    userIds: new Set(['user-1', 'user-3']),
    hasExisting: true,
  });
});
