const assert = require('assert');

const helper = require('../../../src/utils/helper');

// Legacy (JSON Wire) sessions, e.g. Firefox 46 on Windows 8.1, return the
// browser version and OS as `version` / `platform`, not the W3C keys.
describe('helper.getIntegrationsObject - browser version and platform', function () {
  const host = 'hub.browserstack.com';

  it('reads the W3C keys', () => {
    const caps = {browserName: 'chrome', browserVersion: '159.0.8154.59', platformName: 'windows'};
    const result = helper.getIntegrationsObject(caps, 'sid', host, '11');
    assert.strictEqual(result.browser, 'chrome');
    assert.strictEqual(result.browser_version, '159.0.8154.59');
    assert.strictEqual(result.platform, 'windows');
    assert.strictEqual(result.platform_version, '11');
  });

  it('falls back to the JSON Wire keys', () => {
    const caps = {browserName: 'firefox', version: '46.0', platform: 'WINDOWS'};
    const result = helper.getIntegrationsObject(caps, 'sid', host, '8.1');
    assert.strictEqual(result.browser, 'firefox');
    assert.strictEqual(result.browser_version, '46.0');
    assert.strictEqual(result.platform, 'WINDOWS');
    assert.strictEqual(result.platform_version, '8.1');
  });

  it('prefers the W3C keys when both are present', () => {
    const caps = {browserName: 'chrome', browserVersion: '120.0', version: '119.0', platformName: 'windows', platform: 'WINDOWS'};
    const result = helper.getIntegrationsObject(caps, 'sid', host);
    assert.strictEqual(result.browser_version, '120.0');
    assert.strictEqual(result.platform, 'windows');
  });
});
