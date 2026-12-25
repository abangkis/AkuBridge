import { shouldRecoverManagedSurface } from "../managed-load-recovery-policy.js";
import { shouldRetrySourceTab } from "../tab-recovery-policy.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  AkuBridgeError,
  classifyBridgeError,
  createCommandGuard,
  createTabLease,
  serializeBridgeError,
  validateTabLease,
} from "../bridge-runtime-policy.js";

test("tab leases retain source identity and tolerate same-source navigation", () => {
  const lease = createTabLease(
    { id: 12, windowId: 4, url: "https://x.com/home" },
    "x",
  );
  assert.equal(
    validateTabLease(lease, { id: 12, windowId: 4, url: "https://x.com/example/status/1" }).valid,
    true,
  );
  assert.deepEqual(
    validateTabLease(lease, { id: 12, windowId: 4, url: "https://example.com/" }),
    { valid: false, code: "wrong_page", reason: "source_url_changed" },
  );
});

test("tab leases use the generic source catalog for Facebook", () => {
  const lease = createTabLease(
    { id: 21, windowId: 5, url: "https://www.facebook.com/" },
    "facebook",
  );
  assert.equal(
    validateTabLease(lease, { id: 21, windowId: 5, url: "https://www.facebook.com/example/posts/1" }).valid,
    true,
  );
  assert.equal(
    validateTabLease(lease, { id: 21, windowId: 5, url: "https://facebook.com/" }).valid,
    true,
  );
  assert.equal(
    validateTabLease(lease, { id: 21, windowId: 5, url: "https://facebook.com.example.org/" }).code,
    "wrong_page",
  );
});

test("tab leases fail closed when tab identity changes", () => {
  const lease = createTabLease(
    { id: 12, windowId: 4, url: "https://www.linkedin.com/feed/" },
    "linkedin",
  );
  assert.equal(validateTabLease(lease, null).code, "tab_stale");
  assert.equal(
    validateTabLease(lease, { id: 13, windowId: 4, url: "https://www.linkedin.com/feed/" }).code,
    "tab_replaced",
  );
});

test("command guard permits one terminal result per runtime generation", () => {
  const guard = createCommandGuard();
  assert.equal(guard.begin("command-1"), true);
  assert.equal(guard.begin("command-1"), false);
  guard.finish("command-1");
  assert.equal(guard.isTerminal("command-1"), true);
  assert.equal(guard.begin("command-1"), false);
  assert.equal(guard.begin("command-2"), true);
  guard.abandon("command-2");
  assert.equal(guard.begin("command-2"), true);
});

test("bridge failures are serialized with stable codes and stages", () => {
  const explicit = serializeBridgeError(
    new AkuBridgeError("selector_mismatch", "readiness", "LinkedIn selector mismatch."),
  );
  assert.equal(explicit.code, "selector_mismatch");
  assert.equal(explicit.stage, "readiness");
  assert.equal(classifyBridgeError(new Error("No tab with id: 99")), "tab_stale");
  assert.equal(classifyBridgeError(new Error("capture deadline exceeded")), "deadline_exceeded");
  assert.equal(classifyBridgeError(new Error("unexpected")), "bridge_failure");
});

test("Chromium main-frame error pages have a source-independent navigation failure", () => {
  const message = "Frame with ID 0 is showing error page";
  const raw = new Error(message);
  const failure = serializeBridgeError(raw);
  assert.deepEqual(failure, { code: "navigation_error_page", stage: "navigation", message, details: {} });
  assert.equal(classifyBridgeError(message + "."), failure.code);
  for (const error of [raw, failure]) {
    assert.equal(shouldRetrySourceTab({ error, acquisitionRound: 1, attempt: 0, ownership: "managed",
      emptyObservationRecovery: "reload_managed_once" }), false);
    assert.equal(shouldRecoverManagedSurface({ error, attempt: 0, opened: true,
      policy: { managedLoad: "recreate_managed_once", managedReadiness: "adapter_directed" } }), false);
  }
  assert.equal(serializeBridgeError(Object.assign(raw, { stage: "readiness" })).stage, "readiness");
  for (const code of ["wrong_page", "not_found", "login_required", "deadline_exceeded"]) {
    const explicit = serializeBridgeError(new AkuBridgeError(code, "after_capture", message));
    assert.equal(explicit.code, code);
    assert.equal(explicit.stage, "after_capture");
  }
  assert.equal(classifyBridgeError("Frame with ID 12 is showing error page"), "bridge_failure");
  assert.equal(classifyBridgeError("Feed text: " + message), "bridge_failure");
});
