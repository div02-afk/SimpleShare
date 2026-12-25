import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "vite";

const HEAD_PLACEHOLDER = "<!--page-head-->";
const BODY_PLACEHOLDER = '<div id="root"></div>';

/**
 * Writes the finished HTML of every page into the build, plus a sitemap, so
 * that crawlers that don't run JavaScript can read the site.
 */
export function prerender(): Plugin {
  let root = "";

  return {
    name: "prerender",
    apply: (_config, { command, isSsrBuild }) =>
      command === "build" && !isSsrBuild,
    configResolved(config) {
      root = config.root;
    },
    async writeBundle({ dir }) {
      if (!dir) {
        throw new Error("The build has no output directory");
      }

      const serverDir = join(root, "node_modules/.prerender");
      await build({
        root,
        logLevel: "warn",
        build: {
          ssr: "src/renderPage.ts",
          outDir: serverDir,
          emptyOutDir: true,
          copyPublicDir: false,
        },
      });
      const { pagePaths, renderPage, SITE_URL } = (await import(
        `${pathToFileURL(join(serverDir, "renderPage.js")).href}?${Date.now()}`
      )) as typeof import("./src/renderPage");
      await rm(serverDir, { recursive: true });

      const template = await readFile(join(dir, "index.html"), "utf8");
      for (const placeholder of [HEAD_PLACEHOLDER, BODY_PLACEHOLDER]) {
        if (!template.includes(placeholder)) {
          throw new Error(`index.html is missing ${placeholder}`);
        }
      }

      for (const path of pagePaths) {
        const { head, body } = renderPage(path);
        const html = template
          .replace(HEAD_PLACEHOLDER, () => head)
          .replace(BODY_PLACEHOLDER, () => `<div id="root">${body}</div>`);
        const file = path === "/" ? "index.html" : `${path.slice(1)}.html`;
        await writeFile(join(dir, file), html);
      }

      const urls = pagePaths.map(
        (path) => `  <url><loc>${SITE_URL}${path}</loc></url>\n`
      );
      await writeFile(
        join(dir, "sitemap.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("")}</urlset>\n`
      );
    },
  };
}
