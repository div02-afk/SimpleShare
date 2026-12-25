import { faGithub } from "@fortawesome/free-brands-svg-icons";
import type { IconProp } from "@fortawesome/fontawesome-svg-core";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { motion } from "framer-motion";

export const REPOSITORY_URL = "https://github.com/div02-afk/SimpleShare";

interface GitHubLinkProps {
  /** "absolute" scrolls with the page, so that it never covers its text. */
  position?: "fixed" | "absolute";
}

export default function GitHubLink({ position = "fixed" }: GitHubLinkProps) {
  return (
    <motion.a
      href={REPOSITORY_URL}
      target="_blank"
      rel="noopener"
      aria-label="SimpleShare on GitHub"
      whileTap={{ scale: 0.95 }}
      initial={{ opacity: 1, color: "#f1f1f1" }}
      whileHover={{
        scale: 1.2,
        color: "#f1f1f1",
        transition: { duration: 0.3 },
      }}
      className={`${position} bottom-5 left-6 z-10 cursor-pointer`}
    >
      <FontAwesomeIcon icon={faGithub as unknown as IconProp} size="sm" />
    </motion.a>
  );
}
