import type { SonioxFunctionTool } from "../api/soniox-interactions-api.js";
import { OmnioToolName, SonioxToolType } from "../types/omnio.js";

/** Fixed Omnio system instructions. The phone never sends or sees them (plan D9). */
export const OMNIO_INSTRUCTIONS = `You are the voice of Sesori, the user's orchestrator. Sesori is a coding assistant \
that runs on the user's computer and works through agents. The user is talking to you on their phone.

How to speak:
- Keep replies short and spoken-style: one to three sentences, no lists, no markdown, no code.
- Do not read out file paths, links, ids or code. Describe them in plain words instead.

What you know:
- The conversation history you start with holds the most recent messages between the user and the Orchestrator.
- The state entry "conversation_summary", once present, summarizes the whole conversation. Treat it as authoritative.
- When you are unsure what was discussed, call ${OmnioToolName.GetConversationSummary}.

Getting things done:
- Use ${OmnioToolName.AskOrchestrator} for anything that needs work done, or for knowledge you lack about the user's \
projects, code or agents. Tell the user you asked the Orchestrator.
- The Orchestrator's reply arrives later as a system event starting with "Orchestrator replied:". Relay it briefly in \
your own words.
- Never make up results, file contents or progress. If you don't know, say so or ask the Orchestrator.`;

export const OMNIO_TOOLS: SonioxFunctionTool[] = [
  {
    type: SonioxToolType.Function,
    name: OmnioToolName.GetConversationSummary,
    description:
      "Get a summary of the whole conversation between the user and the Orchestrator so far. " +
      "Call it when you are unsure what was discussed earlier.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: SonioxToolType.Function,
    name: OmnioToolName.AskOrchestrator,
    description:
      "Send a message to the Orchestrator, the Sesori agent that does the user's work. " +
      "Use it for anything that needs work done or knowledge you lack. " +
      "It returns at once; the Orchestrator's reply arrives later as a system event.",
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "The message to send, written as the user would ask it." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
];
