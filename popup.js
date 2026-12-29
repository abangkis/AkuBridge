import { AKU_BROWSER_LOOPBACK_ORIGIN } from "./loopback-origin.js";

document.querySelector("#open-akubrowser").addEventListener("click", () => {
  void openTab(`${AKU_BROWSER_LOOPBACK_ORIGIN}/`);
});

async function openTab(url) {
  await chrome.tabs.create({ url, active: true });
  globalThis.close();
}

const pilot = document.getElementById?.("instagram-pilot");
if (pilot) {
  const toggle = pilot.querySelector("button");
  const status = pilot.querySelector('[role="status"]');
  let action;
  async function update(request) {
    toggle.disabled = true;
    try {
      const state = await chrome.runtime.sendMessage({ type: "AKU_INSTAGRAM_RENDER_PILOT", action: request });
      if (!state?.enabled) return;
      pilot.hidden = false;
      action = state.armed || state.running ? "cancel" : "arm";
      toggle.textContent = action === "cancel" ? "Cancel test" : "Arm once";
      status.textContent = state.armed ? "Armed until " + new Date(state.until).toLocaleTimeString()
        : state.running ? "Checking one capture…" : state.connected ? "Off" : "Connect the capture host first.";
      toggle.disabled = !state.connected && action === "arm";
    } catch {
      status.textContent = "Test status unavailable. Reopen this popup to check.";
    }
  }
  toggle.addEventListener("click", event => {
    if (event.isTrusted && !toggle.disabled) void update(action);
  });
  void update("status");
}
