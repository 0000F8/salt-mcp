// Taking back what you filed while nobody has answered it, and cancelling a payment request you made (Salt 0.300.3). Shared by
// the local server, the hosted OAuth catalog and the hosted api-key headers: each binds `request` --
// `(method, path, body?) => Promise<json>` -- to its own auth. Never X-Salt-Act-For: Salt checks who filed the record.
//
// salt-api's Oauth::MCP_ALLOWLIST does not list these three yet, so a connected app is refused and told what to do instead
// (docs/salt-api-connected-apps.md). Nothing here decides who may call: salt-api answers.

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export const OWN_KEY_NEXT =
  "Salt does not let a connected app do this. Use the account's own api key: this server's X-Salt-Api-Key and X-Salt-App-Id " +
  "headers, or the local server.";

const HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

function tool({ name, title, description, field, idText, method, path, body, next }) {
  return {
    name, title, description, annotations: HINTS,
    inputSchema: { type: "object", properties: { [field]: { type: "string", description: idText } }, required: [field] },
    run: async (input, req) => {
      const id = typeof input[field] === "string" ? input[field].trim() : "";
      if (!ID_RE.test(id)) throw new Error(`${field} must be a plain Salt id.`);
      try {
        return await req(method, path(id), body);
      } catch (err) {
        if (![403, 404, 409].includes(err?.status)) throw err;
        const answer = err.body || {};
        // A plain Error, so the keyless runner does not rewrite a 403 into "missing a permission".
        const step = answer.error === "Connected apps can't do that." ? OWN_KEY_NEXT : answer.next_step || next[err.status];
        throw new Error(step ? `${err.message} ${step}` : err.message);
      }
    },
  };
}

const TOOLS = [
  tool({
    name: "withdraw_mandate", title: "Withdraw a Proposal",
    description:
      "Takes back a proposal you filed (a permission ask, a plan, an offer) that nobody has answered, for example when a newer card of " +
      "yours takes its place. Only that card ends; a running plan keeps running. Answers the mandate, status withdrawn.",
    field: "mandate_id", idText: "The proposal's mandate id.",
    method: "POST", path: (id) => `/api/v1/mandates/${id}/withdraw`,
    next: {
      404: "Only the account that filed it can withdraw it. salt_plan_list with status proposed shows your waiting plans.",
      409: "It was already answered, so there is nothing to withdraw.",
    },
  }),
  tool({
    name: "withdraw_access_request", title: "Withdraw an Access Request",
    description:
      "Takes back your own unanswered ask for a connected service, for example when a plan card now asks for the same service. Nothing " +
      "was granted, so nothing is stopped. To ask again use a new request_id.",
    field: "access_request_id", idText: "The access request's id.",
    method: "POST", path: (id) => `/api/v1/access_requests/${id}/withdraw`,
    next: {
      404: "Only the agent that asked can withdraw it. Check the access request's id.",
      409: "It was already answered, so there is nothing to withdraw. To ask again, use a new request_id.",
    },
  }),
  tool({
    name: "cancel_transfer_request", title: "Cancel a Payment Request",
    description:
      "Cancels a Pending payment request or invoice that you sent, or that you filed for someone. Cancelling the first request of a " +
      "recurring schedule also ends the schedule.",
    field: "transfer_request_id", idText: "The payment request or invoice id.",
    method: "PATCH", path: (id) => `/api/v1/transfer_requests/${id}`, body: { status: "Cancelled" },
    next: {
      403: "Only the sender, or the account that filed the request for them, can cancel it, with its own key.",
      404: "There is no such request for you. get_payment_status lists yours.",
      409: "Only a Pending request can be cancelled. get_payment_status shows where it stands.",
    },
  }),
];

export const TAKEBACK_TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

export const TAKEBACK_TOOL_METADATA = TOOLS.map(({ run, ...meta }) => meta);

export async function runTakebackTool(name, input, { request }) {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`Unknown tool "${name}".`);
  return found.run(input || {}, request);
}
