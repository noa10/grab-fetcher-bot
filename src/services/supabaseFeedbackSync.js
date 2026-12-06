const logger = require('../utils/logger');

/**
 * Mirrors Grab reviews into the Mad Krapow storefront database.
 *
 * The storefront renders a "Loved on GrabFood" section straight from
 * `public.grab_reviews`, so this job has to push the same reviews it already
 * writes to Mongo. Mongo stays the system of record (order history, replies,
 * aspects); Supabase only ever receives the handful of columns the homepage
 * shows, which keeps the public table free of merchant-side business data.
 *
 * Talks to the Supabase REST API with `fetch` instead of pulling in
 * `@supabase/supabase-js`: it is one upsert against one table, and this repo's
 * other callers already speak HTTP directly.
 */

const GRAB_REVIEWS_TABLE = 'grab_reviews';
// Supabase rejects very large request bodies; 200 rows of ~1 kB stays well
// inside the default limits while keeping a full backfill to a single call.
const BATCH_SIZE = 200;
const SOURCE = 'grabfood';
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_NAME_LENGTH = 40;
const MAX_RECOMMENDED_ITEMS = 20;
const PLACEHOLDER_NAME = 'Grab customer';

/**
 * Coerce any value into a trimmed string with a hard length cap.
 *
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function cleanText(value, max) {
  return String(value === null || value === undefined ? '' : value)
    .trim()
    .slice(0, max);
}

/**
 * Reduce a Grab customer name to a first name for the public storefront.
 *
 * Grab returns full names. The homepage shows the name beside a review, so only
 * the first token is published — the rest is not needed to say "who said it"
 * and never leaves the private database.
 *
 * @param {unknown} name
 * @returns {string}
 */
function displayName(name) {
  const cleaned = cleanText(name, MAX_NAME_LENGTH * 4);
  if (!cleaned) return PLACEHOLDER_NAME;
  const first = cleaned.split(/\s+/)[0];
  return cleanText(first, MAX_NAME_LENGTH) || PLACEHOLDER_NAME;
}

/**
 * Map one Grab review to a `grab_reviews` row.
 *
 * Returns null for anything the table's constraints would reject (missing id,
 * rating outside 1-5, unparseable date) rather than throwing: one malformed
 * review must not abort the sync of the other 120.
 *
 * @param {object} review Raw review from FeedbackService.
 * @param {Date} [syncedAt]
 * @returns {object|null}
 */
function toRow(review, syncedAt = new Date()) {
  if (!review || typeof review !== 'object') return null;

  const reviewId = cleanText(review.reviewID, 200);
  if (!reviewId) return null;

  const rating = Number(review.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return null;

  const createdAt = new Date(review.createdAt);
  if (Number.isNaN(createdAt.getTime())) return null;

  const recommendedItems = Array.isArray(review.recommendedItems)
    ? review.recommendedItems
        .filter((item) => typeof item === 'string')
        .map((item) => cleanText(item, 120))
        .filter(Boolean)
        .slice(0, MAX_RECOMMENDED_ITEMS)
    : [];

  return {
    review_id: reviewId,
    rating,
    description: cleanText(review.description, MAX_DESCRIPTION_LENGTH),
    // Grab's raw payload calls it `eaterName`; the Mongo document calls the same
    // value `customerName`. Accept both so the sync works on either shape.
    customer_name: displayName(review.customerName ?? review.eaterName),
    review_created_at: createdAt.toISOString(),
    recommended_items: recommendedItems,
    source: SOURCE,
    synced_at: syncedAt.toISOString(),
  };
}

/**
 * Map a batch of reviews, dropping invalid ones and duplicate ids.
 *
 * @param {object[]} reviews
 * @param {Date} [syncedAt]
 * @returns {{rows: object[], skipped: number}}
 */
function toRows(reviews, syncedAt = new Date()) {
  const rows = [];
  const seen = new Set();
  let skipped = 0;

  for (const review of Array.isArray(reviews) ? reviews : []) {
    const row = toRow(review, syncedAt);
    // A repeated id inside one payload would make the upsert ambiguous
    // ("ON CONFLICT DO UPDATE command cannot affect row a second time").
    if (!row || seen.has(row.review_id)) {
      skipped++;
      continue;
    }
    seen.add(row.review_id);
    rows.push(row);
  }

  return { rows, skipped };
}

/**
 * Resolve Supabase REST credentials.
 *
 * Absent configuration is a supported state, not an error: the bot still runs
 * for deployments that have not been pointed at a storefront.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{url: string, key: string}|null}
 */
function resolveSupabaseConfig(env = process.env) {
  const rawUrl = cleanText(env.SUPABASE_URL, 500).replace(/\/+$/, '');
  const key = cleanText(env.SUPABASE_SERVICE_ROLE_KEY, 4000);
  if (!rawUrl || !key) return null;
  if (!/^https?:\/\//i.test(rawUrl)) return null;
  return { url: rawUrl, key };
}

/**
 * Upsert one batch of rows, keyed on `review_id`.
 *
 * @param {object[]} rows
 * @param {{config: {url: string, key: string}, fetchImpl?: Function}} options
 * @returns {Promise<void>}
 */
async function upsertBatch(rows, { config, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable; Node 18 or newer is required');
  }

  const endpoint =
    `${config.url}/rest/v1/${GRAB_REVIEWS_TABLE}` + '?on_conflict=review_id';
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      'Content-Type': 'application/json',
      // Upsert instead of fail: the daily run re-sends every review, and Grab
      // edits reviews in place (a merchant reply, corrected text).
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    // Trimmed: a Supabase error body can echo the request, and reviews carry
    // customer names.
    throw new Error(
      `Supabase upsert failed (${response.status}): ${cleanText(detail, 300)}`
    );
  }
}

/**
 * Push reviews to the storefront table.
 *
 * Never throws on a partial failure: the Mongo write already succeeded and is
 * the system of record, so a Supabase outage must not fail the fetch job. The
 * caller still gets the counts so it can log what did not land.
 *
 * @param {object[]} reviews Raw Grab reviews.
 * @param {object} [options]
 * @param {Record<string, string|undefined>} [options.env] Credential source.
 * @param {Date} [options.now]
 * @param {Function} [options.fetchImpl] Injectable for tests.
 * @returns {Promise<{configured: boolean, attempted: number, synced: number, skipped: number, failed: number, error: string|null}>}
 */
async function syncReviews(reviews, options = {}) {
  const env = options.env || process.env;
  const config = resolveSupabaseConfig(env);
  const { rows, skipped } = toRows(reviews, options.now);

  const result = {
    configured: config !== null,
    attempted: rows.length,
    synced: 0,
    skipped,
    failed: 0,
    error: null,
  };

  if (!config) {
    logger.feedback(
      'Supabase review sync skipped: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set'
    );
    return result;
  }

  if (rows.length === 0) return result;

  for (let index = 0; index < rows.length; index += BATCH_SIZE) {
    const batch = rows.slice(index, index + BATCH_SIZE);
    try {
      await upsertBatch(batch, { config, fetchImpl: options.fetchImpl });
      result.synced += batch.length;
    } catch (error) {
      result.failed += batch.length;
      result.error = error.message;
      logger.error(`Supabase review sync batch failed: ${error.message}`);
    }
  }

  return result;
}

module.exports = {
  GRAB_REVIEWS_TABLE,
  BATCH_SIZE,
  PLACEHOLDER_NAME,
  cleanText,
  displayName,
  toRow,
  toRows,
  resolveSupabaseConfig,
  upsertBatch,
  syncReviews,
};
