import { Command } from "cmdk";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/**
 * 全局命令面板（⌘K / Ctrl+K）：切页、刷新、切换主题与语言。
 * groups 由 App 传入，元素形如 { headingKey, items: [{ id, labelKey, icon, run }] }。
 */
export function CommandPalette({ open, onOpenChange, t, groups }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showClose={false} className="gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">{t("cmdPaletteLabel")}</DialogTitle>
        <Command loop label={t("cmdPaletteLabel")} className="flex flex-col">
          <Command.Input
            placeholder={t("cmdPalettePlaceholder")}
            aria-label={t("cmdPalettePlaceholder")}
            className="h-11 w-full border-b border-border/60 bg-transparent px-4 text-sm outline-none placeholder:text-muted-foreground"
          />
          <Command.List className="max-h-80 overflow-auto thin-scroll p-1.5">
            <Command.Empty className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("cmdPaletteEmpty")}
            </Command.Empty>
            {groups.map((group) => (
              <Command.Group
                key={group.headingKey}
                heading={t(group.headingKey)}
                className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:t-caption"
              >
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <Command.Item
                      key={item.id}
                      value={item.id}
                      keywords={[t(item.labelKey)]}
                      onSelect={() => {
                        onOpenChange(false);
                        item.run();
                      }}
                      className={cn(
                        "flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-2 text-sm outline-none",
                        "data-[selected=true]:bg-secondary data-[selected=true]:text-foreground"
                      )}
                    >
                      {Icon ? <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /> : null}
                      {t(item.labelKey)}
                    </Command.Item>
                  );
                })}
              </Command.Group>
            ))}
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
