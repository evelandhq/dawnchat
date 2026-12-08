# Eve protocol integration

Dawn uses Eve's **1.9.0** client and requires Agent deployments running
**Eve 1.0 or newer**, which send session stream version 27. An Agent on an
earlier Eve sends version 26 or older, which the 1.9 client rejects: the proxy
answers its stream with `422 unsupported_eve_version` (see
[Delivery identity and deployment upgrades](#delivery-identity-and-deployment-upgrades)).
Stored transcripts from stream versions 24 to 26 remain readable; that does
not make an older live deployment compatible with the current client.

Eveland's platform support window is broader than its Playground or Dawn chat
support. A deployment Eveland still accepts on any Eve 0.x release must be
rebuilt with Eve 1.0 or newer before Dawn can chat with it.

## Agent requirements

An Agent connection must expose the standard Eve HTTP API below its configured
base URL, including:

- `GET /eve/v1/health`
- `GET /eve/v1/info`
- `POST /eve/v1/session`
- continuation (messages and interaction answers), streaming, and
  cancellation routes below `/eve/v1/session/:sessionId`

Eveland-managed Agents come from the Identity Catalog. The manual registration
form is for external Agents and supports no authentication, bearer
authentication, or a custom header.

## Session and stream flow

Each chat has a same-origin proxy rooted at
`/api/chats/:chatId/agent/eve/v1/session`. The proxy resolves the chat and Agent
server-side, applies only the authorized credential for that connection, and
forwards the Eve request. Browser callers never choose an arbitrary upstream
URL for an existing chat.

The first turn creates a durable Eve session. Later turns continue it using the
stored `sessionId` and `streamIndex`; obsolete stored tokens are ignored. If the
remote durable session is deleted, locally persisted display events do not
reconstruct its model context.

### Expired sessions and replacement

An Eve session on Eveland is pinned to the Deployment that created it, and
Eveland stops routing to it once its idle TTL passes (24 hours for the
Playground, 7 days for API callers such as Dawn): a follow-up then answers
`410 session_expired`. The proxy records the session as ended, exactly as it
does for Eve's own `session_not_active`, and forwards the 410; the thread
asks for a re-read, which hands it a store without a session, and the next
send creates one in its place. Because that create replaces an ended session,
the proxy carries the earlier conversation into its first message as a
leading text part fenced by `[dawn:handoff]` / `[/dawn:handoff]` (newest 20
turns within 12,000 characters; see `src/eve/session-handoff.ts`). Each
assistant line is the turn's whole reply: the text parts its `turn.settled`
names, in order. Eve keeps
that part in the session's durable history, so later turns still see it; the
proxy strips it from the echoed `delivery.consumed` before persisting or
forwarding, so the transcript shows only what the user typed. `clientContext`
is not used for this because it is one-turn context and never enters durable
history.

A session can also be stranded. Eve 0.76.1 and later refuse a session whose
owning workflow run another eve version built, which on Eveland is every
session started before its Agent was rebuilt on a new eve version: a
follow-up, an input response, or the live stream answers
`409 session_stranded`, and the session can never run again. Eve's
`410 session_expired` on the stream route means the session's history passed
its retention. The proxy treats both like the expired continuation above: it
records the session as ended, forwards the refusal unchanged rather than as a
502, and the browser's re-read leads to a replacement session carrying the
handoff. A stranded session gets none of the activation retries below.

Eve numbers turns and deliveries per session, so a replacement session's
`turn_1` could collide with the first session's. Only the live session's
events reach the Eve store in the browser. The server renders every earlier
session into messages itself and scopes their ids as `<sessionId>:<id>`
(see `src/eve/chat-history.ts`), so ids from two sessions never meet.

Eve can briefly reject a normal follow-up with
`session_not_active` while the session becomes ready. Dawn retries that message
three times with the same 250/500/1000 ms backoff as Eve's client. HITL
responses are not retried because replaying an answer can change its meaning
after Eve has begun processing it.

Ordinary messages use `turnPolicy: "queue"`. A queued message's **Steer** action
explicitly selects `turnPolicy: "steer"`, cancelling and replacing the active
turn.

A queued message keeps the `{ sessionId, deliveryId }` Eve returned when it
accepted it, in the queue's session storage too. The row leaves the queue when
Eve consumes that delivery (`delivery.consumed`), and turns into a retry when
Eve refuses it (`delivery.settled` with `refused` or `failed`) or the session
ends first. Neither another turn settling nor a message with the same text
removes it. A row restored after a reload that names an accepted delivery is
followed, never sent again.

A turn that settles inside a catch-up read, such as a fast reply, does not
reach Eve's `onFinish`. The thread counts settled turns as well, so the chat
list refreshes and the queue drains either way. A live `session.ended` asks
for a re-read, which brings the chat's new status. Stop is the other deliberate interruption mechanism: Eve's client names
the running turn (waiting for its `turn.started` when the send is still in
flight), posts `{ turnId }` to the cancellation route, and stays attached until
the turn settles. Eve 1.x answers the cancel as a control delivery,
`{ sessionId, deliveryId }`. Stop cancels the active turn only; Eve background
tasks continue independently.

## Ambiguous session creation

Eve persists a session's workflow before it waits for the Agent's command
hook, so a create can answer with a generic 500 — or never answer at all —
while the queued workflow still runs. Dawn treats a 5xx, a request timeout,
and a broken connection as an unknown outcome rather than proof that no
session exists. The chat is marked unconfirmed before the request leaves, so
even a handler that dies mid-flight leaves the mark behind, and it keeps its
initial message. Nothing resends that message on its own: a mount, a React
StrictMode remount, and a refresh all leave the composer closed behind an
explicit **Retry message**.

Only a refusal the Agent issued itself — any 4xx — proves the attempt it
refused created nothing, and that proof reaches exactly as far as that
attempt: it clears the mark the attempt set, and the chat then reads as an
ordinary failed send with its composer open again. A retry that finds a mark
an earlier, unanswered attempt left inherits it rather than restarting it,
and a refusal of the retry leaves it in place — the first request may still
have started a session, and only a committed session settles that. A 401 is
the Eveland challenge described in
[Authentication and identity](authentication.md): it refuses the attempt
before any session work, so it settles the attempt's own mark, but records no
failure, since the Caller Token retry is the answer to it. The same rule
decides both what the proxy records and what the browser shows, from one
shared definition of which statuses are ambiguous. A create the proxy could
not even record — its own database refusing the claim — answers 503 with
`session_create_not_attempted`, which the browser reads as a refusal: nothing
reached the Agent and no mark exists.

One create at a time per chat. Resolving the chat, finding it has no session,
and recording the attempt are separate reads, so the mark is written as a
conditional claim naming its holder: a request that meets a live claim is
refused with 409 rather than reaching the Agent. Each attempt is abandoned
after `EVE_CREATE_TIMEOUT_MS` (45s by default, past Eve's own 30s wait), and
the claim it takes runs for twice that — a deadline the claimant writes and a
contender only reads, both by the database's clock. Neither an instance
configured for longer attempts nor a skewed clock can therefore make one
process judge another's claim over: a claim that has expired always belongs to
a handler that is gone, and no attempt outlives its own claim.

The claim is also a fence, because a deadline alone cannot stop a process that
resumes after one. Every write a create ends with names the token — the
session it committed, the failed status it records, the clearing of the mark
on a refusal — so a handler whose claim was taken over stores nothing and
answers 409 rather than overwriting the request that replaced it, and cannot
leave a successor's session reading as failed. Its own session is not lost:
the next create for that chat names the same operation and Eve answers with
it. Continuations hold no claim and never touch these columns. The unconfirmed
mark an abandoned attempt leaves behind is what keeps the chat safe until a
retry settles it.

A browser refused with 409 waits rather than retrying into the conflict. Its
composer stays closed with no retry offered while the chat reports a create in
progress, and it re-reads the chat until that claim is gone — the winner
persists its session partway through its own attempt, and nothing tells the
loser when. Whether a claim is still live is decided in the database on every
read, never by comparing the stored deadline to an app server's clock, so a
reader and a takeover cannot disagree about the same row. A re-read that
brings back a session this view never had remounts the Eve store on it, since
the store reads its session once, at mount. The new store seeds its events
from that same server snapshot and resumes the session from its cursor. A Caller Token acquired
earlier stays usable, but the old authentication retry and its captured
events belong to the previous snapshot: adopting the winner must not resend
the initial message as a continuation.

A chat that already holds a session creates no other, whatever its status: a
turn that failed on the transport leaves the session it failed on running. Only
a session Eve itself has said is over may be replaced: one whose stream
reported `session.ended`, one Eve answered a
continuation for with `session_not_active` past the activation retries above,
one Eve or Eveland refused as `session_stranded` or `session_expired`, or one
whose stream Eve no longer finds. The proxy and the browser read those
refusals from one shared rule (`isSessionEndedRefusal`). Each is recorded against the stored
session it is about, so a late answer about a session the chat has already
replaced records nothing. The create that replaces an ended session must name
exactly that session, so a racing request cannot replace a session neither of
them examined. A chat whose session has ended reads back with no session: the
browser asks for that re-read when Eve refuses its continuation, keeps the
message it was sending as the draft, and its next send creates a session in
the old one's place.

Every create for one chat carries the same operation ID, derived server-side
from the chat ID and never taken from the browser. Eve answers a repeat of an
operation it already committed with that session's ID, which Dawn adopts,
persists at stream index 0, and resumes from the start of the stream. Eve
honours an operation ID only for an authenticated principal, and any Agent
credential may authenticate one — a custom header is opaque to Dawn but not to
the Agent's auth function — so every credentialed connection names its
operation. A create Eve refuses for want of a principal is retried once
without the field, since that refusal precedes any session work. Only a chat
that reaches Eve on the browser session alone sends no operation ID and has no
idempotency to fall back on, which is why a retry is always the user's
decision.

## Event persistence and projection

A version 27 stream is NDJSON with three kinds of record:

| Record | Shape | Takes a line position | Stored |
| --- | --- | --- | --- |
| Commit line | `{ at, facts }`: one state change, one or more facts | yes | yes |
| Progress line | `{ progress }`: `content.delta`, `call.input`, `call.progress` | yes | no |
| Transport record | `{ $eve }`: heartbeat, `position` | no | no |

The proxy relays every record unchanged (except the handoff strip above). For
each commit line it stores the line's facts as events, keyed by
`(chat, session, line, index in line)`, and moves the chat's cursor to the next
line in the same write. A `position` record moves the cursor past lines the
stream skipped. Progress lines are never stored: their completed form arrives
later as a commit line (`content.completed`, `call.settled`).

The page loads the chat's history in two parts (`src/eve/chat-history.ts`):

- **Live session**: its stored events become the Eve store's `initialEvents`,
  and the store calls `resume()` from the stored cursor. The first read asks
  for `includeTailIndex=1`; the proxy forwards `x-eve-stream-tail-index`.
- **Earlier sessions**: the server renders them into messages with Eve's
  `conversationOf`. Rows stored before version 27 hold one event per line;
  Eve's legacy converter turns them into version 27 events first. A session
  the converter rejects falls back to its plain text exchanges.

A live session that has only rows from before version 27 is rendered as
history, like an earlier session, and the store starts on it with no events and
a cursor of 0. Its Agent now runs Eve 1.x, so Eve refuses that session as
stranded, and the next send replaces it. The saved transcript stays visible
throughout, including while the Agent still serves an older stream version.

Interactions in earlier sessions render without answer controls: those
sessions are over, and nothing they asked can be answered.

### Delivery identity and deployment upgrades

A request carrying a message or answers must return a non-empty `deliveryId`:
a create, a continuation, and an answer to open interactions alike. Eve's
client follows that delivery to its turn and reports the turn's outcome, and
fails a reply that names none after the Agent has already taken it.

If a message or answer is accepted without a delivery ID, the proxy first retains the
session association and clears any accepted pending message, then returns
`409 unsupported_eve_version` with `accepted: true`. The UI explains that the
message may still be running and disables further submissions in that mounted
chat. Do not resend the message: this is an accepted operation with an
incompatible response, not a rejected operation. The check is based on the actual
response; health checks establish reachability, not chat compatibility.

A stream that declares any version other than 27 is refused with
`422 unsupported_eve_version`. The session is not marked ended: the same
session reads again once its Agent runs a supported Eve.

Upgrade and rebuild the Agent deployment, then start a new chat. Existing
sessions may remain pinned to an older deployment even after the project's
Stable route changes. Reading their local history remains supported; Dawn does
not reconstruct or migrate their remote model context.

Human-in-the-loop state has additional proxy-side rules documented in
[Human-in-the-loop handling](human-in-the-loop.md).
