import type { ReactNode } from "react";

import {
  Select as LegacySelect, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";

type SelectProps = {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  children: ReactNode;
};

function FilterSelect({ label, value, onValueChange, children }: SelectProps) {
  return (
    <div className="usage-select">
      <span>{label}</span>
      <LegacySelect value={value} onValueChange={onValueChange}>
        <SelectTrigger aria-label={label}><SelectValue /></SelectTrigger>
        <SelectContent>{children}</SelectContent>
      </LegacySelect>
    </div>
  );
}

export const Select = Object.assign(FilterSelect, { Item: SelectItem });
