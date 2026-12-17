const assert = require('assert');
const path = require('path');
const mockery = require('mockery');
const sinon = require('sinon');

// With test_workers enabled, Nightwatch runs each spec in a worker that builds its own
// TestObservability and never calls launchTestSession(). The worker had no git root,
// so every executed test reached TestHub with vc_filepath: null while hooks and
// skipped tests (reported from the main process) kept it.
describe('TestObservability - vc_filepath from test workers', function () {
  const modulePath = '/repo/tests/specs/login.js';
  const expectedVcFilePath = path.join('tests', 'specs', 'login.js');
  let savedEnv;
  let sandbox;
  let helper;
  let TestMap;
  let TestObservability;

  beforeEach(() => {
    savedEnv = {...process.env};
    sandbox = sinon.createSandbox();
    mockery.enable({useCleanCache: true, warnOnUnregistered: false});
    mockery.registerMock('./utils/requestHelper', {makeRequest: sandbox.stub().rejects(new Error('offline'))});
    helper = require('../../../src/utils/helper');
    TestMap = require('../../../src/utils/testMap');
    TestObservability = require('../../../src/testObservability');
  });

  afterEach(() => {
    sandbox.restore();
    mockery.deregisterAll();
    mockery.disable();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
  });

  const launchMainProcess = async (gitMetadata) => {
    sandbox.stub(helper, 'getGitMetaData').resolves(gitMetadata);
    sandbox.stub(helper, 'getPackageVersion').returns('3.16.0');
    const main = new TestObservability();
    main.configure({'@nightwatch/browserstack': {test_observability: {enabled: true}}});
    await main.launchTestSession();

    return main;
  };

  const workerTest = () => ({
    metadata: {name: 'Login', tags: [], modulePath, host: 'hub.browserstack.com', sessionId: 's1', sessionCapabilities: {}},
    testcase: 'logs in',
    testCaseData: () => '',
    settings: {},
    envelope: {'logs in': {startTimestamp: 1700000000000}}
  });

  it('gives a worker the git root the main process found', async () => {
    const main = await launchMainProcess({root: '/repo'});
    const worker = new TestObservability();

    assert.strictEqual(main.getVcFilePath(modulePath), expectedVcFilePath);
    assert.strictEqual(worker.getVcFilePath(modulePath), expectedVcFilePath);
  });

  it('sends vc_filepath on test events from a worker', async () => {
    await launchMainProcess({root: '/repo'});
    const worker = new TestObservability();
    sandbox.stub(worker, 'getTestBody').returns('');
    sandbox.stub(helper, 'getIntegrationsObject').returns({});
    sandbox.stub(TestMap, 'getSessionSnapshot').returns(null);
    const upload = sandbox.stub(helper, 'uploadEventData').resolves();

    await worker.sendTestRunEvent('TestRunStarted', workerTest(), 'uuid-1');

    sinon.assert.calledOnce(upload);
    assert.strictEqual(upload.firstCall.args[0].test_run.vc_filepath, expectedVcFilePath);
  });

  it('keeps vc_filepath null in the main process and workers when there is no git root', async () => {
    process.env.BROWSERSTACK_TESTHUB_GIT_ROOT = '/stale-root';
    const main = await launchMainProcess({});
    const worker = new TestObservability();

    assert.strictEqual(process.env.BROWSERSTACK_TESTHUB_GIT_ROOT, undefined);
    assert.strictEqual(main.getVcFilePath(modulePath), null);
    assert.strictEqual(worker.getVcFilePath(modulePath), null);
  });
});
