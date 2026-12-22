import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

function load(path, globals = {}) {
  const context = vm.createContext({ URL, ...globals });
  vm.runInContext(fs.readFileSync(new URL("../" + path, import.meta.url), "utf8"), context);
  return context;
}
function adapter(source) {
  let value;
  load("adapters/" + source + "-adapter.js", {
    AkuSourceAdapters: { register: item => { value = item; } },
  });
  return value;
}
test("Instagram, LinkedIn and X discovery switches are independent", () => {
  const policy = load("bounded-capture-policy.js").AkuBoundedCapturePolicy;
  assert.equal(policy.discoveryTrialSource, "instagram");
  assert.equal(policy.linkedInRepeatedFrontier, true);
  assert.equal(policy.xUnseenAhead, true);
});

test("Instagram allows a late mount only within the original grant", async () => {
  const ig = adapter("instagram");
  for (const [busy, deadline, mounted, valid, expected, cost] of [
    [true, 500, true, true, true, 350], [false, 500, true, true, true, 120],
    [true, 350, true, true, false, 0], [true, 500, false, true, false, 350],
    [true, 500, true, false, false, 350],
  ]) {
    let time = 0;
    const result = await ig.waitForNextCandidate({
      now: () => time, deadline, valid: () => !time || valid, loading: () => busy,
      sleep: async ms => { time += ms; }, inspect: () => time > 0 && mounted,
    });
    assert.equal(result, expected);
    assert.equal(time, cost);
  }
});
