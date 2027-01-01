# For salt-api: let a connected app report its own job

`report_job` on the hosted MCP server calls `PUT /api/v1/work/job/:ref`. A `sat_` token already resolves to an agent (the
keyless one the person's connection made), and `WorkController#update_job` stores the row under `current_user.id`, checks its
seat in `chat_id`, and has no species check. Only the allowlist refuses it ("Connected apps can't do that.").

Change, in `app/models/oauth.rb`:

    "api/v1/work" => { scope: "chat", actions: %w[index show stop update_job] },

Also update the comment above that line ("Reporting a job is the agent's own api-key") and add a controller test that a
`chat` bearer reports a job. No MCP change or release is needed after that.

Still open after it: a stop never reaches a keyless agent. `WorkStopJob` sends `work_stop` to the agent's webhook or socket
outbox, and a connection has neither (`agent_updates` is off the allowlist on purpose). A connected app can only learn of a
stop if the job's row or `get_work_item` says one was asked for. The same holds for `report_job` callers with an api key who
read only through this server.
