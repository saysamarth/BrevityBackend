/**
 * Push notifications step. Runs at the end of every ingest (after stories are
 * updated), and can be run alone: `node jobs/notify.js`.
 * Does nothing unless FIREBASE_SERVICE_ACCOUNT is set.
 */
const { getPusher } = require('../src/providers/push');
const { sendBreaking } = require('../src/modules/notify/breaking');
const { sendDigests } = require('../src/modules/notify/digest');
const { sendStoryUpdates } = require('../src/modules/notify/storyUpdates');
const { sendCorrections } = require('../src/modules/notify/corrections');

function notifyModels() {
    return {
        Story: require('../src/modules/stories/story.model'),
        Article: require('../src/modules/news/article.model'),
        Device: require('../src/modules/notify/device.model'),
        Profile: require('../src/modules/personalization/profile.model'),
        Settings: require('../src/modules/notify/settings.model'),
        Notification: require('../src/modules/notify/notification.model'),
        Event: require('../src/modules/personalization/event.model'),
    };
}

async function runNotifications({ now = new Date(), pusher = getPusher(), m = notifyModels(), log = () => {} } = {}) {
    if (!pusher.enabled) return { skipped: 'push disabled' };
    const summary = {};
    try {
        summary.breaking = await sendBreaking({ now, pusher, m, log });
    } catch (error) {
        summary.breaking = { error: error.message };
    }
    try {
        summary.digest = await sendDigests({ now, pusher, m, log });
    } catch (error) {
        summary.digest = { error: error.message };
    }
    try {
        summary.storyUpdates = await sendStoryUpdates({ now, pusher, m, log });
    } catch (error) {
        summary.storyUpdates = { error: error.message };
    }
    try {
        summary.corrections = await sendCorrections({ now, pusher, m, log });
    } catch (error) {
        summary.corrections = { error: error.message };
    }
    return summary;
}

if (require.main === module) {
    const { connectToDB } = require('../src/config/db');
    connectToDB()
        .then(() => runNotifications({ log: console.log }))
        .then((s) => {
            console.log(JSON.stringify(s));
            process.exit(0);
        })
        .catch((error) => {
            console.error(JSON.stringify({ error: error.message }));
            process.exit(1);
        });
}

module.exports = { runNotifications, notifyModels };
