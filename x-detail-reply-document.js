// The X detail hydration stream removes script elements immediately after execution.
// Mutation records retain the added nodes, including scripts removed in the same turn.
(() => {
  if (globalThis.AkuXDetailDocumentReply || window.top !== window) return;
  const targetId = /^\/(?:[\w]{1,15}|i\/web)\/status\/(\d{5,30})\/?$/.exec(location.pathname)?.[1];
  if (!targetId || location.origin !== "https://x.com") return;
  let observed = null;
  let remaining = 2 * 1024 * 1024;
  let scriptsChecked = 0;
  let scriptsWithFields = 0;
  const seen = new WeakSet();
  function inspect(script) {
    if (script.nodeName !== "SCRIPT" || script.src || seen.has(script)) return;
    const source = script.textContent;
    if (!source) return;
    scriptsChecked++;
    if (!source.includes("reply_to_results") || !source.includes(targetId)) return;
    scriptsWithFields++;
    remaining -= source.length;
    if (remaining < 0) return;
    const result = globalThis.AkuCapturePrimitives.xDetailReplyTarget({ scripts: [script] }, targetId);
    if (!result || observed?.ambiguous) return;
    seen.add(script);
    observed = result.ambiguous || (observed && observed.parentId !== result.parentId)
      ? { ambiguous: true } : result;
  }
  function collect(records) {
    for (const record of records) {
      inspect(record.target);
      for (const node of record.addedNodes) inspect(node);
      for (const node of record.removedNodes ?? []) inspect(node);
    }
  }
  const observer = new MutationObserver(collect);
  observer.observe(document, { childList: true, subtree: true });
  for (const script of document.scripts ?? []) inspect(script);
  function finish() {
    collect(observer.takeRecords());
    observer.disconnect();
  }
  if (document.readyState === "complete") finish();
  else window.addEventListener("load", finish, { once: true });
  globalThis.AkuXDetailDocumentReply = Object.freeze({
    lookup(id) {
      collect(observer.takeRecords());
      return id === targetId && remaining >= 0 ? observed : null;
    },
    diagnostics: () => ({ scriptsChecked, scriptsWithFields, budgetExceeded: remaining < 0,
      outcome: observed?.ambiguous ? "ambiguous" : observed ? "found" : "missing" }),
  });
})();
