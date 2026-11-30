import React, { useEffect, useState } from "react";
import {
  ArrowUpCircle,
  BookOpen,
  Bug,
  ExternalLink,
  FileText,
  Github,
  Info,
  Network,
  Save,
  Server,
  Settings2,
  ShieldCheck,
  Tags,
  Wrench,
} from "lucide-react";
import AppLogo from "@/components/AppLogo";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fetchDesktopBootstrap, fetchHealth, fetchSettings, openExternal, saveSettings } from "@/lib/backend";
import { cn } from "@/lib/utils";
import pkg from "../../../package.json";
import { PricesPage } from "@/pages/PricesPage";
import SyncSettingsPage from "@/pages/SyncSettingsPage";
import ToolsSettingsPage from "@/pages/ToolsSettingsPage";

const SECTIONS = [
  { id: "general", labelKey: "settingsGeneral", icon: Settings2 },
  { id: "tools", labelKey: "settingsTools", icon: Wrench },
  { id: "prices", labelKey: "settingsPricing", icon: Tags },
  { id: "sync", labelKey: "settingsSync", icon: Network },
  { id: "about", labelKey: "settingsAbout", icon: Info },
];

const LINKS = [
  { id: "repository", labelKey: "projectRepository", href: "https://github.com/DoraJasmine/DoraMonitor", icon: Github },
  { id: "releases", labelKey: "projectReleases", href: "https://github.com/DoraJasmine/DoraMonitor/releases", icon: ArrowUpCircle },
  { id: "docs", labelKey: "projectDocs", href: "https://github.com/DoraJasmine/DoraMonitor#文档", icon: BookOpen },
  { id: "issues", labelKey: "projectIssues", href: "https://github.com/DoraJasmine/DoraMonitor/issues", icon: Bug },
];

function GeneralSettings({ t, locale, onSaved, theme, onThemeChange, onLocaleChange }) {
  const [form, setForm] = useState({ currency: "CNY", fxRate: "6.67", scanInterval: "30" });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    fetchSettings().then((saved) => {
      if (!alive) return;
      setForm({
        currency: saved.currency || "CNY",
        fxRate: String(saved.fxRate || 6.67),
        scanInterval: String(saved.scan?.interval || 30),
      });
    }).catch((err) => alive && setError(err.message || String(err)));
    return () => { alive = false; };
  }, []);

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const saved = await saveSettings({
        currency: form.currency,
        currencySymbol: form.currency === "USD" ? "$" : "¥",
        fxRate: Number(form.fxRate),
        scan: { interval: Number(form.scanInterval) },
      });
      onSaved?.(saved);
      setNote(t("settingsSaved"));
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="w-full min-w-0 max-w-3xl space-y-5" onSubmit={save}>
      <Card>
        <CardHeader>
          <CardTitle>{t("displayTitle")}</CardTitle>
          <CardDescription>{t("displayHint")}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">{t("language")}</span>
            <Select value={locale} onValueChange={onLocaleChange}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="zh">简体中文</SelectItem>
                <SelectItem value="en">English</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">{t("appearance")}</span>
            <Select value={theme} onValueChange={onThemeChange}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="system">{t("themeSystem")}</SelectItem>
                <SelectItem value="dark">{t("themeDark")}</SelectItem>
                <SelectItem value="light">{t("themeLight")}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">{t("currencyLabel")}</span>
            <Select value={form.currency} onValueChange={(currency) => setForm((current) => ({ ...current, currency }))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="CNY">CNY（¥）</SelectItem>
                <SelectItem value="USD">USD（$）</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">{t("fxRateLabel")}</span>
            <Input type="number" min="0.0001" step="0.01" value={form.fxRate} onChange={(event) => setForm((current) => ({ ...current, fxRate: event.target.value }))} />
          </label>
          <label className="space-y-1.5 text-sm sm:col-span-2">
            <span className="font-medium">{t("scanInterval")}</span>
            <Input type="number" min="10" max="600" step="1" value={form.scanInterval} onChange={(event) => setForm((current) => ({ ...current, scanInterval: event.target.value }))} />
            <span className="block text-xs text-muted-foreground">{t("scanIntervalHint")}</span>
          </label>
        </CardContent>
      </Card>
      {error ? <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}
      {note ? <div role="status" className="rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">{note}</div> : null}
      <div className="flex justify-end">
        <Button type="submit" disabled={busy}>
          <Save aria-hidden />{busy ? t("saving") : t("save")}
        </Button>
      </div>
    </form>
  );
}

function AboutSettings({ t, onCheckUpdate }) {
  const [connection, setConnection] = useState(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    Promise.all([fetchDesktopBootstrap(), fetchHealth()]).then(([desktop, health]) => {
      if (!alive) return;
      setConnection({ desktop, health });
    }).catch(() => alive && setError(true));
    return () => { alive = false; };
  }, []);

  const mode = connection?.desktop?.backendMode || "web";
  const origin = connection?.desktop?.apiOrigin || (typeof window !== "undefined" ? window.location.origin : "127.0.0.1");
  return (
    <div className="w-full min-w-0 max-w-4xl space-y-5">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Server className="h-4 w-4" aria-hidden />{t("connectionTitle")}</CardTitle>
          <CardDescription>{t("connectionHint")}</CardDescription>
        </CardHeader>
        <CardContent>
          {error ? <p className="text-sm text-destructive">{t("backendUnavailable")}</p> : (
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[140px_1fr]">
              <dt className="text-muted-foreground">{t("connectionMode")}</dt>
              <dd className="font-medium">{t(mode === "owned" ? "connectionOwned" : mode === "attached" ? "connectionAttached" : "connectionWeb")}</dd>
              <dt className="text-muted-foreground">{t("connectionOrigin")}</dt>
              <dd><code className="break-all rounded bg-secondary/60 px-1.5 py-0.5 text-xs">{origin}</code></dd>
              <dt className="text-muted-foreground">{t("appVersion")}</dt>
              <dd className="num">v{pkg.version}</dd>
              <dt className="text-muted-foreground">{t("backendVersion")}</dt>
              <dd className="num">{connection?.health?.version ? `v${connection.health.version}` : "—"}</dd>
              <dt className="text-muted-foreground">{t("apiVersion")}</dt>
              <dd className="num">{connection?.health?.apiVersion || connection?.desktop?.apiVersion || "—"}</dd>
            </dl>
          )}
          <div className="mt-5 border-t border-border/60 pt-4">
            <Button variant="secondary" onClick={onCheckUpdate}>
              <ArrowUpCircle aria-hidden />{t("checkUpdates")}
            </Button>
          </div>
        </CardContent>
      </Card>

      <section aria-labelledby="about-project">
        <div className="mb-4 flex items-start gap-3">
          <AppLogo size={42} className="rounded-[10px] shadow-panel ring-1 ring-white/10" />
          <div>
            <h3 id="about-project" className="text-base font-semibold">{t("aboutTitle")}</h3>
            <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">{t("aboutDescription")}</p>
          </div>
        </div>
        <div className="divide-y divide-border/60 border-y border-border/60">
          {LINKS.map(({ id, labelKey, href, icon: Icon }) => (
            <button key={id} type="button" onClick={() => openExternal(href)} className="flex w-full items-center gap-3 px-1 py-3 text-left text-sm transition-colors hover:bg-secondary/40">
              <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
              <span className="flex-1 font-medium">{t(labelKey)}</span>
              <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            </button>
          ))}
        </div>
      </section>

      <section className="grid gap-5 md:grid-cols-2">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold"><ShieldCheck className="h-4 w-4" aria-hidden />{t("privacyTitle")}</h3>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{t("privacyDescription")}</p>
        </div>
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold"><FileText className="h-4 w-4" aria-hidden />{t("licenseTitle")}</h3>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{t("licenseDescription")}</p>
        </div>
      </section>
    </div>
  );
}

export default function SettingsPage({
  t,
  locale,
  activeTab = "general",
  onTabChange,
  onSaved,
  onPricingSaved,
  onSyncSaved,
  onCheckUpdate,
  theme,
  onThemeChange,
  onLocaleChange,
  isDesktop = false,
}) {
  const current = SECTIONS.some((section) => section.id === activeTab) ? activeTab : "general";
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t("settingsTitle")}</h2>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t("settingsSubtitle")}</p>
      </div>
      <div className="flex flex-col gap-5">
        <div role="tablist" aria-label={t("settingsTitle")} className={cn("flex gap-1 overflow-x-auto rounded-lg border border-border bg-secondary/30 p-1", isDesktop && "bg-background")}>
          {SECTIONS.map(({ id, labelKey, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={current === id}
              onClick={() => onTabChange?.(id)}
              className={cn(
                "flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-left text-sm font-medium transition-colors",
                current === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground"
              )}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {t(labelKey)}
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1" role="tabpanel">
          {current === "general" ? <GeneralSettings t={t} locale={locale} onSaved={onSaved} theme={theme} onThemeChange={onThemeChange} onLocaleChange={onLocaleChange} /> : null}
          {current === "tools" ? <ToolsSettingsPage t={t} onSaved={onSaved} /> : null}
          {current === "prices" ? <PricesPage t={t} locale={locale} onSaved={onPricingSaved} /> : null}
          {current === "sync" ? <SyncSettingsPage t={t} locale={locale} onSaved={onSyncSaved} onSynced={onSyncSaved} /> : null}
          {current === "about" ? <AboutSettings t={t} onCheckUpdate={onCheckUpdate} /> : null}
        </div>
      </div>
    </div>
  );
}
