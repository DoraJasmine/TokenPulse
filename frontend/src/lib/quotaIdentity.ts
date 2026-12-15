// Placeholder keys identify a probe on one device, never a shared account.
const anonymousKeys = new Set(["kimi:default", "openai:default", "antigravity:default", "antigravity:cli"]);

export function hasQuotaIdentity(accountKey: string): boolean {
  return Boolean(accountKey) && !accountKey.startsWith("antigravity:cli:") && !anonymousKeys.has(accountKey);
}
