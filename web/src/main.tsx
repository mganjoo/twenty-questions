import { StrictMode, useEffect, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { AnimatePresence, motion } from "motion/react";
import "./styles.css";
import { here } from "./lib/nav";
import { LeaveGuardContext, LeaveGuardStateContext, SiteFooter, Sky, Topbar, useLeaveGuardController, useVisualViewport } from "./ui";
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
  const isUtility = path === "/leaderboard" || path === "/debug" || path.startsWith("/debug/");
  const isGame = path.startsWith("/game/") || path.startsWith("/replay/");
  const isBoxed = !isUtility;
  const vv = useVisualViewport(isGame);

  let screen = <Play route={route} />;
  if (path.startsWith("/game/")) screen = <Game id={path.slice("/game/".length)} />;
  else if (path === "/leaderboard") screen = <Leaderboard />;
  else if (path === "/debug" || path.startsWith("/debug/")) screen = <Debug path={route.slice("/debug".length)} />;
  else if (path.startsWith("/replay/")) screen = <Replay path={route.slice("/replay/".length)} />;

  const shellStyle: CSSProperties | undefined =
    isGame && vv.height !== null
      ? ({
          "--app-h": `${vv.height}px`,
          "--app-top": `${vv.offsetTop}px`,
        } as CSSProperties)
      : undefined;

  const shellClass = isGame ? "shell shell-boxed shell-game" : isBoxed ? "shell shell-boxed" : "shell";

  return (
    <LeaveGuardContext.Provider value={register}>
      <LeaveGuardStateContext.Provider value={guarded}>
        <Sky />
        <div className={shellClass} style={shellStyle} data-vh={isGame ? vv.mode : undefined}>
          {isUtility && <Topbar guarded={guarded} route={route} />}
          <AnimatePresence mode="wait">
            <motion.div
              key={path.split("/")[1]}
              className="screen-wrap"
              style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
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
      </LeaveGuardStateContext.Provider>
    </LeaveGuardContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
