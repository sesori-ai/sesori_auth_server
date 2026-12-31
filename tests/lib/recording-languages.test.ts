import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordingLanguages } from "../../src/lib/recording-languages.js";

describe("recordingLanguages", () => {
  const cases: ReadonlyArray<readonly [string, string | undefined, string[]]> = [
    ["no header, as older apps send it", undefined, ["en"]],
    ["an empty header", "", ["en"]],
    ["English only", "en-US,en-GB", ["en"]],
    ["the phone's languages after English, in their order", "ro-RO,de-DE;q=0.8", ["en", "ro", "de"]],
    ["at most three in total", "ro,de,fr,it", ["en", "ro", "de"]],
    ["each language once", "ro-RO,ro-MD,en-US,de", ["en", "ro", "de"]],
    ["Chinese locales as the one code both providers take", "zh-Hant-TW,zh-HK,zh_CN", ["en", "zh"]],
    ["Norwegian and Filipino under the providers' codes", "nb-NO,nn-NO,fil-PH", ["en", "no", "tl"]],
    ["unknown and malformed entries left out", "xx-YY,*,;q=1,,<script>,ro", ["en", "ro"]],
    ["a header past the length cap", `ro,${"x".repeat(300)}`, ["en"]],
  ];

  for (const [name, acceptLanguage, expected] of cases) {
    it(name, () => assert.deepEqual(recordingLanguages({ acceptLanguage }), expected));
  }
});
