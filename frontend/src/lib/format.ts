// ugnot <-> GNOT helpers. All money is BigInt ugnot end to end
// (DESIGN.md §6); the only division in the whole frontend is the display
// formatting here. Never use number/float math on money.

export const UGNOT_PER_GNOT = 1_000_000n;

/** "1000000" -> "1 GNOT". Remainder shown as ugnot so nothing is hidden. */
export function formatUgnot(amount: bigint): string {
  const gnot = amount / UGNOT_PER_GNOT;
  const rem = amount % UGNOT_PER_GNOT;
  if (rem === 0n) return `${gnot.toString()} GNOT`;
  return `${gnot.toString()} GNOT + ${rem.toString()} ugnot`;
}

/** "1000000" -> "1,000,000 ugnot" (raw, for the detail view). */
export function formatUgnotRaw(amount: bigint): string {
  return `${amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')} ugnot`;
}

/** Parse a decimal ugnot string from the chain into BigInt. */
export function parseUgnot(value: string): bigint {
  return BigInt(value.trim());
}

/** Whole-GNOT price input -> ugnot BigInt (the only GNOT->ugnot
 * conversion in the app; integer GNOT only, DESIGN.md §6.2). */
export function gnotToUgnot(gnot: bigint): bigint {
  return gnot * UGNOT_PER_GNOT;
}
