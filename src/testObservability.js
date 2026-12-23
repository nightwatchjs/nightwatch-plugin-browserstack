const os = require('os');
const path = require('path');
const fs = require('fs');
const stripAnsi = require('strip-ansi');
const {v4: uuidv4} = require('uuid');
const helper = require('./utils/helper');
const {makeRequest} = require('./utils/requestHelper');
const CrashReporter = require('./utils/crashReporter');
const Logger = require('./utils/logger');
const {API_URL, BATCH_EVENT_URL, TAKE_SCREENSHOT_REGEX} = require('./utils/constants');
const OrchestrationUtils = require('./testorchestration/orchestrationUtils');
const AccessibilityAutomation = require('./accessibilityAutomation');
const accessibilityScripts = require('./scripts/accessibilityScripts');
const TestMap = require('./utils/testMap');
const CustomTagManager = require('./utils/customTagManager');
const hooksMap = {};
const accessibilityAutomation = new AccessibilityAutomation();

// LTS: the result of a test the runner cut mid-run. TestHub maps `result` by exact match,
// and on its fast path one unknown spelling drops every co-polled event of the tenant.
const LTS_INTERRUPTED_RESULT = 'interrupted';
// TestHub drops a meta whose JSON is longer than 131072 chars whole; keep headroom below it.
const LTS_META_MAX_CHARS = 131072 - 4096;

// The earliest steps whose {steps} JSON fits LTS_META_MAX_CHARS, as a new array (the snapshot).
const stepsThatFit = (steps) => {
  const kept = [];
  if (!Array.isArray(steps)) {
    return kept;
  }
  let size = JSON.stringify({steps: []}).length;
  for (const step of steps) {
    size += (JSON.stringify(step) ?? 'null').length + (kept.length ? 1 : 0);
    if (size > LTS_META_MAX_CHARS) {
      break;
    }
    kept.push(step);
  }

  return kept;
};

class TestObservability {
  configure(settings = {}) {
    this._settings = settings['@nightwatch/browserstack'] || {};
    this._parentSettings = settings; // Store full settings to access top-level options

    // Initialize environment variables only if they're not already set
    if (!process.env.BROWSERSTACK_TEST_OBSERVABILITY && !process.env.BROWSERSTACK_TEST_REPORTING) {
      process.env.BROWSERSTACK_TEST_OBSERVABILITY = 'true';
      process.env.BROWSERSTACK_TEST_REPORTING = 'true';
    }

    // Check for top-level testObservability or testReporting flags
    const topLevelFlag = helper.parseBooleanSetting(
      helper.isUndefined(settings.testObservability) ? settings.testReporting : settings.testObservability
    );
    if (!helper.isUndefined(topLevelFlag)) {
      process.env.BROWSERSTACK_TEST_OBSERVABILITY = String(topLevelFlag);
      process.env.BROWSERSTACK_TEST_REPORTING = String(topLevelFlag);
    }

    // Check for test_observability or test_reporting configuration
    const observabilityConfig = this._settings.test_observability || this._settings.test_reporting;
    const testReportingOptions = this._settings.testReportingOptions || this._settings.testObservabilityOptions;

    if (!helper.isUndefined(observabilityConfig) && !helper.isUndefined(observabilityConfig.enabled)) {
      const enabled = helper.parseBooleanSetting(observabilityConfig.enabled);
      if (typeof observabilityConfig.enabled !== 'boolean') {
        Logger.warn(`Interpreting test_observability.enabled=${JSON.stringify(observabilityConfig.enabled)} as ${enabled}. Set a boolean to remove the ambiguity.`);
      }
      process.env.BROWSERSTACK_TEST_OBSERVABILITY = String(enabled);
      process.env.BROWSERSTACK_TEST_REPORTING = String(enabled);
    }

    if (process.argv.includes('--disable-test-observability') || process.argv.includes('--disable-test-reporting')) {
      process.env.BROWSERSTACK_TEST_OBSERVABILITY = 'false';
      process.env.BROWSERSTACK_TEST_REPORTING = 'false';

      return;
    }

    this._testRunner = settings.test_runner;
    this._bstackOptions = {};
    if (settings && settings.desiredCapabilities && settings.desiredCapabilities['bstack:options']) {
      this._bstackOptions = settings.desiredCapabilities['bstack:options'];
    }

    if (observabilityConfig || testReportingOptions || this._bstackOptions) {
      this._user = helper.getObservabilityUser(observabilityConfig || testReportingOptions, this._bstackOptions);
      this._key = helper.getObservabilityKey(observabilityConfig || testReportingOptions, this._bstackOptions);
      if (!this._user || !this._key) {
        Logger.error('Could not start Test Reporting and Analytics : Missing authentication token');
        process.env.BROWSERSTACK_TEST_OBSERVABILITY = 'false';
        process.env.BROWSERSTACK_TEST_REPORTING = 'false';

        return;
      }
      CrashReporter.setCredentialsForCrashReportUpload(this._user, this._key);
      CrashReporter.setConfigDetails(settings);
    }

    // Also check for top-level testReportingOptions or testObservabilityOptions
    if (settings.testReportingOptions || settings.testObservabilityOptions) {
      const topLevelOptions = settings.testReportingOptions || settings.testObservabilityOptions;
      if (!this._user || !this._key) {
        this._user = helper.getObservabilityUser(topLevelOptions, this._bstackOptions);
        this._key = helper.getObservabilityKey(topLevelOptions, this._bstackOptions);
        if (this._user && this._key) {
          CrashReporter.setCredentialsForCrashReportUpload(this._user, this._key);
          CrashReporter.setConfigDetails(settings);
        }
      }
    }
  }

  getVcFilePath(filePath) {
    const gitRoot = this._gitMetadata ? this._gitMetadata.root : process.env.BROWSERSTACK_TESTHUB_GIT_ROOT;

    return gitRoot ? path.relative(gitRoot, filePath) : null;
  }

  async launchTestSession() {
    // Records that a build was intended, so a run that ends without a uuid can say so
    // even though the failure path turns the product flags back off.
    process.env.BROWSERSTACK_TESTHUB_BUILD_ATTEMPTED = 'true';

    // Support both old and new configuration options at different levels
    const testReportingOptions = this._settings.test_observability ||
                   this._settings.test_reporting ||
                   this._settings.testReportingOptions ||
                   this._settings.testObservabilityOptions ||
                   this._parentSettings?.testReportingOptions ||
                   this._parentSettings?.testObservabilityOptions ||
                   {};
    const testPlanId = helper.getTestPlanId(this._settings);
    const accessibility = helper.isAccessibilityEnabled(this._parentSettings);
    const accessibilityOptions = accessibility ? this._settings.accessibilityOptions || {} : {};
    this._gitMetadata = await helper.getGitMetaData();
    // Test workers load a fresh plugin instance and never call launchTestSession().
    if (this._gitMetadata && this._gitMetadata.root) {
      process.env.BROWSERSTACK_TESTHUB_GIT_ROOT = this._gitMetadata.root;
    } else {
      delete process.env.BROWSERSTACK_TESTHUB_GIT_ROOT;
    }
    const fromProduct = {
      test_observability: helper.parseBooleanSetting(
        this._settings.test_observability?.enabled ?? this._settings.test_reporting?.enabled) ?? false,
      accessibility: accessibility
    };
    const data = {
      format: 'json',
      project_name: helper.getProjectName(this._settings, this._bstackOptions, fromProduct),
      name: helper.getBuildName(this._settings, this._bstackOptions, fromProduct),
      build_identifier: testReportingOptions.buildIdentifier,
      description: testReportingOptions.buildDescription || '',
      started_at: new Date().toISOString(),
      tags: helper.getObservabilityBuildTags(this._settings, this._bstackOptions),
      host_info: helper.getHostInfo(),
      ci_info: helper.getCiInfo(),
      build_run_identifier: process.env.BROWSERSTACK_BUILD_RUN_IDENTIFIER,
      failed_tests_rerun: process.env.BROWSERSTACK_RERUN || false,
      version_control: this._gitMetadata,
      accessibility: {
        settings: accessibilityOptions
      },
      framework_details: {
        frameworkName: helper.getFrameworkName(this._testRunner),
        frameworkVersion: helper.getPackageVersion('nightwatch'),
        sdkVersion: helper.getAgentVersion(),
        language: 'javascript',
        testFramework: {
          name: 'nightwatch',
          version: helper.getPackageVersion('nightwatch')
        }
      },
      product_map: this.getProductMapForBuildStartCall(this._parentSettings),
      browserstackAutomation: helper.isBrowserstackInfra(this._settings),
      config: {},
      test_orchestration: this.getTestOrchestrationBuildStartData(this._parentSettings)
    };

    if (testPlanId) {
      data['test_management'] = {
        'test_plan_id': testPlanId
      };
    }

    const config = {
      auth: {
        username: this._user,
        password: this._key
      },
      headers: {
        'Content-Type': 'application/json',
        'X-BSTACK-TESTOPS': 'true'
      }
    };

    try {
      const response = await makeRequest('POST', 'api/v2/builds', data, config, API_URL);
      Logger.info('Build creation successful!');
      Logger.info(`Test plan id sent to build start: ${testPlanId}`);
      process.env.BS_TESTOPS_BUILD_COMPLETED = true;

      const responseData = response.data || {};
      if (responseData.jwt) {
        process.env.BROWSERSTACK_TESTHUB_JWT = responseData.jwt;
      }
      if (responseData.build_hashed_id) {
        process.env.BROWSERSTACK_TESTHUB_UUID = responseData.build_hashed_id;
      }
      this.processLaunchBuildResponse(responseData, this._settings);
    } catch (error) {
      if (error.response) {
        Logger.error(`EXCEPTION IN BUILD START EVENT : ${error.response.status} ${error.response.statusText} ${JSON.stringify(error.response.data)}`);
      } else if (error && typeof error === 'object' && !error.message) {
        // makeRequest rejects with response.body (a plain object) on non-2xx — surface its contents.
        Logger.error(`EXCEPTION IN BUILD START EVENT : ${JSON.stringify(error)}`);
      } else {
        Logger.error(`EXCEPTION IN BUILD START EVENT : ${error.message || error}`);
      }
      process.env.BS_TESTOPS_BUILD_COMPLETED = false;
      process.env.BROWSERSTACK_TEST_OBSERVABILITY = false;
      process.env.BROWSERSTACK_TEST_REPORTING = false;
    }
  }
  getTestOrchestrationBuildStartData(settings) {
    const orchestrationUtils = OrchestrationUtils.getInstance(settings);

    return orchestrationUtils.getBuildStartData();
  }

  processLaunchBuildResponse(responseData, settings) {
    if (helper.isTestObservabilitySession()) {
      this.processTestObservabilityResponse(responseData);
    }
    this.processAccessibilityResponse(responseData, settings);
  }

  processTestObservabilityResponse(responseData) {
    if (!responseData.observability) {
      this.handleErrorForObservability(null);

      return;
    }
    if (!responseData.observability.success) {
      this.handleErrorForObservability(responseData.observability);

      return;
    }
    process.env.BROWSERSTACK_TEST_OBSERVABILITY = 'true';
    process.env.BROWSERSTACK_TEST_REPORTING = 'true';
    if (responseData.observability.options.allow_screenshots) {
      process.env.BS_TESTOPS_ALLOW_SCREENSHOTS = responseData.observability.options.allow_screenshots.toString();
    }
  }

  processAccessibilityResponse(responseData, settings) {
    if (!responseData.accessibility) {
      if (settings.accessibility === true) {
        this.handleErrorForAccessibility(null);
      }

      return;
    }
    if (!responseData.accessibility.success) {
      this.handleErrorForAccessibility(responseData.accessibility);

      return;
    }

    if (responseData.accessibility.options) {
      const {accessibilityToken, pollingTimeout, scannerVersion} = helper.jsonifyAccessibilityArray(responseData.accessibility.options.capabilities, 'name', 'value');
      const scriptsJson = {
        'scripts': helper.jsonifyAccessibilityArray(responseData.accessibility.options.scripts, 'name', 'command'),
        'commands': responseData.accessibility.options.commandsToWrap?.commands ?? []
      };
      if (scannerVersion) {
        process.env.BSTACK_A11Y_SCANNER_VERSION = scannerVersion;
        Logger.debug(`Accessibility scannerVersion ${scannerVersion}`);
      }
      if (accessibilityToken) {
        process.env.BSTACK_A11Y_JWT = accessibilityToken;
        process.env.BROWSERSTACK_ACCESSIBILITY = 'true';
      }
      if (pollingTimeout) {
        process.env.BSTACK_A11Y_POLLING_TIMEOUT = pollingTimeout;
      }
      if (scriptsJson) {
        accessibilityScripts.update(scriptsJson);
        accessibilityScripts.store();
      }
    }
    process.env.IS_APP_ACCESSIBILITY = accessibilityAutomation.isAccessibilityAutomationSession() && helper.isAppAutomate();

  }

  handleErrorForObservability(error) {
    process.env.BROWSERSTACK_TEST_OBSERVABILITY = 'false';
    process.env.BROWSERSTACK_TEST_REPORTING = 'false';
    helper.logBuildError(error, 'Test Reporting and Analytics');
  }

  handleErrorForAccessibility(error) {
    process.env.BROWSERSTACK_ACCESSIBILITY = 'false';
    helper.logBuildError(error, 'Accessibility');
  }

  async stopBuildUpstream (timeout) {
    if (!process.env.BS_TESTOPS_BUILD_COMPLETED) {
      return;
    }
    if (!process.env.BROWSERSTACK_TESTHUB_JWT) {
      Logger.info('[STOP_BUILD] Missing Authentication Token/ Build ID');

      return {
        status: 'error',
        message: 'Token/buildID is undefined, build creation might have failed'
      };
    }
    const data = {
      'finished_at': new Date().toISOString()
    };
    const buildCustomMetadata = CustomTagManager.getBuildLevelCustomMetadata();
    if (buildCustomMetadata && Object.keys(buildCustomMetadata).length > 0) {
      data.custom_metadata = buildCustomMetadata;
    }
    const config = {
      headers: {
        'Authorization': `Bearer ${process.env.BROWSERSTACK_TESTHUB_JWT}`,
        'Content-Type': 'application/json',
        'X-BSTACK-TESTOPS': 'true'
      }
    };
    if (timeout) {
      config.timeout = timeout;
      config.totalTimeout = timeout;
    }
    await helper.uploadPending();
    await helper.shutDownRequestHandler(timeout);
    try {
      const response = await makeRequest('PUT', `api/v1/builds/${process.env.BROWSERSTACK_TESTHUB_UUID}/stop`, data, config, API_URL, false);
      if (response.data?.error) {
        throw {message: response.data.error};
      } else {
        return {
          status: 'success',
          message: ''
        };
      }
    } catch (error) {
      if (error.response) {
        Logger.error(`EXCEPTION IN stopBuildUpstream REQUEST TO TEST REPORTING AND ANALYTICS : ${error.response.status} ${error.response.statusText} ${JSON.stringify(error.response.data)}`);
      } else {
        Logger.error(`EXCEPTION IN stopBuildUpstream REQUEST TO TEST REPORTING AND ANALYTICS : ${error.message || error}`);
      }

      return {
        status: 'error',
        message: error
      };
    }
  }

  async sendHookEvents(eventData, testFileReport, startEventType, finishedEventType, hookId, hookType, sectionName) {
    await this.sendHookRunEvent(eventData, testFileReport, startEventType, hookId, hookType, sectionName);
    if (eventData.httpOutput && eventData.httpOutput.length > 0) {
      for (const [index, output] of eventData.httpOutput.entries()) {
        if (index % 2 === 0) {
          await this.createHttpLogEvent(output, eventData.httpOutput[index + 1], hookId);
        }
      }
    }
    await this.sendHookRunEvent(eventData, testFileReport, finishedEventType, hookId, hookType, sectionName);
  }

  async processTestReportFile(testFileReport) {
    const completedSections = testFileReport['completedSections'];
    const skippedTests = testFileReport['skippedAtRuntime'].concat(testFileReport['skippedByUser']);
    if (completedSections) {
      const globalBeforeEachHookId = uuidv4();
      const beforeHookId = uuidv4();
      const afterHookId = uuidv4();
      const globalAfterEachHookId = uuidv4();
      const hookIds = [];
      for (const sectionName in completedSections) {
        const eventData = completedSections[sectionName];
        switch (sectionName) {
          case '__global_beforeEach_hook': {
            await this.sendHookEvents(eventData, testFileReport, 'HookRunStarted', 'HookRunFinished', globalBeforeEachHookId, 'GLOBAL_BEFORE_EACH', sectionName);
            break;
          }
          case '__before_hook': {
            await this.sendHookEvents(eventData, testFileReport, 'HookRunStarted', 'HookRunFinished', beforeHookId, 'BEFORE_ALL', sectionName);
            break;
          }
          case '__after_hook': {
            await this.sendHookEvents(eventData, testFileReport, 'HookRunStarted', 'HookRunFinished', afterHookId, 'AFTER_ALL', sectionName);
            break;
          }
          case '__global_afterEach_hook': {
            await this.sendHookEvents(eventData, testFileReport, 'HookRunStarted', 'HookRunFinished', globalAfterEachHookId, 'GLOBAL_AFTER_EACH', sectionName);
            break;
          }
        }
      }
      if (skippedTests?.length > 0) {
        for (const skippedTest of skippedTests) {
          await this.sendSkippedTestEvent(skippedTest, testFileReport);
        }
      }
    }
  }

  async processTestRunData (eventData, uuid) {
    if (eventData.httpOutput && eventData.httpOutput.length > 0) {
      for (const [index, output] of eventData.httpOutput.entries()) {
        if (index % 2 === 0) {
          await this.createHttpLogEvent(output, eventData.httpOutput[index + 1], uuid);
        }
      }
    }
    if (process.env.BS_TESTOPS_ALLOW_SCREENSHOTS === 'true') {
      for (const command of eventData.commands) {
        if (command.name === 'saveScreenshot' && command.args) {
          // In newer NW versions, command args are stringified
          let screenshotPath;
          try {
            screenshotPath = JSON.parse(command.args[0]);
          } catch {
            screenshotPath = command.args[0];
          }
          try {
            if (fs.existsSync(screenshotPath)) {
              const screenshot = fs.readFileSync(screenshotPath, 'base64');
              await this.createScreenshotLogEvent(uuid, screenshot, command.startTime);
            }
          } catch (err) {
            Logger.debug(`Failed to upload screenshot from saveScreenshot: ${err.message}`);
          }
        } else if (TAKE_SCREENSHOT_REGEX.test(command.name) && command.result) {
          try {
            if (command.result.value) {
              await this.createScreenshotLogEvent(uuid, command.result.value, command.startTime);
            } else if (command.result.valuePath) {
              if (fs.existsSync(command.result.valuePath)) {
                const screenshot = fs.readFileSync(command.result.valuePath, 'utf8');
                await this.createScreenshotLogEvent(uuid, screenshot, command.startTime);
              }
            }
          } catch (err) {
            Logger.debug(`Failed to upload screenshot from takeScreenshot: ${err.message}`);
          }
        }
      }
    }
  }

  async sendSkippedTestEvent(skippedTest, testFileReport) {
    const testData = {
      uuid: uuidv4(),
      type: 'test',
      name: skippedTest,
      scope: `${testFileReport.name} - ${skippedTest}`,
      scopes: [
        testFileReport.name
      ],
      tags: testFileReport.tags,
      identifier: `${testFileReport.name} - ${skippedTest}`,
      file_name: path.relative(process.cwd(), testFileReport.modulePath),
      location: path.relative(process.cwd(), testFileReport.modulePath),
      vc_filepath: this.getVcFilePath(testFileReport.modulePath),
      started_at: new Date(testFileReport.endTimestamp).toISOString(),
      finished_at: new Date(testFileReport.endTimestamp).toISOString(),
      duration_in_ms: 0,
      result: 'skipped',
      framework: 'nightwatch'
    };
    testData.integrations = {};
    const provider = helper.getCloudProvider(testFileReport.host);
    testData.integrations[provider] = helper.getIntegrationsObject(testFileReport.sessionCapabilities, testFileReport.sessionId, testFileReport.host);
    const uploadData = {
      event_type: 'TestRunFinished'
    };
    uploadData['test_run'] = testData;
    await helper.uploadEventData(uploadData);
  }

  async createScreenshotLogEvent(testUuid, screenshot, timestamp) {
    const eventData = {
      event_type: 'LogCreated',
      logs: [
        {
          test_run_uuid: testUuid,
          kind: 'TEST_SCREENSHOT',
          timestamp: new Date(timestamp).toISOString(),
          message: screenshot
        }
      ]
    };
    await helper.uploadEventData(eventData);
  }

  async createHttpLogEvent(httpRequest, httpResponse, test_run_uuid) {
    if (httpRequest && httpRequest[1].match(/Request/) && httpResponse && httpResponse[1].match(/Response/)) {
      const eventData = {
        event_type: 'LogCreated',
        logs: [
          {
            test_run_uuid: test_run_uuid,
            // Stamp at request-issue time: a slow request would otherwise sort after
            // logs emitted while it was still in flight. duration_ms below still
            // spans request -> response.
            timestamp: httpRequest[0],
            kind: 'HTTP',
            http_response: {
              path: stripAnsi(httpRequest[1] || '').replace(/&#39;/g, '\'').trim().split(' ')[2],
              method: stripAnsi(httpRequest[1] || '').replace(/&#39;/g, '\'').trim().split(' ')[1],
              body: stripAnsi(httpRequest[2] || '').replace(/&#39;/g, '\''),
              status_code: stripAnsi(httpResponse[1] || '').replace(/&#39;/g, '\'').trim().split(' ')[1],
              duration_ms: new Date(httpResponse[0]).getTime() - new Date(httpRequest[0]).getTime(),
              response: stripAnsi(httpResponse[2] || '').replace(/&#39;/g, '\'')
            }
          }
        ]
      };
      await helper.uploadEventData(eventData);
    }
  }

  async sendTestRunEvent(eventType, test, uuid) {
    Logger.debug(`Sending test run event with eventType: ${eventType}`);
    const testMetaData = test.metadata;
    const testName = test.testcase;
    const settings = test.settings || {};
    const startTimestamp = test.envelope[testName].startTimestamp;
    const testResults = {};
    const testBody = this.getTestBody(test.testCaseData);
    const provider = helper.getCloudProvider(testMetaData.host);
    // testMetaData.sessionId / sessionCapabilities are populated only once per test
    // suite (via reporter.setSessionInfo() in startTestSuite()). When tests use
    // browser.end() in afterEach, every subsequent test runs against a NEW
    // BrowserStack session whose id is NOT reflected back into the reporter's
    // metadata. Resolve the right session id with this priority:
    //   1. Snapshot taken at TestRunStarted (always set, captured before any
    //      afterEach runs — this is the session the test actually ran in).
    //   2. Live `browser.sessionId` (correct if the async handler beats
    //      afterEach's browser.end()).
    //   3. metadata.sessionId fallback (only correct for the very first test
    //      in the suite).
    const snapshot = TestMap.getSessionSnapshot(uuid);
    const liveSessionId = snapshot?.sessionId
      || ((typeof browser !== 'undefined' && browser.sessionId) ? browser.sessionId : testMetaData.sessionId);
    const liveSessionCapabilities = (snapshot?.sessionCapabilities && Object.keys(snapshot.sessionCapabilities).length > 0)
      ? snapshot.sessionCapabilities
      : ((typeof browser !== 'undefined' && browser.capabilities && Object.keys(browser.capabilities || {}).length > 0) ? browser.capabilities : testMetaData.sessionCapabilities);
    const testData = {
      uuid: uuid,
      type: 'test',
      name: testName,
      body: {
        lang: 'javascript',
        code: testBody ? testBody.toString() : null
      },
      scope: `${testMetaData.name} - ${testName}`,
      scopes: [
        testMetaData.name
      ],
      tags: testMetaData.tags,
      identifier: `${testMetaData.name} - ${testName}`,
      file_name: path.relative(process.cwd(), testMetaData.modulePath),
      location: path.relative(process.cwd(), testMetaData.modulePath),
      vc_filepath: this.getVcFilePath(testMetaData.modulePath),
      started_at: new Date(startTimestamp).toISOString(),
      result: 'pending',
      framework: 'nightwatch',
      integrations: {
        [provider]: helper.getIntegrationsObject(liveSessionCapabilities, liveSessionId, testMetaData.host, settings?.desiredCapabilities?.['bstack:options']?.osVersion)
      },
      product_map: {
        observability: helper.isTestObservabilitySession(),
        accessibility: helper.isAccessibilitySession() && accessibilityAutomation.shouldScanTestForAccessibility(test) && process.env.VALID_ALLY_PLATFORM,
        lts: helper.isLoadTestingSession()
      }
    };

    if (eventType === 'TestRunStarted' && helper.isLoadTestingSession()) {
      TestMap.setStartedPayload(uuid, {...testData});
    }

    if (eventType === 'TestRunFinished') {
      const eventData = test.envelope[testName].testcase;
      testData.finished_at = eventData.endTimestamp ? new Date(eventData.endTimestamp).toISOString() : new Date(startTimestamp).toISOString();
      // LTS-only: main-path Nightwatch TestRunFinished doesn't carry duration_in_ms
      // (cucumber/hook/skipped paths do). Compute from timestamps so BTCER duration
      // populates for LTS builds. Non-LTS emits unchanged.
      if (helper.isLoadTestingSession()) {
        testData.duration_in_ms = new Date(testData.finished_at).getTime() - new Date(testData.started_at).getTime();
        // LTS-only: attach per-step data collected by bstackStep() (injected by
        // the LCNC compiler into the compiled spec). Empty/absent → skip so
        // non-instrumented specs stay backward-compatible.
        const steps = global.__bstack_steps;
        if (Array.isArray(steps) && steps.length) {
          testData.meta = {...(testData.meta || {}), steps};
        }
      }
      testData.result = 'passed';
      if (eventData && eventData.commands && Array.isArray(eventData.commands)) {
        const failedCommand = eventData.commands.find(cmd => cmd.status === 'fail' && !helper.isSuppressedFailure(cmd));
        // Envelope-level rollup: when Nightwatch itself reports the testcase
        // as passed (no failed assertions / errors), trust the rollup over a
        // stray command-level fail status that did not propagate.
        const envelopePassed = (eventData.status === 'pass') && ((eventData.failed || 0) === 0) && ((eventData.errors || 0) === 0);
        if (failedCommand && !envelopePassed) {
          testData.result = 'failed';
          if (failedCommand.result) {
            testData.failure = [
              {
                'backtrace': [stripAnsi(failedCommand.result.message || ''), failedCommand.result.stack || '']
              }
            ];
            testData.failure_reason = failedCommand.result.message ? stripAnsi(failedCommand.result.message) : null;
            if (failedCommand.result.name) {
              testData.failure_type = failedCommand.result.name.match(/Assert/) ? 'AssertionError' : 'UnhandledError';
            }
          }
        }
      }
      // LTS-only: a step recorded by bstackStep() is the authoritative failure.
      // The LCNC helper throws its own Error, which Nightwatch keeps out of the
      // command list, so the first failed command is often an internal probe
      // (e.g. an executeAsyncScript that hit "script timeout") whose result has
      // no message or stack. That shipped `backtrace: ['', '']` and TRA had
      // nothing to cluster; with no failed command at all it reported 'passed'.
      if (helper.isLoadTestingSession()) {
        const failedStep = helper.getLastFailedLtsStep(global.__bstack_steps);
        if (failedStep) {
          const message = stripAnsi(String(failedStep.failure));
          testData.result = 'failed';
          testData.failure = [{'backtrace': [message]}];
          testData.failure_reason = message;
          testData.failure_type = /Assert/.test(message) ? 'AssertionError' : 'UnhandledError';
        }
      }
      await this.processTestRunData (eventData, uuid);
    }

    const customMetadata = CustomTagManager.getTestLevelCustomMetadata(uuid);
    if (customMetadata && Object.keys(customMetadata).length > 0) {
      testData.custom_metadata = customMetadata;
    }

    if (eventType === 'TestRunFinished') {
      CustomTagManager.clearTestLevelCustomMetadata(uuid);
    }

    const uploadData = {
      event_type: eventType,
      test_run: testData
    };
    await helper.uploadEventData(uploadData);
  }

  async sendHookRunEvent(eventData, testFileReport, eventType, uuid, hookType, sectionName, hooks) {
    const testData = {
      uuid: uuid,
      type: 'hook',
      name: sectionName,
      scope: `${testFileReport.name} - ${sectionName}`,
      scopes: [
        testFileReport.name
      ],
      tags: testFileReport.tags,
      identifier: `${testFileReport.name} - ${sectionName}`,
      file_name: path.relative(process.cwd(), testFileReport.modulePath),
      location: path.relative(process.cwd(), testFileReport.modulePath),
      vc_filepath: this.getVcFilePath(testFileReport.modulePath),
      started_at: new Date(eventData.startTimestamp).toISOString(),
      result: 'pending',
      framework: 'nightwatch',
      hook_type: hookType
    };

    if (eventType === 'HookRunFinished') {
      testData.finished_at = eventData.endTimestamp ? new Date(eventData.endTimestamp).toISOString() : new Date(eventData.startTimestamp).toISOString();
      testData.result = eventData.status === 'pass' ? 'passed' : 'failed';
      testData.duration_in_ms = 'timeMs' in eventData ? eventData.timeMs : eventData.time;
      if (eventData.status === 'fail' && eventData.lastError) {
        testData.failure_data = [
          {
            'backtrace': [stripAnsi(eventData.lastError.message), eventData.lastError.stack]
          }
        ];
        testData.failure_reason = eventData.lastError ? stripAnsi(eventData.lastError.message) : null;
        if (eventData.lastError && eventData.lastError.name) {
          testData.failure_type = eventData.lastError.name.match(/Assert/) ? 'AssertionError' : 'UnhandledError';
        }
      } else if (eventData.status === 'fail' && (testFileReport?.completed[sectionName]?.lastError || testFileReport?.completed[sectionName]?.stackTrace)) {
        const testCompletionData = testFileReport.completed[sectionName];
        testData.failure_data = [
          {'backtrace': [testCompletionData?.stackTrace]}
        ];
        testData.failure_reason = testCompletionData?.assertions.find(val => val.stackTrace === testCompletionData.stackTrace)?.failure;
        testData.failure_type = testCompletionData?.stackTrace.match(/Assert/) ? 'AssertionError' : 'UnhandledError';
      }
    }

    if (eventType === 'HookRunStarted') {
      testData.integrations = {};
      const provider = helper.getCloudProvider(testFileReport.host);
      testData.integrations[provider] = helper.getIntegrationsObject(testFileReport.sessionCapabilities, testFileReport.sessionId, testFileReport.host);
    }

    const uploadData = {
      event_type: eventType,
      hook_run: testData
    };
    await helper.uploadEventData(uploadData);
  }

  async sendTestRunEventForCucumber(reportData, gherkinDocument, pickleData, eventType, testMetaData, args = {}) {
    const {feature, scenario, steps, uuid, startedAt, finishedAt} = testMetaData || {};
    const examples = helper.getScenarioExamples(gherkinDocument, pickleData);
    const fullNameWithExamples = examples
      ? pickleData.name + ' (' + examples.join(', ')  + ')'
      : pickleData.name;
    const testData = {
      uuid: uuid,
      started_at: startedAt,
      finished_at: finishedAt,
      type: 'test',
      body: {
        lang: 'nightwatch',
        code: null
      },
      name: fullNameWithExamples,
      scope: fullNameWithExamples,
      scopes: [feature?.name || ''],
      tags: pickleData.tags?.map(({name}) => (name)),
      identifier: scenario?.name,
      file_name: path.relative(process.cwd(), feature.path),
      location: path.relative(process.cwd(), feature.path),
      vc_filepath: this.getVcFilePath(feature.path),
      framework: 'nightwatch',
      result: 'pending',
      meta: {
        feature: feature,
        scenario: scenario,
        steps: steps,
        examples: examples
      }
    };

    try {
      if (eventType === 'TestRunFinished') {
        let currentSessionCapabilities = reportData.session[args.envelope.testCaseStartedId];
        if (currentSessionCapabilities === undefined || currentSessionCapabilities.error) {
          currentSessionCapabilities = helper.generateCapabilityDetails(args);
        }

        const sessionCapabilities = currentSessionCapabilities.capabilities;
        if ((sessionCapabilities) && (args.envelope.testCaseStartedId === currentSessionCapabilities.testCaseStartedId)) {
          testData.integrations = {};
          const provider = helper.getCloudProvider(currentSessionCapabilities.host);
          testData.integrations[provider] = helper.getIntegrationsObject(sessionCapabilities, currentSessionCapabilities.sessionId, currentSessionCapabilities.host);
        } else {
          Logger.debug('Failed to upload integrations data');
        }
      }
    } catch (error) {
      CrashReporter.uploadCrashReport(error.message, error.stack);
    }

    if (reportData.testCaseFinished && steps) {
      const testCaseResult = reportData.testCaseFinished[args.envelope.testCaseStartedId];
      let result = 'passed';
      steps.every((step) => {
        if (step.result === 'FAILED'){
          result = 'failed';
          testCaseResult.failure = step.failure;
          testCaseResult.failureType = step.failureType;

          return false;
        } else if (step.result === 'SKIPPED') {
          result = 'skipped';

          return false;
        }

        return true;
      });

      testData.finished_at = new Date().toISOString();
      testData.result = result;
      testData.duration_in_ms = testCaseResult.timestamp.nanos / 1000000;
      if (result === 'failed') {
        testData.failure = [
          {
            'backtrace': [testCaseResult?.failure ? stripAnsi(testCaseResult?.failure) : 'unknown']
          }
        ],
        testData.failure_reason = testCaseResult?.failure ? stripAnsi(testCaseResult?.failure) : testCaseResult.message;
        if (testCaseResult?.failureType) {
          testData.failure_type = testCaseResult.failureType.match(/AssertError/)
            ? 'AssertionError'
            : 'UnhandledError';
        }
      }
    }

    if (eventType === 'TestRunFinished') {
      const hooksList = this.getHooksListForTest(args);
      if (hooksList && hooksList.length > 0) {
        testData.hooks = hooksList;
        this.updateTestStatus(args, testData);
      }
    }

    const cucumberCustomMetadata = CustomTagManager.getTestLevelCustomMetadata(uuid);
    if (cucumberCustomMetadata && Object.keys(cucumberCustomMetadata).length > 0) {
      testData.custom_metadata = cucumberCustomMetadata;
    }

    if (eventType === 'TestRunFinished') {
      CustomTagManager.clearTestLevelCustomMetadata(uuid);
    }

    const uploadData = {
      event_type: eventType,
      test_run: testData
    };
    await helper.uploadEventData(uploadData);

  }

  updateTestStatus(args, testData) {
    const testCaseStartedId = args.envelope.testCaseStartedId;
    const hookList = hooksMap[testCaseStartedId];
    if (hookList instanceof Array) {
      for (const hook of hookList) {
        if (hook.result === 'failed') {
          testData.result = hook.result;
          testData.failure = hook.failure_data;
          testData.failure_reason = (hook.failure_data instanceof Array) ? hook.failure_data[0]?.backtrace.join('\n') : '';
          testData.failure_type = hook.failure_type;

          return testData;
        }
      }
    };
  }

  getHooksListForTest(args) {
    const testCaseStartedId = args.envelope.testCaseStartedId;
    if (hooksMap[testCaseStartedId]) {
      return hooksMap[testCaseStartedId].map(hookDetail => hookDetail.uuid);
    }

    return [];
  }

  getHookRunEventData(args, eventType, hookData, testMetaData, hookType) {
    if (eventType === 'HookRunFinished') {
      const finishedAt = new Date().toISOString();
      const testCaseStartedId = args.envelope.testCaseStartedId;
      const hookList = hooksMap[testCaseStartedId];
      if (!hookList) {
        return;
      }

      const hookEventData = hookList.find(hook => hook.uuid === hookData.id);
      if (!hookEventData) {
        return;
      }
      const result = this.getHookResult(args);
      hookEventData.result = result.status;
      hookEventData.finished_at = finishedAt;
      hookEventData.failure_type = result.failureType;
      hookEventData.failure_data = [{backtrace: result.failureData}];

      return hookEventData;
    }
    const hookDetails = args.report.hooks.find(hookDetail => hookDetail.id === hookData.hookId);
    const relativeFilePath = hookDetails?.sourceReference?.uri;
    if (!relativeFilePath) {
      return;
    } else if (relativeFilePath.includes('setup_cucumber_runner')) {
      return;
    }
    const startedAt = new Date().toISOString();
    const result = 'pending';
    const hookTagsList = hookDetails.tagExpression ? hookDetails.tagExpression.split(' ').filter(val => val.includes('@')) : null;

    const hookEventData = {
      uuid: hookData.id,
      type: 'hook',
      hook_type: hookType,
      name: hookDetails?.name || '',
      body: {
        lang: 'NodeJs',
        code: null
      },
      tags: hookTagsList,
      test_run_id: testMetaData?.uuid,
      scope: testMetaData?.feature?.name,
      scopes: [testMetaData?.feature?.name || ''],
      file_name: relativeFilePath,
      location: relativeFilePath,
      vc_filepath: this.getVcFilePath(relativeFilePath),
      result: result.status,
      started_at: startedAt,
      framework: 'nightwatch'
    };

    return hookEventData;
  }

  async sendHook(args, eventType, testSteps, testStepId, testMetaData) {
    const hookData = testSteps.find((testStep) => testStep.id === testStepId);
    if (!hookData.hookId) {
      return;
    }
    const testCaseStartedId = args.envelope.testCaseStartedId;
    const hookType = this.getCucumberHookType(testSteps, hookData);
    const hookRunEvent = this.getHookRunEventData(args, eventType, hookData, testMetaData, hookType);
    if (!hookRunEvent) {
      return;
    }
    if (eventType === 'HookRunStarted') {
      if (hooksMap[testCaseStartedId]) {
        hooksMap[testCaseStartedId].push(hookRunEvent);
      } else {
        hooksMap[testCaseStartedId] = [hookRunEvent];
      }
    }
    const hookEventUploadData = {
      event_type: eventType,
      hook_run: hookRunEvent
    };
    await helper.uploadEventData(hookEventUploadData);
  }

  getHookResult(args) {
    const testCaseStartedId = args.envelope.testCaseStartedId;
    const hookResult = args.report.testStepFinished[testCaseStartedId].testStepResult;
    let failure;
    let failureType;
    if (hookResult?.status.toString().toLowerCase() === 'failed') {
      failure = (hookResult?.exception === undefined) ? hookResult?.message : hookResult?.exception?.message;
      failureType = (hookResult?.exception === undefined) ? 'UnhandledError' : hookResult?.message.match(/Assert/) ? 'AssertionError' : 'UnhandledError';
    }

    return {
      status: hookResult.status.toLowerCase(),
      failureType: failureType || null,
      failureData: (!failure) ? null : [failure]
    };
  }

  // Classify the cucumber hook so an emitted hook never carries a null hook_type.
  // A hook found alongside scenario steps is a per-scenario hook (BEFORE_EACH /
  // AFTER_EACH depending on whether any scenario step preceded it). A hook not
  // found among the scenario steps is a suite-level hook, classified as
  // BEFORE_ALL / AFTER_ALL by the same step-seen heuristic.
  getCucumberHookType(testSteps, hookData) {
    let isStep = false;
    for (const step of testSteps || []) {
      if (step.pickleStepId) {
        isStep = true;
      }
      if (hookData && hookData.id === step.id) {
        return (isStep) ? 'AFTER_EACH' : 'BEFORE_EACH';
      }
    }

    return isStep ? 'AFTER_ALL' : 'BEFORE_ALL';
  }

  // Emit a terminal TestRunFinished for a cucumber scenario left open at teardown.
  // Builds a minimal payload from the stored metadata and marks it failed so the
  // backend treats the run as terminal and clears the running state.
  async sendSyntheticTestRunFinishedForCucumber(testMetaData) {
    const {feature, scenario, steps, uuid, startedAt} = testMetaData || {};
    if (!uuid) {
      return;
    }
    const featurePath = feature && feature.path;
    const testData = {
      uuid: uuid,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      type: 'test',
      body: {
        lang: 'nightwatch',
        code: null
      },
      name: scenario && scenario.name,
      scope: scenario && scenario.name,
      scopes: [feature && feature.name ? feature.name : ''],
      identifier: scenario && scenario.name,
      file_name: featurePath ? path.relative(process.cwd(), featurePath) : undefined,
      location: featurePath ? path.relative(process.cwd(), featurePath) : undefined,
      framework: 'nightwatch',
      result: 'failed',
      meta: {
        feature: feature,
        scenario: scenario,
        steps: steps
      }
    };
    await helper.uploadEventData({event_type: 'TestRunFinished', test_run: testData});
  }

  // Emit a terminal TestRunFinished for a native (non-cucumber) run left open at
  // teardown, built from the TestMap run info and marked failed so the backend
  // clears the running state instead of letting the reaper time it out.
  async sendSyntheticTestRunFinished(uuid, runInfo = {}) {
    if (!uuid) {
      return;
    }
    const identifier = runInfo.identifier || '';
    const separatorIndex = identifier.indexOf('::');
    const moduleName = separatorIndex === -1 ? identifier : identifier.slice(0, separatorIndex);
    const testName = separatorIndex === -1 ? identifier : identifier.slice(separatorIndex + 2);
    const testData = {
      uuid: uuid,
      type: 'test',
      name: testName || 'unknown',
      body: {
        lang: 'nightwatch',
        code: null
      },
      scope: identifier,
      scopes: [moduleName || ''],
      started_at: runInfo.startedAt,
      finished_at: new Date().toISOString(),
      result: 'failed',
      framework: 'nightwatch'
    };
    await helper.uploadEventData({event_type: 'TestRunFinished', test_run: testData});
  }

  // LTS: the TestRunFinished for a run the runner cut mid-test, built from that run's
  // TestRunStarted payload so the row keeps its identity and test_hash, with the LCNC steps
  // completed before the cut. No reason string is attached.
  buildInterruptedTestRun(startedPayload, finishedAt) {
    const testRun = {
      ...startedPayload,
      result: LTS_INTERRUPTED_RESULT,
      finished_at: finishedAt,
      duration_in_ms: new Date(finishedAt).getTime() - new Date(startedPayload.started_at).getTime()
    };
    const steps = stepsThatFit(global.__bstack_steps);
    if (steps.length) {
      testRun.meta = {steps};
    }

    return testRun;
  }

  // LTS: the interrupted finishes go in their own request after the queue drain, so a
  // whole-request failure (401, 413, 5xx, a timeout) of one cannot take the other's events with it.
  async sendInterruptedTestRuns(testRuns, timeout) {
    if (!testRuns.length) {
      return;
    }
    const config = {
      headers: {
        'Authorization': `Bearer ${process.env.BROWSERSTACK_TESTHUB_JWT}`,
        'Content-Type': 'application/json',
        'X-BSTACK-TESTOPS': 'true'
      },
      timeout,
      totalTimeout: timeout
    };
    try {
      await makeRequest('POST', BATCH_EVENT_URL, testRuns.map((test_run) => ({event_type: 'TestRunFinished', test_run})), config);
    } catch (error) {
      Logger.error(`EXCEPTION IN LTS interrupted TestRunFinished REQUEST TO TEST REPORTING AND ANALYTICS : ${error.message || error}`);
    }
  }

  // Emit a terminal HookRunFinished for every hook that started but never finished
  // (no finished_at). Idempotent: a finished hook is skipped, so re-running the
  // sweep never double-finishes a hook.
  async sweepOpenHooks() {
    for (const testCaseStartedId of Object.keys(hooksMap)) {
      const hookList = hooksMap[testCaseStartedId];
      if (!(hookList instanceof Array)) {
        continue;
      }
      for (const hookEventData of hookList) {
        if (hookEventData.finished_at) {
          continue;
        }
        try {
          hookEventData.result = 'failed';
          hookEventData.finished_at = new Date().toISOString();
          await helper.uploadEventData({event_type: 'HookRunFinished', hook_run: hookEventData});
        } catch (err) {
          Logger.debug(`Error sweeping open hook ${hookEventData.uuid}: ${err && err.message}`);
        }
      }
    }
  }

  async appendTestItemLog (log, testUuid) {
    try {
      if (testUuid) {
        log.test_run_uuid = testUuid;
        await helper.uploadEventData({event_type: 'LogCreated', logs: [log]});
      }
    } catch (error) {
      Logger.error(`Exception in uploading log data to Test Reporting and Analytics with error : ${error}`);
    }
  }

  getProductMapForBuildStartCall(settings) {
    const product = helper.getObservabilityLinkedProductName(settings.desiredCapabilities, settings?.selenium?.host);
    // LTS runs explicitly disable Automate (browserstackAutomation: false)
    // and route to the LTS internal hub instead of the Automate cloud hub.
    // Keeping automate=true here causes builds to land in TestHub with
    // source=TO,AUT,LTS instead of the expected TO,LTS that production
    // (binary-CLI-managed) LTS builds carry. Mirror of py-sdk ea53d914.
    const lts = helper.isLoadTestingSession();

    const buildProductMap = {
      automate: lts ? false : product === 'automate',
      app_automate: product === 'app-automate',
      observability: helper.isTestObservabilitySession(),
      accessibility: helper.isAccessibilityEnabled(settings),
      turboscale: product === 'turboscale',
      percy: false,
      lts
    };

    return buildProductMap;
  }

  getTestBody(testCaseData) {
    return testCaseData?.context.__module[testCaseData.testName] || null;
  }
}

module.exports = TestObservability;
