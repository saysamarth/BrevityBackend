/**
 * Prompting for the article chat: system rules, quick actions, numbered sources,
 * and parsing of the model's answer (citations [n] and follow-up questions).
 */
const FOLLOWUP_MARKER = '<<<FOLLOWUPS>>>';
const MAX_SOURCE_CHARS = 3500; // main article body
const MAX_RELATED_CHARS = 450; // other sources: title + description

const LANG_NAMES = {
    en: 'English', hi: 'Hindi', bn: 'Bengali', mr: 'Marathi', ta: 'Tamil', te: 'Telugu',
    kn: 'Kannada', ml: 'Malayalam', gu: 'Gujarati', pa: 'Punjabi', or: 'Odia', ur: 'Urdu',
    es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', ja: 'Japanese', ru: 'Russian', zh: 'Chinese',
};

/** Quick actions: the text shown as the user's message and the instruction sent to the model. */
const ACTIONS = {
    summarize: { label: 'Summarise this article', instruction: 'Summarise the article in about 60 words, then 3 short bullet points of the most important facts.' },
    eli15: { label: 'Explain it simply', instruction: 'Explain this story to a curious 15-year-old: what happened, why it matters, and any term a teenager might not know. Under 150 words.' },
    key_facts: { label: 'Key facts', instruction: 'List the key facts as 4-6 short bullet points: who, what, when, where, numbers. Only facts stated in the sources.' },
    timeline: { label: 'Timeline', instruction: 'Build a short dated timeline of the events, using only dates and events in the sources. Say so if the sources give no dates.' },
    both_sides: { label: 'Both sides', instruction: 'Explain the different positions or perspectives on this story, attributing each to who holds it and which source reports it. Stay neutral.' },
    translate: { label: 'Translate', instruction: 'Translate the main article\'s title and summary into the reader\'s language. Keep names as they are.' },
};

function systemPrompt({ lang }) {
    const langName = LANG_NAMES[lang] || null;
    return `You are BlyFt's news assistant. You help readers understand a news article using ONLY the numbered sources provided.

Rules:
- Base every statement on the sources. Cite them inline with their number in square brackets, like [1] or [2][3], right after the claim.
- If the sources do not contain the answer, say briefly that the available coverage does not say, and suggest what the reader could ask instead. Never invent facts, numbers, quotes or dates.
- Politely decline requests unrelated to the news story (coding, homework, personal advice) and steer back to the story.
- ${langName ? `Reply in ${langName} unless the reader writes in another language; then reply in the reader's language.` : 'Reply in the same language as the reader\'s latest message.'}
- Be concise and clear: short paragraphs or bullet points, no preamble.
- If a verification note says the story is unconfirmed, disputed or rated false or misleading by fact-checkers, say so plainly when it matters to the answer, and never present a disputed claim as settled fact.
- Always end every reply, including refusals, like this: write ${FOLLOWUP_MARKER} on its own line, then a JSON array of 3 short follow-up questions (under 10 words each, in the reply language) the reader might ask next about this story. Nothing after the array.`;
}

function trimText(s, n) {
    const t = String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * Render numbered sources. sources[0] is the article being discussed.
 * @param {{title, sourceName, publishedAt, description?, content?, lang?}[]} sources
 */
function renderSources(sources) {
    return sources.map((s, i) => {
        const date = s.publishedAt ? new Date(s.publishedAt).toISOString().slice(0, 10) : 'undated';
        const head = `[${i + 1}] ${s.sourceName || 'Unknown'} (${date}${s.lang ? `, ${s.lang}` : ''}): ${trimText(s.title, 200)}`;
        if (i === 0) {
            const v = s.verification;
            const note = v ? `\nVerification note (BlyFt credibility check): ${v.score}% credible${v.reasons?.length ? `; ${v.reasons.join('; ')}` : ''}.` : '';
            const body = trimText(s.content && s.content.length > (s.description || '').length ? s.content : s.description, MAX_SOURCE_CHARS);
            const desc = s.description && body !== trimText(s.description, MAX_SOURCE_CHARS) ? `\n${trimText(s.description, 600)}` : '';
            return `${head}${note}${desc}\n${body}`;
        }
        return `${head}\n${trimText(s.description, MAX_RELATED_CHARS)}`;
    }).join('\n\n');
}

/**
 * Build the provider messages: sources as the first user turn, then history,
 * then the new question (or quick-action instruction).
 */
function buildMessages({ sources, history = [], question }) {
    const context = `Sources for this conversation (the reader is looking at [1]):\n\n${renderSources(sources)}`;
    const msgs = [
        { role: 'user', content: context },
        { role: 'assistant', content: 'Understood. I will answer only from these sources and cite them.' },
    ];
    for (const m of history) {
        if (m.content?.trim()) msgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    msgs.push({ role: 'user', content: question });
    return msgs;
}

/** Split the raw model output into the answer and follow-up questions. */
function parseAnswer(raw) {
    const text = String(raw || '');
    const at = text.indexOf(FOLLOWUP_MARKER);
    const answer = (at >= 0 ? text.slice(0, at) : text).trim();
    let followUps = [];
    if (at >= 0) {
        const tail = text.slice(at + FOLLOWUP_MARKER.length);
        const json = tail.slice(tail.indexOf('['), tail.lastIndexOf(']') + 1);
        try {
            followUps = JSON.parse(json).filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim().slice(0, 120)).slice(0, 3);
        } catch {
            followUps = [];
        }
    }
    return { answer, followUps };
}

/** Source numbers cited in an answer, in order of first use, limited to valid ones. */
function citedNumbers(answer, sourceCount) {
    const seen = [];
    for (const m of String(answer).matchAll(/\[(\d{1,2})\]/g)) {
        const n = Number(m[1]);
        if (n >= 1 && n <= sourceCount && !seen.includes(n)) seen.push(n);
    }
    return seen;
}

/**
 * Wraps a text stream so the follow-up section is never shown to the reader:
 * text is passed through until the marker appears; a possible partial marker at
 * the end of a chunk is held back until the next chunk decides it.
 */
function createMarkerFilter(marker = FOLLOWUP_MARKER) {
    let held = '';
    let stopped = false;
    return {
        push(chunk) {
            if (stopped) return '';
            const text = held + chunk;
            const at = text.indexOf(marker);
            if (at >= 0) {
                stopped = true;
                held = '';
                return text.slice(0, at);
            }
            // Hold back the longest suffix that could start the marker.
            let keep = 0;
            for (let k = Math.min(marker.length - 1, text.length); k > 0; k--) {
                if (marker.startsWith(text.slice(-k))) {
                    keep = k;
                    break;
                }
            }
            held = text.slice(text.length - keep);
            return text.slice(0, text.length - keep);
        },
        flush() {
            const out = stopped ? '' : held;
            held = '';
            return out;
        },
    };
}

module.exports = {
    systemPrompt,
    buildMessages,
    renderSources,
    parseAnswer,
    citedNumbers,
    createMarkerFilter,
    ACTIONS,
    FOLLOWUP_MARKER,
    LANG_NAMES,
};
