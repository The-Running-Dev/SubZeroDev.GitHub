// What tofu and git print, made safe to show.
//
// A malformed connection string makes tofu quote parts of it, password included, so such a
// message is replaced whole. Elsewhere only the exact values are hidden.
export function withoutSecrets(text: string, secrets: (string | undefined)[]): string {
  if (/parse\s+"|connection\s+(info\s+)?string|net\/url|invalid\s+URL/i.test(text)) {
    return 'PG_CONN_STR could not be parsed. In a postgres:// URL, percent-encode special characters in the password.';
  }
  return secrets.reduce<string>((hidden, secret) => (secret ? hidden.replaceAll(secret, '<hidden>') : hidden), text).trim();
}
