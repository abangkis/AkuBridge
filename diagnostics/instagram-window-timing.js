// Owned by one fresh, isolated Instagram feed. None of these absolute clock
// readings or binding identifiers belong in the lifecycle journal or coverage.
export function instagramWindowTiming({ startedAt, tabId, windowId, initialState }) {
  const first = { initialState };
  let current = first;
  let moved;
  let invalid = false;

  function request(id) {
    if (id !== windowId || current.requestAt != null) {
      invalid = true;
      return;
    }
    current.requestAt = Date.now();
  }

  function confirm(id, state, focused) {
    if (id !== windowId) invalid = true;
    if (state === "minimized" && focused === false) {
      // The create response can omit state. A later readback can prove that
      // the window was already minimized but cannot date the transition.
      if (current.requestAt == null) current.foundMinimizedAt ??= Date.now();
      else current.confirmedAt ??= Date.now();
    }
  }

  function move(id, initialState, waitMs) {
    if (moved || id === windowId || !Number.isInteger(id)) invalid = true;
    windowId = id;
    moved = current = { initialState };
    if (waitMs > 0) {
      moved.paintStart = Date.now();
      moved.paintEnd = moved.paintStart + waitMs;
    }
  }

  function read(lease) {
    if (invalid || lease?.source !== "instagram" || lease.opened !== true ||
        !Number.isInteger(tabId) || !Number.isInteger(windowId) ||
        lease.boundUrl !== "https://www.instagram.com/" ||
        lease.tabId !== tabId || lease.windowId !== windowId || (moved && !lease.feedDocumentId)) return null;
    const boundAt = Date.parse(lease.boundAt);
    if (!Number.isSafeInteger(boundAt) || boundAt < startedAt) return null;
    return { startedAt, boundAt, first: { ...first }, ...(moved && { moved: { ...moved } }) };
  }

  return Object.freeze({ request, confirm, move, read });
}
