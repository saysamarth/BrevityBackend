const { createFcm, loadServiceAccount } = require('./fcm');

const disabled = Object.freeze({
    enabled: false,
    async send() {
        return { ok: false, invalidToken: false, error: 'push disabled (FIREBASE_SERVICE_ACCOUNT not set)' };
    },
});

let cached;

/**
 * The push sender for this environment. Without FIREBASE_SERVICE_ACCOUNT
 * it is a no-op sender (enabled: false), so everything else keeps working.
 */
function getPusher(env = process.env) {
    if (cached && env === process.env) return cached;
    const account = loadServiceAccount(env.FIREBASE_SERVICE_ACCOUNT);
    const pusher = account ? createFcm({ serviceAccount: account }) : disabled;
    if (env === process.env) cached = pusher;
    return pusher;
}

module.exports = { getPusher, disabled };
