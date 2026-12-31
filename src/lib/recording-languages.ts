const MAX_LANGUAGES = 3;
const MAX_HEADER_LENGTH = 256;

/**
 * Codes both speech providers take: Soniox's supported list, all of them ISO 639-1 as gpt-transcribe expects.
 * OpenAI rejects a whole recording over one code it doesn't support, so nothing else may reach a provider.
 * https://soniox.com/docs/stt/concepts/supported-languages
 * https://developers.openai.com/api/docs/guides/speech-to-text#supported-languages
 */
const SUPPORTED_LANGUAGES = new Set(
  (
    "af ar az be bg bn bs ca cs cy da de el en es et eu fa fi fr gl gu he hi hr hu id is it ja kk kn ko lt lv mk ml " +
    "mr ms nl no pa pl pt ro ru sk sl sq sr su sv sw ta te th tl tr uk ur uz vi zh"
  ).split(" "),
);

/** Codes phones use for a language the providers list under another code: Norwegian and Filipino. */
const PROVIDER_CODES = new Map([
  ["nb", "no"],
  ["nn", "no"],
  ["fil", "tl"],
]);

/**
 * English, then the phone's languages in the order it lists them. Regions and scripts are dropped (`zh-Hant-TW` is
 * `zh`), because Soniox takes primary codes only. Never log or store the result: the privacy policy promises that.
 */
export function recordingLanguages(args: { acceptLanguage: string | undefined }): string[] {
  const header = args.acceptLanguage ?? "";
  if (header.length > MAX_HEADER_LENGTH) {
    return ["en"];
  }

  const phoneLanguages = header.split(",").map((entry) => {
    const code = entry.trim().toLowerCase().split(/[-_;]/, 1)[0] ?? "";
    return PROVIDER_CODES.get(code) ?? code;
  });
  const supported = phoneLanguages.filter((code) => SUPPORTED_LANGUAGES.has(code));
  return [...new Set(["en", ...supported])].slice(0, MAX_LANGUAGES);
}
