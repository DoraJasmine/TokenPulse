import React from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import App from "./App.jsx";
import "./styles.css";

// Desktop (Tauri/WebView): suppress the default right-click context menu.
if (
  typeof window !== "undefined" &&
  ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
) {
  window.addEventListener("contextmenu", (e) => e.preventDefault());
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
    <Toaster richColors closeButton position="top-center" theme="system" />
  </React.StrictMode>
);
