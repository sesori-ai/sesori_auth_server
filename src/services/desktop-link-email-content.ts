import { AUTH_PROVIDER_EMAIL, OAuthProviderName } from "../types/oauth.js";

// Kept in step with `BridgeInstall` in sesori_apps_monorepo
// (client/module_app_ui/lib/src/utils/bridge_install.dart), which the phone's
// connect screen shows.
export const DESKTOP_DOWNLOAD_URL = "https://sesori.com/desktop/";
export const MAC_LINUX_INSTALL_COMMAND = "curl -fsSL https://sesori.com/install.sh | bash";
export const WINDOWS_INSTALL_COMMAND = "irm https://sesori.com/install.ps1 | iex";

/** The app icon the landing page also publishes as its schema.org logo: a black tile, readable on light and dark. */
export const SESORI_LOGO_URL = "https://sesori.com/sesori-logo.png";

const SUBJECT = "Set up Sesori on your computer";

// Sesori brand tokens (prego.css): black and white, plus bg-brand-solid as the one accent.
const ACCENT = "#005CE5";
const FONT_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO_STACK = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

export type DesktopLinkEmailContent = {
  subject: string;
  text: string;
  html: string;
};

function signInMethod(args: { provider: string }): string {
  switch (args.provider) {
    case OAuthProviderName.Github:
      return "GitHub";
    case OAuthProviderName.Google:
      return "Google";
    case OAuthProviderName.Apple:
      return "Apple";
    case AUTH_PROVIDER_EMAIL:
      return "your email and password";
    default:
      return args.provider;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The one email the phone's "Email me the link" sends. Holds no user data besides the sign-in method. */
export function composeDesktopLinkEmail(args: { provider: string }): DesktopLinkEmailContent {
  return renderDesktopLinkEmail({
    link: DESKTOP_DOWNLOAD_URL,
    signInMethod: signInMethod({ provider: args.provider }),
  });
}

/** Renders the text and HTML parts; every dynamic value is escaped in the HTML. */
export function renderDesktopLinkEmail(args: { link: string; signInMethod: string }): DesktopLinkEmailContent {
  const signInLine = `Sign in with ${args.signInMethod} as you did on your phone.`;
  const readyLine = "Your phone connects as soon as your computer is ready.";

  const text = [
    "Here is the link to set up Sesori on your computer:",
    "",
    args.link,
    "",
    "Open it on your Mac or Linux computer. On Windows, use the terminal command below.",
    "",
    "Prefer the terminal?",
    `macOS and Linux: ${MAC_LINUX_INSTALL_COMMAND}`,
    `Windows (PowerShell): ${WINDOWS_INSTALL_COMMAND}`,
    "",
    `${signInLine} ${readyLine}`,
    "",
    "You get this email because you asked for it in the Sesori app.",
  ].join("\n");

  const link = escapeHtml(args.link);
  const html = `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(SUBJECT)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  body { margin: 0; padding: 0; width: 100% !important; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table { border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  img { border: 0; outline: none; text-decoration: none; -ms-interpolation-mode: bicubic; }
  a.sesori-button { color: #FFFFFF !important; }
  @media (prefers-color-scheme: dark) {
    .sesori-page { background-color: #000000 !important; }
    .sesori-card { background-color: #141414 !important; border-color: #2C2C2C !important; }
    .sesori-text { color: #FDFDFD !important; }
    .sesori-muted, .sesori-muted a { color: #AEAEAE !important; }
    .sesori-code { background-color: #252525 !important; color: #FDFDFD !important; }
    .sesori-rule { border-color: #2C2C2C !important; }
  }
  [data-ogsc] .sesori-text { color: #FDFDFD !important; }
  [data-ogsc] .sesori-muted, [data-ogsc] .sesori-muted a { color: #AEAEAE !important; }
  [data-ogsc] .sesori-code { color: #FDFDFD !important; }
  [data-ogsb] .sesori-page { background-color: #000000 !important; }
  [data-ogsb] .sesori-card { background-color: #141414 !important; }
  [data-ogsb] .sesori-code { background-color: #252525 !important; }
  [data-ogsc] a.sesori-button { color: #FFFFFF !important; }
  [data-ogsb] .sesori-button-cell, [data-ogsb] a.sesori-button { background-color: ${ACCENT} !important; }
  @media only screen and (max-width: 600px) {
    .sesori-card-pad { padding: 32px 24px !important; }
    .sesori-outer-pad { padding: 16px 12px !important; }
  }
</style>
</head>
<body class="sesori-page" style="margin: 0; padding: 0; background-color: #F0F0F0;">
<table role="presentation" class="sesori-page" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #F0F0F0;">
  <tr>
    <td align="center" class="sesori-outer-pad" style="padding: 40px 16px;">
      <!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" class="sesori-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px; border-collapse: separate; background-color: #FFFFFF; border: 1px solid #E6E6E6; border-radius: 16px;">
        <tr>
          <td class="sesori-card-pad" style="padding: 40px; font-family: ${FONT_STACK};">
            <img src="${escapeHtml(SESORI_LOGO_URL)}" width="56" height="56" alt="Sesori" style="display: block; width: 56px; height: 56px; border-radius: 13px;">
            <h1 class="sesori-text" style="margin: 28px 0 12px; font-family: ${FONT_STACK}; font-size: 24px; line-height: 32px; font-weight: 700; color: #000000;">${escapeHtml(SUBJECT)}</h1>
            <p class="sesori-text" style="margin: 0 0 24px; font-size: 16px; line-height: 24px; color: #000000;">Here is the link to set up Sesori on your computer. Open it on your Mac or Linux computer. On Windows, use the terminal command below.</p>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" bgcolor="${ACCENT}" class="sesori-button-cell" style="border-radius: 10px; background-color: ${ACCENT};">
                  <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${link}" style="height:48px;v-text-anchor:middle;width:240px;" arcsize="21%" stroke="f" fillcolor="${ACCENT}"><center style="color:#FFFFFF;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">Open the download page</center></v:roundrect><![endif]-->
                  <!--[if !mso]><!--><a href="${link}" class="sesori-button" target="_blank" style="display: inline-block; padding: 14px 28px; font-family: ${FONT_STACK}; font-size: 16px; line-height: 20px; font-weight: 600; color: #FFFFFF; text-decoration: none; border-radius: 10px; background-color: ${ACCENT};">Open the download page</a><!--<![endif]-->
                </td>
              </tr>
            </table>
            <p class="sesori-muted" style="margin: 16px 0 0; font-size: 13px; line-height: 20px; color: #5C5C5C;">Or paste this link into your browser:<br><a href="${link}" target="_blank" style="color: #5C5C5C; text-decoration: underline; word-break: break-all;">${link}</a></p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="sesori-rule" style="padding-top: 32px; border-bottom: 1px solid #E6E6E6; font-size: 0; line-height: 0;">&nbsp;</td></tr></table>
            <p class="sesori-text" style="margin: 32px 0 16px; font-size: 16px; line-height: 24px; font-weight: 700; color: #000000;">Prefer the terminal?</p>
            <p class="sesori-muted" style="margin: 0 0 8px; font-size: 14px; line-height: 20px; color: #5C5C5C;">macOS and Linux:</p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="sesori-code" style="padding: 12px 14px; background-color: #F0F0F0; border-radius: 8px; font-family: ${MONO_STACK}; font-size: 13px; line-height: 20px; color: #000000; overflow-wrap: anywhere;">${escapeHtml(MAC_LINUX_INSTALL_COMMAND)}</td></tr></table>
            <p class="sesori-muted" style="margin: 16px 0 8px; font-size: 14px; line-height: 20px; color: #5C5C5C;">Windows (PowerShell):</p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="sesori-code" style="padding: 12px 14px; background-color: #F0F0F0; border-radius: 8px; font-family: ${MONO_STACK}; font-size: 13px; line-height: 20px; color: #000000; overflow-wrap: anywhere;">${escapeHtml(WINDOWS_INSTALL_COMMAND)}</td></tr></table>
            <p class="sesori-text" style="margin: 32px 0 0; font-size: 16px; line-height: 24px; color: #000000;">${escapeHtml(signInLine)} ${escapeHtml(readyLine)}</p>
          </td>
        </tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px;">
        <tr>
          <td class="sesori-muted" align="center" style="padding: 24px 16px 0; font-family: ${FONT_STACK}; font-size: 12px; line-height: 18px; color: #5C5C5C;">You get this email because you asked for it in the Sesori app.</td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>
`;

  return { subject: SUBJECT, text, html };
}
