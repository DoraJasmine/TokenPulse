declare module "@/components/ui/button" {
  import type { ComponentProps, ComponentType } from "react";

  export const Button: ComponentType<ComponentProps<"button"> & {
    variant?: "default" | "outline";
    size?: "default" | "sm";
  }>;
}

declare module "@/components/ui/table" {
  import type { ComponentProps, ComponentType } from "react";

  export const Table: ComponentType<ComponentProps<"table">>;
}

declare module "@/components/ui/select" {
  import type { ComponentType, ReactNode } from "react";

  export const Select: ComponentType<{
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }>;
  export const SelectTrigger: ComponentType<{ "aria-label": string; children: ReactNode }>;
  export const SelectContent: ComponentType<{ children: ReactNode }>;
  export const SelectItem: ComponentType<{ value: string; children: ReactNode }>;
  export const SelectValue: ComponentType;
}
