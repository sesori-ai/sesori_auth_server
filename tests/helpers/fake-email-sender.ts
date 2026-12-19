import type { SendEmailArgs, TransactionalEmailSender } from "../../src/clients/resend-email-client.js";

/** Records every send; set `failWith` to make the next sends throw. */
export class FakeEmailSender implements TransactionalEmailSender {
  readonly sent: SendEmailArgs[] = [];
  failWith: Error | null = null;

  async send(args: SendEmailArgs): Promise<{ id: string }> {
    if (this.failWith) {
      throw this.failWith;
    }

    this.sent.push(args);
    return { id: `fake-${this.sent.length}` };
  }
}
