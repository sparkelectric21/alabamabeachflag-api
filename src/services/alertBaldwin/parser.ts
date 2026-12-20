// Local shadow evidence only. The two exact sentences below were observed;
// unsupported flag descriptions or templates deliberately remain unrecognized.
import type { BeachFlagColor } from "../beachFlags/types";

export const MAX_ALERT_BALDWIN_BODY_CHARS = 64 * 1024;
const MAX_HTML_TAGS = 2048;
const MAX_TAG_CHARS = 4096;
const MAX_HTML_DEPTH = 64;
const ALERT_MARKER = /today['’]s beach flags\b/gi;
const OBSERVED_SENTENCES: Readonly<Record<string, BeachFlagColor>> = Object.freeze({
  "Today's beach flags are Yellow Flag, Moderate Surf & Currents.": "yellow",
  "Today's beach flags are Single Red Flag, High Hazard & Strong Rip Currents.": "red",
});

export interface ParsedAlertBaldwinBody {
  primaryFlag: BeachFlagColor;
  purpleFlag: null;
  bodyText: string;
}

function boundedText(value: string): boolean {
  // Exclude malformed replacement characters, bidi and invisible-control
  // sequences that can conceal a second claim. Whitespace is normalized below.
  return value.length > 0 && value.length <= MAX_ALERT_BALDWIN_BODY_CHARS &&
    !/[\uD800-\uDFFF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\uFFFD]/u.test(value);
}

function normalizeText(value: string): string | null {
  if (!boundedText(value)) return null;
  const lines = value.normalize("NFC").replace(/\r\n?/g, "\n").replace(/’/g, "'").split("\n");
  const clean = lines.map((line) => line.replace(/[\t\u0020\u00A0\u2000-\u200A\u202F\u205F\u3000]+/g, " ").trim());
  const result = clean.filter((line) => line.length > 0).join("\n");
  return result.length > 0 && boundedText(result) ? result : null;
}

function extractObservedSentence(bodyText: string): ParsedAlertBaldwinBody | null {
  // Forwarded/quoted mail is not an original current observation.
  if (/(?:^|\n)\s*(?:>|On .{1,200} wrote:|[- ]{2,}(?:Forwarded|Original) Message[- ]*|(?:From|Subject|Sent|To):\s)/i.test(bodyText)) return null;
  if ((bodyText.match(ALERT_MARKER) ?? []).length !== 1) return null;
  const line = bodyText.split("\n").find((item) => /^Today's beach flags\b/.test(item));
  if (!line) return null;
  // The observed template contains one unambiguous current flag sentence.
  // Additional color/hazard claims or location-only qualifiers may conflict;
  // without verified grammar for them, hold rather than silently cherry-pick.
  const otherLines = bodyText.split("\n").filter((item) => item !== line);
  if (otherLines.some((item) =>
    /\b(?:(?:single\s+|double\s+)?red|yellow|green|purple)\s+(?:flags?|advisory)\b|\bdangerous\s+marine\s+life\b|\b(?:beach|gulf waters?|water)\s+(?:is\s+|are\s+)?closed\b/i.test(item) ||
    /\b(?:Orange Beach|Gulf Shores|Cotton Bayou|Alabama Point|Florida Point)\b.*\b(?:only|except|flags?|current conditions)\b/i.test(item),
  )) return null;
  // The city alert's observed inline link label is allowed as text only. No
  // destination is resolved, fetched, retained or returned.
  const sentence = line.replace(/ Click here for more info\.$/, "");
  const primaryFlag = Object.prototype.hasOwnProperty.call(OBSERVED_SENTENCES, sentence) ? OBSERVED_SENTENCES[sentence] : undefined;
  if (!primaryFlag) return null;
  // The observed messages describe a primary flag only. Even a generic warning
  // legend mentioning purple is not evidence of the current purple advisory.
  return { primaryFlag, purpleFlag: null, bodyText };
}

export function parseAlertBaldwinPlainText(text: string): ParsedAlertBaldwinBody | null {
  const normalized = normalizeText(text);
  return normalized ? extractObservedSentence(normalized) : null;
}

const BLOCK_TAGS = new Set(["html", "body", "div", "p", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "ul", "ol", "li", "center"]);
const INLINE_TAGS = new Set(["a", "span", "b", "strong", "i", "em", "u", "small", "font"]);
const VOID_TAGS = new Set(["br", "hr", "img", "meta", "wbr"]);
const PASSIVE_ATTRIBUTES = new Set(["style", "class", "id", "align", "width", "height", "cellpadding", "cellspacing", "border", "role", "alt", "title", "href", "src", "target", "rel", "charset", "lang", "dir", "valign", "face", "size"]);
const ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: "&", apos: "'", rsquo: "'", lsquo: "'", quot: '"', nbsp: " ", lt: "<", gt: ">",
  copy: "\u00A9", reg: "\u00AE", bull: "\u2022", ndash: "\u2013", mdash: "\u2014", ldquo: "\u201c", rdquo: "\u201d",
});

function decodeHtmlText(value: string): string | null {
  let invalid = false;
  const decoded = value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]*);/gi, (_, code: string) => {
    if (code.startsWith("#")) {
      const hex = code[1]?.toLowerCase() === "x";
      const number = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isInteger(number) || number <= 0 || number > 0x10ffff || (number >= 0xd800 && number <= 0xdfff)) { invalid = true; return ""; }
      return String.fromCodePoint(number);
    }
    const name = code.toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ENTITIES, name)) { invalid = true; return ""; }
    return ENTITIES[name];
  });
  return invalid ? null : decoded;
}

// This is deliberately a bounded, restrictive normalizer of the observed
// passive HTML template, not a general HTML parser/rendering engine. Unknown
// markup, attributes or CSS cause a hold. It never processes URLs or images.
function allowedStyle(value: string): boolean {
  // The observed alert nests font-family: Arial divs. Broader CSS can conceal
  // text and is not recognized until a real fixture is reviewed.
  return /^\s*font-family\s*:\s*(?:Arial|["']Arial["'])\s*;?\s*$/i.test(value);
}

function validAttributes(tag: string, attributes: string): boolean {
  let remaining = attributes.trim();
  const seen = new Set<string>();
  while (remaining) {
    const match = /^([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))\s*/i.exec(remaining);
    if (!match) return false;
    const key = match[1].toLowerCase(), value = match[2] ?? match[3] ?? match[4];
    if (seen.has(key) || !PASSIVE_ATTRIBUTES.has(key) || value.length > MAX_TAG_CHARS) return false;
    seen.add(key);
    if (["width", "height", "size"].includes(key) && /^\s*0+(?:\.0+)?(?:px|%)?\s*$/i.test(value)) return false;
    if ((key === "href" && tag !== "a") || (key === "src" && tag !== "img")) return false;
    if (key === "style") {
      const decoded = decodeHtmlText(value);
      if (decoded === null || !allowedStyle(decoded)) return false;
    }
    // Never decode or use link/tracking/image attributes as candidate text.
    remaining = remaining.slice(match[0].length);
  }
  return true;
}

function tagEnd(source: string, start: number): number {
  let quote = "";
  for (let i = start + 1; i < source.length && i - start <= MAX_TAG_CHARS; i++) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return i;
    } else if (char === "<") {
      return -1;
    }
  }
  return -1;
}

function normalizeHtml(html: string): string | null {
  if (!boundedText(html)) return null;
  const stack: string[] = [];
  const text: string[] = [];
  let anchorText = "";
  let offset = 0, tagCount = 0;
  while (offset < html.length) {
    const marker = html.indexOf("<", offset);
    const textEnd = marker < 0 ? html.length : marker;
    if (textEnd > offset) {
      const visible = decodeHtmlText(html.slice(offset, textEnd));
      if (visible === null) return null;
      text.push(visible);
      if (stack.includes("a")) anchorText += visible;
    }
    if (marker < 0) break;
    if (++tagCount > MAX_HTML_TAGS) return null;
    if (html.startsWith("<!--", marker)) {
      const end = html.indexOf("-->", marker + 4);
      if (end < 0) return null;
      offset = end + 3;
      continue;
    }
    const end = tagEnd(html, marker);
    if (end < 0) return null;
    let token = html.slice(marker + 1, end);
    offset = end + 1;
    if (/^!doctype\s+html$/i.test(token)) continue;
    const close = /^\/([a-z][a-z0-9]*)\s*$/i.exec(token);
    if (close) {
      const name = close[1].toLowerCase();
      if (stack.pop() !== name) return null;
      if (name === "a") {
        if (/today['’]s beach flags\b/i.test(anchorText)) return null;
        anchorText = "";
      }
      if (BLOCK_TAGS.has(name)) text.push("\n");
      continue;
    }
    const selfClosing = /\/\s*$/.test(token);
    if (selfClosing) token = token.replace(/\/\s*$/, "");
    const open = /^([a-z][a-z0-9]*)(?:\s+([\s\S]*))?$/i.exec(token);
    if (!open) return null;
    const name = open[1].toLowerCase();
    if (!BLOCK_TAGS.has(name) && !INLINE_TAGS.has(name) && !VOID_TAGS.has(name)) return null;
    if (!validAttributes(name, open[2] ?? "")) return null;
    if (name === "a" && stack.includes("a")) return null;
    if (BLOCK_TAGS.has(name) || name === "br" || name === "hr") text.push("\n");
    if (VOID_TAGS.has(name)) continue;
    if (selfClosing || stack.length >= MAX_HTML_DEPTH) return null;
    stack.push(name);
  }
  if (stack.length) return null;
  return normalizeText(text.join(""));
}

export function parseAlertBaldwinHtml(html: string): ParsedAlertBaldwinBody | null {
  const normalized = normalizeHtml(html);
  return normalized ? extractObservedSentence(normalized) : null;
}
