import type { FastifyReply } from "fastify";
import { OAuthClientType } from "../../models/api.js";
import type { PendingAuthSession } from "../../services/pending-auth-store.js";

/**
 * Renders the "requesting device" panel for the confirmation page. Returns
 * fully HTML-escaped markup. When the client supplied a `device` object the
 * human-readable name is shown prominently; otherwise we fall back to a generic
 * message that still names the device type/OS derived from the trusted,
 * enum-bounded `clientType`.
 */
export function renderRequestingDeviceHtml(
  session: Pick<PendingAuthSession, "clientType" | "device">,
  options: { withoutDevice: (typeLabel: string) => string },
): string {
  const typeLabel = describeClientType(session.clientType);
  const device = session.device;

  if (!device) {
    return `<div class="device"><div class="device-meta">${escapeHtml(options.withoutDevice(typeLabel))}</div></div>`;
  }

  const meta = [typeLabel];
  if (device.osVersion) {
    meta.push(device.osVersion);
  }
  if (device.appVersion) {
    meta.push(`Sesori ${device.appVersion}`);
  }

  return `<div class="device"><div class="device-name">${escapeHtml(device.name)}</div><div class="device-meta">${escapeHtml(meta.join(" · "))}</div></div>`;
}

/**
 * Maps the enum-bounded `clientType` to a human-readable "device type + OS
 * family" label. This is the trustworthy half of the device description — it
 * cannot be set to arbitrary text (unlike the free-text device name).
 */
function describeClientType(clientType: OAuthClientType | undefined): string {
  switch (clientType) {
    case OAuthClientType.BridgeMacOS:
    case OAuthClientType.AppMacOS:
      return "macOS desktop";
    case OAuthClientType.BridgeWindows:
    case OAuthClientType.AppWindows:
      return "Windows desktop";
    case OAuthClientType.BridgeLinux:
    case OAuthClientType.AppLinux:
      return "Linux desktop";
    case OAuthClientType.AppIOS:
      return "iPhone or iPad";
    case OAuthClientType.AppAndroid:
      return "Android device";
    case OAuthClientType.Bridge:
      return "desktop app";
    case OAuthClientType.App:
      return "mobile app";
    case undefined:
      return "device";
  }
}

/** Where to go on. Only the phone apps can be opened from here; the link carries nothing about the sign-in. */
export function whereToGoOn(params: { clientType: OAuthClientType | undefined }): { message: string; link: string } {
  const openApp = '<a class="big" href="com.sesori.app:/signed-in">Open Sesori</a>';
  switch (params.clientType) {
    case OAuthClientType.AppIOS:
    case OAuthClientType.AppAndroid:
      return { message: "Go back to Sesori to continue.", link: openApp };
    case OAuthClientType.AppMacOS:
    case OAuthClientType.AppWindows:
    case OAuthClientType.AppLinux:
      return { message: "Go back to the Sesori app.", link: "" };
    case OAuthClientType.Bridge:
    case OAuthClientType.BridgeMacOS:
    case OAuthClientType.BridgeWindows:
    case OAuthClientType.BridgeLinux:
      return { message: "Go back to your terminal.", link: "" };
    case OAuthClientType.App:
    case undefined:
      return { message: "Go back to Sesori to continue.", link: "" };
  }
}

export function sendConfirmedPage(params: {
  reply: FastifyReply;
  clientType: OAuthClientType | undefined;
}): FastifyReply {
  const { message, link } = whereToGoOn(params);
  return params.reply
    .status(200)
    .type("text/html; charset=utf-8")
    .send(
      renderPage({
        title: "Sign-in confirmed",
        body: `<h1>Sign-in confirmed</h1>
      <p class="lead">${message}</p>
      ${link}`,
      }),
    );
}

export function sendDeniedPage(params: { reply: FastifyReply; title: string; message: string }): FastifyReply {
  return params.reply
    .status(200)
    .type("text/html; charset=utf-8")
    .send(renderMessagePage({ title: params.title, message: params.message }));
}

export function sendErrorPage(params: {
  reply: FastifyReply;
  statusCode: number;
  title: string;
  message: string;
}): FastifyReply {
  return params.reply.status(params.statusCode).type("text/html; charset=utf-8").send(renderMessagePage(params));
}

function renderMessagePage(params: { title: string; message: string }): string {
  return renderPage({
    title: escapeHtml(params.title),
    body: `<h1>${escapeHtml(params.title)}</h1>
      <p class="lead">${escapeHtml(params.message)}</p>`,
  });
}

/** `title` and `body` are HTML: callers escape every value they put in. */
export function renderPage(params: { title: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${params.title}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
      .card { max-width: 480px; margin: 48px auto; background: #111827; border: 1px solid #334155; border-radius: 16px; padding: 24px; overflow-wrap: anywhere; }
      h1 { margin: 0; font-size: 32px; line-height: 1.2; }
      p { margin: 12px 0 0; line-height: 1.5; }
      .lead { font-size: 18px; }
      .device { margin: 20px 0 0; padding: 16px; background: #0f172a; border: 1px solid #334155; border-radius: 12px; }
      .device-name { font-size: 20px; font-weight: 700; }
      .device-meta { margin-top: 4px; color: #94a3b8; font-size: 14px; }
      .big { display: block; box-sizing: border-box; width: 100%; margin-top: 24px; border: 0; border-radius: 999px; padding: 18px; background: #22c55e; color: #052e16; font: inherit; font-size: 20px; font-weight: 700; line-height: 1.2; text-align: center; text-decoration: none; cursor: pointer; }
      .small { display: block; margin: 8px auto 0; border: 0; padding: 12px 18px; background: none; color: #94a3b8; font: inherit; font-size: 15px; cursor: pointer; }
      .danger { background: #dc2626; color: #fff; }
      .big:focus-visible, .small:focus-visible { outline: 3px solid #e2e8f0; outline-offset: 3px; }
      @media (max-width: 480px) { body { padding: 16px; } .card { margin: 0 auto; padding: 20px; } }
    </style>
  </head>
  <body>
    <main class="card">
      ${params.body}
    </main>
  </body>
</html>`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
