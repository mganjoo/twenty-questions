import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, motion } from "motion/react";
import "./styles.css";
import { finishSignIn, signIn, signOut, useApiKey } from "./lib/auth";
import { Sky } from "./ui";
import { Leaderboard } from "./screens/Leaderboard";
import { Replay } from "./screens/Replay";
import { Play } from "./screens/Play";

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
  const key = useApiKey();
  const [round, setRound] = useState(0); // bumped by the wordmark so it resets a game in progress
  useEffect(() => {
    finishSignIn();
  }, []);

  let screen = <Play key={round} />;
  if (route === "/leaderboard") screen = <Leaderboard />;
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
          {key ? (
            <button className="pill" onClick={signOut} title="Disconnect">
              <span className="dot" /> OpenRouter
            </button>
          ) : (
            <button className="pill" onClick={signIn}>
              Connect
            </button>
          )}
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
