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
  { label: "1,000 searches, $29 one time", url: "https://buy.stripe.com/eVq8wP37NeZ72Xm7evgnK0a" },
  { label: "5,000 searches, $137.50 one time", url: "https://buy.stripe.com/7sYcN5bEjeZ7btSfL1gnK0b" },
  { label: "20,000 searches, $500 one time", url: "https://buy.stripe.com/bJedR95fVcQZdC0eGXgnK0c" },
  { label: "1,100 searches a month (1,000 plus a 10% bonus), $29 a month", url: "https://buy.stripe.com/6oU28rbEj6sBcxWaqHgnK0d" },
  { label: "5,500 searches a month (5,000 plus a 10% bonus), $137.50 a month", url: "https://buy.stripe.com/5kQ9ATeQvg3b1TibuLgnK0e" },
  { label: "22,000 searches a month (20,000 plus a 10% bonus), $500 a month", url: "https://buy.stripe.com/aFa5kDcIncQZeG47evgnK0f" },
  { label: "12,000 searches a year, $252 a year (1,000 a month)", url: "https://buy.stripe.com/fZu28rdMrg3beG42YfgnK0g" },
  { label: "60,000 searches a year, $1,200 a year (5,000 a month)", url: "https://buy.stripe.com/cNi7sL9wbeZ7btS6argnK0h" },
  { label: "240,000 searches a year, $4,560 a year (20,000 a month)", url: "https://buy.stripe.com/8x28wP23J18h55u56ngnK0i" },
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
