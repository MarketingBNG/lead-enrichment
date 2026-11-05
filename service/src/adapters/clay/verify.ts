import { createHash, timingSafeEqual } from "node:crypto";

/** Timing-safe comparison of the x-clay-secret header with the configured secret. */
export function verifyClaySecret(headerValue: string | string[] | undefined | null, secret: string): boolean {
  if (!secret) return false;
  const v = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof v !== "string" || v.length === 0) return false;
  // Hash both sides so lengths are equal and timingSafeEqual never throws.
  const a = createHash("sha256").update(v).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}
