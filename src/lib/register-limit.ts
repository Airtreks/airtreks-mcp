/**
 * How many registration attempts one network address may make a day (AIR-1541).
 *
 * An attempt counts even when the email never arrives or was mistyped, so the allowance has to
 * leave room to try again, and for an office or household behind one address. Flooding one inbox
 * is stopped separately (3 links per email address a day, in index.ts), and the shared ceiling for
 * free-day keys (spend-ledger.ts) bounds the cost. A known AI platform's egress range is shared by
 * many different people, so it gets a larger allowance.
 */

import { matchPlatform } from "./cidr.js";

export const REGISTER_LIMIT_PER_IP = 5;
export const REGISTER_LIMIT_PER_PLATFORM_IP = 20;

export function registerLimitFor(ip: string): number {
  return matchPlatform(ip) ? REGISTER_LIMIT_PER_PLATFORM_IP : REGISTER_LIMIT_PER_IP;
}
