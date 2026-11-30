/** Qr.tsx — a QR code drawn as one SVG path (dark modules on white, so every phone camera reads it). */
import { useMemo } from "react";
import qrcode from "qrcode-generator";

export function Qr({ text, size = 180, label }: { text: string; size?: number; label?: string }) {
  const { n, d } = useMemo(() => {
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    let d = "";
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { n, d };
  }, [text]);
  const v = n + 8;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${v} ${v}`} shapeRendering="crispEdges" role="img" aria-label={label ?? "QR code"} style={{ display: "block", borderRadius: 3 }}>
      <rect width={v} height={v} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
