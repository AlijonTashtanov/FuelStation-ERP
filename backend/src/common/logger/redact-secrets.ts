/**
 * Mask common secret-bearing `key=value` / `key: value` patterns (password, token,
 * secret, authorization, cookie, api_key, key) in free text before it leaves the
 * box. Shared masker so the log-shipping path applies the SAME redaction the error
 * relay (edge-error-transport / error-report.service) already runs on messages.
 */
export function redactSecrets(s: string): string {
  return s.replace(
    /("?(?:password|passwd|token|secret|authorization|cookie|api[_-]?key|key)"?\s*[:=]\s*)("?)([^"\s,&}]+)/gi,
    (_m, lead, quote) => `${lead}${quote}***`,
  );
}
