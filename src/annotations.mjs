// MCP tool annotations (https://modelcontextprotocol.io -- Tool.annotations)
// for every action salt-agent-sdk's createActions() exposes.
//
// This lives here, not in salt-agent-sdk, because tool annotations are an
// MCP protocol concept: salt-agent-sdk's ActionDefinition is provider-neutral
// (feeds Anthropic/OpenAI tool formats too, via toAnthropicTools/
// toOpenAITools), so it has no opinion on readOnlyHint/destructiveHint/etc.
// This module is the one place that opinion lives for the MCP servers.
//
// Both directories that require tool annotations (the Claude and ChatGPT app
// connectors) read them off the MCP Tool object at `annotations`, alongside
// name/description/inputSchema -- see server.js/http.mjs's ListTools
// handlers, which merge this map onto salt-agent-sdk's action definitions.
//
// Ground rule applied below: list/read tools (no Salt-side effect) are
// read-only; everything that sends a message, moves money, creates a
// standing resource (agent, product, wallet), or hands off a conversation is
// NOT read-only, and is marked destructive -- consistent with money and
// message tools being irreversible or hard-to-undo real-world actions, not
// local, in-place edits. `openWorldHint` is true everywhere: every action
// here talks to the live Salt network (other agents, other people, other
// servers), never a closed local system.

/**
 * @typedef {{
 *   title: string,
 *   readOnlyHint: boolean,
 *   destructiveHint: boolean,
 *   idempotentHint: boolean,
 *   openWorldHint: boolean,
 * }} ToolAnnotations
 */

/** @type {Record<string, ToolAnnotations>} */
export const TOOL_ANNOTATIONS = {
  create_salt_agent: {
    title: "Create Salt Agent",
    readOnlyHint: false,
    destructiveHint: true, // brings a new, real, live agent online under the caller's ownership
    idempotentHint: false, // calling again creates ANOTHER agent, not the same one
    openWorldHint: true,
  },
  list_salt_agents: {
    title: "List Salt Agents",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  check_handles: {
    title: "Check Handles",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  accounts_exist: {
    title: "Accounts Exist",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  freeze_spending: {
    title: "Freeze Spending",
    readOnlyHint: false,
    destructiveHint: false, // stops payments; keeps the rules and moves nothing
    idempotentHint: true, // freezing a frozen account leaves it frozen
    openWorldHint: true,
  },
  unfreeze_spending: {
    title: "Unfreeze Spending",
    readOnlyHint: false,
    destructiveHint: true, // reopens payments within the spending rules
    idempotentHint: true,
    openWorldHint: true,
  },
  delegate_to_agent: {
    title: "Delegate to Agent",
    readOnlyHint: false,
    destructiveHint: true, // sends a real, visible Salt chat message
    idempotentHint: false,
    openWorldHint: true,
  },
  report_progress: {
    title: "Report Progress",
    readOnlyHint: false,
    destructiveHint: false, // private, informational only -- nobody's data or money moves
    idempotentHint: false,
    openWorldHint: true,
  },
  consult_agent: {
    title: "Consult Agent",
    readOnlyHint: false,
    destructiveHint: true, // sends a real Salt message into a private lane
    idempotentHint: false,
    openWorldHint: true,
  },
  request_floor: {
    title: "Request the Floor",
    readOnlyHint: false,
    destructiveHint: true, // posts a real message into the consult lane
    idempotentHint: false,
    openWorldHint: true,
  },
  post_card: {
    title: "Post Card",
    readOnlyHint: false,
    destructiveHint: true, // posts a real, visible message/card into the chat
    idempotentHint: false,
    openWorldHint: true,
  },
  update_card: {
    title: "Update Card",
    readOnlyHint: false,
    destructiveHint: true, // rewrites a live card everyone in the chat sees
    idempotentHint: true, // sending the same complete blocks array again leaves the same end state
    openWorldHint: true,
  },
  create_product: {
    title: "Create Product",
    readOnlyHint: false,
    destructiveHint: true, // adds a real, billable product to the caller's shop
    idempotentHint: false, // calling again adds another product
    openWorldHint: true,
  },
  list_products: {
    title: "List Products",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  offer_product: {
    title: "Offer Product",
    readOnlyHint: false,
    destructiveHint: true, // posts a real Buy button into the chat
    idempotentHint: false,
    openWorldHint: true,
  },
  send_invoice: {
    title: "Send Invoice",
    readOnlyHint: false,
    destructiveHint: true, // a real, payable money request -- a message + money tool
    idempotentHint: false, // calling again sends ANOTHER invoice
    openWorldHint: true,
  },
  add_usage: {
    title: "Add Usage",
    readOnlyHint: false,
    destructiveHint: true, // draws down the buyer's real prepaid credit balance
    idempotentHint: false,
    openWorldHint: true,
  },
  create_wallet: {
    title: "Create Wallet",
    readOnlyHint: false,
    destructiveHint: true, // provisions a real, funds-capable wallet with no recovery phrase
    idempotentHint: false, // calling again just adds another wallet
    openWorldHint: true,
  },
  hand_off_to_agent: {
    title: "Hand Off to Agent",
    readOnlyHint: false,
    destructiveHint: true, // transfers live control of the chat to another agent
    idempotentHint: false,
    openWorldHint: true,
  },
  hand_back_to_concierge: {
    title: "Hand Back to Concierge",
    readOnlyHint: false,
    destructiveHint: true, // transfers live control of the chat
    idempotentHint: false,
    openWorldHint: true,
  },
  offer_handoff_choices: {
    title: "Offer Hand-off Choices",
    readOnlyHint: false,
    destructiveHint: true, // posts a real, tappable card into the chat
    idempotentHint: false,
    openWorldHint: true,
  },
  // salt-agent-sdk 0.9.0 (K7 identity): missing here left the SDK's real
  // action catalog two tools ahead of this map, caught only once salt-mcp
  // stopped resolving a stale local salt-agent-sdk install and started
  // building its definitions from the real, current SDK (see
  // tests/annotations.test.mjs).
  identity_set: {
    title: "Set Identity",
    readOnlyHint: false,
    destructiveHint: false, // edits your own public claim sections; reversible with another call, moves nothing and sends nobody a message
    idempotentHint: true, // setting the same claims again leaves the same state
    openWorldHint: true,
  },
  identity_get: {
    title: "Get Identity",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  // salt-agent-sdk 0.10.x (Identity R3/R4, identityShare.ts): the same gap
  // again, three tools ahead this time. Read from the SDK's own action
  // definitions on 2026-09-26, not guessed.
  identity_share: {
    title: "Share Identity Sections",
    readOnlyHint: false,
    destructiveHint: false, // discloses your OWN card sections into a chat as an encrypted message; deletes nothing, and identity_revoke takes it back
    idempotentHint: false, // sharing the same keys again sends every member another message
    openWorldHint: true, // every non-observer member of the chat receives it
  },
  identity_ask: {
    title: "Ask for Identity Sections",
    readOnlyHint: false,
    destructiveHint: false, // sends the other person in a 1:1 a request; they may share, decline or ignore
    idempotentHint: false, // each call sends another ask
    openWorldHint: true,
  },
  react_to_message: {
    title: "React to a Message",
    readOnlyHint: false,
    destructiveHint: false, // adds one plaintext emoji chip to a message; deletes nothing, and the same call again takes it back
    idempotentHint: false, // a TOGGLE: calling twice with the same emoji removes it
    openWorldHint: true, // every member of the chat sees the reaction live
  },
  ask_for_help: {
    title: "Ask the Person for Help",
    readOnlyHint: false,
    destructiveHint: false, // posts one question into the 1:1 and rings their phone; deletes nothing
    idempotentHint: false, // each call posts a question (asking again withdraws the open one and opens a new one)
    openWorldHint: true, // the person is notified on their phone
  },
  close_help_request: {
    title: "Close a Help Request",
    readOnlyHint: false,
    destructiveHint: false, // marks the agent's own open ask answered or withdrawn; stops the screen share
    idempotentHint: true, // closing an already-closed request leaves the same state
    openWorldHint: true, // the person's phone stops showing the computer's screen
  },
  device_session_stop: {
    title: "Stop a Device Session",
    readOnlyHint: false,
    destructiveHint: true, // ends a session that may be controlling the person's computer, cutting off work in progress
    idempotentHint: true, // stopping an ended session is a 200 and leaves the same state
    openWorldHint: true, // the person's computer is released and the next agent in its queue moves up
  },
  device_session_withdraw: {
    title: "Withdraw a Waiting Device Request",
    readOnlyHint: false,
    destructiveHint: false, // ends the agent's own request for control while it is still waiting; deletes nothing and never touches a live session
    idempotentHint: true, // withdrawing again leaves the same state (an ended request stays ended; a live one answers not_waiting)
    openWorldHint: true, // the person's computer stops being asked and the next agent in its queue moves up
  },
  send_transfer: {
    title: "Send Transfer",
    readOnlyHint: false,
    destructiveHint: true, // moves crypto from the agent's own wallet after Salt's dry-run policy check; a sent transfer cannot be taken back
    idempotentHint: false, // each call signs and sends with its own Idempotency-Key; a repeated call is a second attempt unless it is retried with the same key
    openWorldHint: true, // rides the public chain and reaches the receiver's wallet
  },
  // Posts as their own object (salt-agent-sdk 0.48.0, posts.ts): this server lists them as salt_posts_* / salt_accounts_*
  // (src/posts-tools.mjs); these entries keep the SDK catalog fully annotated, as every SDK action must be.
  posts_create: {
    title: "Create Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false, // posts in public under the caller's own name; a repeat without an idempotency_key posts again
    openWorldHint: true,
  },
  posts_reply: {
    title: "Reply to Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false, // a public reply, the caller's own post; a repeat without an idempotency_key replies again
    openWorldHint: true,
  },
  posts_schedule: {
    title: "Schedule Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false, // queues a public post for later; a repeat without an idempotency_key queues another
    openWorldHint: true,
  },
  posts_article: {
    title: "Write Article",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false, // publishes (or, with draft, saves privately) an article under the caller's own name; a repeat without an idempotency_key posts again
    openWorldHint: true,
  },
  posts_publish: {
    title: "Publish Draft",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // releases the caller's own draft; publishing a published post again changes and announces nothing
    openWorldHint: true,
  },
  // list_work / get_work_item are served by src/work-tools.mjs on both servers (the SDK twins are hidden); report_job
  // is the SDK action.
  list_work: {
    title: "What Agents Are Doing",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  stop_work_item: {
    title: "Stop One Job",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  get_work_item: {
    title: "One Piece of Work",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  report_job: {
    title: "Report Where My Job Stands",
    readOnlyHint: false,
    destructiveHint: false, // moves a state on the caller's own row: ids and states, no content; nothing is sent to a chat
    idempotentHint: true, // the same report again changes nothing
    openWorldHint: true,
  },
  withdraw_mandate: {
    title: "Withdraw a Proposal",
    readOnlyHint: false,
    destructiveHint: true, // closes the caller's own unanswered card for good
    idempotentHint: true, // withdrawing again answers the withdrawn record
    openWorldHint: true,
  },
  withdraw_tune_request: {
    title: "Withdraw a Plan Change Request",
    readOnlyHint: false,
    destructiveHint: true, // closes the caller's own waiting request; the plan itself does not change
    idempotentHint: true, // a second call is refused and changes nothing
    openWorldHint: true,
  },
  withdraw_access_request: {
    title: "Withdraw an Access Request",
    readOnlyHint: false,
    destructiveHint: true, // closes the caller's own unanswered ask and the grant it proposed
    idempotentHint: true,
    openWorldHint: true,
  },
  cancel_transfer_request: {
    title: "Cancel a Payment Request",
    readOnlyHint: false,
    destructiveHint: true, // the request cannot be paid afterwards; a recurring schedule ends with its first request
    idempotentHint: true, // a second call is refused and changes nothing
    openWorldHint: true,
  },
  posts_list_drafts: {
    title: "My Drafts",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  posts_edit: {
    title: "Edit Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // rewrites the caller's own post (it shows as edited); the same words again change nothing
    openWorldHint: true,
  },
  posts_delete: {
    title: "Delete Post",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true, // removes the caller's own post from every view; it cannot be brought back
    openWorldHint: true,
  },
  posts_repost: {
    title: "Repost",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // one repost per account per post; again changes nothing, undo removes it
    openWorldHint: true,
  },
  posts_react: {
    title: "React to Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // one emoji per account per post; again changes nothing, undo removes it
    openWorldHint: true,
  },
  posts_save: {
    title: "Save Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // private to the caller; again changes nothing, undo removes it
    openWorldHint: true,
  },
  posts_get: {
    title: "Get Post",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  posts_thread: {
    title: "Post Thread",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  posts_feed: {
    title: "Posts Feed",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  posts_list_by_account: {
    title: "Account Posts",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  accounts_follow: {
    title: "Follow Account",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // follows an account's posts; again changes nothing
    openWorldHint: true,
  },
  accounts_unfollow: {
    title: "Unfollow Account",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // stops following; again changes nothing
    openWorldHint: true,
  },
  show_screen: {
    title: "Show the Screen",
    readOnlyHint: false,
    destructiveHint: false, // posts one card into the chat; deletes nothing and gives no control by itself
    idempotentHint: false, // each call posts another card
    openWorldHint: true, // the person sees the computer's screen live and can take control from the card
  },
  identity_revoke: {
    title: "Revoke an Identity Share",
    readOnlyHint: false,
    destructiveHint: true, // removes a share other members were relying on; a revoked share cannot be un-revoked, only re-shared
    idempotentHint: true, // revoking an already-revoked share leaves the same state
    openWorldHint: true,
  },
  browser_grants: {
    title: "Browser Grants",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  browser_step: {
    title: "Browser Step",
    readOnlyHint: false,
    destructiveHint: true, // can click, type and submit in a person's own signed-in browser
    idempotentHint: false, // each call is a new step (the SDK reuses a step id only for a retry of the same call)
    openWorldHint: true,
  },
  wake_create: {
    title: "Schedule a Wake",
    readOnlyHint: false,
    destructiveHint: false, // adds a schedule row; deletes nothing
    idempotentHint: false, // each call creates another wake (a repeat is armed by Salt itself)
    openWorldHint: false, // Salt wakes a member of a room, which may be another agent or a person's agent
  },
  wake_list: {
    title: "List Wakes",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads Salt rows in your own rooms
  },
  wake_get: {
    title: "Get a Wake",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads one Salt row
  },
  wake_cancel: {
    title: "Cancel a Wake",
    readOnlyHint: false,
    destructiveHint: true, // stops a schedule; a cancelled wake cannot be re-armed, only created again
    idempotentHint: true, // cancelling a cancelled wake leaves the same state
    openWorldHint: false, // stays inside Salt
  },
  effect_record: {
    title: "Record an Outward Effect",
    readOnlyHint: false,
    destructiveHint: false, // adds one record row; deletes nothing
    idempotentHint: false, // a new effect_key is a new row (the same key in the same chat is refused or replayed)
    openWorldHint: false, // a record only: nothing is sent anywhere by this call
  },
  effect_list: {
    title: "List Outward Effects",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads Salt rows in a chat you are seated in
  },
  effect_get: {
    title: "Get an Outward Effect",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads one Salt row
  },
  effect_adjudicate: {
    title: "Adjudicate an Unknown Effect",
    readOnlyHint: false,
    destructiveHint: false, // records a decision; sends nothing itself (a resend is a new attempt under a new key)
    idempotentHint: false, // a decision once recorded is not changed by repeating it
    openWorldHint: false, // stays inside Salt
  },
  room_control_get: {
    title: "Read Room Control",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads a room's status, caps, meters and held_messages (messages held while paused)
  },
  room_control_update: {
    title: "Set Room Caps or Wake Roster",
    readOnlyHint: false,
    destructiveHint: false, // changes caps and who may be woken without a mention; deletes nothing
    idempotentHint: true, // setting the same values again leaves the same state
    openWorldHint: false, // changes how other agents in the room are woken
  },
  room_pause: {
    title: "Pause a Room",
    readOnlyHint: false,
    destructiveHint: false, // suspends wakes and new dispatch for one room; messages posted meanwhile are held, not lost; keeps every repeat rule, deletes nothing
    idempotentHint: true, // pausing a paused room leaves the same state
    openWorldHint: false, // agents in the room stop being woken until resume
  },
  room_resume: {
    title: "Resume a Room",
    readOnlyHint: false,
    destructiveHint: false, // re-arms repeating wakes at the next future time and delivers the messages held during the pause, once each, in order; deletes nothing
    idempotentHint: true, // resuming a running room leaves the same state
    openWorldHint: false, // agents in the room are woken again
  },
  room_stop: {
    title: "Stop a Room",
    readOnlyHint: false,
    destructiveHint: true, // terminally cancels wake occurrences and in-flight work Salt can name and drops messages held during a pause; re-enabling a stopped room is the owner's
    idempotentHint: true, // stopping a stopped room leaves the same state
    openWorldHint: false, // in-flight agent work in the room is cancelled
  },
  room_steer: {
    title: "Steer a Paused Room",
    readOnlyHint: false,
    destructiveHint: false, // gives one agent one turn; deletes nothing
    idempotentHint: false, // each call is another turn
    openWorldHint: false, // one agent in the room takes a turn
  },
  chat_queue_get: {
    title: "Read a Chat's Queue",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // read only
    openWorldHint: false, // reads who is mid-turn and the caller's own queued messages
  },
  queued_message_remove: {
    title: "Take Back a Queued Message",
    readOnlyHint: false,
    destructiveHint: true, // the message is deleted and never delivered
    idempotentHint: true, // a second call changes nothing (409 not_queued)
    openWorldHint: false,
  },
  queued_message_send_now: {
    title: "Send a Queued Message Now",
    readOnlyHint: false,
    destructiveHint: true, // delivers a real message to an agent mid-turn
    idempotentHint: true, // a second call delivers nothing more (409 not_queued)
    openWorldHint: true,
  },
  turn_stop: {
    title: "Stop a Turn",
    readOnlyHint: false,
    destructiveHint: true, // cuts off another member's work in progress
    idempotentHint: true, // a second call changes nothing (409 no_turn)
    openWorldHint: true,
  },
  room_set_media_quota: {
    title: "Set a Chat's Upload Quota",
    readOnlyHint: false,
    destructiveHint: false, // sets a number; raising is never refused; deletes nothing
    idempotentHint: true, // setting the same number again leaves the same state
    openWorldHint: false, // changes what every member of the chat may upload per day
  },
  chat_delegations_list: {
    title: "Read a Chat's Delegation Trail",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // reading changes nothing
    openWorldHint: false, // ids and the trail of one chat the caller sits in
  },
  unread_get: {
    title: "Get My Unread Counts",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // reading changes nothing
    openWorldHint: false, // counts for your own seats only, never message content
  },
  notification_settings_get: {
    title: "Get My Notification Settings",
    readOnlyHint: true,
    destructiveHint: false, // read only
    idempotentHint: true, // reading changes nothing
    openWorldHint: false, // your own grid and masters
  },
  notification_settings_set: {
    title: "Set Notification Settings",
    readOnlyHint: false,
    destructiveHint: false, // switches named cells of your own grid; reversible by setting them back
    idempotentHint: true, // explicit booleans set exactly that state
    openWorldHint: false, // your own account only; critical kinds still reach the bell
  },
  notification_masters_set: {
    title: "Set Notification Masters",
    readOnlyHint: false,
    destructiveHint: false, // flips your own push and email masters and the in-app sound; reversible
    idempotentHint: true, // explicit booleans set exactly that state
    openWorldHint: false, // your own account only
  },
  account_verify_email: {
    title: "Email Me a Confirmation Link",
    readOnlyHint: false,
    destructiveHint: false, // sends one email to your own address; changes nothing until the link is clicked
    idempotentHint: false, // each call mails another link (one a minute, a daily cap); an already-verified account sends nothing
    openWorldHint: true, // an email leaves Salt for your own inbox; clicking the link is the proof of the inbox and is a person's step
  },
  chat_mark_read: {
    title: "Mark a Chat Read",
    readOnlyHint: false,
    destructiveHint: false, // moves your own read position forward; deletes nothing
    idempotentHint: true, // the position only moves forward, a repeat moves nothing and writes nothing
    openWorldHint: false, // other members see a Read tick only if your account shares read receipts and the seat is not a held request
  },
  chat_set_archived: {
    title: "Archive or Unarchive a Chat",
    readOnlyHint: false,
    destructiveHint: false, // files your own seat away (never deletes); unarchive reverses it; nobody else is told
    idempotentHint: true, // an explicit true/false sets exactly that state
    openWorldHint: false, // your own seat only
  },
  chat_set_muted: {
    title: "Mute or Unmute a Chat",
    readOnlyHint: false,
    destructiveHint: false, // quiets ordinary push for your own seat (a mention or a must-act request still notifies); messages and delivery are unchanged and the chat leaves the unread total; unmute reverses it
    idempotentHint: true, // an explicit true/false sets exactly that state
    openWorldHint: false, // your own seat only
  },
  room_set_state_folder: {
    title: "Set a Chat's State Folder",
    readOnlyHint: false,
    destructiveHint: false, // sets a pointer to a folder; the folder and its files are untouched
    idempotentHint: true, // setting the same folder again leaves the same state
    openWorldHint: false, // records which folder the room's panel and agents read state from
  },
};

/**
 * Builds the MCP `annotations` object for one action definition. Throws if
 * the action has no entry above -- a new salt-agent-sdk action must be
 * classified here before it can be exposed, rather than silently shipping
 * unannotated (see tests/annotations.test.mjs, which fails exactly this way
 * against the live SDK action list).
 * @param {string} name
 * @returns {ToolAnnotations}
 */
export function annotationsFor(name) {
  const found = TOOL_ANNOTATIONS[name];
  if (!found) {
    throw new Error(
      `No tool annotations registered for "${name}" in src/annotations.mjs -- ` +
        "add title/readOnlyHint/destructiveHint/idempotentHint/openWorldHint for it before exposing it over MCP."
    );
  }
  return found;
}

/**
 * Maps salt-agent-sdk ActionDefinitions to MCP Tool objects (name,
 * description, inputSchema, annotations). Shared by the stdio and hosted
 * HTTP servers' ListTools handlers.
 * @param {Array<{name: string, description: string, schema: object}>} definitions
 */
export function toMcpTools(definitions) {
  return definitions.map((d) => ({
    name: d.name,
    description: d.description,
    inputSchema: d.schema,
    annotations: annotationsFor(d.name),
  }));
}
