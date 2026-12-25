import { useLocation } from "react-router-dom";
import { pages, SITE_URL, type PagePath } from "../pages";

/** React moves these tags into the document's head. */
export default function PageHead() {
  const { pathname } = useLocation();
  const page = pages[pathname as PagePath];
  if (!page) {
    return null;
  }

  const url = SITE_URL + pathname;

  return (
    <>
      <title>{page.title}</title>
      <meta name="description" content={page.description} />
      <link rel="canonical" href={url} />
      <meta property="og:type" content="website" />
      <meta property="og:site_name" content="SimpleShare" />
      <meta property="og:title" content={page.title} />
      <meta property="og:description" content={page.description} />
      <meta property="og:url" content={url} />
      <meta property="og:image" content={`${SITE_URL}/og-image.png`} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta name="twitter:card" content="summary_large_image" />
    </>
  );
}
