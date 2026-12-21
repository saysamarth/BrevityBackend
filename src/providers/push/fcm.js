const axios = require('axios');
const { JWT } = require('google-auth-library');

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const ANDROID_CHANNEL = 'blyft_news'; // created by the app

/**
 * FIREBASE_SERVICE_ACCOUNT holds the Firebase service-account key, either as
 * raw JSON or base64-encoded JSON (easier to paste into GitHub/Vercel secrets).
 * Returns null when unset or unreadable.
 */
function loadServiceAccount(raw) {
    if (!raw || !String(raw).trim()) return null;
    const text = String(raw).trim();
    for (const candidate of [text, Buffer.from(text, 'base64').toString('utf8')]) {
        try {
            const json = JSON.parse(candidate);
            if (json.client_email && json.private_key && json.project_id) return json;
        } catch {
            // try the next form
        }
    }
    return null;
}

/** FCM data values must be strings. */
function stringifyData(data = {}) {
    const out = {};
    for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null) out[k] = String(v);
    return out;
}

/** Build one FCM HTTP v1 message. */
function buildMessage(token, { title, body, image, data, collapseKey }) {
    return {
        token,
        notification: { title, body, ...(image ? { image } : {}) },
        data: stringifyData(data),
        android: {
            priority: 'high',
            ...(collapseKey ? { collapse_key: collapseKey } : {}),
            notification: { channel_id: ANDROID_CHANNEL, ...(image ? { image } : {}) },
        },
        apns: { payload: { aps: { sound: 'default' } }, ...(image ? { fcm_options: { image } } : {}) },
    };
}

/** Is this FCM error a dead token (delete the device)? */
function isInvalidToken(error) {
    const status = error.response?.status;
    const details = error.response?.data?.error?.details || [];
    const codes = details.map((d) => d.errorCode).filter(Boolean);
    if (codes.includes('UNREGISTERED')) return true;
    if (status === 404) return true;
    return status === 400 && codes.includes('INVALID_ARGUMENT') && /token/i.test(error.response?.data?.error?.message || '');
}

/**
 * Push sender over the FCM HTTP v1 API (no firebase-admin dependency).
 * send(token, message) → { ok: true } | { ok: false, invalidToken, error }
 */
function createFcm({ serviceAccount, http = axios, auth } = {}) {
    const client = auth || new JWT({ email: serviceAccount.client_email, key: serviceAccount.private_key, scopes: [SCOPE] });
    const url = `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`;

    async function send(token, message) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const { token: accessToken } = await client.getAccessToken();
                await http.post(url, { message: buildMessage(token, message) }, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    timeout: 10_000,
                });
                return { ok: true };
            } catch (error) {
                if (isInvalidToken(error)) return { ok: false, invalidToken: true };
                const status = error.response?.status;
                const retryable = !status || status === 429 || status >= 500;
                if (!retryable || attempt === 1) {
                    return { ok: false, invalidToken: false, error: `${status || 'network'}: ${error.response?.data?.error?.message || error.message}` };
                }
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
        return { ok: false, invalidToken: false, error: 'unreachable' };
    }

    return { enabled: true, projectId: serviceAccount.project_id, send };
}

module.exports = { createFcm, loadServiceAccount, buildMessage, isInvalidToken, stringifyData, ANDROID_CHANNEL };
