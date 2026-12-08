import { useEffect, useState } from "react";
import { Rows3, Rows4 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fill } from "@/i18n";

const STORAGE_KEY = "doramonitor_table_density_v1";

/** 表格密度：紧凑 / 标准。记在 localStorage，各页面保持一致。 */
export function useTableDensity() {
  const [density, setDensity] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "compact" ? "compact" : "comfortable";
    } catch {
      return "comfortable";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, density);
    } catch {
      /* ignore */
    }
  }, [density]);
  return [density, setDensity];
}

/** 作用在 <Table> 上的类：紧凑模式压缩行高，表头同步变矮。 */
export function densityClass(density) {
  return density === "compact" ? "[&_td]:py-1.5 [&_th]:h-8" : "";
}

export function DensityToggle({ t, density, onChange, className }) {
  const compact = density === "compact";
  const nextLabel = fill(t("densitySwitchTo"), {
    density: t(compact ? "densityComfortable" : "densityCompact"),
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={`h-9 shrink-0 gap-1.5 ${className || ""}`}
      onClick={() => onChange(compact ? "comfortable" : "compact")}
      aria-label={nextLabel}
      title={nextLabel}
    >
      {compact ? <Rows4 className="h-4 w-4" aria-hidden /> : <Rows3 className="h-4 w-4" aria-hidden />}
      {t(compact ? "densityCompact" : "densityComfortable")}
    </Button>
  );
}
