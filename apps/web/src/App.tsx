import { config } from "@fortawesome/fontawesome-svg-core";
import { useLayoutEffect } from "react";
import {
  Route,
  Routes,
  useLocation,
  useNavigationType,
} from "react-router-dom";
import PageHead from "./components/pageHead";
import Home from "./home";
import ProjectOverview from "./projectOverview";
import Receive from "./receive";
import Send from "./send";

// index.css already includes the icon styles.
config.autoAddCss = false;

export default function App() {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();

  // Links open the next page at its top. Back and forward keep the browser's
  // own scroll position.
  useLayoutEffect(() => {
    if (navigationType === "PUSH") {
      window.scrollTo(0, 0);
    }
  }, [pathname, navigationType]);

  return (
    <>
      <PageHead />
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/send" element={<Send />} />
        <Route path="/receive" element={<Receive />} />
        <Route path="/how-it-works" element={<ProjectOverview />} />
      </Routes>
    </>
  );
}
