/**
 * Work out how a client's calls are billed from the credential it holds: an API key is billed per
 * token. Sign-in tokens are left undecided, because the same kind of token can belong to a
 * pay-per-use Console account or to a plan. Only the key's public prefix is looked at;
 * the key is never stored or logged.
 */
export function billingOf(client) {
  // A custom endpoint (gateway, proxy, local model) bills by its own rules.
  const url = client?.baseURL;
  if (url && !/^https:\/\/api\.(anthropic|openai)\.com(\/|$)/.test(url)) return undefined;
  const secret = client?.apiKey || client?.authToken;
  if (typeof secret !== 'string') return undefined;
  if (/^sk-(ant-api|proj-|svcacct-)/.test(secret)) return 'api';
  return undefined;
}
