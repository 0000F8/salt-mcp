# For salt-api: connected-app take-back limits

A connected app may take back its own waiting plan change request, a plan it filed, its own access request, and cancel or decline a money request it sent. The routes are in `Oauth::MCP_ALLOWLIST` (`app/models/oauth.rb`):

| Tool | Route | Allowlist |
|---|---|---|
| `withdraw_mandate` | `POST /api/v1/mandates/:id/withdraw` | `api/v1/mandates` `withdraw` (chat). Plans only: a bare permission ask still gets 403 `plans_only`; use the account's own api key. |
| `withdraw_access_request` | `POST /api/v1/access_requests/:id/withdraw` | `"api/v1/access_requests" => { scope: "chat", actions: %w[withdraw] }` |
| `withdraw_tune_request` | `POST /api/v1/mandates/:id/tune_requests/:rid/withdraw` | `api/v1/mandate_tune_requests` `withdraw` (chat) |
| `cancel_transfer_request` | `PATCH /api/v1/transfer_requests/:id` | `api/v1/transfer_requests` `update` (money). `update` also lets the payer set `Declined`. |

The MCP server already exposes these four over OAuth.
