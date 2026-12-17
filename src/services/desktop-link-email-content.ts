import { AUTH_PROVIDER_EMAIL, OAuthProviderName } from "../types/oauth.js";

// Kept in step with `BridgeInstall` in sesori_apps_monorepo
// (client/module_app_ui/lib/src/utils/bridge_install.dart), which the phone's
// connect screen shows.
export const DESKTOP_DOWNLOAD_URL = "https://sesori.com/desktop/";
export const MAC_LINUX_INSTALL_COMMAND = "curl -fsSL https://sesori.com/install.sh | bash";
export const WINDOWS_INSTALL_COMMAND = "irm https://sesori.com/install.ps1 | iex";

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

/** The one email the phone's "Email me the link" sends. Holds no user data besides the sign-in method. */
export function composeDesktopLinkEmail(args: { provider: string }): DesktopLinkEmailContent {
  const signInLine = `Sign in with ${signInMethod({ provider: args.provider })} as you did on your phone.`;

  const text = [
    "Here is the link to set up Sesori on your computer:",
    "",
    DESKTOP_DOWNLOAD_URL,
    "",
    "Open it on your Mac or Linux computer. On Windows, use the terminal command below.",
    "",
    "Prefer the terminal?",
    `macOS and Linux: ${MAC_LINUX_INSTALL_COMMAND}`,
    `Windows (PowerShell): ${WINDOWS_INSTALL_COMMAND}`,
    "",
    `${signInLine} Your phone connects as soon as your computer is ready.`,
    "",
    "You get this email because you asked for it in the Sesori app.",
  ].join("\n");

  const html = `<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1a1a1a; line-height: 1.5;">
    <p>Here is the link to set up Sesori on your computer:</p>
    <p><a href="${DESKTOP_DOWNLOAD_URL}">${DESKTOP_DOWNLOAD_URL}</a></p>
    <p>Open it on your Mac or Linux computer. On Windows, use the terminal command below.</p>
    <p><strong>Prefer the terminal?</strong></p>
    <p>macOS and Linux:<br><code>${MAC_LINUX_INSTALL_COMMAND}</code></p>
    <p>Windows (PowerShell):<br><code>${WINDOWS_INSTALL_COMMAND}</code></p>
    <p>${signInLine} Your phone connects as soon as your computer is ready.</p>
    <p style="color: #6b6b6b; font-size: 13px;">You get this email because you asked for it in the Sesori app.</p>
  </body>
</html>
`;

  return { subject: "Set up Sesori on your computer", text, html };
}
