/**
 * Sends the one kind of email this server sends: the link that confirms an email address before
 * it gets an API key (AIR-1541).
 *
 * The seam is "send this address the confirmation link". AirTreks' hosted server plugs in Apex,
 * which sends the email (its private repo calls setMailer). This file's own implementation is
 * for anyone running the open-source server: SendGrid, with a key that can only send mail.
 *
 * Env (SendGrid version): SENDGRID_API_KEY (Mail Send permission only), MAIL_FROM (a sender
 * SendGrid has verified), MAIL_FROM_NAME (default "AirTreks"), MAIL_API_URL (tests only).
 * With no mailer configured, email keys are refused with a 503: verification is never skipped.
 */

import { confirmEmail } from "../key-pages.js";

export interface Mailer {
  isConfigured(): boolean;
  /** Email `to` the link that confirms the address. The link is already signed; the key is never in it. */
  sendConfirmation(to: string, link: string): Promise<void>;
}

const sendgridMailer: Mailer = {
  isConfigured: () => !!(process.env.SENDGRID_API_KEY && process.env.MAIL_FROM),
  async sendConfirmation(to, link) {
    const mail = confirmEmail(link);
    const url = process.env.MAIL_API_URL || "https://api.sendgrid.com/v3/mail/send";
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: process.env.MAIL_FROM, name: process.env.MAIL_FROM_NAME || "AirTreks" },
        subject: mail.subject,
        content: [
          { type: "text/plain", value: mail.text },
          { type: "text/html", value: mail.html },
        ],
        // Link rewriting would send the token through a third-party redirect and can break it.
        tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!res.ok) {
      // The provider's answer can echo the address; log the status only.
      console.error(`[mailer] send failed (${res.status})`);
      throw new Error(`mail provider returned ${res.status}`);
    }
  },
};

let current: Mailer = sendgridMailer;
export const getMailer = () => current;
/** Test seam. */
export const setMailer = (m: Mailer) => { current = m; };
export const _sendgridMailer = sendgridMailer;
