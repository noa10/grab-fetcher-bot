const {
  BATCH_SIZE,
  PLACEHOLDER_NAME,
  displayName,
  toRow,
  toRows,
  resolveSupabaseConfig,
  syncReviews,
} = require('../src/services/supabaseFeedbackSync');

/**
 * The sync writes into the public storefront table, so the mapping tests are
 * about what must NOT leak: full customer names, merchant-side fields, and rows
 * the table's constraints would reject.
 */

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message || 'values differ'}: got ${a}, want ${b}`);
}

const BASE_REVIEW = {
  reviewID: 'review-1',
  createdAt: '2026-10-03T08:36:33Z',
  rating: 5,
  description: 'Sedap gila, portion besar.',
  eaterName: 'SITI RAHMAH BINTI ALI',
  recommendedItems: ['Set Krapow Daging', 'Ice Lemon Tea (300ml)'],
  orderID: '001117785533-C8JKVCDETAUYHA',
  merchantReplies: [{ reply: 'Terima kasih!' }],
};

const NOW = new Date('2026-12-06T00:00:00.000Z');

module.exports = {
  name: 'supabaseFeedbackSync',
  tests: [
    {
      name: 'displayName publishes only the first name',
      fn() {
        assertEqual(displayName('SITI RAHMAH BINTI ALI'), 'SITI', 'first token');
        assertEqual(displayName('  ahmad   bin  ali '), 'ahmad', 'collapses spaces');
        assertEqual(displayName(''), PLACEHOLDER_NAME, 'empty');
        assertEqual(displayName(null), PLACEHOLDER_NAME, 'null');
        assertEqual(displayName('   '), PLACEHOLDER_NAME, 'whitespace only');
      },
    },
    {
      name: 'toRow maps the public columns and drops merchant-side data',
      fn() {
        const row = toRow(BASE_REVIEW, NOW);
        assert(row, 'expected a row');
        assertEqual(row.review_id, 'review-1', 'id');
        assertEqual(row.rating, 5, 'rating');
        assertEqual(row.description, 'Sedap gila, portion besar.', 'description');
        assertEqual(row.customer_name, 'SITI', 'customer name');
        assertEqual(row.review_created_at, '2026-10-03T08:36:33.000Z', 'date');
        assertEqual(row.recommended_items, ['Set Krapow Daging', 'Ice Lemon Tea (300ml)'], 'items');
        assertEqual(row.source, 'grabfood', 'source');
        assertEqual(row.synced_at, NOW.toISOString(), 'synced_at');
        // Order ids, replies and aspects stay in Mongo.
        assert(!('order_id' in row), 'must not publish order_id');
        assert(!('merchant_replies' in row), 'must not publish merchant replies');
      },
    },
    {
      name: 'toRow accepts the Mongo document shape too',
      fn() {
        const row = toRow({ ...BASE_REVIEW, customerName: 'Ahmad Zaki', eaterName: undefined }, NOW);
        assertEqual(row.customer_name, 'Ahmad', 'customerName field');
      },
    },
    {
      name: 'toRow rejects the rows the table constraints refuse',
      fn() {
        assertEqual(toRow({ ...BASE_REVIEW, reviewID: '' }, NOW), null, 'missing id');
        assertEqual(toRow({ ...BASE_REVIEW, rating: 0 }, NOW), null, 'rating 0');
        assertEqual(toRow({ ...BASE_REVIEW, rating: 6 }, NOW), null, 'rating 6');
        assertEqual(toRow({ ...BASE_REVIEW, rating: 'five' }, NOW), null, 'rating text');
        assertEqual(toRow({ ...BASE_REVIEW, createdAt: 'not a date' }, NOW), null, 'bad date');
        assertEqual(toRow(null, NOW), null, 'null review');
      },
    },
    {
      name: 'toRow caps oversized text and sanitises items',
      fn() {
        const row = toRow(
          {
            ...BASE_REVIEW,
            description: 'x'.repeat(5000),
            recommendedItems: ['ok', 42, '', ...Array(30).fill('extra')],
          },
          NOW
        );
        assertEqual(row.description.length, 2000, 'description cap');
        assertEqual(row.recommended_items.length, 20, 'item cap');
        assertEqual(row.recommended_items[0], 'ok', 'keeps strings');
        assert(!row.recommended_items.includes(42), 'drops non-strings');
      },
    },
    {
      name: 'toRows de-duplicates ids and counts the skips',
      fn() {
        const { rows, skipped } = toRows(
          [BASE_REVIEW, { ...BASE_REVIEW }, { ...BASE_REVIEW, reviewID: 'review-2' }, { rating: 3 }],
          NOW
        );
        assertEqual(rows.length, 2, 'unique rows');
        assertEqual(skipped, 2, 'duplicate + invalid skipped');
      },
    },
    {
      name: 'resolveSupabaseConfig needs both credentials and strips a trailing slash',
      fn() {
        assertEqual(resolveSupabaseConfig({}), null, 'nothing set');
        assertEqual(resolveSupabaseConfig({ SUPABASE_URL: 'https://x.supabase.co' }), null, 'no key');
        assertEqual(
          resolveSupabaseConfig({ SUPABASE_SERVICE_ROLE_KEY: 'service-key' }),
          null,
          'no url'
        );
        assertEqual(
          resolveSupabaseConfig({
            SUPABASE_URL: 'https://x.supabase.co/',
            SUPABASE_SERVICE_ROLE_KEY: 'service-key',
          }),
          { url: 'https://x.supabase.co', key: 'service-key' },
          'resolved'
        );
        assertEqual(
          resolveSupabaseConfig({ SUPABASE_URL: 'x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' }),
          null,
          'scheme required'
        );
      },
    },
    {
      name: 'syncReviews is a no-op without credentials',
      async fn() {
        let called = false;
        const result = await syncReviews([BASE_REVIEW], {
          env: {},
          now: NOW,
          fetchImpl: async () => {
            called = true;
          },
        });
        assertEqual(called, false, 'must not call fetch');
        assertEqual(result.configured, false, 'reports unconfigured');
        assertEqual(result.attempted, 1, 'still counts what it would have sent');
        assertEqual(result.synced, 0, 'nothing synced');
      },
    },
    {
      name: 'syncReviews upserts with merge-duplicates on review_id',
      async fn() {
        const calls = [];
        const result = await syncReviews([BASE_REVIEW], {
          env: { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' },
          now: NOW,
          fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return { ok: true, status: 201, text: async () => '' };
          },
        });

        assertEqual(calls.length, 1, 'one request');
        assert(calls[0].url.endsWith('/rest/v1/grab_reviews?on_conflict=review_id'), 'endpoint');
        assertEqual(calls[0].init.method, 'POST', 'method');
        assertEqual(calls[0].init.headers.apikey, 'k', 'apikey header');
        assert(calls[0].init.headers.Prefer.includes('resolution=merge-duplicates'), 'upsert prefer');
        const body = JSON.parse(calls[0].init.body);
        assertEqual(body.length, 1, 'one row');
        assertEqual(body[0].review_id, 'review-1', 'row id');
        assertEqual(result.synced, 1, 'synced count');
        assertEqual(result.failed, 0, 'no failures');
      },
    },
    {
      name: 'syncReviews batches large payloads',
      async fn() {
        const reviews = Array.from({ length: BATCH_SIZE + 5 }, (_, index) => ({
          ...BASE_REVIEW,
          reviewID: `review-${index}`,
        }));
        let requests = 0;
        const result = await syncReviews(reviews, {
          env: { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' },
          now: NOW,
          fetchImpl: async () => {
            requests++;
            return { ok: true, status: 201, text: async () => '' };
          },
        });
        assertEqual(requests, 2, 'two batches');
        assertEqual(result.synced, BATCH_SIZE + 5, 'all rows synced');
      },
    },
    {
      name: 'syncReviews reports a failed batch without throwing',
      async fn() {
        const result = await syncReviews([BASE_REVIEW], {
          env: { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' },
          now: NOW,
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            text: async () => 'invalid api key',
          }),
        });
        assertEqual(result.synced, 0, 'nothing synced');
        assertEqual(result.failed, 1, 'counted as failed');
        assert(result.error.includes('401'), `error carries status, got ${result.error}`);
      },
    },
  ],
};
