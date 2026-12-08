import { useState } from "react";
import { Database, FolderSearch, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

const STORAGE_KEY = "doramonitor_onboarding_v1";

/**
 * 首次使用说明：数据从哪来、存在哪、会不会上传。只展示一次，
 * 关闭后记在 localStorage，不再打扰。
 */
export function FirstRunCard({ t }) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      /* ignore */
    }
  };

  const items = [
    { icon: FolderSearch, title: t("onboardingSourceTitle"), body: t("onboardingSourceBody") },
    { icon: Database, title: t("onboardingStoreTitle"), body: t("onboardingStoreBody") },
    { icon: ShieldCheck, title: t("onboardingPrivacyTitle"), body: t("onboardingPrivacyBody") },
  ];

  return (
    <section
      aria-labelledby="first-run-title"
      className="rounded-lg border border-border/60 bg-secondary/30 p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <h2 id="first-run-title" className="text-sm font-semibold tracking-tight">
          {t("onboardingTitle")}
        </h2>
        <Button variant="ghost" size="sm" className="-my-1 -mr-1 h-7 shrink-0 px-2" onClick={dismiss}>
          {t("onboardingDismiss")}
        </Button>
      </div>
      <div className="mt-3 grid gap-4 sm:grid-cols-3">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <div key={item.title} className="flex gap-2.5">
              <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">{item.title}</p>
                <p className="t-caption mt-1">{item.body}</p>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
