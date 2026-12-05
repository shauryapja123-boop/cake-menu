const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLazyInitializer } = require('../lib/lazy-initializer');

test('shares one initialization attempt between concurrent callers', async () => {
  let calls = 0;
  let resolveInitialization;
  const initialization = createLazyInitializer(() => {
    calls += 1;
    return new Promise(resolve => {
      resolveInitialization = resolve;
    });
  });

  const first = initialization.initialize();
  const second = initialization.initialize();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(initialization.state().initializing, true);

  resolveInitialization();
  await Promise.all([first, second]);
  assert.equal(initialization.state().initialized, true);
});

test('allows retry after failure cooldown and caches successful initialization', async () => {
  let now = 0;
  let calls = 0;
  const failure = new Error('temporary database failure');
  const initialization = createLazyInitializer(() => {
    calls += 1;
    if (calls === 1) throw failure;
  }, { retryDelayMs: 100, now: () => now });

  await assert.rejects(initialization.initialize(), error => error === failure);
  assert.equal(initialization.state().initialized, false);
  await assert.rejects(initialization.initialize(), error => error === failure);
  assert.equal(calls, 1);

  now = 100;
  await initialization.initialize();
  await initialization.initialize();
  assert.equal(calls, 2);
  assert.equal(initialization.state().initialized, true);
});
