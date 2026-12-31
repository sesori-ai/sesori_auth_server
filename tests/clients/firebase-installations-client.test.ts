import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { FirebaseInstallationsError, Installations } from "firebase-admin/installations";
import {
  FirebaseInstallationsClient,
  PushInstallationDeletion,
} from "../../src/clients/firebase-installations-client.js";

const INSTALLATION_ID = "cMadeUpInstallation_01";

describe("FirebaseInstallationsClient", () => {
  afterEach(() => mock.restoreAll());

  async function deleteWith(args: { status: number | null }): Promise<PushInstallationDeletion> {
    const app = initializeApp({ projectId: "made-up" });
    const deletion = mock.method(Installations.prototype, "deleteInstallation", async () => {
      if (args.status !== null) {
        throw new FirebaseInstallationsError({
          code: "api-error",
          message: "made up",
          httpResponse: { status: args.status, headers: {}, data: {} },
        });
      }
    });
    try {
      return await new FirebaseInstallationsClient().delete({ installationId: INSTALLATION_ID });
    } finally {
      assert.deepEqual(deletion.mock.calls[0]?.arguments, [INSTALLATION_ID]);
      await deleteApp(app);
    }
  }

  for (const status of [null, 409]) {
    it(`counts ${status ?? "a success"} as deleted`, async () => {
      assert.equal(await deleteWith({ status }), PushInstallationDeletion.Deleted);
    });
  }

  it("tells a 404 apart", async () => {
    assert.equal(await deleteWith({ status: 404 }), PushInstallationDeletion.NotFound);
  });

  for (const status of [401, 403, 429, 500]) {
    it(`throws on ${status}`, () => assert.rejects(deleteWith({ status }), FirebaseInstallationsError));
  }
});
