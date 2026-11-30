// Injected by `shot.mjs --js "$(cat scripts/perf-probe.js)"`: frames per second and long tasks over 4 s.
(async () => {
  const long = [];
  const po = new PerformanceObserver((l) => { for (const e of l.getEntries()) long.push(e.duration); });
  try { po.observe({ type: "longtask", buffered: false }); } catch {}
  let frames = 0, worst = 0, last = performance.now();
  const t0 = last;
  await new Promise((done) => {
    const f = (now) => { frames++; worst = Math.max(worst, now - last); last = now; if (now - t0 < 4000) requestAnimationFrame(f); else done(); };
    requestAnimationFrame(f);
  });
  po.disconnect();
  const secs = (performance.now() - t0) / 1000;
  return { fps: +(frames / secs).toFixed(1), worstFrameMs: +worst.toFixed(1), longTasks: long.length, longTaskMs: +long.reduce((a, b) => a + b, 0).toFixed(0), windows: [...document.querySelectorAll(".win:not(.min)")].map((w) => w.dataset.app).join(","), domNodes: document.getElementsByTagName("*").length };
})()
