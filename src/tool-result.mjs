// One place that shapes a tool's return value into an MCP CallToolResult.
// A tool that declares an `outputSchema` MUST answer with `structuredContent`
// (the official SDK client's callTool() throws -32600 otherwise), so every
// object result carries it beside the text copy older clients read.

/** @param {unknown} result what a tool handler returned (string or JSON value) */
export function toolResult(result) {
  if (result instanceof McpImageResult) return { content: result.content };
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
  const out = { content: [{ type: "text", text }] };
  if (result && typeof result === "object" && !Array.isArray(result)) out.structuredContent = result;
  return out;
}

/** A tool result that is already MCP content (text plus an image), not JSON to wrap. */
export class McpImageResult {
  constructor(content) {
    this.content = content;
  }
}

/** What a Salt answer says to do about it: `code`, `next_step`, the chat ids of `already_a_lane`, and `file_added: false`. */
export function answerNotes(answer) {
  const out = {};
  if (typeof answer?.code === "string") out.code = answer.code;
  if (typeof answer?.next_step === "string") out.next_step = answer.next_step;
  // Chat ids mean something only beside one of those: an ordinary message row has its own `chat_id`.
  if (out.code || out.next_step) {
    for (const key of ["chat_id", "host_chat_id"]) if (["string", "number"].includes(typeof answer[key])) out[key] = answer[key];
  }
  if (answer?.file_added === false) out.file_added = false;
  return out;
}

/** A failed tool's text: the error's message (cut at `limit`), then whatever its answer's body adds to it. */
export function errorText(err, limit = Infinity) {
  const message = String(err?.message || err);
  const said = Object.entries(answerNotes(err?.body))
    .filter(([key, value]) => !message.includes(key === "next_step" ? String(value) : `${key}: ${value}`))
    .map(([key, value]) => (key === "next_step" ? `Next step: ${value}` : `${key}: ${value}`));
  return said.length ? `${message.slice(0, limit)} [${said.join("; ")}]` : message.slice(0, limit);
}
