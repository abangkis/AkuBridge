const STATE_KEY = "akuBridgeReloadCoordinatorV1";
const MAX_OPERATIONS = 128;
const STARTUP_OPERATIONS = new Set(["ping", "probe_source_sessions", "configure_background"]);

function blocked(reason = "reload_busy") {
  const error = new Error(reason === "reload_startup_timeout"
    ? "Startup operations did not finish in time. Retry reload when startup settles."
    : reason === "reload_owner_changed" ? "The capture owner changed during reload."
    : reason === "reload_state_unavailable" ? "Reload state could not be verified."
    : "AkuBridge reload requires settled operations and verified surface cleanup.");
  error.code = reason;
  error.stage = "reload";
  return error;
}

// This coordinator fences admission, not resource ownership. It never closes a
// tab or grants an old journal record authority in a new extension incarnation.
export function createReloadCoordinator({ storage, inspect, reload, owner = () => null, startupWaitMs = 1500 }) {
  let active = 0, fenced = false, uncertain = false, action = null, committing = false;
  let drained = null, preparing = false, reloadOwner = null;
  const operations = new Set();
  let interrupted = null, recovery = null, storageFailed = false;
  let writes = Promise.resolve();
  const ready = Promise.resolve().then(async () => {
    if (!storage) throw blocked("reload_state_unavailable");
    const previous = (await storage.get(STATE_KEY))[STATE_KEY];
    if (previous === undefined) return;
    if (!previous || !Number.isInteger(previous.active) || previous.active < 0 ||
        previous.active > MAX_OPERATIONS || typeof previous.fenced !== "boolean") {
      throw blocked("reload_state_unavailable");
    }
    // Never infer completion from worker replacement. Only an explicitly
    // recorded batch can be reconciled, never a reload or an unknown operation.
    if (previous.active || previous.fenced || previous.uncertain !== false) uncertain = true;
    if (previous.active > 0 && !previous.fenced && previous.uncertain === false &&
        Array.isArray(previous.batch) && previous.batch.length === previous.active &&
        typeof previous.owner === "string" && previous.owner) interrupted = previous;
  }).catch(() => { uncertain = true; storageFailed = true; });
  function persist(value) {
    writes = writes.then(() => storage.set({ [STATE_KEY]: value }));
    return writes.catch(() => {
      interrupted = null;
      uncertain = storageFailed = true;
      throw blocked("reload_state_unavailable");
    });
  }
  function save() {
    const value = { active, fenced, uncertain };
    const entries = [...operations];
    if (active && entries.every(e => e.scope && e.owner && e.owner === entries[0].owner)) {
      value.batch = entries.map(e => e.scope);
      value.owner = entries[0].owner;
    }
    return persist(value);
  }
  async function waitForStartup() {
    if (!active) return;
    if (![...operations].every(entry => STARTUP_OPERATIONS.has(entry.scope?.kind) &&
        entry.owner && entry.owner === reloadOwner)) throw blocked();
    let timer;
    try {
      await new Promise((resolve, reject) => {
        drained = resolve;
        timer = setTimeout(() => reject(blocked("reload_startup_timeout")), startupWaitMs);
      });
    } finally {
      clearTimeout(timer);
      drained = null;
    }
  }
  function checkOwner() {
    if (!action) throw blocked();
    if (owner() !== reloadOwner) throw blocked("reload_owner_changed");
  }
  function admissionError(scope) {
    const error = blocked();
    if (fenced && !uncertain && STARTUP_OPERATIONS.has(scope?.kind)) error.transientFence = true;
    return error;
  }
  async function enter(scope) {
    if (fenced) throw admissionError(scope);
    await ready;
    if (fenced || uncertain || active >= MAX_OPERATIONS) throw admissionError(scope);
    const entry = { scope, owner: scope ? owner() : null };
    operations.add(entry);
    active++;
    try { await save(); }
    catch (error) { active--; operations.delete(entry); if (!active) drained?.(); throw error; }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      operations.delete(entry);
      active--;
      try { await save(); }
      finally { if (!active) drained?.(); }
    };
  }
  return Object.freeze({
    async run(operation, scope) {
      const leave = await enter(scope);
      let failed = false;
      try { return await operation(); }
      catch (error) { failed = true; throw error; }
      finally {
        try { await leave(); }
        catch (error) { if (!failed) throw error; }
      }
    },
    // The caller supplies terminal-session and cleanup proof. Admission stays
    // closed until the clean checkpoint is durable, including on retry.
    async recover(verify) {
      await ready;
      if (!uncertain) return !fenced;
      if (!interrupted || fenced || active || owner() !== interrupted.owner) return false;
      if (recovery) return recovery;
      const prior = interrupted;
      recovery = (async () => {
        const sameOwner = () => owner() === prior.owner && interrupted === prior;
        const unchanged = async () => JSON.stringify((await storage.get(STATE_KEY))[STATE_KEY]) === JSON.stringify(prior);
        if (!await unchanged() || !sameOwner() || await verify(prior.batch, sameOwner) !== true) return false;
        if (!await unchanged() || !sameOwner()) return false;
        const clean = { active: 0, fenced: false, uncertain: false };
        await persist(clean);
        const stored = (await storage.get(STATE_KEY))[STATE_KEY];
        if (stored?.active !== 0 || stored.fenced !== false || stored.uncertain !== false ||
            stored.batch !== undefined || !sameOwner()) return false;
        interrupted = null;
        uncertain = false;
        return "recovered";
      })().finally(() => { recovery = null; });
      return recovery;
    },
    async prepare(actionId) {
      if (fenced || preparing || recovery || typeof actionId !== "string" || !actionId || actionId.length > 256) throw blocked();
      // Reserve synchronously, before storage, inventory or other awaits.
      fenced = true;
      action = actionId;
      preparing = true;
      try {
        reloadOwner = owner();
        await ready;
        if (storageFailed) throw blocked("reload_state_unavailable");
        if (uncertain) throw blocked();
        await waitForStartup();
        if (active || uncertain) throw blocked();
        checkOwner();
        await save();
        checkOwner();
        await inspect();
        checkOwner();
      } catch (error) {
        action = null;
        fenced = false;
        if (!uncertain) await save();
        throw error;
      } finally {
        preparing = false;
      }
    },
    async cancel(actionId) {
      if (action !== actionId || committing) return;
      action = null;
      // Keep admission closed through any outstanding inventory check.
      if (preparing) { drained?.(); return; }
      fenced = false;
      await save();
    },
    async complete(actionId, acknowledge = () => {}) {
      await ready;
      if (!fenced || action !== actionId || active || uncertain || committing || preparing) throw blocked();
      committing = true;
      try {
        await save();
        checkOwner();
        acknowledge();
        reload();
      } catch (error) {
        committing = false;
        action = null;
        fenced = false;
        await save();
        throw error;
      }
    },
  });
}
