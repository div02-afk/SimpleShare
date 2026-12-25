import { createElement, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import App from "./App";
import type { PagePath } from "./pages";

export { pagePaths, SITE_URL } from "./pages";

/** Renders one page's HTML at build time, for prerender.ts. */
export function renderPage(path: PagePath): { head: string; body: string } {
  const html = renderToString(
    createElement(
      StrictMode,
      null,
      createElement(StaticRouter, { location: path }, createElement(App))
    )
  );

  // React puts the tags that belong in the head first.
  const bodyStart = html.indexOf("<div");
  return { head: html.slice(0, bodyStart), body: html.slice(bodyStart) };
}
