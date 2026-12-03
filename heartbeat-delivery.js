// Share only the wire receipt. Each caller verifies its own expected Sidecar epoch.
export function createHeartbeatDelivery(send, onTimeout) {
  let active;

  async function attempt(config, owner) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException("Heartbeat delivery timed out.", "TimeoutError");
        controller.abort(error);
        reject(error);
      }, 3000);
    });
    try {
      return await Promise.race([send(config, owner, controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function deliver(config, owner) {
    for (let number = 1; ; number++) {
      try {
        return await attempt(config, owner);
      } catch (error) {
        if (error?.name !== "TimeoutError") throw error;
        onTimeout(number);
        if (number === 2) throw error;
        // Two attempts plus backoff fit inside the host's eight-second CONNECT timeout.
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    }
  }

  return async function request(config, owner, sourceAccessRevision) {
    while (active) {
      if (active.owner === owner && active.sourceAccessRevision === sourceAccessRevision && active.config.endpoint === config.endpoint &&
          active.config.token === config.token && active.config.sidecarProtocolMajor === config.sidecarProtocolMajor) {
        return active.promise;
      }
      // A different identity must send its own request after the previous delivery settles.
      await active.promise.catch(() => {});
    }
    const promise = deliver(config, owner);
    active = { config, owner, sourceAccessRevision, promise };
    try {
      return await promise;
    } finally {
      active = undefined;
    }
  };
}
