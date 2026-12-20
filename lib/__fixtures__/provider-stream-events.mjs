// Synthetic provider stream frames; these never access a real API.
export function providerStreamEvents(api, id, text = "OK") {
  if (api === "openai-responses") {
    const item = { type: "message", id: "msg_fixture", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] };
    return [
      { type: "response.created", response: { id: "resp_fixture", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item],
        usage: { input_tokens: 64, output_tokens: 1, total_tokens: 65, input_tokens_details: { cached_tokens: 32 } } } },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  }
  if (api === "openai-completions") {
    const chunk = { id: "chat_fixture", object: "chat.completion.chunk", model: id,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 64, completion_tokens: 1, total_tokens: 65, prompt_tokens_details: { cached_tokens: 32 } } };
    return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
  }
  if (api === "anthropic-messages") {
    return [
      { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: id, content: [],
        usage: { input_tokens: 32, output_tokens: 0, cache_read_input_tokens: 32 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  }
  if (api !== "google-generative-ai") throw new Error(`Unsupported synthetic provider API: ${api}`);
  return `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 64, cachedContentTokenCount: 32, candidatesTokenCount: 1, totalTokenCount: 65 } })}\n\n`;
}
