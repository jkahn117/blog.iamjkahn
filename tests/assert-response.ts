import assert from "node:assert/strict";

export function assertResponse(value: unknown): asserts value is Response {
  assert.ok(
    value && Object.prototype.isPrototypeOf.call(Response.prototype, value),
    "Expected a Response",
  );
}
