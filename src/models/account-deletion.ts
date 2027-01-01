import { z } from "zod";

/** How far the server got with the account's data in its own database. */
export enum AccountDeletionStage {
  /** Recorded; the documents still have to be deleted. */
  Delete = "delete",
  /** Deleted; a second pass removes what a still-valid access token wrote afterwards. */
  CleanUp = "clean_up",
  /** Nothing is left in the database. */
  DatabaseDone = "database_done",
}

/** The parts outside the database, which an operator finishes with the saved keys. */
export enum AccountDeletionPart {
  GithubCopies = "github_copies",
  Statistics = "statistics",
  /** Only an operator marks this one, when Firebase found none of the ids although the server has the permission. */
  PushIds = "push_ids",
}

/** Counts only: no request id, account or key. */
export const openAccountDeletionsReplySchema = z.object({
  /** Requests with any part left. */
  open: z.number().int(),
  /** Requests whose documents or second clean-up are still to be done by the server. */
  database: z.number().int(),
  githubCopies: z.number().int(),
  statistics: z.number().int(),
  /** Requests with push ids Firebase has not confirmed as deleted; the server keeps trying. */
  pushIds: z.number().int(),
  /** Full days since the oldest open request, null without one. */
  oldestOpenDays: z.number().int().nullable(),
});

export type OpenAccountDeletionsReply = z.infer<typeof openAccountDeletionsReplySchema>;
