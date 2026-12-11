import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./mobile-host.css";
import { MobileCardHostApp } from "./MobileCardHostApp";

const rootEl = document.getElementById("sprout-mobile-root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <MobileCardHostApp />
    </StrictMode>,
  );
}
