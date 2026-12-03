// Chrome preserves registration IDs across updates, even when their file lists change.
export function evaluateSourceRegistrations(definitions, grantedSources, registered) {
  const registrations = new Map(registered.map(script => [script.id, script]));
  return Object.entries(definitions).map(([source, definition]) => {
    const permissionGranted = grantedSources.has(source);
    const scriptRegistered = definition.scripts.every(script => {
      const files = registrations.get(script.id)?.js;
      return Array.isArray(files) && files.length === script.js.length && script.js.every((file, i) => files[i] === file);
    });
    return {
      source,
      permissionGranted,
      scriptRegistered,
      ready: permissionGranted && scriptRegistered,
      reason: !permissionGranted
        ? "permission_not_granted"
        : scriptRegistered ? "ready" : "content_script_not_registered",
    };
  });
}

export async function verifiedSourceAccess(sources, reconcile) {
  // Unpacked updates can leave previous registrations active until the worker wakes.
  if (sources.some(source => source.permissionGranted && !source.scriptRegistered)) {
    sources = (await reconcile()).sources;
  }
  return {
    grantedSources: sources.filter(source => source.permissionGranted).map(source => source.source),
    sources,
  };
}
