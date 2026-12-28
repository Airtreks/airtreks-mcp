/**
 * How many email keys one address may register a day (AIR-1541).
 *
 * One person with one address needs one key. More than that is farming free searches. The
 * shared ceiling for free-day keys (spend-ledger.ts) is what bounds the cost; this is the friction
 * in front of it. A known AI platform's egress range is shared by many different people, so it
 * gets a larger allowance.
 */

import { matchPlatform } from "./cidr.js";

export const REGISTER_LIMIT_PER_IP = 1;
export const REGISTER_LIMIT_PER_PLATFORM_IP = 20;

export function registerLimitFor(ip: string): number {
  return matchPlatform(ip) ? REGISTER_LIMIT_PER_PLATFORM_IP : REGISTER_LIMIT_PER_IP;
}
