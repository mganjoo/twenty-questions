import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, motion } from "motion/react";
import "./styles.css";
import { initAuth } from "./lib/auth";
import { Sky } from "./ui";
import { Leaderboard } from "./screens/Leaderboard";
import { Replay } from "./screens/Replay";
import { Play } from "./screens/Play";
import { Debug, RETURN_KEY } from "./screens/Debug";

// Home is the picker now; old #/play links land there.
const current = () => {
  const h = location.hash.slice(1) || "/";
  if (h !== "/play") return h;
  history.replaceState(null, "", "#/");
  return "/";
};

function useRoute() {
  const [hash, setHash] = useState(current);
  useEffect(() => {
    const on = () => setHash(current());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash;
}

function App() {
  const route = useRoute();
  const [round, setRound] = useState(0); // bumped by the wordmark so it resets a game in progress
  useEffect(() => {
    initAuth();
    // Sign-in always lands on Home; the debug page asks to come back.
    try {
      const back = sessionStorage.getItem(RETURN_KEY);
      sessionStorage.removeItem(RETURN_KEY);
      if (back && (location.hash === "" || location.hash === "#/")) location.hash = back;
    } catch {}
  }, []);

  let screen = <Play key={round} />;
  if (route === "/leaderboard") screen = <Leaderboard />;
  else if (route === "/debug" || route.startsWith("/debug/")) screen = <Debug path={route.slice("/debug/".length)} />;
  else if (route.startsWith("/replay/")) screen = <Replay path={route.slice("/replay/".length)} />;

  return (
    <>
      <Sky />
      <div className="shell">
        <div className="topbar">
          <a className="wordmark" href="#/" onClick={() => setRound((r) => r + 1)}>
            20<span className="q">?</span>
          </a>
          <div className="top-links">
            <a className="quiet" href="#/leaderboard">
              Leaderboard
            </a>
          </div>
        </div>
        <AnimatePresence mode="wait">
          <motion.div
            key={route.split("/")[1]}
            style={{ flex: 1, display: "flex", flexDirection: "column" }}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -14 }}
            transition={{ duration: 0.25 }}
          >
            {screen}
          </motion.div>
        </AnimatePresence>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
