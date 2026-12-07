import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, motion } from "motion/react";
import "./styles.css";
import { here } from "./lib/nav";
import { LeaveGuardContext, SiteFooter, Sky, Topbar, useLeaveGuardController } from "./ui";
import { Leaderboard } from "./screens/Leaderboard";
import { Replay } from "./screens/Replay";
import { Game, Play } from "./screens/Play";
import { Debug } from "./screens/Debug";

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
  const { guarded, register } = useLeaveGuardController();

  // Home keeps its picks in the query string ("/?c=place&q=…").
  const path = route.split("?")[0]!;
  let screen = <Play route={route} />;
  if (path.startsWith("/game/")) screen = <Game id={path.slice("/game/".length)} />;
  else if (path === "/leaderboard") screen = <Leaderboard />;
  else if (path === "/debug" || path.startsWith("/debug/")) screen = <Debug path={route.slice("/debug/".length)} />;
  else if (path.startsWith("/replay/")) screen = <Replay path={route.slice("/replay/".length)} />;

  return (
    <LeaveGuardContext.Provider value={register}>
      <Sky />
      <div className="shell">
        <Topbar guarded={guarded} route={route} />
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
    </LeaveGuardContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
