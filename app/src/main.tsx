import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "virtual:pocket-theme.css";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing app root");

const entranceKey = "pocket.entered";
let firstLoad = true;
try {
  firstLoad = sessionStorage.getItem(entranceKey) === null;
  sessionStorage.setItem(entranceKey, "1");
} catch {
  // The app still works when the browser does not allow session storage.
}
if (firstLoad && matchMedia("(prefers-reduced-motion: no-preference)").matches) {
  root.classList.add("landing");
  window.setTimeout(() => root.classList.remove("landing"), 520);
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
