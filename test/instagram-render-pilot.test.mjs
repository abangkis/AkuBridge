import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createInstagramRenderPilot } from "../diagnostics/instagram-render-pilot.js";

const dev = { mode: "development", identityProfile: "development", distribution: "unpacked" };
const popup = { id: "local", url: "chrome-extension://local/popup.html" };

test("IG10 popup only arms or cancels after a trusted development click", async () => {
  const script = readFileSync(new URL("../popup.js", import.meta.url), "utf8");
  for (const mode of ["release", "development"]) {
    const p = fixture({ mode });
    const actions = [];
    const settle = () => new Promise(done => setImmediate(done));
    const button = { disabled: true, addEventListener(type, fn) { this[type] = fn; } };
    const status = {};
    const panel = { hidden: true, querySelector: key => key === "button" ? button : status };
    vm.runInNewContext(script.slice(script.indexOf("const pilot =")), {
      document: { getElementById: id => id === "instagram-pilot" && panel },
      chrome: { runtime: { sendMessage(message) {
        assert.equal(message.type, "AKU_INSTAGRAM_RENDER_PILOT");
        actions.push(message.action);
        return p.control(popup, message.action);
      } } },
    });
    await settle();
    button.click({ isTrusted: false });
    assert.deepEqual(actions, ["status"]);
    assert.equal(panel.hidden, mode === "release");
    if (mode === "release") continue;
    button.click({ isTrusted: true });
    await settle();
    assert.equal(button.textContent, "Cancel test");
    button.click({ isTrusted: true });
    await settle();
    assert.equal(button.textContent, "Arm once");
    assert.deepEqual(actions, ["status", "arm", "cancel"]);
    assert.equal(await p.take(), null);
  }
});

function fixture(override) {
  const entries = {};
  let id = "first-owner", time = 100;
  const chrome = {
    runtime: { id: popup.id, getURL: file => "chrome-extension://local/" + file },
    storage: { session: {
      get: async () => ({ ...entries }),
      set: async item => Object.assign(entries, item),
      remove: async key => { delete entries[key]; },
    } },
  };
  const restart = () => createInstagramRenderPilot({
    deployment: { ...dev, ...override }, chrome, owner: () => id, now: () => time,
  });
  return { ...restart(), restart, entries, setOwner(value) { id = value; }, advance(ms) { time += ms; } };
}

test("IG10 accepts only a development popup with a connected owner", async () => {
  for (const override of [{ mode: "release" }, { identityProfile: "production" }, { distribution: "store" }]) {
    const p = fixture(override);
    assert.equal(await p.control(popup, "arm"), null);
    assert.equal(await p.take(), null);
    assert.deepEqual(p.entries, {});
  }
  const p = fixture();
  for (const sender of [{ id: "another" }, { url: "https://www.instagram.com/" }, { frameId: 1 },
    { url: popup.url + "?arm" }, { url: "chrome-extension://local/source-permission.html" }]) {
    assert.equal(await p.control({ ...popup, ...sender }, "arm"), null);
  }
  p.setOwner(null);
  assert.equal((await p.control(popup, "arm")).connected, false);
  assert.equal(await p.take(), null);
  assert.deepEqual(p.entries, {});
});

test("IG10 consumes one session grant atomically and never refreshes it implicitly", async () => {
  const p = fixture();
  const armed = await p.control(popup, "arm");
  assert.equal(armed.until, 600100);
  p.advance(1000);
  const worker = p.restart();
  assert.deepEqual(await worker.control(popup, "arm"), armed);
  const [first, second] = await Promise.all([worker.take(), worker.take()]);
  assert.ok(first.valid());
  assert.equal(second, null);
  assert.deepEqual(p.entries, {});
  assert.equal((await worker.control(popup, "arm")).running, true);
  assert.equal(await p.restart().take(), null);
  first.finish();
  assert.equal(first.valid(), false);
  assert.equal(await worker.take(), null);
});

test("IG10 revokes before and during a trial on expiry, cancel or ownership change", async () => {
  for (const revoke of [p => p.advance(600000), p => p.control(popup, "cancel"), p => p.setOwner("second-owner")]) {
    for (const running of [false, true]) {
      const p = fixture();
      await p.control(popup, "arm");
      const trial = running && await p.take();
      await revoke(p);
      if (running) assert.equal(trial.valid(), false);
      assert.equal(await p.take(), null);
      assert.equal((await p.control(popup, "status")).armed, false);
    }
  }
});
