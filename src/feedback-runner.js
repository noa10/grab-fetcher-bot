require('dotenv').config();

const logger = require('./utils/logger');
const { sleep } = require('./utils/helpers');
const database = require('./config/database');
const Feedback = require('./models/Feedback');
const GrabBot = require('./services/grabBot');
const FeedbackService = require('./services/feedbackService');
const supabaseFeedbackSync = require('./services/supabaseFeedbackSync');

/**
 * Fetch customer reviews once and upsert them into Mongo.
 *
 * Deliberately separate from the order polling cycle: orders are intraday and
 * gated to trading hours, whereas reviews trickle in around the clock and are
 * not worth spending a portal login on every 5 minutes.
 *
 * Usage:
 *   npm run fetch-feedback                 # default window (90 days)
 *   npm run fetch-feedback -- --days 30    # narrower window
 *   npm run fetch-feedback -- --all        # full history backfill
 *   npm run fetch-feedback -- --dry-run    # fetch, report, write nothing
 *   npm run fetch-feedback -- --no-supabase # skip the storefront mirror
 */
class FeedbackRunner {
  constructor(options = {}) {
    this.bot = options.bot || new GrabBot();
    this.service = null;
    this.dryRun = !!options.dryRun;
    this.backfillAll = !!options.all;
    this.days = options.days ? parseInt(options.days, 10) : null;
    // Mirrors --dry-run's intent for the storefront mirror only: useful for a
    // run that must not touch production while debugging the portal side.
    this.skipStorefrontSync = !!options.skipStorefrontSync;
    // Injectable so the probe / forced-login branches can be tested without a
    // browser; production always uses the real service.
    this.serviceFactory = options.serviceFactory || ((page) => new FeedbackService(page));
    // The probe waits for the post-login redirect to settle, then retries once
    // on a navigation race. Shortened to 0 in tests.
    this.probeSettleMs = options.probeSettleMs ?? 1500;
    this.probeRetryMs = options.probeRetryMs ?? 2000;
    if (this.days !== null && (!Number.isInteger(this.days) || this.days <= 0)) {
      // Defence in depth: parseArgs already rejects these from the CLI, but the
      // class is also constructed directly (tests, future callers) so a bad value
      // must not be able to produce a window that ends before it starts.
      throw new Error(`FeedbackRunner: days must be a positive integer, got ${options.days}`);
    }
  }

  async init() {
    logger.feedback('Initializing Grab Feedback fetcher...');
    await database.connect();
    logger.database('Database connected successfully');

    await this.bot.initBrowser();
    await this.bot.login();

    this.service = this.serviceFactory(this.bot.getPage());
    await this.verifySession();

    logger.feedback('Logged into Grab Merchant portal');
    return true;
  }

  /**
   * Prove the session is genuinely authenticated before fetching reviews.
   *
   * tryReuseSession() only checks that the portal SPA shell rendered, which is
   * also true when the restored cookie snapshot is stale. The feedback page then
   * receives the HTML login page instead of JSON, its reviews XHR never fires,
   * and captureCsrfToken() fails — that was the daily 19:30 UTC first-attempt
   * failure, with the systemd retry doing a full login and succeeding.
   *
   * The CSRF-free overview endpoint is the probe. It is only a sanity-check
   * aggregate, so an outage or shape change must NOT kill the run: only an
   * auth-shaped failure (401/403, or a 200 whose body is not JSON) justifies a
   * full login. Anything else is logged and the run continues — fetchReviews()
   * will fail loudly with a 403 that names CSRF-vs-session.
   */
  async verifySession() {
    const probeSession = async () => {
      // login() can return while the post-login redirect is still in flight, so
      // a probe can hit "Execution context was destroyed" through no fault of
      // the session. Retry that specific race once.
      await sleep(this.probeSettleMs);
      try {
        await this.service.fetchOverview(this.getWindow());
      } catch (e) {
        if (!/Execution context was destroyed|navigat/i.test(e.message)) throw e;
        await sleep(this.probeRetryMs);
        await this.service.fetchOverview(this.getWindow());
      }
    };

    try {
      await probeSession();
      logger.feedback('Session verified against the feedback API');
      return true;
    } catch (e) {
      if (!FeedbackRunner.isAuthFailure(e)) {
        logger.feedback(
          `Session probe failed for a non-auth reason (${e.message}) — continuing; ` +
          'fetchReviews will fail loudly if the session is bad'
        );
        return false;
      }

      logger.feedback(`Session probe failed with an auth error (${e.message}) — forcing a full login`);
      await this.bot.login({ force: true });
      this.service = this.serviceFactory(this.bot.getPage());

      try {
        await probeSession();
        logger.feedback('Session verified after forced login');
        return true;
      } catch (e2) {
        if (FeedbackRunner.isAuthFailure(e2)) throw e2;
        logger.feedback(
          `Post-login probe still failing for a non-auth reason (${e2.message}) — continuing`
        );
        return false;
      }
    }
  }

  /**
   * A stale session shows up either as an auth status or as a 200 whose body is
   * the HTML login page (JSON.parse failed). Both mean "log in again"; a 5xx or
   * a response-shape change does not.
   */
  static isAuthFailure(error) {
    if (!error) return false;
    if (error.status === 401 || error.status === 403) return true;
    return error.status === 200 && error.nonJson === true;
  }

  /**
   * Resolve the fetch window.
   *
   * --all sets the window far in the past; the API honours startDate and the
   * nextToken chain simply runs to exhaustion. Verified: paginating from 2019
   * returned 124 reviews back to 2023-05-16 before the token stopped.
   */
  getWindow() {
    if (this.backfillAll) {
      return { startDate: new Date('2019-01-01T00:00:00.000Z'), endDate: new Date() };
    }
    const days = this.days || 90;
    const endDate = new Date();
    return {
      startDate: new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000),
      endDate,
      days
    };
  }

  async runOnce() {
    const startTime = Date.now();
    try {
      const window = this.getWindow();
      logger.feedback(
        `Fetching reviews ${window.startDate.toISOString().slice(0, 10)} → ` +
        `${window.endDate.toISOString().slice(0, 10)}`
      );

      const reviews = await this.service.fetchReviews(window);

      // The overview call needs no CSRF and gives us the portal's own aggregate
      // to sanity-check our row count against.
      let overview = null;
      try {
        overview = await this.service.fetchOverview(window);
        logger.feedback(
          `Portal overview: avg ${overview.averageRating?.toFixed(2)} ` +
          `across ${overview.ratingCount} ratings`
        );
      } catch (e) {
        logger.feedback(`Overview fetch failed (non-fatal): ${e.message}`);
      }

      if (reviews.length === 0) {
        logger.feedback('No reviews returned');
        return { success: true, fetched: 0, inserted: 0, updated: 0 };
      }

      const result = await this.saveReviews(reviews);

      // Surface what actually matters operationally.
      const unreplied = reviews.filter(r => !(r.reviewReplies || []).some(Boolean)).length;
      const lowRated = reviews.filter(r => r.rating <= 3).length;
      logger.feedback(
        `Fetched ${result.total}: ${result.inserted} new, ${result.updated} updated. ` +
        `${unreplied} awaiting merchant reply, ${lowRated} rated 3 or below.`
      );

      if (overview && result.total !== 0) {
        logger.feedback(
          `Sanity check: fetched ${result.total} written reviews vs portal ` +
          `ratingCount ${overview.ratingCount} (these differ legitimately — ` +
          `ratingCount is all-time and includes ratings without written reviews).`
        );
      }

      // Mirror into the public storefront table. Runs after the Mongo write so
      // the system of record is already safe, and never fails the run.
      const storefrontSync = await this.syncToStorefront(reviews);

      await this.reportWorstAspects();

      logger.performance('Feedback fetch cycle', startTime);
      return { success: true, ...result, overview, storefrontSync };
    } catch (error) {
      logger.error('Error during feedback fetch cycle:', error);
      logger.performance('Feedback fetch cycle (error)', startTime);
      return { success: false, error: error.message };
    }
  }

  /**
   * Upsert reviews keyed on reviewID.
   *
   * $set only the mutable fields rather than replacing the document, so a
   * partial payload can never blank out data written by an earlier scrape.
   *
   * Unchanged reviews are skipped via a content hash. Without it every daily run
   * rewrote all 124 documents — bumping fetchedAt/lastUpdated/updatedAt — so the
   * daily timer generated pure write churn and made "when did we last actually
   * see a change?" unanswerable. Grab does mutate reviews (a merchant reply
   * lands, text is edited), so the hash covers the mutable payload and those
   * still write through.
   */
  async saveReviews(reviews) {
    if (this.dryRun) {
      logger.feedback(`DRY RUN — would write ${reviews.length} reviews`);
      return { total: reviews.length, inserted: 0, updated: 0, unchanged: 0, dryRun: true };
    }

    const existing = await Feedback.find(
      { reviewID: { $in: reviews.map(r => r.reviewID) } },
      { reviewID: 1, contentHash: 1 }
    ).lean();
    const existingById = new Map(existing.map(d => [d.reviewID, d]));

    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    let failed = 0;

    for (const review of reviews) {
      // Per-review try/catch: one malformed payload (a rating outside 1-5, an
      // unparseable createdAt) must not abort the batch and leave the remaining
      // reviews unwritten. A partial save is worse than a logged skip — the run
      // reports what it skipped instead of failing opaquely.
      try {
        const doc = FeedbackService.toDocument(review);
        const hash = FeedbackService.contentHash(doc);
        const prior = existingById.get(doc.reviewID);

        if (prior) {
          // No change since last scrape: skip the write entirely so updatedAt
          // remains a truthful "content last changed" signal.
          if (prior.contentHash && prior.contentHash === hash) {
            unchanged++;
            continue;
          }
          await Feedback.updateOne(
            { reviewID: doc.reviewID },
            { $set: { ...doc, contentHash: hash, lastUpdated: new Date() } }
          );
          updated++;
        } else {
          try {
            await Feedback.create({ ...doc, contentHash: hash });
            inserted++;
          } catch (e) {
            // Duplicate key means a concurrent run won the race — not an error.
            if (e.code === 11000) {
              await Feedback.updateOne(
                { reviewID: doc.reviewID },
                { $set: { ...doc, contentHash: hash, lastUpdated: new Date() } }
              );
              updated++;
            } else {
              throw e;
            }
          }
        }
      } catch (e) {
        failed++;
        // Log the id, never the review text.
        logger.error(
          `Failed to store review ${review.reviewID || '<no id>'}: ${e.message}`
        );
      }
    }

    if (inserted > 0) {
      logger.database(`Stored ${inserted} new reviews`);
    }
    if (unchanged > 0) {
      logger.feedback(`Skipped ${unchanged} unchanged review(s) — content hash unchanged`);
    }
    if (failed > 0) {
      logger.feedback(`WARNING: ${failed} review(s) could not be stored and were skipped`);
    }
    return { total: reviews.length, inserted, updated, unchanged, failed };
  }

  /**
   * Mirror the reviews into the Mad Krapow storefront database.
   *
   * Mongo is the system of record; this is a read-only public projection for the
   * homepage review section. A failure here (missing credentials, Supabase down,
   * RLS misconfigured) must never fail the fetch job, so everything is caught
   * and reported as an operational warning.
   */
  async syncToStorefront(reviews) {
    if (this.dryRun) {
      logger.feedback(`DRY RUN — would mirror ${reviews.length} review(s) to Supabase`);
      return { configured: true, attempted: 0, synced: 0, skipped: 0, failed: 0, dryRun: true };
    }
    if (this.skipStorefrontSync) {
      logger.feedback('Storefront sync skipped (--no-supabase)');
      return null;
    }

    try {
      const result = await supabaseFeedbackSync.syncReviews(reviews);
      if (!result.configured) return result;

      logger.feedback(
        `Storefront mirror: ${result.synced}/${result.attempted} review(s) synced` +
        (result.skipped > 0 ? `, ${result.skipped} skipped as invalid` : '') +
        (result.failed > 0 ? `, ${result.failed} failed` : '')
      );
      return result;
    } catch (error) {
      // syncReviews already swallows per-batch errors; this covers anything
      // unexpected (a non-array payload, a bug in the mapping).
      logger.error(`Storefront mirror failed (non-fatal): ${error.message}`);
      return { configured: true, attempted: 0, synced: 0, skipped: 0, failed: 0, error: error.message };
    }
  }

  /** Log the aspects customers complain about — the actionable part. */
  async reportWorstAspects() {
    if (this.dryRun) return;
    try {
      const breakdown = await Feedback.getAspectSentimentBreakdown(3650);
      if (breakdown.length === 0) {
        logger.feedback('No aspect-level feedback recorded.');
        return;
      }
      logger.feedback('Aspect sentiment (all history) — complaints first:');
      for (const b of breakdown) {
        logger.feedback(
          `  ${String(b._id || 'unknown').padEnd(18)} ` +
          `complaints=${String(b.negative).padStart(3)}  ` +
          `praise=${String(b.positive).padStart(3)}  ` +
          `mentions=${String(b.mentioned).padStart(3)}`
        );
      }
      logger.feedback(
        "  ('mentions' = Grab's NLP flagged the topic in the review text; " +
        'not sentiment)'
      );
    } catch (e) {
      logger.feedback(`Aspect report failed: ${e.message}`);
    }
  }

  async cleanup() {
    try {
      if (this.bot) await this.bot.cleanup();
      await database.disconnect();
      logger.feedback('Cleanup completed');
    } catch (error) {
      logger.error('Error during cleanup:', error);
    }
  }
}

/**
 * Parse CLI flags, rejecting anything malformed.
 *
 * These are validated here rather than in the constructor because a bad flag must
 * fail loudly and exit non-zero. Previously `--days -5` produced a window whose
 * start is AFTER its end, so the run silently fetched nothing and still reported
 * success, and `--days abc` quietly fell back to 90. A cron job hitting either
 * would look healthy while collecting no reviews at all.
 *
 * @returns {{dryRun: boolean, all: boolean, days: number|null}}
 * @throws {Error} with a usage message on bad input.
 */
function parseArgs(args) {
  const options = {
    dryRun: args.includes('--dry-run'),
    all: args.includes('--all'),
    days: null,
    skipStorefrontSync: args.includes('--no-supabase'),
  };

  const daysIdx = args.indexOf('--days');
  if (daysIdx === -1) return options;

  if (options.all) {
    throw new Error('--days and --all are mutually exclusive: --all already fetches everything.');
  }

  const raw = args[daysIdx + 1];
  // A missing value, or the next flag being taken as the value, is the common
  // typo (`--days --dry-run`) and must not be read as NaN -> 90.
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error('--days requires a positive integer, e.g. --days 30.');
  }

  const days = Number(raw);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`--days must be a positive integer, got "${raw}".`);
  }
  // Cap so a typo cannot ask the portal for a century of pagination.
  if (days > 3650) {
    throw new Error(`--days ${days} exceeds the 3650-day maximum. Use --all for full history.`);
  }

  options.days = days;
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    // Before init(): the logger may not be ready and no browser should launch for
    // a command that cannot succeed.
    console.error(`Argument error: ${error.message}`);
    console.error('Usage: node src/feedback-runner.js [--days N | --all] [--dry-run] [--no-supabase]');
    process.exit(2);
  }

  const runner = new FeedbackRunner(options);
  let exitCode = 0;

  try {
    await runner.init();
    const result = await runner.runOnce();

    if (result.success) {
      logger.feedback('Feedback fetch completed successfully.');
    } else {
      logger.error(`Feedback fetch failed: ${result.error}`);
      exitCode = 1;
    }
  } catch (error) {
    logger.error('Failed to run feedback fetch job:', error);
    exitCode = 1;
  } finally {
    await runner.cleanup();
  }

  process.exit(exitCode);
}

if (require.main === module) {
  main().catch(error => {
    console.error('💥 Feedback runner crashed:', error);
    process.exit(1);
  });
}

module.exports = FeedbackRunner;
// parseArgs is exported for the CLI-validation tests; it is not part of the
// runner's own API.
module.exports.parseArgs = parseArgs;
