/**
 * Article chat v2 (auth):
 *   POST /api/chat/threads                 { articleId? , article: {title, url, …}, lang?, fresh? }
 *   GET  /api/chat/threads/:id
 *   POST /api/chat/threads/:id/messages    { content } | { action }
 *        Accept: text/event-stream (or ?stream=1) → Server-Sent Events:
 *          event: sources  [{ n, articleId, title, sourceName, url }]
 *          event: delta    { text }
 *          event: done     { message, cached }
 *          event: error    { message, status }
 *        otherwise one JSON response.
 */
const mongoose = require('mongoose');
const Article = require('../news/article.model');
const Thread = require('./thread.model');
const { answerTurn, ACTIONS } = require('./chat.service');
const { LANG_NAMES } = require('./prompt');
const { LLMError } = require('../../providers/llm');
const { trackServerEvent } = require('../personalization/profile.service');

const REUSE_THREAD_MS = 24 * 3600e3;
const MAX_QUESTION = 2000;

const actionList = () => Object.entries(ACTIONS).map(([key, a]) => ({ key, label: a.label }));

function toApiThread(t) {
    return {
        id: String(t._id),
        articleId: t.articleId ? String(t.articleId) : null,
        article: t.article,
        lang: t.lang || null,
        messages: (t.messages || []).map((m) => ({
            role: m.role,
            content: m.content,
            action: m.action || null,
            citations: (m.citations || []).map((c) => ({ ...c, articleId: c.articleId ? String(c.articleId) : null })),
            followUps: m.followUps || [],
            at: m.at,
        })),
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
    };
}

function cleanArticle(a = {}) {
    const s = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : undefined);
    const publishedAt = a.publishedAt ? new Date(a.publishedAt) : undefined;
    return {
        title: s(a.title, 500),
        description: s(a.description, 3000),
        content: s(a.content, 20000),
        sourceName: s(a.sourceName || a.source?.name, 200),
        url: s(a.url, 2000),
        urlToImage: s(a.urlToImage, 2000),
        publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : undefined,
        lang: s(a.lang, 3),
    };
}

async function createThread(req, res, next) {
    try {
        const body = req.body || {};
        const lang = typeof body.lang === 'string' && LANG_NAMES[body.lang.toLowerCase()] ? body.lang.toLowerCase() : undefined;
        let stored = null;
        if (body.articleId && mongoose.isValidObjectId(body.articleId)) stored = await Article.findById(body.articleId).lean();
        const given = cleanArticle(body.article);
        if (!stored && given.url) stored = await Article.findOne({ url: given.url }).lean();
        const article = stored ? cleanArticle({ ...given, ...stored, content: (stored.content || '').length >= (given.content || '').length ? stored.content : given.content }) : given;
        if (!article.title || !article.url || !/^https?:\/\//.test(article.url)) {
            return res.status(400).json({ success: false, message: 'article.title and article.url are required' });
        }

        if (!body.fresh) {
            const existing = await Thread.findOne({
                userId: req.user._id,
                articleUrl: article.url,
                updatedAt: { $gte: new Date(Date.now() - REUSE_THREAD_MS) },
            }).sort({ updatedAt: -1 }).lean();
            if (existing) {
                if (lang && existing.lang !== lang) await Thread.updateOne({ _id: existing._id }, { $set: { lang } });
                return res.json({ success: true, data: { thread: toApiThread({ ...existing, lang: lang || existing.lang }), actions: actionList() } });
            }
        }
        const thread = await Thread.create({ userId: req.user._id, articleId: stored?._id, articleUrl: article.url, article, lang });
        return res.status(201).json({ success: true, data: { thread: toApiThread(thread.toObject()), actions: actionList() } });
    } catch (error) {
        return next(error);
    }
}

async function getThread(req, res, next) {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid thread id' });
    try {
        const thread = await Thread.findOne({ _id: req.params.id, userId: req.user._id }).lean();
        if (!thread) return res.status(404).json({ success: false, message: 'Thread not found' });
        return res.json({ success: true, data: { thread: toApiThread(thread), actions: actionList() } });
    } catch (error) {
        return next(error);
    }
}

function errorInfo(error) {
    if (error.status === 429) return { status: 429, message: error.message };
    if (error instanceof LLMError) {
        const status = error.status || 502;
        return { status, message: status < 500 && error.code !== 'auth' ? error.message : 'The assistant is unavailable right now' };
    }
    return { status: 500, message: 'The assistant is unavailable right now' };
}

async function postMessage(req, res, next) {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid thread id' });
    const { content, action } = req.body || {};
    if (action !== undefined && !Object.hasOwn(ACTIONS, action)) {
        return res.status(400).json({ success: false, message: `Unknown action. Use one of: ${Object.keys(ACTIONS).join(', ')}` });
    }
    if (action === undefined && (typeof content !== 'string' || !content.trim() || content.length > MAX_QUESTION)) {
        return res.status(400).json({ success: false, message: `content must be 1-${MAX_QUESTION} characters` });
    }

    let thread;
    try {
        thread = await Thread.findOne({ _id: req.params.id, userId: req.user._id }).lean();
    } catch (error) {
        return next(error);
    }
    if (!thread) return res.status(404).json({ success: false, message: 'Thread not found' });

    const wantsStream = String(req.query.stream) === '1' || (req.get('accept') || '').includes('text/event-stream');
    const aborter = new AbortController();
    // 'close' on the response (not the request) means the client went away before we finished.
    res.on('close', () => { if (!res.writableEnded) aborter.abort(); });
    const firstTurn = !(thread.messages || []).length;

    if (!wantsStream) {
        try {
            const out = await answerTurn({ thread, content, action, signal: aborter.signal });
            if (firstTurn && thread.articleId) trackServerEvent(req.user._id, thread.articleId, 'chat');
            const [msg] = toApiThread({ messages: [out.assistant] }).messages;
            return res.json({ success: true, data: { message: msg, cached: out.cached } });
        } catch (error) {
            const { status, message } = errorInfo(error);
            if (status >= 500) console.error('chat error:', error.code || '', error.message);
            return res.status(status).json({ success: false, message });
        }
    }

    res.status(200);
    res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const send = (event, data) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.flush?.();
    };
    try {
        const out = await answerTurn({
            thread,
            content,
            action,
            signal: aborter.signal,
            onSources: (sources) => send('sources', sources),
            onDelta: (text) => send('delta', { text }),
        });
        if (firstTurn && thread.articleId) trackServerEvent(req.user._id, thread.articleId, 'chat');
        const [msg] = toApiThread({ messages: [out.assistant] }).messages;
        send('done', { message: msg, cached: out.cached });
    } catch (error) {
        const info = errorInfo(error);
        if (info.status >= 500 && !aborter.signal.aborted) console.error('chat stream error:', error.code || '', error.message);
        send('error', info);
    }
    return res.end();
}

module.exports = { createThread, getThread, postMessage, toApiThread, cleanArticle };
