const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  SubscriptionLoginError,
  buildCodexProviderEntry,
  createSubscriptionLoginService,
  loadOpenAICodexModels,
  loadPiAiOAuthFlow,
  resolveCallbackHost,
} = require('../../build/server/domain/models/subscription-login');
const { withTempDir } = require('../helpers/temp-dir');

test('installed pi-ai exposes official GPT 6.2/6.3 catalogs and the OAuth loaders without network access', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network access'); });
  const { getModel } = await import('@earendil-works/pi-ai/compat');
  const codexModels = await loadOpenAICodexModels();
  for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra']) {
    assert.equal(codexModels[id]?.id, id);
    assert.equal(getModel('openai', id)?.id, id);
    assert.equal(getModel('openai-codex', id)?.id, id);
  }
  assert.equal(codexModels['gpt-6.3-astra'].thinkingLevelMap.off, null);
  assert.equal(codexModels['gpt-6.3-astra'].thinkingLevelMap.minimal, 'low');
  assert.equal(getModel('openai', 'gpt-6.3-astra').thinkingLevelMap.minimal, null);
  for (const channel of ['anthropic', 'openai-codex']) {
    const flow = await loadPiAiOAuthFlow(channel);
    assert.equal(typeof flow.login, 'function');
    assert.equal(typeof flow.refresh, 'function');
    assert.equal(typeof flow.toAuth, 'function');
  }
});

test('the real Codex catalog registers through CAFF and loads in the pinned 0.85.1 SDK', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network access'); });
  const codexModels = await loadOpenAICodexModels();
  const harness = createHarness(t, { codexModels });
  t.after(() => harness.service.dispose());
  harness.registerFlow('openai-codex', async () => oauthCredential({ accountId: 'test-account' }));
  const session = await harness.service.startLogin('openai-codex');
  const settled = await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  assert.equal(settled.state, 'success', settled.error);

  const modelsPath = path.join(harness.agentDir, 'models.json');
  const registered = readJson(modelsPath).providers['openai-codex'];
  assert.equal(registered.models.length, Object.keys(codexModels).length);
  assert.equal(Object.hasOwn(registered, 'apiKey'), false);
  const validator = await import(pathToFileURL(path.resolve(__dirname, '../../lib/pi-model-config-validator.mjs')).href);
  const source = validator.resolvePinnedPiModelConfigSource();
  assert.equal(source.codingAgent.version, '0.85.1');
  assert.equal(source.piAi.version, '0.85.1');
  const runtime = await validator.createPinnedCredentialBlindModelRuntime(modelsPath, source);
  assert.equal(runtime.getError(), undefined);
  for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra']) {
    const model = runtime.getModel('openai-codex', id);
    assert.ok(model, `old SDK must resolve registered ${id}`);
    assert.equal(model.api, 'openai-codex-responses');
    assert.equal(model.baseUrl, 'https://chatgpt.com/backend-api');
    for (const field of ['input', 'reasoning', 'cost', 'thinkingLevelMap', 'compat', 'contextWindow', 'maxTokens']) {
      assert.deepEqual(model[field], codexModels[id][field], `${id}.${field} must survive registration`);
    }
  }
});

function oauthCredential(overrides = {}) {
  return {
    type: 'oauth',
    access: 'access-token-value',
    refresh: 'refresh-token-value',
    expires: 1893456000000,
    ...overrides,
  };
}

function fakeCodexModels() {
  return {
    'gpt-5.3-codex-spark': {
      id: 'gpt-5.3-codex-spark',
      name: 'GPT-5.3 Codex Spark',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      reasoning: true,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 128000,
    },
    'gpt-5.4': {
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      input: ['text', 'image'],
      contextWindow: 272000,
      maxTokens: 128000,
    },
  };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function createHarness(t, options = {}) {
  const agentDir = withTempDir('caff-subscription-login-');
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

  const flows = new Map();
  const flowLog = [];
  const committedModels = [];

  function registerFlow(channel, login) {
    flows.set(channel, { login });
  }

  const service = createSubscriptionLoginService({
    agentDir,
    env: {},
    loadOAuthFlow: async (channel) => {
      const flow = flows.get(channel);
      if (!flow) {
        throw new SubscriptionLoginError('oauth_flow_unavailable', `no fake flow for ${channel}`, channel);
      }
      return flow;
    },
    loadCodexModels: async () => options.codexModels || fakeCodexModels(),
    checkPortAvailable: options.checkPortAvailable || (async () => {}),
    onModelsCommitted: () => committedModels.push(Date.now()),
    ...(options.serviceOptions || {}),
  });

  return { agentDir, service, registerFlow, flowLog, committedModels };
}

async function waitForSessionState(service, sessionId, states, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const session = service.getSession(sessionId);
    if (!session || states.includes(session.state)) {
      return session;
    }
    if (Date.now() > deadline) {
      return session;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('anthropic login drives the OAuth flow, stores the credential, and reports status', async (t) => {
  const harness = createHarness(t);
  const interactions = [];

  harness.registerFlow('anthropic', async (interaction) => {
    interactions.push(interaction);
    interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true' });
    interaction.notify({ type: 'progress', message: 'Exchanging authorization code for tokens...' });
    return oauthCredential();
  });

  const session = await harness.service.startLogin('anthropic');
  assert.equal(session.state, 'starting');
  assert.equal(session.channel, 'anthropic');

  const settled = await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  assert.equal(settled.state, 'success');
  assert.equal(settled.error, null);
  assert.equal(settled.authUrl, 'https://claude.ai/oauth/authorize?code=true');
  assert.deepEqual(readJson(path.join(harness.agentDir, 'auth.json')), {
    anthropic: oauthCredential(),
  });

  const status = harness.service.getStatus();
  const anthropicStatus = status.channels.find((channel) => channel.channel === 'anthropic');
  assert.equal(anthropicStatus.loggedIn, true);
  assert.equal(anthropicStatus.expiresAt, oauthCredential().expires);
  assert.equal(anthropicStatus.accountId, null);
  const codexStatus = status.channels.find((channel) => channel.channel === 'openai-codex');
  assert.equal(codexStatus.loggedIn, false);
  assert.equal(fs.existsSync(path.join(harness.agentDir, 'models.json')), false, 'anthropic login never touches models.json');
  assert.deepEqual(harness.committedModels, []);
});

test('openai-codex login answers the method prompt with browser, stores credentials, and registers the provider', async (t) => {
  const harness = createHarness(t);
  const prompts = [];

  harness.registerFlow('openai-codex', async (interaction) => {
    prompts.push(await interaction.prompt({
      type: 'select',
      message: 'Select login method',
      options: [
        { id: 'browser', label: 'Browser login' },
        { id: 'device_code', label: 'Device code login' },
      ],
    }));
    interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/oauth/authorize' });
    return oauthCredential({ access: 'codex-access', accountId: 'chatgpt-account-id' });
  });

  const session = await harness.service.startLogin('openai-codex');
  const settled = await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);

  assert.deepEqual(prompts, ['browser']);
  assert.equal(settled.state, 'success');
  assert.equal(settled.providerRegistered, true);
  assert.deepEqual(readJson(path.join(harness.agentDir, 'auth.json')), {
    'openai-codex': oauthCredential({ access: 'codex-access', accountId: 'chatgpt-account-id' }),
  });

  const modelsDocument = readJson(path.join(harness.agentDir, 'models.json'));
  const codexEntry = modelsDocument.providers['openai-codex'];
  assert.equal(codexEntry.name, 'OpenAI Codex');
  assert.equal(codexEntry.baseUrl, 'https://chatgpt.com/backend-api');
  assert.equal(codexEntry.api, 'openai-codex-responses');
  assert.equal(codexEntry.models.length, 2);
  assert.deepEqual(codexEntry.models[0], {
    id: 'gpt-5.3-codex-spark',
    name: 'GPT-5.3 Codex Spark',
    api: 'openai-codex-responses',
    baseUrl: 'https://chatgpt.com/backend-api',
    reasoning: true,
    input: ['text'],
    contextWindow: 128000,
    maxTokens: 128000,
  });
  assert.ok(!('apiKey' in codexEntry), 'the codex provider entry carries no api key');

  const status = harness.service.getStatus();
  const codexStatus = status.channels.find((channel) => channel.channel === 'openai-codex');
  assert.equal(codexStatus.loggedIn, true);
  assert.equal(codexStatus.accountId, 'chatgpt-account-id');
  assert.equal(harness.committedModels.length, 1, 'model catalog invalidation fired once');
});

test('openai-codex login respects an existing models.json document and other providers', async (t) => {
  const harness = createHarness(t);
  fs.writeFileSync(path.join(harness.agentDir, 'models.json'), `${JSON.stringify({
    providers: {
      deepseek: {
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        api: 'openai-completions',
        apiKey: 'literal-key',
        models: [{ id: 'deepseek-v3.2', family: 'deepseek', contextWindow: 262144, maxTokens: 32768 }],
      },
    },
  }, null, 2)}\n`, 'utf8');

  harness.registerFlow('openai-codex', async () => oauthCredential({ access: 'codex-access', accountId: 'acct' }));
  const session = await harness.service.startLogin('openai-codex');
  await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);

  const modelsDocument = readJson(path.join(harness.agentDir, 'models.json'));
  assert.ok(modelsDocument.providers.deepseek, 'existing providers are preserved');
  assert.ok(modelsDocument.providers['openai-codex'], 'codex entry is registered');
});

test('cancelling a login rejects the pending manual prompt and settles the session as cancelled', async (t) => {
  const harness = createHarness(t);
  let loginOutcome = 'unset';
  let promptRejection = null;

  harness.registerFlow('anthropic', async (interaction) => {
    interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true' });
    try {
      await interaction.prompt({ type: 'manual_code', message: 'paste the code' });
      loginOutcome = 'resolved';
    } catch (error) {
      promptRejection = error;
      loginOutcome = 'rejected';
      throw error;
    }
    return oauthCredential();
  });

  const session = await harness.service.startLogin('anthropic');
  await waitForSessionState(harness.service, session.id, ['waiting_browser']);
  assert.equal(harness.service.getSession(session.id).state, 'waiting_browser');

  const cancelled = harness.service.cancelSession(session.id);
  assert.equal(cancelled.state, 'cancelled');

  const deadline = Date.now() + 2000;
  while (loginOutcome === 'unset' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(loginOutcome, 'rejected');
  assert.ok(promptRejection instanceof SubscriptionLoginError);
  assert.equal(promptRejection.code, 'login_cancelled');

  const settled = await waitForSessionState(harness.service, session.id, ['cancelled']);
  assert.equal(settled.state, 'cancelled');
  assert.equal(settled.error, null);
  assert.equal(fs.existsSync(path.join(harness.agentDir, 'auth.json')), false, 'no credential is written for a cancelled login');
});

test('login start fails fast when the callback port is unavailable and rejects concurrent logins', async (t) => {
  const harness = createHarness(t, {
    checkPortAvailable: async () => {
      throw Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' });
    },
  });

  await assert.rejects(
    () => harness.service.startLogin('anthropic'),
    (error) => error instanceof SubscriptionLoginError && error.code === 'callback_port_unavailable'
  );

  const permissiveHarness = createHarness(t);
  let releaseLogin;
  const loginGate = new Promise((resolve) => {
    releaseLogin = resolve;
  });
  permissiveHarness.registerFlow('anthropic', async () => {
    await loginGate;
    return oauthCredential();
  });

  const first = await permissiveHarness.service.startLogin('anthropic');
  await assert.rejects(
    () => permissiveHarness.service.startLogin('anthropic'),
    (error) => error instanceof SubscriptionLoginError && error.code === 'login_in_progress'
  );

  releaseLogin();
  await waitForSessionState(permissiveHarness.service, first.id, ['success', 'error', 'cancelled']);
  assert.equal(permissiveHarness.service.getSession(first.id).state, 'success');

  const restarted = await permissiveHarness.service.startLogin('anthropic');
  await waitForSessionState(permissiveHarness.service, restarted.id, ['success', 'error', 'cancelled']);
  assert.equal(permissiveHarness.service.getSession(restarted.id).state, 'success');
});

test('flow failures surface as sanitized error sessions without touching storage', async (t) => {
  const harness = createHarness(t);
  harness.registerFlow('anthropic', async () => {
    throw new Error('Token exchange request failed. status=400; body=invalid_grant');
  });

  const session = await harness.service.startLogin('anthropic');
  const settled = await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  assert.equal(settled.state, 'error');
  assert.equal(settled.error, 'Token exchange request failed. status=400; body=invalid_grant');
  assert.equal(fs.existsSync(path.join(harness.agentDir, 'auth.json')), false);
});

test('flow failures keep the network cause chain and the failing stage for diagnosis', async (t) => {
  const harness = createHarness(t);
  harness.registerFlow('openai-codex', async (interaction) => {
    interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/oauth/authorize' });
    const cause = Object.assign(new Error('connect ECONNRESET 104.18.7.10:443'), { code: 'ECONNRESET' });
    const error = new Error('fetch failed');
    error.cause = cause;
    throw error;
  });

  const session = await harness.service.startLogin('openai-codex');
  const settled = await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  assert.equal(settled.state, 'error');
  assert.equal(
    settled.error,
    'fetch failed [cause: ECONNRESET: connect ECONNRESET 104.18.7.10:443]',
    'the undici cause chain is preserved in the surfaced message'
  );
  assert.equal(settled.failedStep, 'waiting_browser', 'the last active stage is recorded for honest UI marking');
  assert.equal(fs.existsSync(path.join(harness.agentDir, 'auth.json')), false);
});

test('logout removes credentials and the codex provider registration together', async (t) => {
  const harness = createHarness(t);
  harness.registerFlow('openai-codex', async () => oauthCredential({ access: 'codex-access', accountId: 'acct' }));

  const session = await harness.service.startLogin('openai-codex');
  await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  assert.equal(harness.service.getStatus().channels.find((c) => c.channel === 'openai-codex').loggedIn, true);

  const logout = await harness.service.logout('openai-codex');
  assert.deepEqual(logout, { channel: 'openai-codex', credentialRemoved: true, modelsUpdated: true });
  assert.deepEqual(readJson(path.join(harness.agentDir, 'auth.json')), {});
  assert.deepEqual(readJson(path.join(harness.agentDir, 'models.json')).providers, {});
  assert.equal(harness.service.getStatus().channels.find((c) => c.channel === 'openai-codex').loggedIn, false);

  const anthropicLogout = await harness.service.logout('anthropic');
  assert.deepEqual(anthropicLogout, { channel: 'anthropic', credentialRemoved: false, modelsUpdated: false });
});

test('logout refuses while a login for the same channel is in flight', async (t) => {
  const harness = createHarness(t);
  let releaseLogin;
  const loginGate = new Promise((resolve) => {
    releaseLogin = resolve;
  });
  harness.registerFlow('openai-codex', async () => {
    await loginGate;
    return oauthCredential({ accountId: 'acct' });
  });

  const session = await harness.service.startLogin('openai-codex');
  await assert.rejects(
    () => harness.service.logout('openai-codex'),
    (error) => error instanceof SubscriptionLoginError && error.code === 'login_in_progress'
  );

  releaseLogin();
  await waitForSessionState(harness.service, session.id, ['success', 'error', 'cancelled']);
  const logout = await harness.service.logout('openai-codex');
  assert.equal(logout.credentialRemoved, true);
});

test('dispose cancels all in-flight logins for a clean server shutdown', async (t) => {
  const harness = createHarness(t);
  harness.registerFlow('anthropic', async (interaction) => {
    interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true' });
    await new Promise(() => {});
    return oauthCredential();
  });

  const session = await harness.service.startLogin('anthropic');
  await waitForSessionState(harness.service, session.id, ['waiting_browser']);
  harness.service.dispose();
  assert.equal(harness.service.getSession(session.id).state, 'cancelled');
});

test('unknown channels are rejected and callback host honours PI_OAUTH_CALLBACK_HOST', async (t) => {
  const harness = createHarness(t);
  await assert.rejects(
    () => harness.service.startLogin('gemini'),
    (error) => error instanceof SubscriptionLoginError && error.code === 'channel_unknown'
  );
  await assert.rejects(
    () => harness.service.logout('gemini'),
    (error) => error instanceof SubscriptionLoginError && error.code === 'channel_unknown'
  );

  assert.equal(resolveCallbackHost({}), '127.0.0.1');
  assert.equal(resolveCallbackHost({ PI_OAUTH_CALLBACK_HOST: '192.168.1.5' }), '192.168.1.5');
  assert.equal(resolveCallbackHost({ PI_OAUTH_CALLBACK_HOST: '  ' }), '127.0.0.1');

  const seenPorts = [];
  const portHarness = createHarness(t, {
    checkPortAvailable: async (host, port) => {
      seenPorts.push({ host, port });
    },
  });
  portHarness.registerFlow('openai-codex', async () => oauthCredential({ accountId: 'a' }));
  await portHarness.service.startLogin('openai-codex');
  assert.deepEqual(seenPorts, [{ host: '127.0.0.1', port: 1455 }]);
});

test('buildCodexProviderEntry clamps inconsistent limits and keeps required fields', () => {
  const entry = buildCodexProviderEntry({
    weird: {
      id: 'weird',
      name: 'Weird Model',
      contextWindow: 1000,
      maxTokens: 5000,
    },
    'no-limits': {
      id: 'no-limits',
    },
  });

  assert.deepEqual(entry.models, [
    {
      id: 'weird',
      name: 'Weird Model',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      contextWindow: 1000,
      maxTokens: 1000,
    },
    {
      id: 'no-limits',
      name: 'no-limits',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      contextWindow: 128000,
      maxTokens: 16384,
    },
  ]);
});

test('buildCodexProviderEntry preserves cost, thinkingLevelMap and compat from pi-ai', () => {
  const entry = buildCodexProviderEntry({
    full: {
      id: 'full',
      name: 'Full Model',
      contextWindow: 272000,
      maxTokens: 128000,
      reasoning: true,
      cost: {
        input: 5,
        output: 30,
        cacheRead: 0.5,
        cacheWrite: 0,
        tiers: [{ inputTokensAbove: 272000, input: 10, output: 45 }],
      },
      thinkingLevelMap: { xhigh: 'xhigh', minimal: 'low' },
      compat: { supportsOpenAIGrammarTools: true, supportsToolSearch: true },
    },
    bare: {
      id: 'bare',
      name: 'Bare Model',
      cost: 'not-an-object',
      thinkingLevelMap: null,
    },
  });

  const full = entry.models.find((model) => model.id === 'full');
  assert.deepEqual(full.cost, {
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 272000, input: 10, output: 45 }],
  });
  assert.deepEqual(full.thinkingLevelMap, { xhigh: 'xhigh', minimal: 'low' });
  assert.deepEqual(full.compat, { supportsOpenAIGrammarTools: true, supportsToolSearch: true });

  const bare = entry.models.find((model) => model.id === 'bare');
  assert.equal(Object.hasOwn(bare, 'cost'), false, 'non-object cost is dropped');
  assert.equal(Object.hasOwn(bare, 'thinkingLevelMap'), false, 'null thinkingLevelMap is dropped');
  assert.equal(Object.hasOwn(bare, 'compat'), false, 'missing compat is dropped');
});
