const test = require('node:test');
const assert = require('node:assert');
const { assetLinks, appleAppSiteAssociation } = require('../src/modules/share/wellKnown');

test('assetlinks is empty without fingerprints', () => {
  assert.deepStrictEqual(assetLinks({}), []);
});

test('assetlinks lists package and upper-cased fingerprints', () => {
  const [entry] = assetLinks({ ANDROID_SHA256_FINGERPRINTS: 'aa:bb , CC:DD' });
  assert.strictEqual(entry.target.package_name, 'com.unity.blyft');
  assert.deepStrictEqual(entry.target.sha256_cert_fingerprints, ['AA:BB', 'CC:DD']);
  assert.deepStrictEqual(entry.relation, ['delegate_permission/common.handle_all_urls']);
});

test('assetlinks honours a custom package', () => {
  const [entry] = assetLinks({ ANDROID_SHA256_FINGERPRINTS: 'AA', ANDROID_APP_PACKAGE: 'x.y' });
  assert.strictEqual(entry.target.package_name, 'x.y');
});

test('AASA covers /n/* for configured app ids', () => {
  assert.deepStrictEqual(appleAppSiteAssociation({}).applinks.details, []);
  const d = appleAppSiteAssociation({ IOS_APP_IDS: 'TEAM.com.unity.blyft' }).applinks.details[0];
  assert.deepStrictEqual(d.appIDs, ['TEAM.com.unity.blyft']);
  assert.deepStrictEqual(d.components, [{ '/': '/n/*' }]);
});

test('handlers serve application/json over HTTP', async () => {
  const express = require('express');
  const { assetLinksHandler, aasaHandler } = require('../src/modules/share/wellKnown');
  const app = express();
  app.get('/.well-known/assetlinks.json', assetLinksHandler);
  app.get('/.well-known/apple-app-site-association', aasaHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/.well-known/assetlinks.json', '/.well-known/apple-app-site-association']) {
      const res = await fetch(base + path);
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get('content-type'), /application\/json/);
      await res.json();
    }
  } finally {
    server.close();
  }
});
