import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeDesktopLinkEmail,
  DESKTOP_DOWNLOAD_URL,
  renderDesktopLinkEmail,
  SESORI_LOGO_URL,
} from "../../src/services/desktop-link-email-content.js";

describe("desktop link email content", () => {
  it("has a text part and an HTML part, both with the download link", () => {
    const content = composeDesktopLinkEmail({ provider: "google" });

    assert.ok(content.text.includes(DESKTOP_DOWNLOAD_URL));
    assert.ok(!content.text.includes("<"));
    assert.ok(content.html.startsWith("<!doctype html>"));
    assert.ok(content.html.includes(`href="${DESKTOP_DOWNLOAD_URL}"`));
    assert.ok(content.html.includes(`>${DESKTOP_DOWNLOAD_URL}</a>`));
    assert.ok(content.html.includes(`src="${SESORI_LOGO_URL}"`));
    assert.ok(content.html.includes('<meta name="color-scheme" content="light dark">'));
  });

  it("escapes the link and the sign-in method in the HTML part only", () => {
    const link = `https://example.com/desktop/?a=1&b="x"<y>`;
    const content = renderDesktopLinkEmail({ link, signInMethod: "<b>Acme</b>" });

    assert.ok(!content.html.includes(link));
    assert.ok(content.html.includes(`href="https://example.com/desktop/?a=1&amp;b=&quot;x&quot;&lt;y&gt;"`));
    assert.ok(!content.html.includes("<b>Acme</b>"));
    assert.ok(content.html.includes("Sign in with &lt;b&gt;Acme&lt;/b&gt; as you did on your phone."));
    assert.ok(content.text.includes(link));
    assert.ok(content.text.includes("Sign in with <b>Acme</b> as you did on your phone."));
  });

  it("links only to the download page and loads only the hosted logo", () => {
    const { html } = composeDesktopLinkEmail({ provider: "github" });

    const hrefs = new Set([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]));
    const srcs = [...html.matchAll(/src="([^"]*)"/g)].map((match) => match[1]);
    assert.deepEqual([...hrefs], [DESKTOP_DOWNLOAD_URL]);
    assert.deepEqual(srcs, [SESORI_LOGO_URL]);
  });
});
