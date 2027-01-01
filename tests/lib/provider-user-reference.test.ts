import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { productAnalyticsUserKeyFor } from "../../src/lib/product-analytics-user-key.js";
import { providerUserReferenceFor } from "../../src/lib/provider-user-reference.js";

const USER_ID = "64b7f0c2a1b2c3d4e5f60718";
const KEY = Buffer.alloc(32, 7);

describe("providerUserReferenceFor", () => {
  const reference = providerUserReferenceFor({ userId: USER_ID, pseudonymizationKey: KEY });

  it("is stable per account", () => {
    assert.match(reference, /^[a-f0-9]{64}$/);
    assert.equal(providerUserReferenceFor({ userId: USER_ID.toUpperCase(), pseudonymizationKey: KEY }), reference);
  });

  it("differs from the account id, the analytics user key, another account's and another secret's", () => {
    assert.ok(!reference.includes(USER_ID));
    assert.notEqual(reference, productAnalyticsUserKeyFor({ userId: USER_ID, pseudonymizationKey: KEY }));
    assert.notEqual(
      reference,
      providerUserReferenceFor({ userId: "64b7f0c2a1b2c3d4e5f60719", pseudonymizationKey: KEY }),
    );
    assert.notEqual(reference, providerUserReferenceFor({ userId: USER_ID, pseudonymizationKey: Buffer.alloc(32, 8) }));
  });

  it("refuses anything but an account id and a short key", () => {
    assert.throws(() => providerUserReferenceFor({ userId: "someone", pseudonymizationKey: KEY }));
    assert.throws(() => providerUserReferenceFor({ userId: USER_ID, pseudonymizationKey: Buffer.alloc(31) }));
  });
});
