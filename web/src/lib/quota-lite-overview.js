import { fetchQuota, fetchQuotaAccounts } from "@/lib/backend";
import { getCachedQuota, setCachedAccounts, setCachedQuota } from "@/lib/quota-cache";
import { QUOTA_TOOLS } from "@/lib/quota-shared";

/**
 * Lite multi-tool quota fetch shared by Home limits and Quota overview.
 * @param {object} opts
 * @param {(key: string) => string} opts.t
 * @param {number} [opts.accountLimit=2]
 * @param {boolean} [opts.useCache=false] — QuotaDetails uses quota-cache
 * @param {boolean} [opts.includeHint=false] — Home keeps hintKey on rows
 */
export async function loadQuotaLiteOverview({
  t,
  accountLimit = 2,
  useCache = false,
  includeHint = false,
} = {}) {
  return Promise.all(
    QUOTA_TOOLS.map(async ({ tool, titleKey, hintKey }) => {
      let accounts = [];
      try {
        accounts = (await fetchQuotaAccounts(tool)).accounts || [];
      } catch {
        accounts = [];
      }
      if (useCache) setCachedAccounts(tool, accounts);
      if (!accounts.length) accounts = [{ accountKey: null, label: null }];
      const quotas = await Promise.all(
        accounts.slice(0, accountLimit).map(async (a) => {
          try {
            if (useCache) {
              const cached = getCachedQuota(tool, a.accountKey, true);
              let quota = cached;
              if (!quota) {
                quota = await fetchQuota(false, tool, null, a.accountKey, { lite: true });
                setCachedQuota(tool, a.accountKey, true, quota);
              } else {
                fetchQuota(false, tool, null, a.accountKey, { lite: true })
                  .then((fresh) => setCachedQuota(tool, a.accountKey, true, fresh))
                  .catch(() => {});
              }
              return { accountKey: a.accountKey, label: a.label || null, quota };
            }
            return {
              accountKey: a.accountKey,
              label: a.label || null,
              quota: await fetchQuota(false, tool, null, a.accountKey, { lite: true }),
            };
          } catch {
            return { accountKey: a.accountKey, label: a.label || null, quota: null };
          }
        })
      );
      const row = { tool, titleKey, title: t(titleKey), quotas };
      if (includeHint) row.hintKey = hintKey;
      return row;
    })
  );
}
