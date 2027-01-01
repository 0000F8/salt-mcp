// Taking back what you filed while nobody has answered it (a proposal, an access request, a change to a running plan), and
// cancelling a payment request you made (Salt 0.300.3). Shared by
// the local server, the hosted OAuth catalog and the hosted api-key headers: each binds `request` --
// `(method, path, body?) => Promise<json>` -- to its own auth. Never X-Salt-Act-For: Salt checks who filed the record.
//
// salt-api's Oauth::MCP_ALLOWLIST allows a connected app to withdraw its own plan (not a bare
// permission ask: 403 plans_only), plan change request, access request and money request
// (docs/salt-api-connected-apps.md). Nothing here decides who may call: salt-api answers.

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export const OWN_KEY_NEXT =
  "Salt does not let a connected app do this. Use the account's own api key: this server's X-Salt-Api-Key and X-Salt-App-Id " +
  "headers, or the local server.";

const HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

// `fields` is `{input name: description}`, all required; `path` takes their values in that order.
function tool({ name, title, description, fields, method, path, body, next }) {
  return {
    name, title, description, annotations: HINTS,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(fields).map(([field, text]) => [field, { type: "string", description: text }])),
      required: Object.keys(fields),
    },
    run: async (input, req) => {
      const ids = Object.keys(fields).map((field) => {
        const id = typeof input[field] === "string" ? input[field].trim() : "";
        if (!ID_RE.test(id)) throw new Error(`${field} must be a plain Salt id.`);
        return id;
      });
      try {
        return await req(method, path(...ids), body);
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
    fields: { mandate_id: "The proposal's mandate id." },
    method: "POST", path: (id) => `/api/v1/mandates/${id}/withdraw`,
    next: {
      404: "Only the account that filed it can withdraw it. salt_plan_list with status proposed shows your waiting plans.",
      409: "It was already answered, so there is nothing to withdraw.",
    },
  }),
  tool({
    name: "withdraw_tune_request", title: "Withdraw a Plan Change Request",
    description:
      "Takes back your waiting request to change a running plan (salt_plan_request_change), for example to make the change yourself or " +
      "because it no longer applies. Nothing on the plan changes. Answers the mandate with no tune_request.",
    fields: { mandate_id: "The plan's mandate id.", request_id: "The plan's tune_request.id (salt_plan_list)." },
    method: "POST", path: (id, rid) => `/api/v1/mandates/${id}/tune_requests/${rid}/withdraw`,
    next: {
      404: "That request is no longer waiting, or it is not yours. salt_plan_list shows the plan's tune_request.",
    },
  }),
  tool({
    name: "withdraw_access_request", title: "Withdraw an Access Request",
    description:
      "Takes back your own unanswered ask for a connected service, for example when a plan card now asks for the same service. Nothing " +
      "was granted, so nothing is stopped. To ask again use a new request_id.",
    fields: { access_request_id: "The access request's id." },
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
    fields: { transfer_request_id: "The payment request or invoice id." },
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
