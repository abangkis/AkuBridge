import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSourceRegistrations, verifiedSourceAccess } from "../source-registration-readiness.js";

test("multiple stale registrations share one repair and use its final permission snapshot", async () => {
  const definitions = {
    x: { scripts: [{ id: "x-feed", js: ["common.js", "x.js"] }] },
    linkedin: { scripts: [{ id: "li-feed", js: ["common.js", "li.js"] }] },
  };
  const initial = evaluateSourceRegistrations(definitions, new Set(["x", "linkedin"]), []);
  const repaired = evaluateSourceRegistrations(definitions, new Set(["linkedin"]), definitions.linkedin.scripts);
  let repairs = 0;
  const snapshot = await verifiedSourceAccess(initial, async () => {
    repairs++;
    return { sources: repaired };
  });
  assert.equal(repairs, 1);
  assert.deepEqual(snapshot.grantedSources, ["linkedin"]);
  assert.deepEqual(snapshot.sources.map(({ source, ready, reason }) => [source, ready, reason]), [
    ["x", false, "permission_not_granted"],
    ["linkedin", true, "ready"],
  ]);
});
