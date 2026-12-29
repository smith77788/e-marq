import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { isValidIban, parseAmountToCents, partnerErrorText } from "./money";
import { normalizeReferralCode, parseStoredReferral } from "./referral";

describe("parseAmountToCents", () => {
  it.each([
    ["1 234,50", 123450],
    ["0.5", 50],
    ["100", 10000],
    ["19.99", 1999],
  ])("reads %s", (text, cents) => expect(parseAmountToCents(text)).toBe(cents));

  it.each(["", "0", "-5", "1.234", "1,2,3", "abc", "1e5"])("refuses %s", (text) =>
    expect(parseAmountToCents(text)).toBeNull(),
  );
});

describe("isValidIban", () => {
  it("accepts correct numbers with spaces and lower case", () => {
    expect(isValidIban("UA21 3223 1300 0002 6007 2335 6600 1")).toBe(true);
    expect(isValidIban("gb82 west 1234 5698 7654 32")).toBe(true);
  });
  it("refuses a wrong digit, a wrong length and junk", () => {
    expect(isValidIban("UA213223130000026007233566002")).toBe(false);
    expect(isValidIban("UA21322313000002600723356600")).toBe(false);
    expect(isValidIban("5168 7420 0000 0000")).toBe(false);
  });
});

describe("stored referral", () => {
  const day = 24 * 60 * 60 * 1000;
  const raw = JSON.stringify({ code: "ab12cd34", savedAt: 0 });

  it("returns the code for 30 days", () => {
    expect(parseStoredReferral(raw, 29 * day)).toBe("AB12CD34");
    expect(parseStoredReferral(raw, 31 * day)).toBeNull();
  });
  it("survives damaged storage", () => {
    for (const bad of [null, "", "{", "null", "[]", '{"code":1,"savedAt":0}']) {
      expect(parseStoredReferral(bad, 0)).toBeNull();
    }
  });
  it("refuses codes that are not codes", () => {
    expect(normalizeReferralCode("../admin")).toBeNull();
    expect(normalizeReferralCode(" ab12cd34 ")).toBe("AB12CD34");
  });
});

it("translates database errors and keeps unknown ones readable", () => {
  expect(partnerErrorText({ message: "insufficient_balance" })).toContain("недостатньо");
  expect(partnerErrorText(new Error("boom"))).toBe("boom");
  expect(partnerErrorText(null)).toContain("Спробуйте ще раз");
});
