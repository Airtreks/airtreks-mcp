/**
 * Tells the AirTreks team about the things that matter, in one Slack channel (#mcp): a new sign-up,
 * a trip sent through MCP, a pack or plan sold, and a short summary of yesterday's use each morning.
 *
 * The seam is "post this text". The hosted server sets SLACK_MCP_WEBHOOK_URL (an incoming webhook for
 * the channel); with it unset nothing is sent and nothing breaks. A notification never blocks or fails
 * the request that caused it, and a flood (a bot signing up in a loop) is capped, so the channel stays
 * readable. Internal only: the text can carry a person's name and email, so the channel must stay private.
 */

export interface Notifier {
  isConfigured(): boolean;
  send(text: string): Promise<void>;
}

/** Only a Slack incoming-webhook address is accepted, so a bad setting can never send text somewhere else. */
export function webhookUrl(): string {
  const u = process.env.SLACK_MCP_WEBHOOK_URL || "";
  return /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/.test(u) ? u : "";
}

const slackNotifier: Notifier = {
  isConfigured: () => webhookUrl() !== "",
  async send(text) {
    const res = await fetch(webhookUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error("slack " + res.status);
  },
};

let current: Notifier = slackNotifier;
export const setNotifier = (n: Notifier) => {
  current = n;
};

/** Most messages one day may send. Past it, one note says so and the rest wait for the morning summary. */
export const MAX_NOTIFICATIONS_PER_DAY = 60;
let day = "";
let sentToday = 0;

/** Fire and forget: never throws, never waits. */
export function notify(text: string, now: Date = new Date()): void {
  try {
    if (!current.isConfigured()) return;
    const today = now.toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      sentToday = 0;
    }
    if (sentToday > MAX_NOTIFICATIONS_PER_DAY) return;
    sentToday++;
    const body =
      sentToday > MAX_NOTIFICATIONS_PER_DAY
        ? "More than " + MAX_NOTIFICATIONS_PER_DAY + " MCP notifications today, so the rest wait for the morning summary."
        : text;
    void current.send(body.slice(0, 2500)).catch(() => {});
  } catch {
    /* a notification must never break what it reports on */
  }
}

/** Keep a person's text on one line and short, with no mentions that would ping the channel. */
export function oneLine(value: unknown, max = 120): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/[<>&]/g, "")
    .replace(/@(channel|here|everyone)/gi, "")
    .trim()
    .slice(0, max);
}

export function _resetNotifyForTests() {
  day = "";
  sentToday = 0;
  current = slackNotifier;
}
