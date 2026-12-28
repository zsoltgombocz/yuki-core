/**
 * Plain words for an error code, for her mind (capability nodes, gaps). Built
 * from the code alone: a tool's output or error message is untrusted data (a
 * web page can write anything into it) and never reaches the mind this way.
 */
const PHRASES: Readonly<Record<string, string>> = {
  timeout: 'it took too long',
  tool_failed: 'it broke unexpectedly',
  invalid_arguments: 'the request did not fit what it accepts',
  unknown_tool: 'there is no such tool',
  not_available: 'it is not available there',
  not_allowed: 'it is not allowed there',
  not_found: 'what it looked for was not there',
  is_directory: 'it was a folder, not a note',
  network: 'the connection failed',
  dns_failed: 'the site could not be found',
  http_error: 'the site answered with an error',
  blocked_address: 'the address is not allowed',
  bad_url: 'the address was not valid',
  too_many_redirects: 'it was sent on too many times',
  too_large: 'it was too large',
  unsupported_type: 'that kind of file is not accepted',
  budget_exceeded: "today's budget did not allow it",
  render_unavailable: 'the browser was not available',
  rate_limited: 'the service asked to slow down',
  daily_limit: 'the limit for today was reached',
  media_full: 'the media folder is full',
  unavailable: 'the service did not answer',
  bad_response: 'the answer was not understood',
  invalid_key: 'its key was refused',
  not_configured: 'it is not set up',
};

/** Characters allowed in a code that is shown (anything else is dropped). */
const CODE = /^[a-z][a-z0-9_]{0,40}$/;

/** "web_fetch: the connection failed (network)". Unknown codes show as the code only. */
export function errorText(tool: string, code: string | undefined): string {
  const c = code !== undefined && CODE.test(code) ? code : 'failed';
  const phrase = PHRASES[c];
  return phrase !== undefined ? `${tool}: ${phrase} (${c})` : `${tool}: failed (${c})`;
}
