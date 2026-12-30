/**
 * Work out how a client's calls are billed from the credential it holds.
 * Only the key's public prefix is looked at; the key is never stored or logged.
 */
export function billingOf(client) {
  // A custom endpoint (gateway, proxy, local model) bills by its own rules.
  const url = client?.baseURL;
  if (url && !/^https:\/\/api\.(anthropic|openai)\.com(\/|$)/.test(url)) return undefined;
  const secret = client?.apiKey || client?.authToken;
  if (typeof secret !== 'string') return undefined;
  if (secret.startsWith('sk-ant-oat')) return 'subscription'; // Claude plan OAuth token
  if (/^sk-(ant-api|proj-|svcacct-)/.test(secret)) return 'api';
  return undefined;
}
