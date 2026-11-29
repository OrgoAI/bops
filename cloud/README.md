# Bops Cloud

The server Orgo runs for hosted Bops. The Bops app on each user's Mac still does the work (bots,
screens, Mac apps, routing through the Mac); the cloud does the five things a Mac can't:

1. **Holds the keys.** Orgo's OpenAI, AgentPhone, AgentMail, Honcho, Composio, Typesafe and Twilio
   keys live here, never on a user's Mac. The Mac calls those services through the cloud with the
   user's Orgo key, and the cloud keeps each user inside their own things (their numbers, their
   inboxes, their memory, their OpenAI objects).
2. **Serves every user at once**, with each user's data in Postgres (the `bops` schema in orgo-web's
   database; see db/README.md).
3. **Takes the webhooks** (texts, calls, Bops' Slack app's events) for everyone at one public
   address and passes each one to the right user's Mac over that Mac's tunnel, and serves the few
   public pages connecting an app needs. This replaces the Fly relay (edge/) and the tailnet hop.
4. **Decides who owns each phone line, and answers calls when the Mac is away** (asleep, off,
   offline): the owner's bot takes a note, anyone else gets a bot that only takes a message, and the
   Mac hears about it when it's back. Who the owner is comes from `bops.phone_lines` (the first phone
   to call or text a new number in its 15 minutes), never from the app's state.
5. **Answers the main bot's chat from the iPhone.** Bops for iPhone sends its messages here, and the
   cloud answers each one itself, whether the Mac is awake, asleep, closed or not there at all, into
   the same chat the Mac shows (see "The main bot's chat from the phone").

Self-hosters don't need any of this: with `BOPS_SELF_HOSTED=1` and their own keys in `.env.local`,
the app calls every service directly, as before.

## Running it

```bash
node cloud/server.ts        # Node 24+, which runs TypeScript directly
```

Plain TypeScript that Node runs as is: erasable syntax only (no enums, namespaces or parameter
properties), relative imports with `.ts` extensions, no `@/` aliases, nothing from Next.js and no
`server-only`. Dependencies: `pg`, `ws` and `posthog-node` (from the repo root `package.json`) and Node's own
modules. Type-check with `npx tsc -p cloud/tsconfig.json`. Tests: `node --test cloud/test/`, against a
throwaway Postgres (the core tests in `orgo_core`, the edge tests in `orgo_edge`, owned by `bops_app`,
or `BOPS_TEST_DATABASE_URL`). CI runs them on every push (`.github/workflows/ci.yml`, `cloud-tests`).

It listens on 127.0.0.1 (`BOPS_CLOUD_PORT`, default 8790) behind a TLS proxy (Caddy) at
`BOPS_CLOUD_PUBLIC_URL` (at Orgo: `https://bops.orgo.ai/api`; Caddy strips the `/api`, so the routes
here are `/v1/…`, `/proxy/…`, `/hooks/…`). Every public address the cloud hands out (webhook URLs,
pages) is made from `BOPS_CLOUD_PUBLIC_URL`. At start it applies `db/migrations/*.sql` that haven't run.

Settings (`cloud/config.ts`): `BOPS_DATABASE_URL`, `BOPS_CLOUD_SECRET` (32+ random bytes, base64;
seals the secrets the cloud keeps), `BOPS_CLOUD_PUBLIC_URL`, `BOPS_ORGO_ORIGIN`, the provider keys
(`OPENAI_API_KEY`, `OPENAI_EXECUTOR_API_KEY`, `OPENAI_WEBHOOK_SECRET`, `OPENAI_SIP_URI`,
`AGENTPHONE_API_KEY`, `AGENTMAIL_API_KEY`, `HONCHO_API_KEY`, `COMPOSIO_API_KEY`, `TYPESAFE_API_KEY`,
`TREG_TOKEN` (an org-scoped token of Orgo's treg team), `TWILIO_*`), and `BOPS_UPSTREAM_*` to point a
provider at a fake server in tests. Calls:
`BOPS_PHONE_MODEL` (the model for a call's turns, default `gpt-6.1-sol`), `BOPS_AGENT_MODEL` (the model the main
bot answers its chat from the phone with, default `gpt-6.1-sol`; see "The main bot's chat from the phone"), and `BOPS_SIP_TRUNKS=1`
to make each user's SIP trunk to `OPENAI_SIP_URI` again (off: the GPT-Live path is dormant). For Bops' own Slack
app: `BOPS_SLACK_APP_ID` (public; at Orgo `A0C6UNXT54J`, the "Bops" app) and
`BOPS_SLACK_SIGNING_SECRET` (secret: checks its events). `BOPS_COMPOSIO_AUTH_CONFIGS` (optional,
comma-separated auth config ids): Orgo's own sign-in setups Macs may use besides Composio's own,
such as the Slack app's (see "Slack"). `BOPS_AI_CREDITS=1` (Orgo's cloud only): each use is paid from
the user's AI credit, and calls that spend are refused once it's used up (see "AI credit").
Plans (see "Plans"): `BOPS_CLOUD_PLAN_SECRET` (secret, 32+ random bytes, the same one as orgo-web's:
checks orgo-web's plan notices; unset, they're refused and plans are read at each session start only),
`BOPS_PLAN_LIMITS=1` (off by default: phone numbers and emails as each plan includes, Free none, Pro 1, Max 5)
and `BOPS_PHONE_AREA` (the area code a plan's number is bought in, 415 unless set).
`BOPS_TELEMETRY=1` (Orgo's cloud only): usage events to Orgo's PostHog (see "Usage events").

## Who's calling

Every request from a Mac carries `Authorization: Bearer <the user's Orgo API key>`, the key the app
got from "Sign in with Orgo". The cloud asks Orgo whose it is (`GET /api/user/profile`) and keeps
the answer for 5 minutes by the key's SHA-256 (`cloud/auth.ts`). It never stores the key. A key Orgo
turns down is a 401, with Orgo's `code` when it gave one (an identity token's says why).

### A computer's runner

A runner on one of the bots' computers (`docs/cloud-runner.md`) signs in as that computer, not as its
user: with the computer's Orgo identity (an `orgo_vm_` token; its profile has `principal: { kind:
"vm_identity", desktop_id, expires_at }`) or the computer's own key (`api_key.scope: "computer"`, with
`computer_id`). Either is a computer (`CloudUser.computer`), kept 30 seconds at most and never past the
token's end, so a computer deleted, moved, joined or paused reaches the cloud within that. An `orgo_vm_`
token is a computer whatever Orgo says: one whose profile names no computer is refused everywhere, and so
is a computer key Orgo never bound to its computer (`computer_key: true` without the computer scope).

A computer calls only the routes marked `computer: true` (`cloud/http.ts`): `GET`/`PUT /v1/state`,
`GET /v1/state/head`, `GET`/`POST /v1/messages`, `POST /v1/session`, `POST /v1/apps/preview-password`
(its own apps' only), and the providers' routes. Everything
else is 403 `computer_not_allowed` ("A computer's identity can't do this."): numbers and lines, mail
handles, Slack links, codes, backups, notices, usage, the iPhone's agent, and the tunnel (`/v1/connect`:
one per user, so a computer there would drop the user's Mac).

And it reaches only what its own bots use (`cloud/computer-scope.ts`, from the user's state, which it
can't rewrite where it matters). The Mac mirrors each bot's keys, app access and computer to orgo-web on
the user's own key, and orgo-web pins a runner's own calls (routines, Orbit, the access log, Logins) to
the bots those rows put on its computer, so a computer that could rewrite them could reach any bot's:

- **Its state:** a write over the version it read may change only its own threads (`Session.by`), its
  bots' routines' runs (the clock, a passed skip going, a pause), how its bots are doing on it
  (`computerStatus`, `computerRam`, `computerNeverReady`, `wakeFailed`, `tailnet`, `composio`), an
  account's `usedAt`, a brain's sign-in on this computer, news held about its bots (added), its screens'
  last threads, `usage` and `credits`, and its own requests for the user's OK (`appApprovals` with
  `askedBy` its device, of its bots or a thread of its own): added unanswered, and taken out (cancelled, or
  read once answered). Never a reply (`reply`: once, always or reject is the owner's, from a Bops of their
  own), so a computer never says yes to itself (`appApprovals.<id>`), nor a change to one once made, nor a
  bot's rules (`bots.<id>.permissions`). Anything else is 403 `computer_not_allowed` with `paths` (the first
  20: `bots.<id>.keys`, `routines.<id>.goal`, `workspaces`). It never starts a user's state (403
  `["state"]`), never uploads a whole one (the old builds' `PUT` without `base`), and never reads one with
  the messages in it.
- **Its messages:** written, changed and taken out only in its bots' chats (`bot:<id>`, and a chat one of
  them is in), and only those read (`GET /v1/messages` skips the rest, its cursor past them). Only its
  bots' own words (role `bot`, one of its bots) and Bops' notes (role `system`, naming none of the
  others): never the user's, nor another bot's (`computer-scope.ts` computersMessage).
- **Its session:** `agentmail.apiKey` is empty and `proxied` true: the pod key reaches every inbox of the
  user's and lives on past the computer. Its mail goes through `/proxy/agentmail/*` (computers only),
  sent on with the user's pod key, in its bots' own inboxes only (`messages`, `search`, a message, its
  attachments, `send`, `reply`, `reply-all`, a thread).
- **The providers** (`Spec.computers`, `Rule.computer` in `proxy.ts`, deny by default): OpenAI, Typesafe
  and treg as the Mac; Honcho in its bots' workspaces' banks only (`<prefix>-bops`,
  `<prefix>-bops-<workspace>`, or the bank a workspace shares), the list filtered to them; Composio's
  catalog, a session only for one of its bots (`x-bops-bot`) with that bot's apps and accounts, a read-only
  app read-only (`readOnlyHint`), connecting accounts and the sandbox off, and actions only in an account
  the bot was given (a reading one where it may only read), never connecting, deleting or linking an
  account, a sign-in setup, a raw API call or a trigger; AgentPhone only `POST /v1/messages`, from a line
  its bots text the user from to one of the user's verified numbers.
- **The user's OK** is the runner's to ask, as Claude Code's harness asks it (`lib/server/permission.ts`):
  a bot's computer is trusted for its bots (it reads and writes their things and uses their accounts), so
  Bops Cloud doesn't check its calls against the user's answers. What it holds to is who answers: a
  computer never writes a reply (above), and someone the user shared a workspace with sees a request, read
  only, and never answers it.

Its device is the cloud's to set (`cloud/device.ts`: the same as the runner's own, from its computer
id), and a state write saying another device is 403. Its open sockets and streamed answers are looked at
again every 30 seconds (`server.ts watchComputer`): Orgo turning its credential down, or naming another
computer for it, ends them; a socket also ends at its token's end; a streamed answer (an agent's events)
outlives its token only while that computer keeps signing in afresh (`computerSeenAt`, under 2 minutes).
It reads only what its bots need (`computer-scope.ts forComputer`): the bots on it, their chats, threads,
routines, watches, requests for the user's OK and saved logins, their workspaces, and of each other bot in
those workspaces only who it is and where it works; never another workspace, nor the Preview passwords
kept for members. A write puts back what it never read (`withHeldBack`). It still spends the user's AI
credit (the identity spec's Q4). orgo-web
answers a profile for an identity token only once `VM_IDENTITY_BOPS_CLOUD_READY=1`, which is set right
after this is deployed and before `VM_IDENTITY=admins`.

### Which app

Every request from the app (0.0.18 on) also says its version, `x-bops-version: 0.0.18`
(`lib/server/app-version.ts`; apps before it say nothing). The cloud keeps the latest with the user's
account, `bops.cloud_accounts.app_version` (NULL: an app that didn't say) and `app_seen_at`
(`cloud/app-version.ts`). With `bops.app_policy.block_below` set (`Orgo's scripts/notices.sh (OrgoAI/bops-secrets) block
0.0.18`; read every minute, no deploy), an app older than that, or one that doesn't say, is answered
426 (`app_update_required`, with a line telling the user to update) on every call and socket but its
state's (`/v1/state`, `/v1/messages`), which still go through so nothing it holds is lost.

Bops for iPhone says so too (`x-bops-client: ios`) and sends its own version numbers (`0.2.0`),
which never stand for the Mac's: they're kept in `cloud_accounts.ios_version` and `ios_seen_at`
(only for a user the cloud set up from a Mac: the phone never makes the account row, whose making
counts a new Bops user), `app_version` stays the Mac's, and an iPhone app is held to
`bops.app_policy.ios_block_below` (426 below it, or when it doesn't say), never to `block_below`. Its
calls send no usage events (see "Usage events"). A phone's socket is refused (403): it only polls its
chat, and the tunnel is one per user (see "The main bot's chat from the phone").

### Notices

What Orgo tells users (`cloud/notices.ts`): rows in `bops.notices` (a title, a few lines, a link if
any, from when until when, and optionally only for apps older than a version). The app (0.0.19 on)
asks `GET /v1/notices` at launch and every 15 minutes and shows each one once as a pop-up, until the
user puts it away (`POST /v1/notices/dismiss { id }`, kept in `bops.notice_dismissals`, so it stays away
on all their Macs). Posted, listed and ended with `Orgo's scripts/notices.sh (OrgoAI/bops-secrets)`.
A Mac kept out of the user's state by a newer one (see "The app's state") gets one of the cloud's own
first, "Update Bops on this Mac" (id `0`, in no table: it comes back each time the app asks).

Webhooks are public and proven by the provider's signature instead.

## Endpoints

| | Path | Who | What |
|---|---|---|---|
| | `GET /health` | anyone | database reachable, how many Macs are connected |
| 1 | `POST /v1/session` | Mac | set the user up on first contact, answer a `CloudSession` (`protocol.ts`) |
| 1 | `GET/PUT /v1/state`, `GET /v1/state/head`, `GET/POST /v1/messages`, `POST /v1/state/backups` | Mac | the app's state, kept here per user (see "The app's state") and read to answer calls |
| 5 | `GET /v1/agent` | iPhone | the user's main bot and its chat (see "The main bot's chat from the phone") |
| 5 | `GET /v1/agent/messages?chatId=&afterSeq=\|beforeAt=&limit=` | iPhone | that chat as the phone shows it: what changed after a cursor, or older pages |
| 5 | `POST /v1/agent/messages` | iPhone | a message to the main bot, written into its chat and answered here |
| 2 | `/proxy/openai/*` | Mac | OpenAI, HTTP + streaming + WebSocket (the call sideband) |
| 2 | `/proxy/agentphone/*` | Mac | AgentPhone, always in the user's own sub-account |
| 2 | `/proxy/honcho/*` | Mac | Honcho, only the user's own workspaces |
| 2 | `/proxy/composio/*` | Mac | Composio, only as the user's own Composio user |
| 2 | `/proxy/typesafe/*` | Mac | Typesafe |
| 2 | `/proxy/treg/call/<endpoint-id>` | Mac | treg: one catalog endpoint per call, tagged with the user and bot |
| 2 | `POST /v1/verify/start`, `/check` | Mac | texted and emailed codes (Twilio Verify) |
| 4 | `GET/PUT /v1/phone/lines`, `POST /v1/phone/lines/unlink`, `POST /v1/phone/owners/remove` | Mac | the user's lines and whose phone each is linked to |
| 1 | `GET /v1/mail/handle`, `GET /v1/mail/handles`, `POST /v1/mail/handle` | Mac | each workspace's part of its bots' addresses (see "Mail handles") |
| 1 | `POST /v1/internal/plan-changed` | orgo-web | a user's Bops plan changed (signed; see "Plans") |
| 1 | `GET /v1/internal/ops/handles` | orgo-web | each user's bot number and email, for the staff page /ops/bops (signed; see "Plans") |
| 1 | `POST /v1/internal/delete-user` | orgo-web | a user deleted their Orgo account: everything the cloud holds for them goes, here and at the providers (signed; see "Deleting a user") |
| 1 | `POST /v1/internal/undelete-user` | orgo-web (not yet) | a deletion staff cancelled after the cloud's step ran: the user may sign in again (signed with the route; see "Deleting a user") |
| 1 | `GET /v1/usage?from=&to=&tz=` | Mac | the user's metered use in a range, by kind, day and bot (`CloudUsage`; see "What's counted") |
| 3 | `PUT /v1/slack/links` | Mac | where the user's bots are in Slack, for routing the Slack app's events |
| 3 | `GET /v1/connect` (WebSocket) | Mac | the tunnel |
| 1 | `GET /v1/live?ws=` (Server-Sent Events), `POST /v1/live` | Mac, iPhone | what each bot of a workspace is doing right now, to every device of the user's (see "Live") |
| 1 | `GET /v1/live?project=`, `GET /v1/ws/<project>/state` | Mac | a workspace shared with the user, watched (see "Shared workspaces") |
| 1 | `POST /v1/ws/<project>/act` | Mac | something a member with Write does there, queued for the owner's Mac (see "Shared workspaces") |
| 1 | `POST /v1/apps/preview-password` | Mac, computer | a site's Preview password just set, from the owner's Bops or the app's own computer, kept for the people with Your Apps at Write (`preview-passwords.ts`); the owner's Mac's check of what Orgo has lands only over the entry it saw (`seen`); 204, never said back |
| 1 | `POST /v1/internal/members-changed` | orgo-web | someone's access to a project changed (signed; see "Shared workspaces") |
| 3,4 | `POST /hooks/agentphone` | AgentPhone | texts and call turns for any user's number |
| 3,4 | `POST /hooks/openai` | OpenAI | incoming GPT-Live calls over a SIP trunk (dormant) |
| 3 | `POST /hooks/slack` | Slack | events from Bops' Slack app, for any user's bots |
| 3 | `GET /connected` | anyone | the page people land on after connecting an app |
| 3 | `GET /oauth/callback` | anyone | Orgo's own OAuth apps send people back here; 302 on to Composio |
| 3 | `GET /mascot/*.png\|jpg`, `/brand/*.png` | anyone | the bots' pictures (Slack's `icon_url`) and the Bops logo |

### POST /v1/session

Idempotent, safe to call at every app start; two at once for one user must not make two of anything
(take a row lock on the account first). On first contact for a user:

- **AgentMail:** a pod with `client_id` `bops-<userId>` (find it if it exists), then a key scoped to
  that pod (`POST /v0/pods/{pod_id}/api-keys`), made once: AgentMail shows a key only when it's made,
  so it's sealed (`crypto.ts`) in `bops.cloud_accounts` and the same one is handed back every time.
  The Mac uses AgentMail directly with it (REST and the WebSocket mail comes in on). AgentMail itself
  keeps that key inside the pod, and it has mail permissions only (inboxes, messages, drafts,
  labels): no keys, pods, domains, webhooks, apps or account changes. A computer's runner never gets it
  (`apiKey` empty, `proxied` true): its mail goes through `/proxy/agentmail` (above).
- **AgentPhone:** a sub-account named `bops-<userId>` (found by name first, else
  `POST /v1/sub-accounts`). The Mac points each number's calls at its agent
  (`PATCH /v1/numbers/{id}/voice-routing {method: "agent"}` through the proxy, agent in voice mode
  "webhook"). Only with `BOPS_SIP_TRUNKS=1` and `OPENAI_SIP_URI` set: a SIP trunk in it that sends
  calls to OpenAI (made, then its destination set with `PATCH`, as AgentPhone ignores it on create),
  best effort (AgentPhone answers 403 for a sub-account without SIP).
- **Honcho:** `workspacePrefix` = `u-<userId>`, with anything in the user id other than letters and
  digits written as `_` and its UTF-8 bytes in hex (`a.b` → `u-a_2eb`; Honcho ids allow letters,
  digits, `-` and `_`). No two users' prefixes are the same and none has a `-` in it, so
  `<prefix>-…` can only be that user's. The Mac names its workspaces `<prefix>-bops` and
  `<prefix>-bops-<workspace>`.
- **Composio:** the user's Composio user id is `bops-<userId>`.
- **OpenAI:** `executorKey` is `OPENAI_EXECUTOR_API_KEY`: a restricted, spend-capped key, because
  Bops copies it onto bot computers, where the user has root. Never the main key.
- **Slack:** `{appId}` when the cloud takes Bops' Slack app's events (`BOPS_SLACK_APP_ID`,
  `BOPS_SLACK_SIGNING_SECRET` and Composio all set), else null. The app then gets its Slack messages
  from the tunnel, never from Composio's triggers.

A service whose key the cloud doesn't have comes back `null`, and the app shows that feature as off.
AgentMail failing during setup makes the call answer 502; what was made is kept, and the next
call finishes the rest. AgentPhone failing never does: the session comes back with `agentphone: null`
(the app works without phones), and the user's sub-account isn't looked for again for a while (1
minute, doubling to 30; 2 minutes for everyone after a 429), as every app and bot computer asks
again 10 seconds after a failed session.

### The proxies

The Mac points each SDK at `<cloud>/proxy/<provider>` with the Orgo key as its API key. The cloud
drops the caller's `authorization` (and any provider auth header), adds its own, and passes the rest
through: method, path, query, body, streaming responses unbuffered (SSE as it comes, one event at a
time), and WebSocket upgrades. Only a short list of the Mac's headers goes on (content type,
idempotency, SDK telemetry, `OpenAI-Beta`); hop-by-hop headers, cookies and anything that picks an
account or project are dropped. Bodies up to 25 MB.

Deny by default: each provider has the list of routes the app uses (`proxy.ts`), and anything else
is 403. Paths are taken as written (no percent-encoding, no `.`, `..` or empty segments), and the
query and a JSON body are re-encoded after they're checked, so the provider reads what was checked
(keys are matched in any spelling: `user_id`, `userId`, `USER-ID`). An answer or event that makes an
object is held only until its owner is recorded. Two SDK details: the Honcho SDK drops any path in
its baseURL, so the cloud also answers Honcho at `/v3/*`; and the Composio SDK sends its key as
`x-api-key`, so the Mac adds `Authorization: Bearer <Orgo key>` to it (`defaultHeaders`).

What keeps users apart, per service (a computer's runner is held to less, its own bots' use: "A computer's
runner" above):

- **AgentPhone:** every request gets `X-Sub-Account-Id: <the user's sub-account>`, whatever the Mac
  sent. A sub-account only sees its own numbers, agents and messages, so that is the whole wall.
  Two things are caught on the way:
  - Webhook registration (`POST /v1/agents/{id}/webhook`, and any other route that sets a webhook
    URL): the URL is replaced with `<publicUrl>/hooks/agentphone`; the `secret` in AgentPhone's
    answer is sealed into `bops.cloud_agents` for that agent and user, and the Mac gets
    `"secret": "kept-by-cloud"` instead. Only agent webhooks: the sub-account's own webhook
    (`/v1/webhooks`) is refused, as it would have nowhere to keep its secret.
  - Numbers: any answer that lists or makes numbers (`phoneNumber` + `id`) is recorded in
    `bops.cloud_numbers` (last 10 digits → user), so a call to that number finds its user. US and
    Canadian (+1) numbers only: another country's number with the same last 10 digits could
    otherwise take over someone's. A number bought (`POST /v1/numbers`) or attached to an agent is
    also one of the user's lines (`bops.phone_lines`, below); a bought one opens its 15 minutes.

  Only the routes `lib/server/phone.ts` uses: no sub-accounts, registration, account webhooks, trunk
  changes or calls out. A trunk comes back as its id and name only (its credentials place calls on
  Orgo's account; its destination is Orgo's OpenAI project).
- **Honcho:** the path's workspace id (`/v3/workspaces/{id}/…`) must be the user's prefix or start
  with it and a `-`; `POST /v3/workspaces` (get-or-create) must name one in its body; any
  `workspace_id` in a body or query must be one too; `POST /v3/workspaces/list` is answered with only
  the user's own (filtered after the call). Anything else: 403.
- **Composio:** every user id the request names (`user_id`, `userId`, `entity_id`, in the query or
  a JSON body) must be the user's own, and one is added where the SDK leaves it out. Objects reached
  by id (connected accounts, sessions) must be ones the cloud saw made for this user
  (`bops.cloud_objects`). List the SDK calls `lib/server/composio.ts` and `channels.ts` make and
  allow exactly those routes (the catalog, sign-in setup, connected accounts with several per app,
  sessions, direct actions and Composio's proxy to an app, tool and trigger info, Slack triggers).
  Calls that act in an account must name one of the user's. Shared accounts, saved session configs,
  custom credentials and a trigger's events sent elsewhere are refused; tool arguments, a proxied
  call's body and a trigger's settings aren't read (a Slack tool's `user_id` is Slack's).
  - **Sign-in setups** (auth configs) serve the whole project: one made with someone's own OAuth
    app, credentials or proxy could catch or break other users' sign-ins. So a Mac may make only
    Composio's own (`use_composio_managed_auth`, a toolkit and a name), or, for an app Composio has
    no sign-in of its own for (the cloud asks Composio), `use_custom_auth` with `credentials: {}`
    and a non-OAuth scheme (`API_KEY`, `BEARER_TOKEN`, `BASIC`…), where each person types their own
    key at sign-in: it holds nobody's secret, and it can't take the place of Composio's own sign-in
    for anyone. Those are recorded in `bops.cloud_objects` (kind `auth_config`), and any
    user may use them. `GET auth_configs` lists only the usable ones: Composio's own
    (`is_composio_managed`), the ones made through the cloud, and the ones pinned in
    `BOPS_COMPOSIO_AUTH_CONFIGS` (Orgo's own OAuth apps, such as the Slack app's); anything else in
    the project (made in Composio's dashboard for something else) isn't offered. Each comes back
    without its credentials, proxy or shared credentials. Connecting an account
    (`connected_accounts/link`, `connected_accounts`) must name one of those, and so must a
    session's `auth_configs` (Composio's own is checked with Composio, once per setup).
  - **Connected accounts** come back with their secrets masked where they are (OAuth access,
    refresh and ID tokens, secrets, passwords, and anything named a key or a key's id: API, access,
    secret, consumer and service account keys, in any spelling), in lists, reads and new
    connections: Composio uses them, the Mac never needs them. The account's own name stays (an
    email, a workspace); where only an ID token said who it is, the app asks the app itself through
    Composio's proxy instead (`whoIs`).
  - The SDK's live trigger delivery (`triggers.subscribe`, `api/v3/internal/sdk/realtime/*`: a
    Pusher channel carrying the whole project's events) is never passed through. Bops' own Slack
    app's events come through `/hooks/slack` instead (below). To deliver other triggers, the cloud
    would take Composio's project webhook (at a `/hooks/composio`, signature checked) and send each
    event to the Mac of the user whose connected account it's for (`metadata.user_id`, checked in
    `bops.cloud_objects`); triggers stay off for hosted users until then.
- **OpenAI:** one project for everyone, so the cloud tracks ownership itself: every object id the
  user makes (`resp_…`, Agents API sessions with their turns and helpers, live sessions) is recorded
  in `bops.cloud_objects` as the answer passes (JSON body, or the SSE event that carries it). A request
  whose path names an object id is allowed only if that id is the user's; an id the cloud never saw
  is refused (404). Live call sessions are recorded by `/hooks/openai` when it hands a call to the
  Mac (and the in-app call's by `POST /v1/live/sessions`). List the endpoints Bops uses
  (`lib/server/{chat,sessions,call,phone,memory,watches}.ts`) and allow exactly those; everything
  else is 403. Ids in a body count too: `previous_response_id` and conversations must be the user's,
  and references to stored files, vector stores, containers, items, reasoning, prompts, agents or
  vaults aren't passed at all. What it used goes to `bops.cloud_usage` (see "What's counted").
- **Typesafe:** only `POST /v1/systemone`; each answer's tokens counted.
- **treg:** only `GET`/`POST call/<endpoint-id>`, for an endpoint the cloud finds in treg's open catalog
  (`/catalog/endpoints/<id>`, kept an hour) as data, routed or a free helper, on treg's own keys and not
  a long-running job, with its own method. Never a team's own tools (`call/<tool>/<path>`, a URL), a hub
  tool, an endpoint that needs an account connected to treg (those would be Orgo's team's), or anything
  about Orgo's treg team (balance, keys, members, budgets). The cloud sets `X-Treg-Meta:
  customer=<user>, bot=<bot>` itself (the Mac's is dropped) and `X-Treg-Route-Max-Cost`: what the Mac
  asked (`x-treg-route-max-cost`, $0.10 when it doesn't say), at most $5 and what's left of the user's
  credit. `x-treg-route-exclude` (providers a routed endpoint skips) goes on when it's a plain list.
  treg's own refusals (`X-Treg-Error: 1`) about Orgo's balance or limits never reach the Mac (they name
  Orgo's balance and a top-up link): the Mac gets 503 `treg_unavailable`, and the cloud logs it. One
  about the call's own cap (`route_max_cost`) or its input goes on. The Mac reads the open catalog
  (search, an endpoint's details) from treg directly.

### What's counted

Every paid use passes through the cloud, so the cloud counts it, once, at its real price
(`pricing.ts`, each price one named constant with its source), for its user, bot and kind of work
(`usage.ts`). A use seen more than once (an agent turn, a web search, a call's seconds) is one row
per `ref`, keeping the largest count, so sightings never count twice however far apart they are.
The Mac says which bot and kind of work each call is for (`x-bops-bot`, `x-bops-source`: read here,
never sent on; a kind of work only from the Mac's own list, `chat`, `session`, `memory`, `call`,
`decide`, so it can never name the cloud's `agent` and dodge long-context rates); an agent session
keeps the bot it was made for (`cloud_objects.bot_id`).

| Kind | What | Price |
|---|---|---|
| `openai.tokens` | each response (by its id: an answer and its stream event are one), each agent turn (by its id, at the turn's own count: a helper's turn is its own), each turn of a call the cloud answers (source `phone`), each answer to a message from the phone (source `iphone`) | the model's input, cached, cache-write and output rates; long-context rates for one response past 272K input, never for an agent turn (many requests summed) |
| `openai.web_search` | each web search call an agent made (by its item id), from the session's stream or its items; units 1 for a search, 0 for opening a page or finding in one | $10 per 1K searches; opening a page or finding in one, nothing |
| `openai.live_seconds` | a GPT-Live call's audio seconds: in the app (the cloud listens on the session's sideband with its own key, as audio never passes through it), or over SIP (the bridge, or a call the cloud answers) | $0.05 a minute, plus the SIP leg over SIP |
| `agentphone.voice_seconds` | every call through a number's voice agent (by its callId), whoever answers its turns, a paused number's too | 13 cents a minute, by the second (the bot's words are its own tokens) |
| `agentphone.numbers`, `agentphone.sms` | a number bought; a text in or out, by segment | AgentPhone's |
| `typesafe.tokens` | each Jev answer: its input tokens (estimated from the question's size when Typesafe doesn't say), read to the end even when the Mac stopped waiting | $0.042 per 1M input tokens |
| `composio.calls` | each tool run (an action, a session's tool, an app's own API, and the cloud's own Slack `auth.test`), by tool, app and bot | `COMPOSIO_CALL`, $0 while it's negotiated |
| `treg.calls` | each treg call (by its `X-Treg-Call-Id`, whatever its status), by endpoint, the provider that served it, and bot | what treg charged (`X-Treg-Cost-Micro`): the provider's own rate; misses on per-success endpoints, failed calls and replays are $0 |
| `honcho.calls` | each memory question, search and messages saved (not a list of them), the cloud's own saves of the phone's chat too | `HONCHO_CALL`, $0 until it's set |
| `verify.sms`, `verify.email` | a code sent | Twilio's |

A model answer the Mac stops waiting for, whole or streamed, is still read to the end and counted
(OpenAI bills it). Rows from before this count stay as they were: `typesafe.calls` (a Jev call) and
`call.minutes` (a call the cloud answered); the account page shows them as quick checks and calls.
Agent turns are also read back by the cloud itself (`reconcile.ts`): every session that got work,
a few minutes after its last input, again while a turn still runs (up to 6 hours), and once more a
day later, with the cloud's key (its turns' tokens, its and its helpers' web searches). So a turn
the Mac never saw finish (the app quit, the Mac slept, a helper ran on) is still counted, and a
count OpenAI revises later is counted up.

Tasks on the user's Mac are agent turns like any other: the Agents API runs them through the cloud
and `codex exec-server` (with the executor key) runs their tools in a Chrome of the bot's own on the
Mac, so they're counted here and paid from AI credit. Bops never signs anyone in to Codex or runs
any work on their own ChatGPT account.

`GET /v1/usage` sums the user's rows in a range by kind (and, for tokens, by kind of work), by day
in their time zone and by bot: the account page shows it, so what it says is what AI credit paid
for, and each way of cutting it adds up to the same total.

### AI credit

What a user's bots do with AI (model answers and tasks, calls, numbers, texts, Typesafe, texted
codes) is paid from their AI credit, at what it costs Orgo: $1 of credit is $1 of what OpenAI,
AgentPhone, Twilio or Typesafe charge (`pricing.ts`, in micro-dollars; 1 cent = 10,000). The plans
(`BOPS_TIERS` in `protocol.ts`): Free gets $5 once, at the first use of Bops; Pro ($20 a month) gets
$20 and Max ($200 a month) $200 each month it's paid for, with nothing carried over. Every plan has
its one free Bops computer; Pro and Max also bring the main bot a number and an inbox (see "Plans").

- **Where it lives:** orgo-web's database, `public.bops_ai_credit` (the balance) and
  `public.bops_ai_credit_grants` (each grant), made by orgo-web's `20261022_bops_plans.sql` with
  three functions that do the math, and the one grant `bops_app` has outside its schema
  (db/README.md). orgo-web adds the plan's credit when Stripe says an invoice is paid; the cloud
  reads the balance and takes each use (`credit.ts`).
- **Taking it:** every row `usage.ts` writes has its cost (`cloud_usage.cost_micros`), and the same
  transaction takes that much (`bops_ai_credit_spend`): this month's plan credit first, then the
  rest, which may go below 0 when a turn already under way overruns (the next grant covers it). A
  row seen more than once (an agent turn, a call's seconds) is priced again each time and only the
  difference is taken. An agent turn is priced at its session's model (kept in
  `cloud_objects.model` when the session is made); a model with no price, or none known, at the
  dearest one's, and logged. Texts are counted by segment as they go out (`POST v1/messages`) and as
  they come in (`/hooks/agentphone`, once per delivery). Counting never holds up or fails a call.
- **The gate:** a proxy route that spends (OpenAI's `POST v1/responses`, `v1/live/sessions` and its
  `accept`, `v1/agents/sessions` and its `events`; AgentPhone's `POST v1/numbers` and
  `v1/messages`; Typesafe; treg's calls, which are also capped at what's left) is answered 402 `{error, code: "ai_credit_empty", upgrade: true}`
  (`AI_CREDIT_EMPTY`) when the user has nothing left, before anything is sent on; a number needs
  its month's price left (an iMessage line's is $150 or $250). A message sent from the phone
  (`POST /v1/agent/messages`) is refused the same way before it's written, in the phone's own shape
  (no `upgrade`). The balance is read every time, so an
  upgrade counts at once. Reads, hanging up and turning a call away are never refused, nor are
  texted codes (setting up the account; they're still paid for) or webhooks. A call the cloud would
  answer is turned away (`reject` 402) instead. Nothing is cut off mid-turn or mid-call.
- **The $5:** the first `POST /v1/session` (or the gate, whichever is first) asks for the balance,
  which gives it, once per user ever.
- **Off** unless `BOPS_AI_CREDITS=1`: a self-hosted or local cloud still prices each row, but takes
  nothing and refuses nothing. On, the cloud checks at start that it can use the two tables and
  functions, and won't start without them.
- Counted but at $0 for now: Composio and Honcho (one named price each in `pricing.ts`). Not
  counted yet: numbers' monthly renewals after the first on Bops' plans (billed by use, they are:
  see Billing by use), and AgentMail.

### Plans

What a Bops plan brings, kept in step here (`plans.ts`, `provision.ts`). orgo-web owns the plan
(`profiles.bops_tier`, written by its Stripe webhook), which `bops_app` can't read, so it's told and asked:

- **Told:** orgo-web's webhook sends `POST /v1/internal/plan-changed {userId, tier, at}` each time it
  writes a user's tier, signed with `BOPS_CLOUD_PLAN_SECRET`: HMAC-SHA256 of `"{timestamp}.{raw body}"`
  as `sha256=<hex>` in `x-bops-signature`, the Unix timestamp in `x-bops-timestamp`, at most 5 minutes
  off (else 401; 404 with no secret set). Best effort on its side, and sent again on the plan's next
  Stripe event, so the route is idempotent: kept in `bops.plans` only when `at` is newer than what's
  kept (an older notice never undoes a newer one), and answered at once (`{ok, applied}`); the work
  runs after.
- **Shown to staff:** orgo-web's `/ops/bops` asks `GET /v1/internal/ops/handles` (`ops.ts`), signed the
  same way with `"{timestamp}.GET /v1/internal/ops/handles"` in place of the body (404 with no secret
  set). It answers each user's number (`phone_lines`) and email (`mail_inboxes`, plus the inboxes the
  Mac made itself, read from the app's state), one each, with how many they have, and the counts:
  users, with a number, with an email, both, neither. Released ones count for nothing; paused and
  broken ones count, and are counted again on their own. Read only.
- **Asked:** at each `POST /v1/session`, after answering, the cloud asks orgo-web's
  `GET /api/bops/plan` with the user's own Orgo key (the time kept is when it asked), so a notice
  that never came is made up for the next time the app opens. With plan limits on, the number gate
  asks too (with the caller's key) when the cloud thinks the user is on Free.

Then the user's things are made to match (one run per user at a time, with a lock in Postgres, and
at most 3 users' runs at once, since each lock holds a pool connection; on a repeat with nothing new,
at most once a minute):

- **Pro or Max:** the main bot of the default workspace (`ws_main`, from the last state upload; none
  yet: it waits for the next upload) gets, unless it has one of its own already:
  - **A number**, bought in the user's sub-account the way the app's `ensurePhone` does it (tag
    `bops-<install>-<bot>`, found again before anything is bought, so a setup cut short never buys a
    second): an agent in voice mode `webhook` whose webhook is the cloud (secret sealed in
    `cloud_agents`), the number on it, its calls routed to the agent, its line in `phone_lines`
    (`plan`). Its 15 minutes for the first caller open only when the app shows the user the number
    (the `plan` event, then `PUT /v1/phone/lines` with `open`), never while the Mac may be closed and
    nobody is watching: a stranger texting a new number then would become its owner. Included: counted
    (`agentphone.plan_numbers`), not taken from the AI credit. While the plan has a number for the
    main bot (or is getting one), the app's own purchase with the main bot's tag is refused (409
    `plan_number`), so the bot never ends up with two.
  - **An inbox**, `<bot>@<handle>.bops.bot` on the default workspace's handle (claimed from the
    suggestion when it has none, `auto`), with the client id the app would use, so the two never make
    two; in `mail_inboxes`.
  - Each is `setting_up`, then `ready` only once read back (AgentPhone: the number on the agent, its
    calls to the agent, the webhook the cloud's; AgentMail: the inbox there), else `broken` with the
    `problem` (the next run tries again: a session start, a notice, or the hourly sweep). The Mac is told (a `plan` event, `CloudPlanPayload`) and takes
    them into its state as if it had made them (`lib/server/cloud-plan.ts`).
- **Free:** the plan's number and inbox are `paused`: `/hooks/agentphone` answers nothing on the
  number (a call hears that it's paused and ends; texts aren't kept or counted), a text out from it
  through the proxy is refused (402 `plan_required`), and the Mac stops reading and sending from the
  inbox (the Mac holds the pod's key, so that one is the app's to keep). Upgrading again picks them up
  as they were. Still paused after 30 days (an hourly sweep, each under the user's lock so an upgrade
  at that moment keeps it): given back (`DELETE` at AgentPhone and AgentMail), `released`, and the Mac
  is told. One that can't be given back (the provider fails, or isn't set up here) stays paused.
- **Limits** (`BOPS_PLAN_LIMITS=1`, off by default so nothing changes until plans are switched on):
  each plan's phone numbers and emails are `BOPS_TIERS` (`protocol.ts`): Free none, Pro 1 (the main
  bot's, from the plan), Max up to 5 (the main bot's from the plan, then only when the user asks).
  `POST /proxy/agentphone/v1/numbers` while the user already holds as many numbers as the plan
  includes (their lines in `bops.phone_lines` not given back) is answered 402 before anything is
  bought: on Free `{code: "plan_required", upgrade: true, upgradeTo: "pro_bops"}` ("Free doesn't
  include a phone number. Pro includes 1, and Max up to 5."), on Pro the same with `upgradeTo:
  "max_bops"` ("Pro includes 1 phone number. Max includes up to 5."), on Max `{code: "plan_limit"}`
  ("Max includes up to 5 phone numbers, and you have 5."). When the cloud's plan leaves no room,
  orgo-web is asked first, so a plan just bought counts. `CloudSession.plan` tells the app the tier,
  and the app holds each plan to its emails (`lib/server/mail.ts`: the Mac makes inboxes in its own
  AgentMail pod) and shows why instead of "Get a number" or "Get an email".

#### Billing by use

orgo-web may bill a user by what they use instead of by a Bops plan (`BopsBilling` in `protocol.ts`; its
`profiles.bops_billing`, behind its `BOPS_USAGE_BILLING` switch). It says so with the tier, in the notice
(`{userId, billing: "usage", at}`; a tier, if it sends one, may be an Orgo plan's key and is ignored) and
in `GET /api/bops/plan` (`billing: "usage"`). The cloud keeps it with the tier in `bops.plans.billing`
(migration 0017), under the same `at`; a notice or an answer without `billing` (an orgo-web from before)
keeps how the user is billed as it is, and `billing` the cloud doesn't know is refused (400), never taken
for Free. For such a user:

- **Credit:** orgo-web's `bops_ai_credit_balance` and `bops_ai_credit_spend` answer from their Orgo credit
  (Orgo's rate), so the gate, the turn guard and every use work as before. Only the words change: a 402
  says "You're out of Orgo credit, ... Add credit in Settings" with `billing: "usage"`, a 403 or a stopped
  task the same way (`credit.ts creditWords`). No Bops $5 at the session.
- **Number and inbox:** nothing is paused or given back for being "on Free". The main bot gets its inbox
  (free); a plan's number they had stays theirs (picked up again if it was paused), and none is bought for
  them. With plan limits on, they buy numbers (each paid from their credit, as any purchase through the
  proxy) up to `BOPS_USAGE.phoneNumbers` (5), then `{code: "plan_limit"}` with nothing to upgrade to.
- **A number's month** (`numbers-renew.ts`, from the hourly sweep, before its releases): each number but
  the plan's they kept (free) is charged $3 a month from their credit, once per month (`paid_until`,
  migration 0018, and a ref per line and month, so a pass cut short never charges twice). A month the
  credit can't pay (less left than a month, or orgo-web refusing the spend) pauses the number as a
  plan's is (`unpaid`, `paused_at`: calls and texts to it go unanswered, a text out is refused 402
  `{code: "number_unpaid", billing: "usage"}`), and the Mac is told on the bot that has it (a `plan`
  event whose `phone.renewal` says when it's given back; the app says it in that bot's chat). Each pass
  asks for the same month again: paid, it's back on at once and paid a month from that day; still
  unpaid 30 days after the pause, it's given back as a plan's is (`releaseAfterPause`). Moved back to
  Bops' plans, a number paused for its month is back on.
- **Old apps:** a Mac app older than `USAGE_MIN_APP_VERSION` (or one that doesn't say) is answered 426
  (`app_update_required`) on everything but its state's calls (`app-version.ts requireUsageAppVersion`):
  it would show them Free and sell them Bops credit nothing spends.
- **Events:** `bops_plan_changed` and the `plan` property name it `usage`.

### Deleting a user

orgo-web's account deletion (`lib/account-deletion/job.ts`, its `bops_cloud` step) sends
`POST /v1/internal/delete-user {userId}` (`delete-user.ts`), signed as the plan notices are
(`BOPS_CLOUD_PLAN_SECRET`; 404 unset, 401 unsigned, signed wrong or more than 5 minutes off). The body
is exactly `{userId}`, a lowercase UUID, and nothing else (else 400): what's signed doesn't name the
route, so a plan notice `{userId, tier, at}` or a member notice `{projectId, userId}` seen on the way
would otherwise delete that user if it were sent here within its 5 minutes. Signing the route too, as
`ops/handles` and `undelete-user` do, needs orgo-web's caller to change first (a follow-up). A 2xx is
done for orgo-web; anything else stays pending there and is sent again every 6 hours, and it waits 60
seconds. So the route is idempotent and answers 200 `{deleted: {table: n}, kept: {table: n}, providers:
{provider: {what: n}}}` only once nothing is left that a retry could still delete: 502 with the same and
the provider's `error` when one failed (the retry finishes it), 503 `pending` when it's still going after
45 seconds (it goes on; a call meanwhile waits for the same run). A user the cloud never heard of is 200
with zeros.

- **Nothing of theirs is written again.** The user goes into `bops.deleted_users` first: every sign-in
  of theirs is 401 `account_deleted` (`auth.ts`, which asks the table at most once a minute per user, so
  a restart changes nothing; 503 when Postgres can't be asked), a state or message write is refused
  under the state row's lock (`state.ts lockUser`, the cloud's own answer to a phone message too),
  nothing makes their state row again (`db.ts ensureUserRow`: a session, a plan, a handle, a waiting
  event), and nothing of theirs is counted or paid for (`usage.ts`), recorded as theirs (`db.ts
  ownObject`) or held for a code (`verify.ts`). A plan notice for them (the Stripe cancel that came with
  the deletion) is answered `{ok: true, applied: false}` and ignored. Their Mac's tunnel and their
  sockets here (a task's Responses socket, a call's sideband) close (4001, so the app tries again and is
  refused), every live stream of theirs ends, members' too, and the turn guard stops watching their
  sessions. First of all it leans on orgo-web, which deleted their Orgo keys when they asked to be
  deleted, well before the job calls: the tombstone covers what Orgo still vouches for meanwhile (a bot
  computer's identity token, until the job deletes the computer) and the cloud's own work under way.
- **How long:** while the delete runs and 3 days after the last delete-user call for them
  (`DELETED_KEEP_DAYS`; each call, a retry too, starts the days again), then the hourly sweep takes it
  and they're a user the cloud never heard of, unless `undelete-user` lifts it first. 3 days because
  that's the longest of what can still come for them once it answered: orgo-web's next step deletes
  their computers right after (one held by a wake or a migration is tried again for 24 hours), Orgo
  vouches for a bot computer's identity token until then, and Stripe sends the webhook of the cancel
  that came with the deletion again for up to 3 days, so its plan notice is in by then. Longer would
  only keep a user staff restored turned down. Not covered: a computer orgo-web leaves to staff (a
  device, a pool Mac, a dedicated computer) that's still on after the 3 days is let in again, as a new
  user; deleting it is what ends that. It's the Orgo user id alone, which nobody else is ever given.
- **At once** (one transaction, under the user's plan lock, so a number being bought for their plan is
  recorded first and none is bought after): `chat_messages`, `app_state_backups`, `owner_phones`,
  `owner_emails`, `cloud_pending`, `slack_links`, `plans`, `notice_dismissals`, `cloud_usage` (the AI
  credit ledger is orgo-web's to delete), the `cloud_limits` that name them, `cloud_agents` (a text to a
  number not given back yet is then refused, never kept), their `cloud_objects` no provider deletes
  (agent sessions and turns, live calls, Composio sessions, a code's hold), and lines and inboxes already
  given back. `app_state` is emptied, `cloud_accounts` loses the email, the pod key and the app versions,
  and each line its owner's number: only the provider ids stay, until the providers are done.
- **Their calls under way end first.** A call of theirs here that got in before the tombstone and may
  make something a provider step deletes (`proxy.ts callsEnded`: any call to AgentPhone, AgentMail,
  Honcho or Composio, and `POST /v1/responses`, whose stored response is recorded only once its whole
  answer is in) is waited for, at most 30 seconds, so what it made is recorded or listed by the time the
  providers are asked. None starts now: one signed in just before the tombstone and only at the proxy
  after it is refused. They're waited for, not ended, as one ended part way can still be made at the
  provider with nothing here hearing its id. One still going after that goes on and its record is kept
  when it's done: its provider's `error` says so, it's 502, and the retry deletes what it made. A task's
  event stream (it can last as long as the task) makes nothing a delete deletes and isn't waited for.
- **At the providers**, all at once with the cloud's keys, each deleting there first and its record here
  after (a 404 counts as done): AgentPhone, every number in their sub-account given back (the recorded
  ones and the ones it lists; the sub-account and its agents stay, as nothing deletes them); AgentMail,
  every inbox in their pod, then the pod (found by client id when the account row has none); Honcho,
  every workspace under their prefix; OpenAI, every stored response the cloud saw made for them
  (`DELETE /v1/responses/{id}`); Composio, every connected account the cloud saw made for them.
- **Last**, once every provider is done: the lines, routing rows, inboxes and objects the providers
  needed, `cloud_accounts`, then `app_state`. If anything recorded a response, a number, an inbox or a
  connected account the providers didn't see while they ran (what the wait above doesn't cover: the last
  answer on a task's Responses socket as it closed, the cloud's own work), that record stays and it's
  502 (that provider's `error` says so), so the retry deletes it there too. Each
  transaction is tried again when Postgres stops it for a deadlock (the hourly sweep of removed messages
  takes the same rows the other way round).
- **Kept, nobody's:** their `mail_handles`, retired with `user_id` NULL (`0014_deleted_users.sql`), so a
  handle is never claimed again and mail to their old addresses never reaches whoever would take it
  next; and a Composio sign-in setup made through the cloud (`cloud_objects` kind `auth_config`,
  `user_id` ''), which every user may use and holds no one's secret.
- **Undone:** `POST /v1/internal/undelete-user {userId}` (the same body), signed with the same secret
  over `"{timestamp}.POST /v1/internal/undelete-user.{raw body}"`, so a signature for one route is never
  good for the other, takes the user out of `bops.deleted_users` at once: 200 `{ok: true, lifted}`, 409
  while a delete of theirs still runs. It's for a deletion staff cancel in orgo-web after its
  `bops_cloud` step ran: nothing deleted comes back, but they can sign in and use Bops again. orgo-web
  doesn't call it yet, so until it does, a user restored that way stays turned down here for those 3 days.

### Mail handles

Each workspace's part of its bots' addresses (`tiger` in `boppy@tiger.bops.bot`), claimed once across
every user in `bops.mail_handles` (`handles.ts`); before, every user's first workspace was "Main" and
every first bot Boppy, so all wanted `boppy@main.bops.bot`.

- The default workspace takes the user's own handle: their Orgo name, else their email's part before
  the @. Any other workspace takes its own name. Slugified: 3 to 30 lowercase letters, digits and
  dashes, starting and ending with a letter or digit, one dash at a time. Reserved: `www`, `mail`,
  `api`, `admin`, `support`, `main` (and `main-2`…), `bops`, `orgo`, `team`, `help` and a few more.
  Taken or reserved: a number goes on the end (`tiger`, `tiger2`, `tiger3`).
- Claimed by one `INSERT … ON CONFLICT DO NOTHING` on the handle's primary key: of two users at once,
  one gets it. One current row per (user, workspace) (a partial unique index).
- `GET /v1/mail/handle?workspace=<id>&try=<handle>[&name=<workspace name>]` answers
  `MailHandleCheck`: `available`, `taken`, `invalid` (with the `problem` in words) or `yours`, always
  with a free `suggestion`, and the workspace's handle now. `POST /v1/mail/handle {workspaceId,
  handle?, workspaceName?}` claims it (no `handle`: the suggestion, `auto`, which the app calls
  "Choose later"), or changes it: at most 3 times (429 `handle_changes_used`); the old handle stays the
  user's (`retired_at`), since mail to the old addresses still arrives, and they can go back to it.
  409 `handle_taken` and 400 `handle_invalid` carry a `suggestion`. `GET /v1/mail/handles` lists them.
- The session hands them over (`CloudSession.agentmail.handle`, the default workspace's, and
  `handles`). The app asks the user the first time a workspace gets email ("Pick your Bops address",
  `components/app/mail-address.tsx`), keeps a workspace's slug from before handles when it can, and
  never moves an inbox made before handles. Self-hosting keeps the old way.

### Codes (Twilio Verify)

`POST /v1/verify/start {to, channel}` and `POST /v1/verify/check {to, code}` (an `@` in `to` makes
it an email), with the limits the app had (5 an hour per user and recipient, 8 per recipient from
anyone, 12 per user, 30 an hour for the whole cloud, 15 checks an hour, 30 s between texts and 60 s
between emails), counted in `bops.cloud_limits` so every cloud process shares them. While a user has
a code out for a recipient (10 minutes), nobody else can start or check one for it. SMS to US and
Canada numbers only; email only with `BOPS_VERIFY_EMAIL=1`. Answers `VerifyResult`, or
`VerifyErrorBody` with Twilio's error code and `retryAfter` (the app's `lib/server/verify.ts` maps
those to what it shows). When a code checks out for a phone, the cloud records it in
`bops.owner_phones` (one verified owner per number across all users; a number another user already
verified is refused, before a text is sent and again at the check), and an address in
`bops.owner_emails`.

### The tunnel

`GET /v1/connect` upgrades to a WebSocket (Orgo key as Bearer). One per user: a newer one replaces
the older (which gets `{"t":"replaced"}` and close code 4000). A Mac kept out of the user's state by
a newer one is refused (426, see "The app's state"), so it never takes the tunnel from that one, and
one on it when the newer one's write keeps it out is put off it the same way. Frames are JSON
(`CloudToMac`, `MacToCloud` in `protocol.ts`).

- `req` → the Mac replays it against its own server (`http://127.0.0.1:<port><path>`), adding
  `x-bops-cloud: <token>` (`CLOUD_TUNNEL_HEADER`; the token never leaves that Mac process) after
  dropping any copy in the frame, and answers `res` with the same id. The cloud waits up to the
  caller's timeout.
- `event` → something that waited (`bops.cloud_pending`, oldest first). The Mac handles it and
  answers `ack`; only then is it marked delivered. Unacked events are sent again on the next connect.
  At most hourly, as new events come in, the cloud clears out what no Mac will take: events past
  their `expires_at` that nobody took (even for a Mac that never comes back), and delivered ones
  after a week. Texts and calls have no `expires_at`: they wait however long it takes.
- `ping` every 25 s; a Mac that doesn't `pong` for 60 s is dropped.

### Webhooks

- `POST /hooks/agentphone`: signature = HMAC-SHA256 of `"{timestamp}.{raw body}"` in
  `X-Webhook-Signature` as `sha256=<hex>`, timestamp in `X-Webhook-Timestamp`, at most 5 minutes
  old. The secret is the one sealed for the event's agent (`bops.cloud_agents`), which also says
  whose it is. Then:
  - Who sent a text, tapback or call turn is decided first (`lines.ts`, below; a call or a
    one-to-one text may claim a line in its 15 minutes) and goes with the delivery:
    `x-bops-caller: {"owner":true|false,"claimed"?:"call"|"text"}` on a replay, `bopsCaller` in a
    kept one. The Mac follows it.
  - A text or tapback, Mac connected: replay as `POST /api/phone/agentphone` with the raw body and
    the webhook headers, wait up to 25 s, and answer AgentPhone with the Mac's answer. Mac away: it's
    kept for the Mac (`agentphone`, deduped by `X-Webhook-Id`) and AgentPhone gets 200 `{}`.
  - A call's turn (`agent.message` on channel `voice`): replayed the same way; a 2xx from the Mac
    within 15 s is what gets spoken, otherwise the cloud answers it (below). An answer ready within
    1.5 s goes back as JSON (`{"text", "hangup"?}`); a slower one as NDJSON
    (`application/x-ndjson`): `{"text":"Mm-hm, one sec.","interim":true}` at once, then the answer.
  - `agent.call_ended` ends a call the cloud was answering (and is replayed to the Mac, which ends its own).
- `POST /hooks/openai`: Standard Webhooks signature (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`, secret `OPENAI_WEBHOOK_SECRET`). For `live.transport.incoming`, find the user
  from the numbers in the SIP headers (`To` first) via `bops.cloud_numbers`, record the live session
  as theirs (`bops.cloud_objects`), then:
  - Mac connected: replay as `POST /api/phone/openai` (raw body, headers, and `x-bops-caller` as
    above) and wait up to 4 s for a 2xx. The Mac accepts the call through `/proxy/openai` and runs it
    over the sideband as before.
  - Mac away, or no 2xx in time: the cloud answers the owner's call (below) and turns anyone
    else's away before it connects (`reject` with 403), as the app does: no bot, no message.
  Always answer OpenAI 200 quickly; other event types are logged and answered 200.
- `POST /hooks/slack`: Bops' Slack app's events (see "Slack" below).

### Phone lines and who owns them

`bops.phone_lines` (`db/migrations/0006_phone_lines.sql`, `lines.ts`): one row per number (its last
10 digits), with the user, AgentPhone's number id, the bot or workspace it's for, and its owner
(`owner_number`, `claimed_at`, `claimed_via` `call`|`text`|`sms_code`) or, while it has none, until
when it can be claimed (`claim_until`).

- **First caller claims it:** a bought number gets 15 minutes. The first phone to call it, or text
  it one-to-one (not a group, not STOP/START/HELP), becomes its owner by one conditional
  `UPDATE … WHERE owner_number IS NULL AND now() < claim_until`, so only one can win. The number goes
  into `bops.owner_phones` for that user in the same transaction: one claimed by another Bops
  account (its unique index), or another Bops number, never wins.
- **Every delivery:** the caller is the owner when it's the line's `owner_number` or one of the
  user's numbers in `bops.owner_phones` (verified by code, or claimed on another of their lines).
  Never from the app's state.
- **The app:** `PUT /v1/phone/lines {numberId, botId?, workspaceId?, open?}` after it gets or
  assigns a number (it must be in the user's `bops.cloud_numbers`; `open` gives a line with no owner
  a fresh 15 minutes, one already running keeps its own), and once at each start for every line.
  `GET /v1/phone/lines` lists them (`PhoneLine` in `protocol.ts`). `POST /v1/phone/lines/unlink
  {numberId}` clears the owner and opens a fresh 15 minutes (the number leaves `owner_phones` unless
  another line has it). `POST /v1/phone/owners/remove {number}` drops one of the user's numbers
  everywhere (Settings, Remove).
- A number verified by texted code becomes the owner of the user's lines that have none. The
  migration backfills lines from `bops.cloud_numbers`, with no window open, and links the user's
  newest code-verified number.

### Answering a call's turns in the cloud

`voice.ts`, when the Mac doesn't answer a turn. From the user's last state upload: the bot whose
number it is (by the agent), its name, and (for the owner) the owner's name, the apps the bot may use
and where it's in Slack, Telegram and Discord. Each turn is one Responses call (`BOPS_PHONE_MODEL`,
low reasoning) with two tools, each carrying the words to say: `take_message({name, text,
callback, say})` and `end_call({say})`. Its tokens are counted (`openai.tokens`, source `phone`).

- The owner hears that the computer is offline and gets their note taken; a first call that claimed
  the line is told so.
- Anyone else gets a bot told nothing about the person it works for, that chats and takes a message.
- The call (grouped by AgentPhone's `callId`) ends on `end_call`, on `agent.call_ended`, after
  2 minutes without a turn, or at 10 minutes. Then a `call` event is kept for the Mac
  (`CloudCallPayload`: `owner`, `claimed`, `message`, the transcript). Its seconds are counted by
  `/hooks/agentphone` for every call (`agentphone.voice_seconds`), whoever answered it.

### Answering a GPT-Live call in the cloud (dormant)

For a number routed to a SIP trunk (only with `BOPS_SIP_TRUNKS=1`). Bots take these calls only from
their owner (`incomingCall` in `lib/server/phone.ts`). From the user's last state upload: the bot
whose number was called (the same lookup as `calledBot`; no bot has it: `reject` 404); whether the
caller (From, else P-Asserted-Identity) is the owner comes from `lines.ts`. Anyone else is turned
away before the call connects (`reject` 403): nothing is said, nothing is kept and nobody is texted.

The owner's call is accepted, in the voice the app picked and kept for the bot (`bot.voice`), with
short instructions: you are <bot>, on a call with <owner>; the computer you work on is offline, so
you can't do tasks until it's back; what you can do then (the owner's apps the bot may use, each
account with read only or read & act, written as the app writes them, and where it's in Slack,
Telegram and Discord); that it's answering from Bops Cloud, where texts wait for the computer (and
Slack messages for a day), that Telegram keeps its messages a day and that Discord messages sent
meanwhile are missed (the Mac's Discord connection starts afresh), so anything to send it is a note
on this call or a text; be brief, take a note of anything they want done, then say goodbye.
Tools: `take_message({name, text, callback})` and `end_call()`. Over the sideband: answer the tool
calls, keep the transcript, hang up after `end_call` or 10 minutes. Then keep a `call` event for the
Mac (`CloudCallPayload`, `owner: true`), which turns it into a message in that bot's chat ("While
your Mac was away, you called: …").

### Slack

Bops' own Slack app (`slack/manifest.json`; at Orgo the "Bops" app, `A0C6UNXT54J`, which several
users in one workspace share for now) sends every workspace's events to one address,
`<public>/hooks/slack` (`slack/setup.mjs events` with `BOPS_PUBLIC_URL` set to the cloud's public
address). People connect it as a Composio Slack account (the `slackbot` toolkit) through Orgo's own
auth config for the app, with its redirect at `<public>/oauth/callback`, pinned in
`BOPS_COMPOSIO_AUTH_CONFIGS`.

Workspaces are kept apart (Slack itself names each account's workspace), but users who share one
workspace are not kept apart there, which is accepted for now: the cloud takes each Mac's word for
its channels, direct message and paired people, and anyone connected to the shared app can call
Slack's API with its bot token through Composio's proxy. Keeping them apart would take a check with
Slack before honoring a claim, and in the end a separate install (bot token) per user.

- `POST /hooks/slack`: Slack's v0 signature (HMAC-SHA256 of `"v0:{timestamp}:{raw body}"` with
  `BOPS_SLACK_SIGNING_SECRET`, as `v0=<hex>` in `X-Slack-Signature`, at most 5 minutes off, compared
  in constant time). `url_verification` is answered here. Everything else gets 200 at once and is
  handled after: Slack wants an answer within 3 seconds and turns an app's events off when most of
  an hour's deliveries fail, so a Mac being away is never a failure (never a 503; 404 only when the
  secret isn't set). An event is taken once per `event_id` (Slack sends it again when it didn't hear
  back). Only what the app acts on goes on: people's messages and mentions, not bots' own posts,
  edits, deletions or joins.
- **Who an event is for** comes from `bops.slack_links`, never from the workspace alone, and only
  within the event's own workspace (its `team_id`, or the installation's in `authorizations`, which
  differ only for a channel shared between workspaces): a channel message goes to the users with a
  bot in that channel; a direct message to the user it's with (`dm`), or from someone their bots
  are paired with (`owners`: they may have paired in a channel, so the Mac doesn't know that direct
  message yet); a direct message nobody has yet to the users whose bots wait for their pairing code
  (`pairing`), whose Macs check the code.
- Each of them: Mac connected, replay as `POST /api/channels/slack/events` (the raw body, Slack's
  headers) and wait up to 5 s for a 2xx; otherwise keep it (`slack`, deduped by `event_id`) for a
  day. Past that it's dropped (on the next connect, or when the cloud clears out old events), not
  answered late.
- `PUT /v1/slack/links` (Mac): `SlackLinksBody` in `protocol.ts`, every Slack account each time (one
  left out is forgotten). Each account must be the user's own (`bops.cloud_objects`). Its workspace
  and the app's bot user there come only from Slack: the cloud runs `auth.test` through that account
  itself (Composio's proxy, its own key) the first time it sees it, and keeps the answer (an account
  never changes workspace). Only the channels, the direct message, the paired people and pairing
  come from the Mac, and they count only within that workspace. Answers `SlackLinksResult`.

### Public pages

What Bops' front door (`edge/server.mjs`) served, now here, with nothing of any user's in them:

- `GET /connected?app=<name>&status=…`: where people land after connecting an app (the app's
  `callbackUrl` is `<public>/connected`). Every value from the address is escaped; the page's
  pictures are relative (`brand/bops-512.png`), so they stay under the public path's `/api`; a
  content security policy lets only its own style and script run.
- `GET /oauth/callback`: a 302 to `https://backend.composio.dev/api/v3/toolkits/auth/callback` with
  the query as it came. The query carries the sign-in's code: it's never logged.
- `GET /mascot/<name>.png|jpg` and `/brand/<name>.png`: fixed files in `cloud/public` (copied from
  `edge/public`), names of letters, digits and `-` only, `image/png` or `image/jpeg`. Slack shows
  them as each bot's `icon_url`.

### Live

What each bot of a workspace is doing right now (thinking, writing, speaking, working, idle), and a
nudge when the workspace changed, streamed to every signed-in device that watches it (`live.ts`,
`LiveEventIn` and `LiveEventOut` in `protocol.ts`). Nothing of it is saved: it's one hub in this
process's memory, keyed by account and workspace, and a restart starts it over.

- `GET /v1/live?ws=<workspace id>` (Orgo key as Bearer): Server-Sent Events, each one's `event:` its
  type and `data:` JSON. First a `snapshot` of the bots that aren't idle, then what the device missed
  since its `Last-Event-ID` when that's in the last 2 minutes and from this start (ids are
  `<boot>-<seq>`), else `reset` (it reads the state afresh). Events are kept for that only in a
  workspace watched now or within those 2 minutes, and 64 MB of them in all. A comment every 15
  seconds keeps it open through Caddy (`flush_interval -1`). 20 streams per account and 5000 in all;
  past that, 429, and the device goes on polling. A client that stops reading (256 KB behind) is cut
  off and comes back with its `Last-Event-ID`.
- `POST /v1/live { ws, events }`: up to 16 events in 4 KB, each checked to its exact shape:
  `mood { botId, chatId?, mood, ttl? }`, `session { id, botId, status, activity? }`,
  `routine { id, change }`, `call { botId, on }`. 120 events every 10 seconds per account, then
  429 `live_busy`. Only into the caller's own account; `X-Bops-Device`
  names the publisher (`by`), so a device can leave out its own. A mood lasts its ttl (15 seconds, at
  most 60) unless said again: one that runs out leaves the snapshot and an `idle` goes out.
- `state { hash | seq, by }` comes from the cloud itself: after a write of the user's state, to each
  workspace watched now or within 2 minutes whose part of it (the workspace, its bots, chats, threads, routines and watched
  screens) changed, `hash` the fingerprint of what its members are shown of it (see "Shared
  workspaces"); after messages are written, to their chats' workspaces,
  `seq` the newest. The usage ledger and each Mac's own settings are no workspace's, so they wake
  nobody.

Who may watch or publish goes through `canWatch` and `canPublish` alone: the account's own user, or
(watching only) a member of the workspace's Orgo project (see "Shared workspaces"). Live is for the
user's devices: a Cloud mode computer's runner never opens or publishes to it (`/v1/live` isn't a
computer route, so `server.ts` refuses its token first, and `lib/server/persist.ts` keeps "live" among
the Mac's loops); what its routines do reaches the devices through the "state" event its state writes
send. Streams are counted by who opened them, so members can't use up the owner's 20.

### Shared workspaces

Someone the owner added to a Bops workspace's Orgo project watches it from their own Bops
(`members.ts`, `ws-slice.ts`; `WsAccess` and `SharedWsState` in `protocol.ts`). The owner picks, per
person and per bot, None, Read or Write (`member-access.ts`, kept on the workspace as `memberAccess`):
Read watches, Write also acts (below), whatever their Orgo role. For each bot they were given they see
everything of it: all its chats, the owner's own messages there included, its threads with their notes
and results, its routines, its watched screens, what Needs you and its moods as they happen. A group
chat only when they were given every bot in it. Of a bot set to None, nothing. A message the owner
kept "between us" is no different here: that mark only keeps things out of the shared memory, so what
the owner wants kept from someone stays with a bot that person wasn't given. Never the owner's vault or
logins, keys or key names, Macs, usage, channels, connected accounts or settings, who else is in it or
what they may see, or anything of another workspace. A member's publish only goes into their own
account, and Bops Cloud never edits the owner's state for them: what a Write member does is carried out
by the owner's own Mac.

- Who may is orgo-web's to say, with the caller's own Orgo key: `GET /api/projects/<id>/bops-role`
  answers `{ role: owner | admin | member, ownerUserId, bopsWsId, name, joinedAt?, computerUse? }`, else 404.
  `computerUse` is the member's Use its computer, which orgo-web keeps (`project_members.bops_computer_use`,
  set by the owner's Mac: `PATCH /api/workspaces/<id>/members {memberId, bopsComputerUse}`) and Bops Cloud goes
  by (see "Chat through Bops Cloud"); left out by an orgo-web or a database from before it. Kept a minute per
  caller and project (a no 15 seconds). A project whose `bopsWsId` is null (an Orgo without per
  workspace projects, one "bops" project for all of them) is refused, 409 `not_shareable`.
- `GET /v1/live?project=<id>`: the owner's stream of that workspace (see "Live"). While it's open it
  asks orgo-web again every minute; once the answer is no, a `revoked` event goes out and it ends.
- `GET /v1/ws/<id>/state`: `SharedWsState`, what the member is shown (the bots they were given, an
  allow list of fields per kind) and the newest 200 messages of each of its chats, `hash` the same fingerprint the stream's
  `state` events carry, `seq` the newest message write in its chats. `?have=<hash>.<seq>`: only
  `{ unchanged: true }` when nothing changed; `?chat=<id>&before=<ms>&beforeId=<message id>`: one chat's
  older page, the messages before the oldest the reader has (its time and id: one in the same millisecond
  that comes before it is in the page; without `beforeId`, the ones before that millisecond).
- `POST /v1/internal/members-changed { projectId, userId }`, from orgo-web after a member is removed,
  leaves, has their role changed, or the project changes hands: signed as the plan notices are
  (`BOPS_CLOUD_PLAN_SECRET`, see "Plans"; 404 unset, 401 signed wrong). What was kept for them goes and
  their streams of it end (reconnecting asks orgo-web afresh), and what they did that still waits for
  the owner's Mac is dropped; 204.
- `POST /v1/ws/<id>/act { key, act }` (`MemberAct`), from a member with Write: say something in a chat
  (every bot in it at Write), reply in a thread, answer an ask, stop threads, or say there's nothing to
  add. 30 a minute (429 `slow_down`). orgo-web is asked afresh each time; the owner is refused
  (`own_workspace`), and so is anything not in the caller's own view (404) or of a bot at Read
  (403 `member_read_only`), worked out from the owner's state. An ask already answered or a thread
  already over is 409 `not_waiting`. Then it waits for the owner's Mac as a `member` event
  (`bops.cloud_pending`, dedupe `member:<user>:<key>`, ten minutes at most), and answers 202
  `{ ok, macOn }`. The Mac checks it again against its own state and does it as the owner's taps would,
  with the member named (`lib/server/member-acts.ts`). Runners never act for a member. In a workspace whose
  chat goes through Bops Cloud (next), a chat act is written here at once instead.

### Chat through Bops Cloud

A per workspace switch (`bops.chat_routing`) sends a workspace's chat through Bops Cloud (`turns.ts`;
protocol.ts "Chat through Bops Cloud"). It's set by the owner's Bops (`POST /v1/chat-routing
{ wsId, mode?: "mac" | "cloud" | "auto", allowHourly? }`, read with `GET /v1/chat-routing?ws=`; Settings,
General has the switch) or by Orgo's staff (`POST /v1/internal/chat-routing { userId, wsId, mode?, allowHourly?,
force? }`, signed as the plan notices are), and mirrored on the workspace in the owner's state
(`Workspace.chatOn`: "cloud", or "mac" when someone chose the Mac; `chatAuto` while Bops Cloud may move it;
`chatAutoOff` where the switch shows but `mode: "auto"` is refused for the owner, so Settings says it can't come back on),
which the owner's Mac and the runner set up go by; Bops Cloud puts the mirror back on every owner write, and
one whose save lacked it gets one more version, Bops Cloud's, so it reads it. Turning it on waits for a Bops at
`CLOUD_CHAT_MIN_VERSION` or newer (the asking Bops's version, or for staff the last Mac the account said: a
computer's runner never counts; 409 `chat_needs_update`; staff may `force` once they checked every Mac).

**By itself** (`autoRoute`, `BOPS_CHAT_AUTO`: unset or "off" nothing, "on" everyone, a comma list of Orgo user
ids a canary, "revert" moves back at start everything it moved). A workspace nobody chose for (no row, or
`set_by` NULL, "auto" or "auto-held") goes through Bops Cloud once the owner's last Mac has the switch
(`CHAT_AUTO_MIN_VERSION`, so the owner can always choose the Mac again) and
every computer its bots work on has a runner the Mac set up and saw running (`AppState.runners`, not failed,
not found down) at the minimum, which connected to `/v1/runner/live` at that version since Bops Cloud started
and since that computer last couldn't answer (`set_by` "auto", `allow_hourly` false). It's looked at when a
runner connects, when the owner's state is written, and when a turn can't be answered. It goes back to the Mac
whenever its bots have no computer, a runner is missing, failed or being stopped, the computer is found down,
or a turn ended for want of its computer (a wake refused, no runner, too late while no runner listened): never
because a runner just went quiet, as computers nap, nor for a turn that ran out of time waiting behind a longer
answer in its chat. Turns still owed to its computers go with it, in the same write: a member's message is
handed to the Mac to answer (a stored `member` event), the owner's own ends with a note to send it again. A wake refused (billed by the hour and not let, stopped, deleted, paused, out of
Free hours or credit) holds it on the Mac a day ("auto-held"). A choice the owner or staff made (`set_by`
"owner" or "staff") is never moved, either way; the owner's `mode: "auto"` gives it back (where moves are off
for them it's refused, 409 `chat_auto_off`, and the row stays), and `allowHourly` alone chooses nothing. Members' messages in a workspace that may move
are written here first and handed to the Mac (stored), and whether a computer answers is decided under the
owner's lock, so no move drops one. Not covered: group chats (the Mac's), bots in browsers on the Mac or
routines on This Mac (no runner), a shared workspace where orgo-web refuses identity or the computer came with
a key.

Then:

- **Every message someone says there is written here first.** A member's chat act, and the owner's own
  message from their Bops (`POST /v1/chats/<chatId>/send { key, text, replyTo? }`, a one bot chat whose bot
  works on a computer; else 409 `chat_not_in_cloud` and their Bops answers it as before). Under the owner's
  row lock it's checked again on the state as it is (a member: Write on the bot in their view now), written
  once by its key (`msg_m_<user>_<key>`, `msg_o_<key>`; a retry is the same message; an id that's someone
  else's 409 `message_taken`), with the member's stamp as orgo-web vouched for them. An orgo-web notice for
  them that lands meanwhile takes it back. Every viewer hears it on the stream they watch.
- **Its answer is owed to the bot's computer** (`bops.chat_turns`) when the owner let the member Use its
  computer (the owner always may). That's orgo-web's `computerUse` from bops-role, asked afresh for the act,
  unless the owner's state has it turned off for them (`MemberAccess.computer: "none"`; the owner's Mac turns
  it off in orgo-web first, so this only covers the moment before orgo-web's notice); from an orgo-web that
  doesn't send it, the owner's state alone (`ws-slice.ts` computerUseOf). orgo-web's answer goes with the turn
  (`member.computerUse`), and its claim, beats, pause and resume go by it; orgo-web turning it off sends its
  members-changed notice, which ends that member's open turns as a removal does. Without it the message stays with a note in the chat ("Tara hasn't let
  Wren use Max's computer, so Max won't answer this."), marked on their stamp (`member.noUse`, so a later turn
  reads it as said, never as what to do), and nothing is woken or run. Without it a member also can't tell a
  thread on a bot's computer more, say there's nothing to add, fold it up, or answer an ask that lets work
  there go on (403 `member_no_computer`); Stop still goes. Bots with no computer answer as before. A group, or a bot with no
  computer or set to work on the owner's Mac, stays the owner's Mac's to answer: the member's message is
  handed to it written already (a `member` event with `stored`, kept a day), and while the Mac is away the
  chat says so.
- **The runner answers.** `GET /v1/runner/live` (a computer's runner only) gives it `turn` events for its own
  device, `turn-cancel` and `state`. It claims a turn (`POST /v1/runner/turns/<id>/claim`: only its own
  device's, only the oldest of a chat while none of that chat runs, the member and where the bot works
  checked again; 409 `busy` or `taken`, 410 `over`), gets Bops Cloud's clock to stamp by, beats every 30
  seconds (`/beat { phase }`, "tools" once it did something that can't be done twice; only a claimed turn;
  409 when it isn't its any more, or its member lost Write or Use its computer) and ends (`/done { state:
  done | paused | failed, approvalId?, react?, note? }`). A paused turn goes on only through `/resume {
  approvalId }`: the OK its pause named, on the runner that paused it, while its member still may (else 409
  and the turn ends); the runner tags the OK request with the turn (`AskResume.cloudTurn`), so it never runs
  the approved action outside its turn, and needs nothing kept in memory across a restart. A row it writes
  carrying a turn's id is taken only while its device holds or last held that turn, and never before the
  message's time. Its tapback on the message is written by Bops Cloud. A runner whose root someone else
  has could still leave the tag off a bot row it may write: the turn fence holds honest runners only.
- **No runner listening**: its computer is woken (`POST <orgo>/api/internal/bops/wake`, signed with
  `BOPS_CLOUD_WAKE_SECRET`; unset, nothing is woken), one wake at a time per computer however many turns
  wait, and the turns go to the runner as it connects. A computer billed by the hour is woken only when the
  owner allowed it (`allowHourly`). Stopped, deleted, out of Free hours or AI credit, billed by the hour
  and not allowed: its turns end with a note saying so. A computer up after a wake with no runner within 3
  minutes, or a runner from before 0.0.55, has orgo-web put the keeper on the computer (`runner-boot.ts`,
  `BOPS_RUNNER_BOOT=on` only).
- **A runner that goes quiet** (its lease of 90 seconds runs out): owed again before it did anything that
  can't be done twice (3 tries), unless its answer is written already (then done: never answered twice),
  else ended with a note to send it again, never run twice. Owed past its deadline (10 minutes): ended with
  a note that the computer didn't wake in time. A turn owed a while to a runner that listens is offered
  again. orgo-web saying the computer runs while no runner connects for 12 tries (a runner from before this
  build): ended with a note that the owner's Mac must open the updated Bops once. Paused for an OK: no
  lease, a day to be answered, and it doesn't hold its chat meanwhile. A member removed (`members-changed`),
  or their access changed in the owner's state (each owner write checks the open turns of members): their
  turns that may no longer run end, running or paused, and a runner holding one hears `turn-cancel`.
- **Viewers** hear a `turn` event (owed, waking, thinking, paused, done, failed with its note) and the bot
  thinking while it's owed or running, held to each member's scope like every other event. Nothing of it
  goes in the message's row.

### The bot's browser

The page in front of the Chrome of the screen a bot's task holds, live in a tab beside the chat
(`components/app/bot-browser.tsx`), for the owner and for a member the owner gave Write on that bot and Use its
computer (`browser.ts`; the wire is `protocol.ts` "The bot's browser"). Bops Cloud relays and keeps nothing.

- `WS /v1/browser/runner`: the runner on the bot's computer (`lib/browser-relay.ts`, started by
  `lib/server/browser-runner.ts`), signed in as its computer, one per computer. It's told who watches each of its
  bots (`watch`) and what they ask (`take`, `release`, `input`), and sends frames (a CDP screencast, JPEG), the page's
  address and title, who has control, the bot's clicks, and refusals, each for the bots whose viewers see that screen.
  It captures only while someone watches, and stops 5 seconds after the last one leaves.
- `GET /v1/browser/watch?bot=<id>[&project=<Orgo workspace>]`: a viewer's server-sent events. Only the owner, or a
  member with Write on that bot and Use its computer as orgo-web and the owner's state say it now (the check a
  member's chat turn on the computer goes by); 403 `browser_needs_write` or `browser_needs_computer` with the words
  to show, 404 for a workspace or bot they don't see, 409 for a bot with no computer. Checked again every minute
  while it's open, and ended by orgo-web's notice that their access changed.
- `POST /v1/browser/act { bot, project?, act: take | release | input, method?, params? }`: checked the same way, 409
  when the bot's computer isn't connected. Input is one of six CDP methods (`BROWSER_METHODS`: mouse, key, text,
  navigate, reload, back); the runner checks each one's parameters again (only http and https pages), holds who has
  control (one person at a time), and refuses anyone else's input. While someone has control, the runner's own
  takeover pauses the thread on that screen, and Hand back carries it on.

## The app's state

The Mac app keeps no state of its own: signed in, its state is the user's here, and signing in on
another account shows only that account's (`state.ts`, `lib/server/persist-cloud.ts`). It's two
parts: every chat message is a row of `chat_messages` (`json` null: removed, kept 30 days so the
user's other Macs hear of it, then swept hourly), and the rest is one blob in `app_state.state`.

- `GET /v1/state`: `{ version, seq, protocol, writer, state }`, the blob without messages; 404 (with
  `version` and `seq`) when there's none yet. `GET /v1/state/head`: `{ version, seq, writer }`.
- `PUT /v1/state` `{ base, state }`: written only over `base` (0 makes the first); the new
  `{ version }`, or 409 `state_conflict` with what's there now, for the Mac to merge
  (`lib/server/state-merge.ts`) and write again. `version` is the cloud's count.
- `GET /v1/messages?after=<seq>&limit=<n>`: what changed after a seq, oldest first (`after=0`: the
  live ones), `{ messages: [{ id, seq, json }], seq, more }`. `POST /v1/messages`
  `{ upsert, remove }` in one transaction, `{ seq }`. 256 KB a message, 20 MB a batch.
- `POST /v1/state/backups`: a copy of the whole state, messages in, before "Start over". Kept 30 days,
  and only the newest 5 per user (`BACKUP_KEEP_DAYS`, `BACKUPS_PER_USER`; swept hourly).

Every call names its user (`X-Bops-User`, which must be the key's: else 409 `wrong_user`), the
protocol (`X-Bops-Protocol: 2`) and the Mac (`X-Bops-Device`). After a write the user's connected Mac
gets a `state` frame and reads what changed, a device watching a workspace whose part changed gets a
live `state` event (see "Live"), and the others look at the head every 30 seconds. Builds
from before still `PUT /v1/state { version, state }` their whole state as a backup (its messages
become rows) and `GET` it back with the messages in, until a newer build writes for the user
(`protocol` 2): then the old upload is refused (426).

Each app also says which state it may be given, `X-Bops-State-Level: 3` or more from 0.0.29 on (4 once
routines may run on a cloud runner, a Bops on one of the bots' computers; with every call and the tunnel,
`lib/server/app-version.ts`; none counts as 2), and a write keeps the highest in
`protocol`. Once that's above an app's, every one of the calls above from it but the copy before
"Start over" is refused (426 `state_too_new`), reads, merges and writes alike, and so is its tunnel
(one it's on then is closed as replaced); its notices say to update. The copy is made from what's
here and none of it goes back, and that Mac's Start over goes up once it's updated.
0.0.28 runs a routine that runs every so often or before meetings over and over (its `nextRun` throws
after the task started), a monthly one daily, and lists a bot with an app it has no access to as able
to use it, and one before level 4 runs every routine itself, a runner's too. What such a Mac changes
meanwhile waits on it (`unsent-state.json`) and goes up merged once it's updated; a newer app that's
still open when it's refused stops its routines until then (`lib/server/persist-cloud.ts` tooNew). One
before level 4 doesn't stop them, so once one at level 4 wrote the user's state it's refused `/proxy/…`
too (426 `state_too_new`, the state's level read again at most every minute: `state.ts` behindState),
and the runs it would make a second time fail. A call says its level, or only its version (0.0.29's
OpenAI and treg calls: below 0.0.30 is before level 4). A user whose Macs are all older is never marked: nothing changes for them.

## The main bot's chat from the phone

Bops for iPhone (sign-in, the main bot's chat, settings) talks to the main bot through three routes
(`agent.ts`, with `agent-prompt.ts` and `honcho.ts`). The cloud answers every message sent from the
phone itself, so each one has exactly one answerer: a Mac never answers a message it reads from the
cloud (only its own chat, calls, texts and channels start a turn there). It answers whenever the
phone has a connection, whether the Mac is awake, asleep, closed, on an old build or not there at
all, and nothing changes on the Mac: it shows both messages in the main bot's chat and reads them as
history on its next turn.

Every call carries the user's Orgo key as Bearer, `X-Bops-User` (the key's user, else 409
`wrong_user`), `X-Bops-Client: ios`, `X-Bops-Version` (the iPhone app's own; see "Which app"),
`X-Bops-Device: ios-<uuid>` and `X-Bops-Timezone` (IANA; UTC when it's missing or not one); a
message carries `X-Bops-Memory: on` once the user allowed memory (below). Bodies are camelCase JSON
(`protocol.ts`: `AgentInfo`, `PhoneMessage`, `PhoneMessagesPage`, `AgentSendBody`). The phone only
polls with short requests: never `/v1/session`, `/v1/connect` (refused: the tunnel is one per user,
and a phone there would drop the user's Mac), `PUT /v1/state` or `POST /v1/messages`.

- `GET /v1/agent`: the main bot (the default workspace's main bot, else the first workspace's, else
  any main bot), its chat `bot:<id>`, the user's name (Settings → You, else their Orgo name), the
  newest message `seq` and whether a turn is `working`. A user with no state (they never used Bops on
  a Mac) gets Boppy (`isDefault`), as a new Mac install makes it, so the chat joins up if they install
  it later: the cloud keeps their chat but saves no state of its own for them. `picture` is every main
  bot's mascot, `<public>/mascot/main-0A0A0A.png`.
- `GET /v1/agent/messages?chatId=bot:<id>`, oldest first:
  - `afterSeq=<seq>`: what changed in the chat after the cursor, removals too (`{id, seq, removed:
    true}`), from every chat's rows as `GET /v1/messages` reads them (limit 200, at most 500): `seq` is
    the last row looked at, past other chats' rows too, and `more` says to ask again now. A removal is
    kept 30 days, then swept for good (each user's highest seq swept is kept, `app_state.swept_seq`):
    a cursor from before it can't hear of that removal, so the answer is the newest page instead, with
    `reset: true`, and the phone drops its copy of the chat for it. The newest `seq` is never below the
    one swept, so a cursor from there never starts over.
  - `beforeAt=<ms>`: the chat's older messages (limit 50, at most 100), `more` while there are older
    ones. Such a page leaves the cursor alone (`seq` 0).
  - Neither: the newest messages (limit 50, at most 100), and the user's newest `seq`, read before the
    rows, as the cursor.
  - `working` is read before the rows: a turn writes its answer before it ends, so the page that first
    says it ended has the answer, or an earlier one did.

  Each row goes out as the phone shows it, never as it's kept: what the user and the bots said (`via`
  "text" for the bot's number, "email" for the user's own email, or Slack, Telegram, Discord;
  `taskId` on a task's result, which a newer result of the same task replaces; `photos`, a count, as
  pictures aren't sent; `answers` and `options` on the cloud's answer only, as a Mac bot's question
  waits on the Mac, where its tools are), and a short `note` for a call ("Call, 2 min"; someone else's
  that left a message: "Call from +1…, 2 min. Left a message (Dana): …"), someone else's email or
  text ("Email from Dana: Quote", a text's first 140 characters) and a fact remembered. An app's
  answer and the app's own lines aren't sent. A bot's words lose what the Mac wrote for itself: the
  sentences and links that send the user to buy (the Mac's "Upgrade in Settings…", "Upgrade to Max in
  Settings.", links to Orgo's plan and usage pages), as Bops for iPhone sells nothing (App Store 3.1.1
  and 3.1.3(f)); and a link to one of the Mac's own pages or files (`[Title](/api/pages/…)`), which
  can't open on the phone, keeps its words, marked "(on your Mac)".
- `POST /v1/agent/messages {id, chatId, text}`: `id` is the phone's own (`msg_ios_<uuid>`), the same on
  every retry. In order:
  - 400 for a bad id or chat, no text, or an id a message of another kind has; 413 past 8,000 characters.
  - A message already answered: 200 `{message, reply}`, whatever else is going on. One its turn is
    still answering (the first 202 was lost on the way): 202 `{message, working: true}` again.
  - 409 `agent_changed` when `chatId` isn't the main bot's chat now; 503 when this cloud has no OpenAI
    key; 409 `agent_busy` while a turn answers another of the user's messages (one at a time per
    user, from any phone).
  - 429 `slow_down` past 20 sends a minute (`bops.cloud_limits`, `agent:send:<user>`), then 402
    `ai_credit_empty` with no AI credit left, in the phone's own shape: no `upgrade` and no words about
    upgrading, as the phone offers no way to buy. Nothing is written for any of these.
  - Then the message is written into the chat, `{id, chatId, role: "user", text, at, sentFrom:
    "iphone"}`, the user's connected Mac gets a `state` frame, and the answer is 202 `{message,
    working: true}`. A message sent before and never answered (its turn failed, or the cloud
    restarted) is answered again from the row it has, never written twice.

A turn runs on after the request, so it finishes if the phone goes away. It's one Responses call
(`BOPS_AGENT_MODEL`, low reasoning, not stored, at most 2,000 output tokens, no tools, 60 s). Its
instructions are the Mac's `persona()` for the main bot, ported (`agent-prompt.ts`): who it is and
who it works for (with what they wrote about themselves), how every bot writes and asks and what
Bops is (the Mac's own words: `cloud/style.ts`, which `lib/server/style.ts` re-exports), how it's
reached, its team, and that it's answering on the iPhone, where it can talk, answer questions, plan
and write drafts but can't start tasks, use a computer or the user's apps, make pictures, or send
email or texts, and says so (that Bops on their Mac can, or, for a user with no Mac, that Bops on a
Mac can). It's also told what Bops for iPhone has (this one chat, and Settings with the plan and AI
credit left), never to tell the user to upgrade or buy, or where (they can see their plan in
Settings), and to use a short numbered list where it would draw an ASCII diagram on a Mac. Its input
is the Mac's `history()`, ported: the chat's last 24 to 31 messages (a start that moves 8 at a time,
for OpenAI's prompt cache), text only, emails and other people's texts marked as information, then a
note with the time where the user is, the bot's tasks under way in the last state upload (titles and
statuses only) and, with Honcho set up and the user's say-so (below), its memory. The answer, its
`Options:` line taken out as `options`, is written into the chat as `{id: "msg_cloud_<uuid>",
chatId, role: "bot", botId, text, at, answers: <the message's id>, options?}` (the Mac gets a
`state` frame, and keeps both new fields without reading either). Its tokens are paid from AI credit
and counted for the bot (`openai.tokens`, source `iphone`), whether or not the answer was written.
On any failure nothing is written, one log line says why (a status, never what was said), and the
phone, seeing the turn end without an answer, offers Try again. Turns live in this process's memory:
a restart mid-turn loses that turn the same way.

Memory (`honcho.ts`, with `HONCHO_API_KEY` set), only for a message sent with `X-Bops-Memory: on`:
Honcho is another company's AI, so the phone sends it only once the user allowed it in a notice that
names Honcho (App Store 5.1.2(i)). Without it, nothing is read from or saved to Honcho. It's the
bank the user's bots use on their Mac for the bot's workspace (its own binding, else `<prefix>-bops`
for the default workspace), always under the user's prefix. Before the turn, one read within 2.5 s
(the user's card and what Honcho learned that matters for the message), private-looking lines left
out by the Mac's patterns (its second check, Jev, isn't here). After it, the message and the answer
go into the chat's session (`bops-chat-bot-<id>`, as the Mac names it) without waiting, unless the
user asks to keep it from someone ("don't tell Sam"), counted as `honcho.calls` (route `messages`).
The Mac's auto-remember ("Remembered: …") isn't here.

No usage events go out for anything the phone's calls do, the turn included (see "Usage events").

## Usage events

With `BOPS_TELEMETRY=1` (`analytics.ts`), the cloud sends Orgo's PostHog project (the one orgo.ai
uses, at `https://us.i.posthog.com`) what only it knows: a new Bops user (`bops_signup_completed`), a
plan change (`bops_plan_changed`), AI credit running out (`bops_ai_credit_ran_out`), a phone number
or a mail address set up (`bops_phone_number_added`, `bops_email_address_claimed`), an owner contact
verified (`bops_owner_contact_verified`), and unexpected 500s on a signed-in user's call
(`$exception`: the error's type and where in Bops' code, never its message; a public route's stay in
the log). Each event is the Orgo user id (the person orgo.ai identifies) plus enums and counts, and
every one, with its properties, is listed in `cloud/analytics-rules.ts`, which drops anything else
before it leaves. Never message, mail or call content, names, numbers or addresses.

Nothing is sent for a user whose state has `analyticsOff` (Settings → You → Share usage data; read
from `app_state` and kept 10 minutes, forgotten at each state upload), or for anything a call marked
`x-bops-telemetry: off` does (an app whose Mac sends none: `BOPS_TELEMETRY=0`, `DO_NOT_TRACK=1`, a
development build), or for anything a call from Bops for iPhone does (`x-bops-client: ios`), its
500s included: the iPhone app collects no usage data, and its App Store privacy answers say so.
Events the cloud sees on its own, outside any call from the app (AI credit running out from a text,
a call or reconcile; a plan notice from orgo-web; a number the plan set up), carry no such header:
only `analyticsOff` stops them. A send PostHog can't take is dropped with one log line every 10
minutes at most. `BOPS_UPSTREAM_POSTHOG` points it at a fake server in tests. Events are flushed on
SIGTERM, before the server closes.

## Data

`db/migrations/0004_cloud.sql`: `cloud_accounts`, `cloud_agents`, `cloud_numbers`, `cloud_objects`,
`cloud_pending`, `cloud_usage`, `cloud_limits`, next to `app_state` (each user's state) and
`owner_phones`/`owner_emails` from before. `0005_slack_links.sql`: `slack_links` (who gets each
Slack event) and `cloud_pending.expires_at` (what may wait only so long). `0006_phone_lines.sql`:
`phone_lines` (who owns each number). `0007_ai_credit.sql`: `cloud_usage.cost_micros` (what each use
cost Orgo) and `cloud_objects.model` (an agent session's model). The AI credit itself is orgo-web's
(see "AI credit"). `0008_plans.sql`: `plans` (each user's tier as orgo-web last said), the status of
each line (`phone_lines.status`, `checked_at`, `problem`, `plan`, `agent_id`, `paused_at`),
`mail_inboxes` (a plan's inboxes, the same statuses) and `mail_handles` (see "Mail handles").
`0009_usage.sql`: `cloud_objects.bot_id`, `used_at`, `checked_at`, `settled_at` (an agent session's
bot, and when its turns were last read back) and an index to find a use by its `ref` (see "What's counted").
`0010_chat_messages.sql`: `chat_messages` (each chat message its own row, moved out of the state
blobs), `app_state.protocol` and `app_state.writer` (see "The app's state"). `0013_ios_client.sql`:
`cloud_accounts.ios_version` and `ios_seen_at` and `app_policy.ios_block_below` (see "Which app"),
`chat_messages_answers`, the index that finds the cloud's answer to a message from the phone, and
`app_state.swept_seq`, each user's highest seq of removed messages swept for good (see "The main
bot's chat from the phone"). `0014_deleted_users.sql`: `deleted_users` (who was deleted lately) and
`mail_handles.user_id` nullable, a deleted user's handles kept nobody's (see "Deleting a user").

What's kept, and for how long: a user's rows as long as they use Bops, all of them deleted when they
delete their Orgo account (see "Deleting a user"), but for their mail handles, kept for good and
nobody's. Within that: a removed message's row 30 days (`REMOVED_KEEP_DAYS`), a copy before Start
over 30 days and the newest 5 (`BACKUP_KEEP_DAYS`, `BACKUPS_PER_USER`), an event for the Mac until
it's taken (texts and calls), a day (Slack), and a week once delivered, a plan's paused number and
inbox 30 days before they're given back, a code's hold 10 minutes and rate counts a few hours, and a
deleted user's tombstone 3 days after the last delete (`DELETED_KEEP_DAYS`), or until it's undone. The hourly sweeps
(`state.ts startStateSweeps`, `plans.ts`, `tunnel.ts`, `verify.ts`) do the rest.

## Code layout

| File | What |
|---|---|
| `server.ts` | puts the routes together, HTTP + upgrades, start and stop |
| `config.ts`, `http.ts`, `auth.ts`, `crypto.ts`, `db.ts` | shared pieces |
| `computer-scope.ts` | what a computer's runner may touch of its user's Bops: its bots, their chats, accounts, inboxes, lines and banks, and what of the state it may write (the app imports it too) |
| `protocol.ts` | what the cloud and the app say to each other (both import it) |
| `session.ts`, `proxy.ts`, `verify.ts`, `usage.ts`, `reconcile.ts` | 1 and 2: setup, the proxies, codes, metering, agent turns read back |
| `pricing.ts`, `credit.ts` | what each use costs, and the AI credit it's paid from (the gate) |
| `plans.ts`, `provision.ts`, `handles.ts` | each user's plan and what it brings the main bot (a number, an inbox), and each workspace's mail handle |
| `ops.ts` | each user's bot number and email for Orgo's staff page (signed, read only) |
| `delete-user.ts` | a user who deleted their Orgo account: everything of theirs deleted, here and at the providers, and the tombstone's undo (signed) |
| `tunnel.ts`, `hooks.ts`, `slack.ts`, `state.ts` | 3: the tunnel, webhooks, Slack, state |
| `live.ts` | what each bot is doing right now, streamed to the user's devices (in memory only) |
| `turns.ts` | chat through Bops Cloud: messages written here first, their answers owed to the bots' computers, the runners' stream, waking |
| `runner-boot.ts` | asking orgo-web to put the keeper on a bot's computer that never got one (`POST <orgo>/api/internal/bops/runner-boot`, signed with `BOPS_CLOUD_BOOT_SECRET`; only with `BOPS_RUNNER_BOOT=on`, for a computer of one workspace where `cloudSelf` holds, no keeper asking within 24 hours, its runner not kept down by the owner's Mac, and on a computer someone else can use only for a runner the Mac would keep there, at most once in 6 hours, or 15 minutes after an ask orgo-web gave no final answer to): a runner from before 0.0.55 connecting, or a computer up after a wake with no runner within 3 minutes |
| `runner-release.ts` | the signed runner releases (bops.bot/download/runner/latest.json, read every 10 minutes and checked against the release keys built in): a runner's version is kept only up to the newest, and the owner's record of a runner written only for one of them (`turns.ts recordRunner`) |
| `browser.ts` | the bot's browser: the runner's socket, each viewer's stream, take over and input, and who may (in memory only) |
| `lines.ts`, `voice.ts`, `calls.ts` | 4: who owns each line, a call's turns answered here, GPT-Live calls (dormant) |
| `agent.ts`, `agent-prompt.ts`, `honcho.ts` | 5: the main bot's chat from the phone, what the bot is told there, and its memory |
| `style.ts` | how every bot writes and asks, and what Bops is: the words the Mac's bots and the cloud's share (the app imports it too) |
| `pages.ts`, `public/` | the public pages and pictures (`/connected`, `/oauth/callback`, `/mascot`, `/brand`) |
| `test/` | `node --test`, fake upstreams on localhost, a throwaway Postgres schema |

## The app's side

`lib/server/cloud.ts` and friends (see the comments there): when the app is signed in with Orgo and
not self-hosted, every service call goes through the cloud, the tunnel stays open while the app
runs, and the app's state lives here (`lib/server/persist-cloud.ts`, see "The app's state"). For Slack in cloud mode the app
takes `CloudSession.slack` as its own Slack app being set up, accepts the replayed
`/api/channels/slack/events` from its tunnel (and handles a waiting `slack` event the same way),
and never subscribes to Composio's triggers. It sends its Slack links to `PUT /v1/slack/links`
whenever its channels, pairing or paired people change: `owners` are the Slack user ids its bots
are paired with, and it records a direct message's channel as `dm` only when the message is from
one of them or carries the right pairing code, never a stranger's. It matches a Slack event to its
links by the envelope's `team_id` or any `authorizations[].team_id`, as the cloud does (`teamsOf`
in `slack.ts`), so a message in a channel shared with another workspace isn't dropped. Telegram and
Discord stay on the Mac (their tokens are in its Keychain).

Live on the Mac (`lib/server/live.ts`, `live-core.ts`; see "Live"): while signed in it publishes what
its own bots are doing (typing or asking in a chat is thinking, a thread this Mac runs is working, the
user's call is speaking) when that changes and every 5 seconds while it holds, idle when it ends, and
its threads, routines and calls; and it keeps one stream open for the workspace the user is in. A
`state` from another device or a `reset` reads the state at once; the other devices' moods go to the
window (`liveMoods` in what `/api/state` answers, never saved). Dropped, the stream comes back after 1,
2, 4… seconds up to a minute with jitter, a cloud without Live is asked every 15 minutes, and the
30 second look at the head goes on as before. A sign-out, another account's sign-in, or quitting closes it.

For calls, the app answers each turn the cloud replays (`lib/server/phone-voice.ts`, as JSON: the
cloud speaks the filler) and follows `x-bops-caller` for who's calling or texting, never its own
list. It routes each number's calls to its agent when it makes or assigns one, puts back any that
isn't at each start, tells the cloud each line's bot (`PUT /v1/phone/lines`), and shows whose phone
a line is linked to (`lib/server/phone-lines.ts`, `components/app/line-link.tsx`).

For plans, the app takes a `plan` event into its state as if it had made the number and inbox itself
(`lib/server/cloud-plan.ts`; paused ones are shown as paused, and a paused inbox isn't read), makes
new inboxes on the workspace's claimed handle (`lib/server/mail.ts`), and asks for the handle the
first time a workspace gets email, or offers to change one Bops picked (`components/app/mail-address.tsx`).
