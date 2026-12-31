/**
 * Email domains that may not get a self-serve key, from BLOCKED_SIGNUP_DOMAINS
 * (comma separated). The list is a server setting so it is never published with the code.
 */
export function isBlockedSignup(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@").pop()!.replace(/\.+$/, "");
  return (process.env.BLOCKED_SIGNUP_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
    .some((d) => domain === d || domain.endsWith("." + d));
}
