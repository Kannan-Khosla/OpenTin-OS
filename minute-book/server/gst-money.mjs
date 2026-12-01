const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
function invalid(message) {
  throw Object.assign(new Error(message), {
    status: 400,
    code: "GST_VALIDATION",
  });
}

// Shared exact decimal boundary; this module must stay free of Node/browser APIs.
export function parseGstMoney(value, { signed = false } = {}) {
  if (typeof signed !== "boolean") invalid("signed must be boolean.");
  if (
    typeof value !== "string" ||
    value.length > 30 ||
    !(signed ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/).test(value)
  )
    invalid("Money must be an exact decimal amount with at most two places.");
  const negative = value.startsWith("-"),
    [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const result =
    (negative ? -1n : 1n) *
    (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0")));
  if (result > MAX_CENTS || result < -MAX_CENTS)
    invalid("Money amount exceeds safe integer cents.");
  return Number(result);
}

export function formatGstMoney(value) {
  if (!Number.isSafeInteger(value))
    invalid("Money must be signed safe integer cents.");
  const amount = BigInt(value),
    absolute = amount < 0n ? -amount : amount;
  return `${amount < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}
