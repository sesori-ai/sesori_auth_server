/** Server-side gate for the Omnio voice test (plan D11). The client dev switch alone is not a security boundary. */
export class OmnioAccessPolicy {
  readonly #allowedUserIds: ReadonlySet<string>;

  constructor(args: { allowedUserIds: readonly string[] }) {
    this.#allowedUserIds = new Set(args.allowedUserIds);
  }

  isAllowed(args: { userId: string }): boolean {
    return this.#allowedUserIds.has(args.userId);
  }
}
