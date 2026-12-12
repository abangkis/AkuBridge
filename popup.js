import { AKU_BROWSER_LOOPBACK_ORIGIN } from "./loopback-origin.js";

document.querySelector("#open-akubrowser").addEventListener("click", () => {
  void openTab(`${AKU_BROWSER_LOOPBACK_ORIGIN}/`);
});

async function openTab(url) {
  await chrome.tabs.create({ url, active: true });
  globalThis.close();
}
