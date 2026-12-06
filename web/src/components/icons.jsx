import React from "react";
import {
  Activity as KActivity,
  CircleArrowUp as KCircleArrowUp,
  Download as KDownload,
  ExternalLink as KExternalLink,
  FolderOpen as KFolderOpen,
  Gauge as KGauge,
  History as KHistory,
  Languages as KLanguages,
  LayoutDashboard as KLayoutDashboard,
  Monitor as KMonitor,
  Moon as KMoon,
  Network as KNetwork,
  Pencil as KPencil,
  Play as KPlay,
  Plus as KPlus,
  Puzzle as KPuzzle,
  Save as KSave,
  Search as KSearch,
  Server as KServer,
  Settings as KSettings,
  Shield as KShield,
  Square as KSquare,
  Sun as KSun,
  Sync as KSync,
  Tags as KTags,
  Trash as KTrash,
  Wrench as KWrench,
} from "kubai-icons-react/line";

/**
 * 带悬停动画的图标（Kubai Icons，线性风格，MIT）。
 *
 * 与 lucide-react 同为 24 网格、默认线宽 2、跟随 currentColor，尺寸由 className 决定，
 * 可以按同名直接替换。`trigger="parent"`：动画跟随父元素（按钮 / 标签页）的悬停，
 * 而不是只在 16px 的图标本身上触发；父元素可用 `data-kubai-trigger` 指定。
 */
function animated(Icon, displayName) {
  const Wrapped = React.forwardRef(function AnimatedIcon(props, ref) {
    return <Icon ref={ref} trigger="parent" {...props} />;
  });
  Wrapped.displayName = displayName;
  return Wrapped;
}

export const Activity = animated(KActivity, "Activity");
export const ArrowUpCircle = animated(KCircleArrowUp, "ArrowUpCircle");
export const Download = animated(KDownload, "Download");
export const ExternalLink = animated(KExternalLink, "ExternalLink");
export const FolderOpen = animated(KFolderOpen, "FolderOpen");
export const Gauge = animated(KGauge, "Gauge");
export const History = animated(KHistory, "History");
export const Languages = animated(KLanguages, "Languages");
export const LayoutDashboard = animated(KLayoutDashboard, "LayoutDashboard");
export const Monitor = animated(KMonitor, "Monitor");
export const Moon = animated(KMoon, "Moon");
export const Network = animated(KNetwork, "Network");
export const Pencil = animated(KPencil, "Pencil");
export const Play = animated(KPlay, "Play");
export const Plus = animated(KPlus, "Plus");
export const Puzzle = animated(KPuzzle, "Puzzle");
export const RefreshCw = animated(KSync, "RefreshCw");
export const Save = animated(KSave, "Save");
export const Search = animated(KSearch, "Search");
export const Server = animated(KServer, "Server");
export const Settings = animated(KSettings, "Settings");
export const Shield = animated(KShield, "Shield");
export const Square = animated(KSquare, "Square");
export const Sun = animated(KSun, "Sun");
export const Tags = animated(KTags, "Tags");
export const Trash2 = animated(KTrash, "Trash2");
export const Wrench = animated(KWrench, "Wrench");
