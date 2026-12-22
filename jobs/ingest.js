#!/usr/bin/env node
/**
 * Ingest job: fetch feeds → store new articles → fill missing images → classify →
 * embed → cluster into stories, with the LLM steps kept inside free-tier daily budgets.
 * Runs on a schedule in GitHub Actions (.github/workflows/ingest.yml) or locally:
 *
 *   node jobs/ingest.js            # normal run
 *   node jobs/ingest.js --dry-run  # fetch only, no DB writes, no LLM calls
 *
 * Idempotent: re-running never duplicates articles or re-embeds them.
 * Logs a single JSON summary line; never logs secrets (logs are public).
 */
require('dotenv').config({ quiet: true });

const { connectToDB } = require('../src/config/db');
const { loadSourceConfigs, createSources, fetchAll } = require('../src/providers/sources');
const { upsertRawItems } = require('../src/modules/news/article.store');
const { embedItems } = require('../src/modules/ingest/embedder');
const { quotaClock, runAllowance, getUsage, addUsage } = require('../src/modules/ingest/quota');
const { fillMissingImages } = require('../src/modules/ingest/ogImage');
const { classifyItems } = require('../src/modules/ingest/classifier');
const { clusterPending } = require('../src/modules/stories/clusterer');
const factchecks = require('../src/modules/verify/factchecks');
const { claimCheckPending } = require('../src/modules/verify/claims');
const { matchFactChecks } = require('../src/modules/verify/factcheckMatch');
const { groundedPending } = require('../src/modules/verify/grounded');
const { scorePending } = require('../src/modules/verify/score');

const HOUR = 3600e3;

function readConfig(env = process.env) {
    const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
    return {
        lookbackHours: num(env.INGEST_LOOKBACK_HOURS, 48),
        intervalMin: num(env.INGEST_INTERVAL_MIN, 30),
        embedDailyBudget: num(env.EMBED_DAILY_BUDGET, 800), // leave ~200/day for query embeddings
        embedPerRunCap: num(env.EMBED_PER_RUN_CAP, 200),
        embedRpm: num(env.EMBED_RPM, 90),
        embedMaxAgeHours: num(env.EMBED_MAX_AGE_HOURS, 72),
        imageFillPerRun: num(env.IMAGE_FILL_PER_RUN, 150),
        // Classification: LLM calls (one per batch), not articles.
        classifyModel: env.CLASSIFY_MODEL || 'gemini-flash-lite-latest',
        classifyDailyBudget: num(env.CLASSIFY_DAILY_BUDGET, 300),
        classifyPerRunCap: num(env.CLASSIFY_PER_RUN_CAP, 12),
        classifyBatchSize: num(env.CLASSIFY_BATCH_SIZE, 25),
        classifyRpm: num(env.CLASSIFY_RPM, 10),
        classifyMaxAgeHours: num(env.CLASSIFY_MAX_AGE_HOURS, 48),
        // Story clustering (no LLM calls: uses stored embeddings + Atlas vector search).
        clusterPerRunCap: num(env.CLUSTER_PER_RUN_CAP, 400),
        clusterSameLang: num(env.CLUSTER_SAME_LANG_THRESHOLD, 0.86),
        clusterCrossLang: num(env.CLUSTER_CROSS_LANG_THRESHOLD, 0.85),
        // Fact-check feeds (src/modules/verify/factchecks.js).
        factcheckLookbackDays: num(env.FACTCHECK_LOOKBACK_DAYS, 7),
        factcheckPerRun: num(env.FACTCHECK_PER_RUN, 40),
        factcheckEmbedPerRun: num(env.FACTCHECK_EMBED_PER_RUN, 40),
        // LLM calls (batches of 15 headlines) for pages without ClaimReview markup.
        factcheckLlmDailyBudget: num(env.FACTCHECK_LLM_DAILY_BUDGET, 24),
        factcheckLlmPerRunCap: num(env.FACTCHECK_LLM_PER_RUN_CAP, 3),
        // Claim check (src/modules/verify/claims.js): LLM calls, each covering verifyBatchSize stories.
        verifyModel: env.VERIFY_MODEL || env.CLASSIFY_MODEL || 'gemini-flash-lite-latest',
        verifyDailyBudget: num(env.VERIFY_DAILY_BUDGET, 150),
        verifyPerRunCap: num(env.VERIFY_PER_RUN_CAP, 12),
        verifyBatchSize: num(env.VERIFY_BATCH_SIZE, 5),
        verifyRpm: num(env.VERIFY_RPM, 10),
        // Fact-check matching: LLM confirmation calls (8 pairs each) and Google API queries.
        factmatchDailyBudget: num(env.FACTMATCH_DAILY_BUDGET, 40),
        factmatchPerRunCap: num(env.FACTMATCH_PER_RUN_CAP, 4),
        factmatchMinCos: num(env.FACTMATCH_MIN_COS, 0.8),
        groundedDailyBudget: num(env.GROUNDED_DAILY_BUDGET, 20),
        groundedPerRunCap: num(env.GROUNDED_PER_RUN_CAP, 3),
        factcheckApiPerRun: num(env.FACTCHECK_API_PER_RUN, 10),
    };
}

/**
 * Embed pending articles, newest first (trust breaks ties), within today's allowance.
 * @returns {Promise<object>} summary
 */
async function embedPending({ Article, cfg, now = new Date(), embed = embedItems, usage = { getUsage, addUsage } }) {
    const used = await usage.getUsage('embed', { now });
    const allowance = runAllowance({
        dailyBudget: cfg.embedDailyBudget,
        used,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.embedPerRunCap,
    });
    const filter = {
        embedding: { $exists: false },
        publishedAt: { $gte: new Date(now.getTime() - cfg.embedMaxAgeHours * HOUR) },
        origin: 'ingest',
    };
    const pending = await Article.countDocuments(filter);
    if (!allowance || !pending) return { usedToday: used, allowance, pending, embedded: 0, failed: 0, errors: [] };

    const docs = await Article.find(filter)
        .sort({ publishedAt: -1, trust: -1 })
        .limit(allowance)
        .select('_id title description')
        .lean();

    const res = await embed(docs, { requestsPerMinute: cfg.embedRpm });
    // Count what we attempted: failed batches may still have consumed quota.
    await usage.addUsage('embed', docs.length, { now });

    const ops = docs
        .map((d, i) => res.vectors[i] && { updateOne: { filter: { _id: d._id }, update: { $set: { embedding: res.vectors[i], embeddedAt: now } } } })
        .filter(Boolean);
    if (ops.length) await Article.bulkWrite(ops, { ordered: false });

    return { usedToday: used + docs.length, allowance, pending, embedded: res.embedded, failed: res.failed, errors: res.errors };
}

/**
 * Classify unclassified recent articles, newest first, within today's call budget.
 * @returns {Promise<object>} summary
 */
async function classifyPending({ Article, cfg, now = new Date(), classify = classifyItems, usage = { getUsage, addUsage } }) {
    const used = await usage.getUsage('classify', { now });
    const allowance = runAllowance({
        dailyBudget: cfg.classifyDailyBudget,
        used,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.classifyPerRunCap,
    });
    const filter = {
        origin: 'ingest',
        classifiedAt: { $exists: false },
        publishedAt: { $gte: new Date(now.getTime() - cfg.classifyMaxAgeHours * HOUR) },
    };
    const pending = await Article.countDocuments(filter);
    if (!allowance || !pending) return { usedToday: used, allowance, pending, classified: 0, errors: [] };

    const docs = await Article.find(filter)
        .sort({ publishedAt: -1, trust: -1 })
        .limit(allowance * cfg.classifyBatchSize)
        .select('_id title description lang sourceName')
        .lean();

    const res = await classify(docs, {
        model: cfg.classifyModel,
        batchSize: cfg.classifyBatchSize,
        maxCalls: allowance,
        requestsPerMinute: cfg.classifyRpm,
    });
    await usage.addUsage('classify', res.calls, { now });

    const ops = docs
        .map((d, i) => res.results[i] && { updateOne: { filter: { _id: d._id }, update: { $set: { ...res.results[i], classifiedAt: now } } } })
        .filter(Boolean);
    if (ops.length) await Article.bulkWrite(ops, { ordered: false });

    return { usedToday: used + res.calls, allowance, pending, classified: ops.length, errors: res.errors };
}

/**
 * Read professional fact-checkers' feeds into the factchecks collection: store new
 * items, read their claim + verdict, embed the claims (shares the embed quota).
 * @returns {Promise<object>} summary
 */
async function factCheckStep({ cfg, now = new Date(), items, usage = { getUsage, addUsage } }) {
    const FactCheck = require('../src/modules/verify/factcheck.model');
    const store = await factchecks.storeFactChecks(items, { FactCheck, now });
    const llmUsed = await usage.getUsage('factcheck-llm', { now });
    const llmAllowance = runAllowance({
        dailyBudget: cfg.factcheckLlmDailyBudget,
        used: llmUsed,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.factcheckLlmPerRunCap,
    });
    const resolved = await factchecks.resolvePending({
        FactCheck, perRunCap: cfg.factcheckPerRun, llmAllowance, llmModel: cfg.classifyModel,
    });
    await usage.addUsage('factcheck-llm', resolved.llmCalls, { now });
    const embedded = await factchecks.embedFactChecks({ FactCheck, now, maxItems: cfg.factcheckEmbedPerRun, requestsPerMinute: cfg.embedRpm });
    await usage.addUsage('embed', embedded.attempted, { now });
    return { ...store, ...resolved, embedded: embedded.embedded, embedErrors: embedded.errors };
}

/**
 * Check story claims across outlets within today's call budget.
 * @returns {Promise<object>} summary
 */
async function claimsStep({ Article, cfg, now = new Date(), usage = { getUsage, addUsage }, check }) {
    const used = await usage.getUsage('verify', { now });
    const allowance = runAllowance({
        dailyBudget: cfg.verifyDailyBudget,
        used,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.verifyPerRunCap,
    });
    const res = await claimCheckPending({
        Article, now, allowance, batchSize: cfg.verifyBatchSize, model: cfg.verifyModel, requestsPerMinute: cfg.verifyRpm, ...(check ? { check } : {}),
    });
    await usage.addUsage('verify', res.calls, { now });
    return { usedToday: used + res.calls, allowance, ...res };
}

/**
 * Match stories against published fact-checks; confirm candidate pairs within budget.
 * @returns {Promise<object>} summary
 */
async function factMatchStep({ Article, cfg, now = new Date(), usage = { getUsage, addUsage }, match = matchFactChecks }) {
    const used = await usage.getUsage('factmatch', { now });
    const confirmAllowance = runAllowance({
        dailyBudget: cfg.factmatchDailyBudget,
        used,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.factmatchPerRunCap,
    });
    const res = await match({
        Article, now, confirmAllowance, minCos: cfg.factmatchMinCos, apiQueries: cfg.factcheckApiPerRun, model: cfg.verifyModel,
    });
    await usage.addUsage('factmatch', res.calls, { now });
    return { usedToday: used + res.calls, allowance: confirmAllowance, ...res };
}

/** Web-search check of serious single-source stories. Off unless GROUNDED_CHECK=true. */
async function groundedStep({ Article, cfg, now = new Date(), usage = { getUsage, addUsage }, check = groundedPending, search }) {
    const used = await usage.getUsage('grounded', { now });
    const allowance = runAllowance({
        dailyBudget: cfg.groundedDailyBudget,
        used,
        minuteOfDay: quotaClock(now).minuteOfDay,
        intervalMin: cfg.intervalMin,
        perRunCap: cfg.groundedPerRunCap,
    });
    const res = await check({ Article, now, allowance, ...(search ? { search } : {}) });
    if (res.calls) await usage.addUsage('grounded', res.calls, { now });
    return { usedToday: used + (res.calls || 0), allowance, ...res };
}

async function run({ dryRun = false, cfg = readConfig(), log = console.log } = {}) {
    const started = Date.now();
    const now = new Date();
    const configs = loadSourceConfigs();
    const sources = createSources(configs);
    const { items, errors: feedErrors } = await fetchAll(sources, { since: new Date(now.getTime() - cfg.lookbackHours * HOUR) });

    const checkers = createSources(factchecks.loadFactcheckerConfigs());
    const fc = await fetchAll(checkers, { since: new Date(now.getTime() - cfg.factcheckLookbackDays * 24 * HOUR) });

    const summary = {
        at: now.toISOString(),
        dryRun,
        sources: sources.length,
        fetched: items.length,
        feedErrors,
        factcheckFeeds: { sources: checkers.length, fetched: fc.items.length, feedErrors: fc.errors },
    };

    if (!dryRun) {
        await connectToDB();
        const Article = require('../src/modules/news/article.model');
        summary.store = await upsertRawItems(items, { now });
        summary.images = await fillMissingImages({
            Article,
            now,
            perRunCap: cfg.imageFillPerRun,
            skipSources: configs.filter((c) => c.ogImage === false).map((c) => c.id),
        });
        // Before article embedding so fact-check claims get their (small) share of the embed quota.
        summary.factchecks = await factCheckStep({ cfg, now, items: fc.items });
        summary.classify = await classifyPending({ Article, cfg, now });
        summary.embed = await embedPending({ Article, cfg, now });
        summary.stories = await clusterPending({
            Article,
            now,
            perRunCap: cfg.clusterPerRunCap,
            sameLangThreshold: cfg.clusterSameLang,
            crossLangThreshold: cfg.clusterCrossLang,
        });
        summary.claims = await claimsStep({ Article, cfg, now });
        summary.factMatch = await factMatchStep({ Article, cfg, now });
        summary.grounded = await groundedStep({ Article, cfg, now });
        // Plain rules, no LLM: every recent story and loose article gets a credibility score.
        summary.credibility = await scorePending({ Article, now });
        // Push notifications need fresh stories, so they run last. No-op without FCM credentials.
        summary.notify = await require('./notify').runNotifications({ now, log });
    }

    summary.ms = Date.now() - started;
    log(JSON.stringify(summary));
    return summary;
}

if (require.main === module) {
    run({ dryRun: process.argv.includes('--dry-run') })
        // rss-parser and the Mongo pool keep handles open; exit explicitly.
        .then(() => process.exit(0))
        .catch((error) => {
            console.error(JSON.stringify({ error: error.message }));
            process.exit(1);
        });
}

module.exports = { run, embedPending, classifyPending, factCheckStep, claimsStep, factMatchStep, groundedStep, readConfig };
