# Human-in-the-loop handling

Eve 1.x models every request for human input as an **interaction**. Dawn
derives all open input from the session's own events; it keeps no state of
its own about it.

## Interaction facts

| Fact | Meaning |
| --- | --- |
| `interaction.opened` | A request opened: an approval, a question, or a sign-in. Its `subject` names the call or turn it is about. |
| `turn.paused` | The turn waits on the listed interactions. |
| `interaction.settled` | The request ended: `accepted`, `declined`, `withdrawn`, `interrupted`, `expired`, and so on. An accepted one carries the `response`. |

Eve's `openInteractions(view)` selector lists the interactions still open.
Every tab reads the same facts from the same stream, so an answer from another
tab or channel closes the request everywhere once its `interaction.settled`
arrives.

## Answering

1. The user picks an option or types a text answer. Dawn holds it as a
   **draft**; drafts stay editable.
2. Dawn collects the open, unanswered interactions of the same turn,
   excluding sign-in requests.
3. Once every one of them has a draft, Dawn sends them together with
   `respond(answers)`. Eve posts them to the continuation route as
   `{ answers: [{ interactionId, optionId | text }] }`.
4. A failed send keeps the drafts, so the user can send again.

A free-text answer commits when its field loses focus, so the user can move to
the next card without pressing Enter. An approval that carries no options gets
Eve's standard Approve and Deny options (`APPROVE_OPTION_ID`,
`DENY_OPTION_ID`).

Sign-in interactions render as authorization cards with the connection's link
and code. The user completes them outside the chat; Eve settles them.

## Composer

The composer stays available while interactions are open. A plain message is
Eve's own way to dismiss an open question, and unrelated messages run as
queued turns without dismissing required approvals.

## Known limits

- Two tabs can submit during the short interval before a settlement reaches
  the second tab. The second tab's answer then names an interaction that is
  no longer open.
- Stop must wait until Eve identifies the running turn, so it cannot cancel a
  turn before its `turn.started` is known.

The historical root-cause analysis and compatibility audits are preserved in
[`../.plans/2026-08-10-hitl-root-cause-and-fix.md`](../.plans/2026-08-10-hitl-root-cause-and-fix.md).
