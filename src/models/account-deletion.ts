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

export enum DeletionProofStatus {
  Pending = "pending",
  Complete = "complete",
  DifferentAccount = "different_account",
  Denied = "denied",
  Expired = "expired",
  Error = "error",
}

/** Why a proof or a deletion was refused; the apps decide by these values. */
export enum AccountDeletionRefusal {
  BrowserProofUnavailable = "browser_proof_unavailable",
  DifferentAccount = "different_account",
  ProofRejected = "proof_rejected",
  DeletionPassInvalid = "deletion_pass_invalid",
}

/** What became of Sesori's access at Apple. */
export enum AppleAccess {
  Removed = "removed",
  /** Apple didn't answer, or the proof gave nothing to revoke. */
  NotRemoved = "not_removed",
  NotApplicable = "not_applicable",
}

export const appleDeletionProofBodySchema = z.object({
  idToken: z.string().min(1),
  nonce: z.string().min(1),
  authorizationCode: z.string().min(1).nullish(),
});

export const passwordDeletionProofBodySchema = z.object({ password: z.string().min(1) });

export const deleteAccountBodySchema = z.object({ deletionPass: z.string().min(1) });

export type BrowserDeletionProofReply = { authUrl: string; expiresIn: number };

export type DeletionPassReply = { deletionPass: string; expiresIn: number };

export type DeletionProofStatusReply =
  | ({ status: DeletionProofStatus.Complete } & DeletionPassReply)
  | { status: DeletionProofStatus.Error; message?: string }
  | { status: Exclude<DeletionProofStatus, DeletionProofStatus.Complete | DeletionProofStatus.Error> };

export type DeleteAccountReply = { status: "deleted"; appleAccess: AppleAccess };
