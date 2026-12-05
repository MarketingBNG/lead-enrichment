/** Reading a phone number out of a free-text field. Pure (no UI), so tests can import it. */

/** The first number in a field: cuts at "/", ",", ";", " or " and at an extension. */
export function firstNumber(raw: string): string {
  return (raw.split(/[\/;,]|\s+or\s+|\s*(?:ext\.?|extn\.?|x)\s*\d/i)[0] ?? "").replace(/\(\s*0\s*\)/g, "").trim();
}

/** Digits of the first number, and whether it carries a country code (+ or 00). Null if it is not a real number. */
export function parsePhone(raw: string): { digits: string; intl: boolean } | null {
  const first = firstNumber(raw);
  let digits = first.replace(/\D/g, "");
  let intl = /^\W*\+/.test(first) || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  // Country code typed without "+": 91 + a 10-digit Indian mobile, or 1 + a 10-digit US number.
  if (!intl && ((digits.length === 12 && /^91[6-9]/.test(digits)) || (digits.length === 11 && /^1[2-9]/.test(digits)))) intl = true;
  if (intl && digits.startsWith("910")) digits = `91${digits.slice(3)}`;
  return digits.length >= 7 && digits.length <= 15 ? { digits, intl } : null;
}
