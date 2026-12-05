function createLazyInitializer(initialize, { retryDelayMs = 5000, now = Date.now } = {}) {
  let initializationPromise = null;
  let initialized = false;
  let lastError = null;
  let retryAfter = 0;

  return {
    initialize() {
      if (initialized) return Promise.resolve();
      if (initializationPromise) return initializationPromise;
      if (lastError && now() < retryAfter) return Promise.reject(lastError);

      initializationPromise = Promise.resolve()
        .then(initialize)
        .then(() => {
          initialized = true;
          lastError = null;
          retryAfter = 0;
        })
        .catch(error => {
          lastError = error;
          retryAfter = now() + retryDelayMs;
          throw error;
        })
        .finally(() => {
          initializationPromise = null;
        });

      return initializationPromise;
    },
    state() {
      return {
        initialized,
        initializing: Boolean(initializationPromise),
        retryAfter
      };
    }
  };
}

module.exports = { createLazyInitializer };
