// App Links (Android) and Universal Links (iOS) association files, so https://<host>/n/<id>
// opens the app directly when it is installed. Everything comes from env so a new signing
// key or iOS team needs no code change.

const DEFAULT_ANDROID_PACKAGE = 'com.unity.blyft';

function list(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function assetLinks(env = process.env) {
  const fingerprints = list(env.ANDROID_SHA256_FINGERPRINTS).map((f) => f.toUpperCase());
  if (!fingerprints.length) return [];
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: env.ANDROID_APP_PACKAGE || DEFAULT_ANDROID_PACKAGE,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

function appleAppSiteAssociation(env = process.env) {
  const appIDs = list(env.IOS_APP_IDS); // e.g. TEAMID.com.unity.blyft
  return {
    applinks: {
      details: appIDs.length ? [{ appIDs, components: [{ '/': '/n/*' }] }] : [],
    },
  };
}

function sendJson(body) {
  return (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('application/json').send(JSON.stringify(body()));
  };
}

module.exports = {
  assetLinks,
  appleAppSiteAssociation,
  assetLinksHandler: sendJson(() => assetLinks()),
  aasaHandler: sendJson(() => appleAppSiteAssociation()),
};
