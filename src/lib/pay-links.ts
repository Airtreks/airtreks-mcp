/**
 * The Stripe Payment Links a customer can buy searches with (AIR-1536, AIR-1537).
 *
 * These are public URLs, not secrets. Which key a payment belongs to is carried
 * by the key's public id, added to each link in balanceView. PAY_LINKS in
 * Railway (a JSON array of {label, url}) replaces this list without a deploy,
 * for example when prices change.
 */

export interface PayLink {
  label: string;
  url: string;
}

export const DEFAULT_PAY_LINKS: PayLink[] = [
  { label: "1,000 searches, $25 one time", url: "https://buy.stripe.com/7sYcN5bEjdV3gOceGXgnK01" },
  { label: "5,000 searches, $125 one time", url: "https://buy.stripe.com/eVqcN56jZdV32Xm7evgnK02" },
  { label: "20,000 searches, $500 one time", url: "https://buy.stripe.com/7sYaEX7o38AJeG48izgnK03" },
  { label: "1,000 searches a month, $25 a month", url: "https://buy.stripe.com/28EfZhcIng3bbtS42jgnK04" },
  { label: "5,000 searches a month, $125 a month", url: "https://buy.stripe.com/dRm5kD7o3dV32XmfL1gnK05" },
  { label: "20,000 searches a month, $500 a month", url: "https://buy.stripe.com/dRm4gz0ZFbMVapO0Q7gnK06" },
  { label: "12,000 searches a year, $240 a year (1,000 a month)", url: "https://buy.stripe.com/aFa8wPcIn9EN8hGdCTgnK07" },
  { label: "60,000 searches a year, $1,200 a year (5,000 a month)", url: "https://buy.stripe.com/eVqeVdcIncQZ69y6argnK08" },
  { label: "240,000 searches a year, $4,800 a year (20,000 a month)", url: "https://buy.stripe.com/6oUbJ1cIn04d1Ti2YfgnK09" },
];

/** PAY_LINKS from the environment when it is a valid list of Stripe links, otherwise the built-in list. */
export function payLinks(env: string | undefined = process.env.PAY_LINKS): PayLink[] {
  if (!env) return DEFAULT_PAY_LINKS;
  try {
    const parsed = JSON.parse(env);
    if (!Array.isArray(parsed)) return DEFAULT_PAY_LINKS;
    const ok = parsed.filter(
      (l) => l && typeof l.label === "string" && l.label.length <= 120 && typeof l.url === "string" && /^https:\/\/buy\.stripe\.com\/[A-Za-z0-9_]+$/.test(l.url),
    );
    return ok.length ? ok.map((l) => ({ label: l.label, url: l.url })) : DEFAULT_PAY_LINKS;
  } catch {
    return DEFAULT_PAY_LINKS;
  }
}
