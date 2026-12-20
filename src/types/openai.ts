/** OpenAI chat completion `finish_reason` values. */
export enum OpenAiFinishReason {
  Stop = "stop",
  Length = "length",
  ToolCalls = "tool_calls",
  ContentFilter = "content_filter",
  FunctionCall = "function_call",
}
