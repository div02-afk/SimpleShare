/** The site's address. `public/robots.txt` repeats it. */
export const SITE_URL = "https://simpleshare.vercel.app";

/** What search engines and link previews show for each page. */
export const pages = {
  "/": {
    title: "SimpleShare – Send large files browser to browser, no upload",
    description:
      "Free peer-to-peer file sharing in your browser. Files go from your browser to theirs and are never stored on a server. No account, nothing to install.",
  },
  "/send": {
    title: "Send a file – SimpleShare",
    description:
      "Pick a file, share the 4-character code, and send it from your browser to theirs. Free, with no account and no waiting for an upload.",
  },
  "/receive": {
    title: "Receive a file – SimpleShare",
    description:
      "Enter the 4-character code from the sender to get their file in your browser. Free, with no account and nothing to install.",
  },
  "/how-it-works": {
    title: "How browser-to-browser file transfer works – SimpleShare",
    description:
      "How SimpleShare sends files between two browsers with WebRTC: finding each other with a code, connecting directly, and picking up where it left off after a dropout.",
  },
} as const;

export type PagePath = keyof typeof pages;

export const pagePaths = Object.keys(pages) as PagePath[];
