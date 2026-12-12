// One writer per service worker. Keep network requests, tab operations and the
// dispatch loop outside the queue. Each mutation reads storage at its turn.
export function createBackgroundDispatchStore(chrome, key, alarmName) {
  let tail = Promise.resolve();

  function serialize(operation) {
    const result = tail.then(async () => operation((await chrome.storage.local.get(key))[key]));
    tail = result.catch(() => {});
    return result;
  }

  function matches(current, expected) {
    return current && current.endpoint === expected.endpoint && current.token === expected.token;
  }

  function matchesLease(current, expected, sameHost) {
    return matches(current, expected) && current.activeLeaseId === expected.activeLeaseId && sameHost();
  }

  async function write(next) {
    await chrome.storage.local.set({ [key]: next });
    return next;
  }

  return {
    configure(config, sameHost) {
      return serialize(async current => {
        if (!sameHost()) return false;
        const { endpoint, token, sidecarProtocolMajor } = config;
        const next = { endpoint, token, sidecarProtocolMajor };
        if (matches(current, config) && typeof current.activeLeaseId === "string") {
          next.activeLeaseId = current.activeLeaseId;
          next.releasedSources = Array.isArray(current.releasedSources) ? current.releasedSources : [];
        }
        await write(next);
        await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
        return sameHost();
      });
    },

    remember(config, leaseId, sameHost) {
      return serialize(current => {
        if (!matches(current, config) || !sameHost()) return null;
        if (current.activeLeaseId === leaseId) return current;
        return write({ ...current, activeLeaseId: leaseId, releasedSources: [] });
      });
    },

    saveSources(config, sources, sameHost) {
      return serialize(current => {
        if (!matchesLease(current, config, sameHost)) return null;
        const prior = Array.isArray(current.releasedSources) ? current.releasedSources : [];
        return write({ ...current, releasedSources: [...new Set([...prior, ...sources])] });
      });
    },

    retire(config, sameHost) {
      return serialize(current => {
        if (!matchesLease(current, config, sameHost)) return null;
        const next = { ...current };
        delete next.activeLeaseId;
        delete next.releasedSources;
        return write(next);
      });
    },

    remove(config, sameHost) {
      return serialize(async current => {
        if (!matchesLease(current, config, sameHost)) return;
        await chrome.storage.local.remove(key);
        await chrome.alarms.clear(alarmName);
      });
    },

    restoreAlarm(config) {
      return serialize(async current => {
        if (!matches(current, config)) return false;
        await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
        return true;
      });
    },
  };
}
