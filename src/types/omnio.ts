/** Soniox Omnio realtime voice agent: wire values we send and the phone's primer roles. */

export const OMNIO_MODEL = "omnio-v1";

/** D11: a voice session is capped at 10 minutes, well below Soniox's 2 hour maximum. */
export const OMNIO_MAX_DURATION_MS = 600_000;

/** Who said a primer message in the Orchestrator chat. */
export enum OmnioPrimerRole {
  User = "user",
  Assistant = "assistant",
}

/** Function tools the phone answers. The client matches `tool_call` names against these. */
export enum OmnioToolName {
  GetConversationSummary = "get_conversation_summary",
  AskOrchestrator = "ask_orchestrator",
}

/** A function tool as the service defines it; the Soniox adapter adds the wire `type`. */
export type OmnioFunctionTool = {
  name: OmnioToolName;
  description: string;
  parameters: Record<string, unknown>;
};

export enum SonioxHistoryItemType {
  UserInput = "user_input",
  AgentOutput = "agent_output",
}

export enum SonioxToolType {
  Function = "function",
}

export enum SonioxOpeningMode {
  User = "user",
}

export enum SonioxInteractionTransport {
  WebRtc = "webrtc",
}

/** What an `OMNIO_ALLOWED_EMAILS` entry names: an account email, or a GitHub account by its numeric id. */
export enum OmnioAllowlistEntryKind {
  Email = "email",
  GithubAccount = "github_account",
}

export type OmnioAllowlistEntry =
  | { kind: OmnioAllowlistEntryKind.Email; email: string }
  | { kind: OmnioAllowlistEntryKind.GithubAccount; githubUserId: string };
