/** Errors raised by review actions. `statusCode` is what the HTTP layer should return. */

/** 409: the item is no longer pending (already decided / superseded), e.g. double approval. */
export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) { super(message); this.name = "ConflictError"; }
}

/** 403: the actor may not decide this item. */
export class ForbiddenError extends Error {
  readonly statusCode = 403;
  constructor(message: string) { super(message); this.name = "ForbiddenError"; }
}

/** 404: unknown review id or record. */
export class NotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) { super(message); this.name = "NotFoundError"; }
}

/** 422: the decision is not valid as submitted (bad edits, incomplete checklist, refused send). */
export class ReviewValidationError extends Error {
  readonly statusCode = 422;
  constructor(message: string, readonly details?: unknown) { super(message); this.name = "ReviewValidationError"; }
}

/**
 * 422: a stage transition was rejected for missing evidence (Zoho Blueprint / policy.stageEvidence).
 * The review was re-opened as a fresh pending item: `reopenedReviewId` is the item to act on next.
 */
export class EvidenceMissingError extends Error {
  readonly statusCode = 422;
  constructor(readonly missing: string[], readonly reopenedReviewId?: string) {
    super(`Missing stage evidence: ${missing.join(", ")}`);
    this.name = "EvidenceMissingError";
  }
}

/** Errors are matched by name, never instanceof (the Zoho adapter and the fake define separate classes). */
export function errName(err: unknown): string | undefined {
  return err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : undefined;
}

/** Missing-evidence fields from a ZohoValidationError (fake or real adapter), or null if it is not one. */
export function missingEvidenceOf(err: unknown): string[] | null {
  if (errName(err) !== "ZohoValidationError") return null;
  const e = err as { missingFields?: unknown; code?: unknown };
  const missing = Array.isArray(e.missingFields) ? e.missingFields.map(String) : [];
  if (missing.length > 0 || e.code === "MISSING_STAGE_EVIDENCE") return missing;
  return null;
}
