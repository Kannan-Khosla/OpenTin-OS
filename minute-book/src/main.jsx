import React from "react";
import { createRoot } from "react-dom/client";
import Access from "./Access.jsx";
import OSBoundary from "./os/OSBoundary.jsx";
import "./styles.css";
import "./os/PathworksTheme.css";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <OSBoundary current={window.location.hash.startsWith('#accounting') ? 'accounting' : 'books'}><Access /></OSBoundary>
  </React.StrictMode>,
);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
