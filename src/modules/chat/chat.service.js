/**
 * Article chat v2: threads, retrieval (RAG), streaming answers with citations.
 *
 * Sources for each answer, numbered for [n] citations:
 *   [1]      the article the reader is on
 *   [2..]    other outlets' coverage of the same story (stories module)
 *   [..n]    related recent articles (Atlas vector search on [1]'s stored embedding)
 * Retrieval uses stored embeddings only, so chatting never spends embed quota.
 *
 * Quick-action answers (summarise, key facts, …) are the same for everyone, so
 * they are cached per article+action+language for a day.
 */
const mongoose = require('mongoose');
const { VECTOR_INDEX_NAME } = require('../ingest/vectorIndex');
const { getUsage, addUsage } = require('../ingest/quota');
const { systemPrompt, buildMessages, parseAnswer, citedNumbers, createMarkerFilter, ACTIONS } = require('./prompt');

const DAY = 864e5;
const HISTORY_MESSAGES = 10;
const THREAD_TTL_DAYS = 30;
const SAME_STORY_MAX = 4;
const RELATED_MAX = 3;
const SOURCE_FIELDS = '_id title description content sourceName url urlToImage publishedAt lang storyId credibility';

const cacheSchema = new mongoose.Schema(
    { _id: String, content: String, citations: Array, followUps: [String], expiresAt: { type: Date, index: { expireAfterSeconds: 0 } } },
    { versionKey: false, collection: 'chat_cache' },
);
const ChatCache = mongoose.models.ChatCache || mongoose.model('ChatCache', cacheSchema);

function limits(env = process.env) {
    return {
        userDaily: Number(env.CHAT_USER_DAILY_LIMIT) || 50,
        globalDaily: Number(env.CHAT_GLOBAL_DAILY_LIMIT) || 900,
        model: env.CHAT_MODEL || undefined, // default: the provider's GEMINI_MODEL
    };
}

/** Throws {status:429} when the user or the whole app is over today's chat budget. */
async function checkLimits(userId, { usage = { getUsage }, now = new Date(), cfg = limits() } = {}) {
    const [mine, all] = await Promise.all([usage.getUsage(`chat:${userId}`, { now }), usage.getUsage('chat', { now })]);
    if (mine >= cfg.userDaily) throw Object.assign(new Error(`Daily chat limit reached (${cfg.userDaily}). Try again tomorrow.`), { status: 429 });
    if (all >= cfg.globalDaily) throw Object.assign(new Error('The assistant is busy today. Try again later.'), { status: 429 });
}

async function countUsage(userId, { usage = { addUsage }, now = new Date() } = {}) {
    await Promise.all([usage.addUsage(`chat:${userId}`, 1, { now }), usage.addUsage('chat', 1, { now })]);
}

/** [1] + same story + related, deduplicated. */
/** How well-supported the article is, for the assistant (only once scores are shown to readers). */
async function verificationNote(main) {
    const gate = require('../verify/gate');
    if (!gate.showing()) return undefined;
    const story = main.storyId
        ? await require('../stories/story.model').findById(main.storyId).select('verification').lean()
        : null;
    const v = story?.verification || main.credibility;
    if (!v?.score) return undefined;
    return { score: v.score, label: v.label, reasons: (v.reasons || []).map((r) => r.text).slice(0, 4) };
}

async function gatherSources(thread, { Article = require('../news/article.model') } = {}) {
    const main = thread.articleId
        ? await Article.findById(thread.articleId).select(`${SOURCE_FIELDS} +embedding`).lean()
        : null;
    const first = {
        articleId: main?._id,
        title: main?.title || thread.article.title,
        description: main?.description || thread.article.description,
        content: (main?.content || '').length > (thread.article.content || '').length ? main.content : thread.article.content,
        sourceName: main?.sourceName || thread.article.sourceName,
        url: main?.url || thread.article.url,
        publishedAt: main?.publishedAt || thread.article.publishedAt,
        lang: main?.lang || thread.article.lang,
    };
    const sources = [first];
    if (!main) return sources;
    first.verification = await verificationNote(main);

    const used = new Set([String(main._id)]);
    const usedTitles = new Set([first.title?.toLowerCase()]);
    const push = (a) => {
        if (used.has(String(a._id)) || usedTitles.has(a.title?.toLowerCase())) return false;
        used.add(String(a._id));
        usedTitles.add(a.title?.toLowerCase());
        sources.push({ articleId: a._id, title: a.title, description: a.description, sourceName: a.sourceName, url: a.url, publishedAt: a.publishedAt, lang: a.lang });
        return true;
    };

    if (main.storyId) {
        const same = await Article.find({ storyId: main.storyId, _id: { $ne: main._id } })
            .sort({ trust: -1, publishedAt: 1 })
            .limit(SAME_STORY_MAX * 2)
            .select(SOURCE_FIELDS)
            .lean();
        // Prefer different publishers: other outlets' perspectives first.
        same.sort((a, b) => (a.sourceName === main.sourceName) - (b.sourceName === main.sourceName));
        let n = 0;
        for (const a of same) if (n < SAME_STORY_MAX && push(a)) n++;
    }
    if (main.embedding?.length) {
        const since = new Date(new Date(main.publishedAt).getTime() - 7 * DAY);
        try {
            const related = await Article.aggregate([
                { $vectorSearch: { index: VECTOR_INDEX_NAME, path: 'embedding', queryVector: main.embedding, numCandidates: 100, limit: 10, filter: { publishedAt: { $gte: since } } } },
                { $project: { title: 1, description: 1, sourceName: 1, url: 1, publishedAt: 1, lang: 1, storyId: 1, score: { $meta: 'vectorSearchScore' } } },
            ]);
            let n = 0;
            for (const a of related) {
                // Same-story articles are already in; below ~0.8 cosine it's a different topic.
                if (n >= RELATED_MAX || 2 * a.score - 1 < 0.8) continue;
                if (main.storyId && String(a.storyId) === String(main.storyId)) continue;
                if (push(a)) n++;
            }
        } catch {
            // Vector search is optional context; answer from what we have.
        }
    }
    return sources;
}

function toCitations(answer, sources) {
    return citedNumbers(answer, sources.length).map((n) => {
        const s = sources[n - 1];
        return { n, articleId: s.articleId, title: s.title, sourceName: s.sourceName, url: s.url };
    });
}

const cacheKey = (thread, action) => `${thread.articleUrl}|${action}|${thread.lang || 'auto'}`;

/**
 * Answer one turn and persist it. Streams through onDelta(text) when given.
 * @param {object} p
 * @param {object} p.thread   lean thread doc
 * @param {string} [p.content] the reader's question
 * @param {string} [p.action]  a key of ACTIONS instead of a question
 * @param {Function} [p.onDelta] receives visible answer text as it arrives
 * @param {Function} [p.onSources] receives the numbered sources before generation
 * @returns {Promise<{user:object, assistant:object, cached:boolean}>}
 */
async function answerTurn({
    thread,
    content,
    action,
    onDelta = () => {},
    onSources = () => {},
    signal,
    llm,
    Thread = require('./thread.model'),
    cache = ChatCache,
    sourcesFn = gatherSources,
    usage,
    now = new Date(),
    cfg = limits(),
}) {
    const userMsg = { role: 'user', content: action ? ACTIONS[action].label : content.trim(), action, at: now };
    const sources = await sourcesFn(thread);
    onSources(sources.map((s, i) => ({ n: i + 1, articleId: s.articleId, title: s.title, sourceName: s.sourceName, url: s.url })));

    let assistant;
    let cached = false;
    if (action && !thread.messages?.length) {
        const hit = await cache.findById(cacheKey(thread, action)).lean();
        if (hit) {
            cached = true;
            onDelta(hit.content);
            assistant = { role: 'assistant', content: hit.content, citations: hit.citations, followUps: hit.followUps, at: new Date() };
        }
    }

    if (!assistant) {
        await checkLimits(thread.userId, { now, cfg, ...(usage ? { usage } : {}) });
        const provider = llm || require('../../providers/llm').getLLM();
        const history = (thread.messages || []).slice(-HISTORY_MESSAGES).map((m) => ({ role: m.role, content: m.content }));
        const question = action ? `${ACTIONS[action].instruction}` : userMsg.content;
        const request = {
            model: cfg.model,
            system: systemPrompt({ lang: thread.lang }),
            messages: buildMessages({ sources, history, question }),
            temperature: 0.4,
            maxTokens: 4096,
            signal,
        };
        await countUsage(thread.userId, { now, ...(usage ? { usage } : {}) });

        let raw = '';
        const filter = createMarkerFilter();
        const it = provider.stream(request);
        for (let r = await it.next(); !r.done; r = await it.next()) {
            raw += r.value;
            const visible = filter.push(r.value);
            if (visible) onDelta(visible);
        }
        const tail = filter.flush();
        if (tail) onDelta(tail);

        const { answer, followUps } = parseAnswer(raw);
        assistant = { role: 'assistant', content: answer, citations: toCitations(answer, sources), followUps, at: new Date() };
        if (action && !thread.messages?.length && answer) {
            await cache.updateOne(
                { _id: cacheKey(thread, action) },
                { $set: { content: answer, citations: assistant.citations, followUps, expiresAt: new Date(now.getTime() + DAY) } },
                { upsert: true },
            );
        }
    }

    await Thread.updateOne(
        { _id: thread._id },
        {
            $push: { messages: { $each: [userMsg, assistant] } },
            $set: { updatedAt: new Date(), expiresAt: new Date(now.getTime() + THREAD_TTL_DAYS * DAY) },
        },
    );
    return { user: userMsg, assistant, cached };
}

module.exports = { answerTurn, gatherSources, checkLimits, toCitations, limits, ChatCache, ACTIONS };
