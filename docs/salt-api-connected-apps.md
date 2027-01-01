# For salt-api: three calls a connected app is still refused

The MCP server offers these over OAuth and passes on the refusal ("Connected apps can't do that."). An account's own api key
works. To close the gap, in `Oauth::MCP_ALLOWLIST` (`app/models/oauth.rb`):

| Tool | Route | Change |
|---|---|---|
| `withdraw_mandate` | `POST /api/v1/mandates/:id/withdraw` | add `withdraw` to `api/v1/mandates` (chat). Check `MandatesController#refuse_bearer_beyond_plans!` |
| `withdraw_access_request` | `POST /api/v1/access_requests/:id/withdraw` | add `"api/v1/access_requests" => { scope: "chat", actions: %w[withdraw] }` |
| `cancel_transfer_request` | `PATCH /api/v1/transfer_requests/:id` | add `update` to `api/v1/transfer_requests` (money). `update` also lets the payer set `Declined` |

No MCP release is needed after that.
