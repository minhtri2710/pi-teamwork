import assert from "node:assert/strict";
import test from "node:test";
import type { GuardsHost as Published } from "../pi-guards/registry.ts";
import type { GuardsHost } from "./index.ts";

// pi-guards' host contract is re-declared here because the packages install standalone; these two checks are the link.
// The type check fails typecheck when pi-guards removes or retypes a member this copy declares; the runtime check
// fails when the published host lacks a member teamwork calls. Both need the monorepo checkout.
type Conformance = Published extends GuardsHost ? true : never;
const conformance: Conformance = true;

test("the published pi-guards host provides every member teamwork's copy of the contract declares", async (t) => {
  let guards: any;
  try { guards = (await import("../pi-guards/index.ts")).default; }
  catch { t.skip("pi-guards is not a sibling of this checkout"); return; }
  guards({ on: () => {}, registerCommand: () => {}, registerMessageRenderer: () => {}, registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {} });
  const host = (globalThis as Record<symbol, Record<string, unknown>>)[Symbol.for("pi-guards.host")];
  assert.equal(conformance, true);
  // A host may declare the prefixes of the automated user messages it sends; the published host takes them.
  assert.equal((host.extensions as Function)("contract", { untrustedPrefixes: ["[teamwork gate] "] }).length > 0, true);
  for (const member of ["version", "extensions", "opened", "closed", "pending", "subscribe", "decide", "watch"]) assert.ok(member in host, member);
});
