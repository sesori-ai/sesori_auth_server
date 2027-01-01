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

  describe("the permission line at startup", () => {
    async function lineFor(args: { answer: () => Promise<Response> }): Promise<string> {
      const app = initializeApp({
        credential: { getAccessToken: async () => ({ access_token: "made-up-token", expires_in: 60 }) },
      });
      const logged = mock.method(console, "log", () => undefined);
      const asked = mock.method(globalThis, "fetch", args.answer);
      try {
        await new FirebaseInstallationsClient().logDeletePermission({ projectId: "made-up" });
      } finally {
        await deleteApp(app);
      }
      assert.equal(
        asked.mock.calls[0]?.arguments[0],
        "https://cloudresourcemanager.googleapis.com/v1/projects/made-up:testIamPermissions",
      );
      assert.equal(logged.mock.callCount(), 1);
      return JSON.stringify(logged.mock.calls[0]?.arguments);
    }

    it("says yes or no", async () => {
      const permissions = ["firebaseinstallations.instances.delete"];
      assert.equal(
        await lineFor({ answer: async () => Response.json({ permissions }) }),
        '["May delete push ids: yes"]',
      );
      mock.restoreAll();
      assert.equal(await lineFor({ answer: async () => Response.json({}) }), '["May delete push ids: no"]');
    });

    it("says unknown when Google refuses or can't be reached, with the type of the error only", async () => {
      assert.equal(
        await lineFor({ answer: async () => new Response("made-up detail", { status: 403 }) }),
        '["May delete push ids: unknown",{"errorType":"HTTP 403"}]',
      );
      mock.restoreAll();
      assert.equal(
        await lineFor({ answer: () => Promise.reject(new TypeError("made-up detail")) }),
        '["May delete push ids: unknown",{"errorType":"TypeError"}]',
      );
    });
  });
});
