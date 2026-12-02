/**
 * Renders a page made from `ui/main.tsx`: when the module's default export is a component, it
 * fills `#root`. A module without one renders itself. Errors show on the page and reach the host.
 */
import { createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { report } from "./live.js";

export function mount(component: unknown): void {
  if (typeof component !== "function") return;
  let host = document.getElementById("root");
  if (!host) {
    host = document.createElement("div");
    host.id = "root";
    document.body.append(host);
  }
  const root = createRoot(host, {
    onUncaughtError: (error) => report(error),
    onRecoverableError: (error) => console.warn(error),
  });
  root.render(createElement(component as ComponentType));
}
