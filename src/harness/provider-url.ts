// Check the original spelling. URL.parse can silently encode characters that
// delimit URLs in SDK diagnostics, leaving part of a query outside the match.
export function isValidProviderUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[\s"<>#]/.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password;
}

/** Keep the exact URL for transport and credential checks. Reports only need the endpoint. */
export function providerUrlForDisplay(value: string): string;
export function providerUrlForDisplay(value: string | null): string | null;
export function providerUrlForDisplay(value: string | null): string | null {
  if (value == null) return null;
  if (!isValidProviderUrl(value)) return "[redacted]";
  return value.split("?", 1)[0]!;
}

/** Match the configured query even when the SDK inserts a route before it. */
export function providerUrlRedactor(value: string | null) {
  if (!value?.includes("?")) return undefined;
  const url = URL.parse(value);
  if (!url?.search) return undefined;
  const unsafe = !isValidProviderUrl(value);
  // Match URLs on the configured origin only. A short query such as "?v"
  // can also occur in unrelated prompts, tool output and code samples.
  return (text: string) => {
    if (!text.includes("?")) return text;
    // A legacy endpoint may be echoed verbatim before validation fails.
    if (unsafe) text = text.replaceAll(value, "[redacted]");
    return text.replace(/https?:\/\/[^\s"<>?#]+\?[^\s"<>]*/gi, (candidate) => {
      const parsed = URL.parse(candidate);
      return parsed?.origin === url.origin
        ? providerUrlForDisplay(candidate)
        : candidate;
    });
  };
}

export function redactProviderError(
  error: unknown,
  redact: ReturnType<typeof providerUrlRedactor>,
) {
  if (!redact) return error;
  const message = error instanceof Error ? error.message : String(error);
  const safe = redact(message);
  if (safe === message) {
    if (!(error instanceof Error)) return error;
    if (
      !(error.cause instanceof Error) &&
      (!error.stack || redact(error.stack) === error.stack)
    )
      return error;
  }
  // Do not retain SDK request details in a nested cause or stack.
  return new Error(safe);
}
