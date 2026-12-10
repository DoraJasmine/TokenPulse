import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConnectionPage } from "./ConnectionPage";
import "@/styles.css";
import "./style.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing application root");
}

createRoot(root).render(
  <StrictMode>
    <ConnectionPage />
  </StrictMode>,
);
