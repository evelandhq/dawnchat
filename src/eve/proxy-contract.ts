/**
 * Whether a failed session create leaves the Agent's side of it unknown. Only
 * a refusal the Agent issued itself proves nothing was created; a 5xx or a
 * request timeout can arrive after Eve has already persisted the workflow.
 * The proxy decides what it records from this, and the browser decides what
 * it shows from the same rule, so the two never disagree about a status.
 */
export function isAmbiguousSessionCreateStatus(status: number): boolean {
  return status >= 500 || status === 408;
}

/**
 * Whether a refusal is Eve's — or Eveland's — word that the session it names
 * can never answer again: `session_not_active` past the activation retries,
 * `session_stranded` once another eve version built the session's owner, and
 * `session_expired` once Eveland's idle TTL or Eve's history retention has
 * passed. The proxy records the session as ended on any of these, and the
 * browser asks for the re-read that drops it, from this one rule.
 */
export function isSessionEndedRefusal(status: number, code: string | undefined): boolean {
  return (
    (status === 409 && (code === "session_not_active" || code === "session_stranded")) ||
    (status === 410 && code === "session_expired")
  );
}

/**
 * Error code for an Agent this Dawn cannot hold a chat with: its stream is not
 * stream version 27, or it accepted a continuation without a delivery ID. The
 * session is not over — upgrading the Agent's eve makes it readable again — so
 * nothing records it as ended.
 */
export const UNSUPPORTED_EVE_VERSION_CODE = "unsupported_eve_version";

/**
 * Error code on a create the proxy could not even attempt — its own record
 * of the attempt failed before anything reached the Agent. The browser reads
 * it as a refusal rather than the ambiguity its 5xx status would suggest.
 */
export const SESSION_CREATE_NOT_ATTEMPTED_CODE = "session_create_not_attempted";
