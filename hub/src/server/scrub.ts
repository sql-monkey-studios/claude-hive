// The sensitive-identifier scrubber: SSNs, EINs, card numbers and bank account/routing numbers become [redacted].
// Tuned for few false positives: dates, times, issue numbers and percentages pass through.

export const REDACTED = "[redacted]";

const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

// (?<![\w#$.%/:-]) and (?![\w%/:]|[.-]\d) keep numbers that are part of something else (ids, decimals, dates, versions) out
const PRE = String.raw`(?<![\w#$.%/:-])`;
const POST = String.raw`(?![\w%/:]|[.-]\d)`;

/** 123-45-6789 */
const SSN = new RegExp(`${PRE}\\d{3}-\\d{2}-\\d{4}${POST}`, "g");
/** 12-3456789 */
const EIN = new RegExp(`${PRE}\\d{2}-\\d{7}${POST}`, "g");
/** 13-19 digits, optionally grouped with single spaces or dashes; must pass Luhn and start like a card (2-6) */
const CARD = new RegExp(`${PRE}[2-6](?:[ -]?\\d){12,18}${POST}`, "g");
/** 9 bare digits (or 3 2 4 with spaces) shortly after "ssn" / "social" */
const SSN_NEAR = new RegExp(String.raw`(\b(?:ssn|social)\b[^\d\n]{0,30}?)(\d{3} ?\d{2} ?\d{4})${POST}`, "gi");
/** 8-17 digits shortly after account / routing / acct / aba */
const BANK_NEAR = new RegExp(String.raw`(\b(?:accounts?|routing|acct|aba)\b[^\d\n]{0,30}?)(\d{8,17})${POST}`, "gi");

export function scrub(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const hit = () => {
    redacted = true;
    return REDACTED;
  };
  let out = text
    .replace(SSN, hit)
    .replace(EIN, hit)
    .replace(CARD, (m) => {
      const d = m.replace(/[ -]/g, "");
      return d.length >= 13 && d.length <= 19 && luhn(d) ? hit() : m;
    });
  out = out.replace(SSN_NEAR, (_m, lead: string) => lead + hit());
  out = out.replace(BANK_NEAR, (_m, lead: string) => lead + hit());
  return { text: out, redacted };
}
