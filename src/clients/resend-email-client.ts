import { z } from "zod";

const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const RESEND_SEND_TIMEOUT_MS = 10_000;

const sendEmailResponseSchema = z.object({ id: z.string().min(1) });

export type SendEmailArgs = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

/** One transactional email to one recipient; tests substitute a fake. */
export interface TransactionalEmailSender {
  send(args: SendEmailArgs): Promise<{ id: string }>;
}

/**
 * Sends through Resend's REST API. Errors carry the HTTP status only, never
 * the recipient or the body.
 */
export class ResendEmailClient implements TransactionalEmailSender {
  readonly #apiKey: string;
  readonly #from: string;

  constructor(config: { apiKey: string; from: string }) {
    this.#apiKey = config.apiKey;
    this.#from = config.from;
  }

  async send(args: SendEmailArgs): Promise<{ id: string }> {
    const response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.#apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: this.#from,
        to: [args.to],
        subject: args.subject,
        text: args.text,
        html: args.html,
      }),
      signal: AbortSignal.timeout(RESEND_SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`RESEND_SEND_FAILED status=${response.status}`);
    }

    const result = sendEmailResponseSchema.safeParse(await response.json());
    if (!result.success) {
      throw new Error("INVALID_RESEND_SEND_RESPONSE");
    }

    return { id: result.data.id };
  }
}
