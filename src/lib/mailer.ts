/**
 * Sends the one kind of email this server sends: the link that confirms an email address before
 * it gets an API key (AIR-1541). SendGrid, with a key that can only send mail.
 *
 * Env: SENDGRID_API_KEY (Mail Send permission only), MAIL_FROM (a sender SendGrid has verified,
 * for example mcp@airtreks.com), MAIL_FROM_NAME (default "AirTreks"), MAIL_API_URL (tests only).
 * With the key or sender missing the mailer reports itself unconfigured and email keys are
 * refused with a 503: verification is never skipped.
 */

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  isConfigured(): boolean;
  send(mail: Mail): Promise<void>;
}

const sendgridMailer: Mailer = {
  isConfigured: () => !!(process.env.SENDGRID_API_KEY && process.env.MAIL_FROM),
  async send(mail) {
    const url = process.env.MAIL_API_URL || "https://api.sendgrid.com/v3/mail/send";
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: mail.to }] }],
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
