import { motion } from "motion/react";

export function Home() {
  return (
    <div className="hero">
      <motion.div
        className="logo"
        initial={{ scale: 0.6, opacity: 0, rotate: -6 }}
        animate={{ scale: 1, opacity: 1, rotate: 0 }}
        transition={{ type: "spring", stiffness: 160, damping: 14 }}
      >
        20
        <motion.span
          className="logo-q"
          animate={{ y: [0, -14, 0], rotate: [0, 10, -6, 0] }}
          transition={{ duration: 2.6, repeat: Infinity, ease: "easeInOut" }}
        >
          ?
        </motion.span>
      </motion.div>
      <motion.div className="cta-row" initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.35 }}>
        <a className="btn primary" href="#/play">
          Play
        </a>
        <a className="btn" href="#/leaderboard">
          Leaderboard
        </a>
      </motion.div>
    </div>
  );
}
