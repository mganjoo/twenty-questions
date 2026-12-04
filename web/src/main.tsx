import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, motion } from "motion/react";
import "./styles.css";
import { initAuth } from "./lib/auth";
import { here, navigate } from "./lib/nav";
import { Link, SiteFooter, Sky } from "./ui";
import { Leaderboard } from "./screens/Leaderboard";
import { Replay } from "./screens/Replay";
import { Game, Play } from "./screens/Play";
import { Debug } from "./screens/Debug";
import { Stats } from "./screens/Stats";

function useRoute() {
  const [route, setRoute] = useState(here);
  useEffect(() => {
    // Links and Home's picks move with pushState/replaceState (lib/nav navigate()), which fires popstate too.
    const on = () => setRoute(here());
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return route;
}

function App() {
  const route = useRoute();
  useEffect(() => {
    initAuth();
  }, []);

  // Back from reconnecting to carry on a paused game ("/game/<id>?resume=1"): remember it, then tidy the URL.
  const back = useRef<string | null>(null);
  if (back.current === null) back.current = new URLSearchParams(location.search).has("resume") ? location.pathname : "";
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (!q.has("resume")) return;
    q.delete("resume");
    navigate(location.pathname + (q.size ? `?${q}` : ""), { replace: true });
  }, []);

  // Home keeps its picks in the query string ("/?c=place&q=…").
  const path = route.split("?")[0]!;
  let screen = <Play route={route} />;
  if (path.startsWith("/game/")) screen = <Game id={path.slice("/game/".length)} back={back.current === path} />;
  else if (path === "/leaderboard") screen = <Leaderboard />;
  else if (path === "/stats") screen = <Stats />;
  else if (path === "/debug" || path.startsWith("/debug/")) screen = <Debug path={route.slice("/debug/".length)} />;
  else if (path.startsWith("/replay/")) screen = <Replay path={route.slice("/replay/".length)} />;

  return (
    <>
      <Sky />
      <div className="shell">
        <div className="topbar">
          <Link className="wordmark" href="/">
            20<span className="q">?</span>
          </Link>
          <div className="top-links">
            <Link className="quiet" href="/leaderboard">
              Leaderboard
            </Link>
            <Link className="quiet" href="/stats">
              Stats
            </Link>
          </div>
        </div>
        <AnimatePresence mode="wait">
          <motion.div
            key={path.split("/")[1]}
            style={{ flex: 1, display: "flex", flexDirection: "column" }}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -14 }}
            transition={{ duration: 0.25 }}
          >
            {screen}
          </motion.div>
        </AnimatePresence>
        <SiteFooter />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
