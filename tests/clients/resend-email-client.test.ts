import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { ResendEmailClient } from "../../src/clients/resend-email-client.js";

const ARGS = { to: "ada@example.com", subject: "Subject", text: "Text", html: "<p>Html</p>" };

describe("ResendEmailClient", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("posts one email from the configured sender and returns its id", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    });

    const result = await new ResendEmailClient({ apiKey: "re_key", from: "Sesori <hello@example.com>" }).send(ARGS);

    assert.deepEqual(result, { id: "email_123" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "https://api.resend.com/emails");
    assert.equal(requests[0]?.init?.method, "POST");
    assert.equal(new Headers(requests[0]?.init?.headers).get("authorization"), "Bearer re_key");
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
      from: "Sesori <hello@example.com>",
      to: ["ada@example.com"],
      subject: "Subject",
      text: "Text",
      html: "<p>Html</p>",
    });
  });

  it("throws with the status only when Resend refuses", async () => {
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ message: "nope" }), { status: 422 }));

    await assert.rejects(
      new ResendEmailClient({ apiKey: "re_key", from: "hello@example.com" }).send(ARGS),
      /^Error: RESEND_SEND_FAILED status=422$/,
    );
  });
});
