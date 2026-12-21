/**
 * How much each user signal says about interest. Positive = more like this,
 * negative = less. Tune here; nothing else hard-codes these numbers.
 *
 * "view" is special: the app reports how long a card was on screen (dwellMs) and
 * the server turns that into a signal (long read = +1, fast skip = -1).
 */
const EVENT_WEIGHTS = {
    like: 3,
    share: 3,
    bookmark: 2,
    read_full: 2, // opened the publisher page
    chat: 2, // asked the assistant about the article
    dislike: -3,
    not_interested: -2, // also mutes the category (hard filter)
    hide_source: 0, // hard filter only
    view: 0, // weight comes from dwell, see viewWeight
};

const EVENT_TYPES = Object.keys(EVENT_WEIGHTS);
const DWELL_READ_MS = 15000;
const DWELL_SKIP_MS = 2000;

function viewWeight(dwellMs) {
    if (!Number.isFinite(dwellMs)) return 0;
    if (dwellMs >= DWELL_READ_MS) return 1;
    if (dwellMs < DWELL_SKIP_MS) return -1;
    return 0;
}

function eventWeight(event) {
    return event.type === 'view' ? viewWeight(event.dwellMs) : (EVENT_WEIGHTS[event.type] ?? 0);
}

module.exports = { EVENT_WEIGHTS, EVENT_TYPES, eventWeight, viewWeight, DWELL_READ_MS, DWELL_SKIP_MS };
