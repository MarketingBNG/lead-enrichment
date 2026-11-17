import { describe, expect, it } from "vitest";
import { emailNameHint, isUnreadableName } from "../../src/core/gate.js";

describe("unreadable names from lead forms", () => {
  it("flags the real garbled names seen in Zoho", () => {
    for (const n of ["?????? ????? ???????", "?ℕ??ℍ ℙ?ℕ???", "???....", "??????? Babu", "꧁༒࿐༺?????????????༻࿐༒꧂", "who$$$$$???", "????????Ka₹eem"]) {
      expect(isUnreadableName(n), n).toBe(true);
    }
  });
  it("keeps normal names, including non-English scripts Zoho stored correctly", () => {
    for (const n of ["Asha Rao", "D. Dsouza", "José Núñez", "राहुल शर्मा", "O'Brien", "Rao?"]) {
      expect(isUnreadableName(n), n).toBe(false);
    }
  });
  it("derives a name hint from the email", () => {
    expect(emailNameHint("Mrgauravchouhan01@gmail.com")).toBe("mrgauravchouhan");
    expect(emailNameHint("anish.pandey5454@gmail.com")).toBe("anish pandey");
    expect(emailNameHint("12@x.com")).toBeUndefined();
  });
});
