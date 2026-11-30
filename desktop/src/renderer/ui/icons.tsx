/** icons.tsx — Aether's own 16 px stroke glyphs. currentColor, no fills unless noted. */
import type { AppId } from "../../../../shared/contract.ts";

const P: Record<string, string> = {
  trenches: "M2 4.5h12M2 8h8.5M2 11.5h5M12 9.5l2-1.5-2-1.5",
  positions: "M4 2.5v11M4 5h-1.5v5H4M4 5h1.5v5H4M11 3.5v9M11 6h-1.5v3.5H11M11 6h1.5v3.5H11",
  simlab: "M6 2h4M6.8 2v4.2L3 12.6a1 1 0 00.9 1.4h8.2a1 1 0 00.9-1.4L9.2 6.2V2M4.6 10h6.8",
  brain: "M4.5 5.5a2 2 0 100-.01M11.5 4a2 2 0 100-.01M9 11.5a2 2 0 100-.01M6.3 5.8l1.9 4.1M9.6 4.6l-3.1.6M10.7 6l-1.2 3.6",
  memory: "M3.5 2h6l3 3v9h-9zM9.5 2v3h3M6 8.5h4M6 11h2.5",
  chat: "M2.5 3h11v7.5H8l-3 2.5v-2.5H2.5z",
  recorder: "M2.5 4h11v8h-11zM2.5 7h11M5 9.5h1M7.5 9.5h1M10 9.5h1M5 4V2.5M11 4V2.5",
  x: "M3 3l10 10M13 3L3 13M3 3h3M13 13h-3",
  kolscan: "M2.5 13.5h11M3.5 13.5V9h3v4.5M6.5 13.5V5h3v8.5M9.5 13.5V7.5h3v6M8 2.2l.6 1.2",
  wallets: "M2.5 4.5h10v8.5h-10zM2.5 4.5L10 2.5v2M10 8.75h2.5",
  voice: "M8 2a2 2 0 012 2v4a2 2 0 01-4 0V4a2 2 0 012-2zM4 7.5a4 4 0 008 0M8 11.5V14M5.5 14h5",
  telegram: "M14 2.5L2 7.3l3.6 1.5L7 13l2-2.8 2.6 2.4zM5.6 8.8L14 2.5",
  skills: "M9 1.8L3.8 9h3.7L7 14.2 12.2 7H8.5z",
  keys: "M5.5 10.5a3 3 0 110-.01M7.6 8.4L13.5 2.5M11.5 4.5l1.5 1.5M10 6l1.2 1.2",
  settings: "M3 4h10M3 8h10M3 12h10M5.5 2.5v3M10.5 6.5v3M7 10.5v3",
  security: "M8 1.8l5 2v4c0 3-2.2 5.2-5 6.4-2.8-1.2-5-3.4-5-6.4v-4zM5.8 8l1.6 1.6 3-3.2",
  files: "M2 4V12.5h12V5.5H8L6.5 4z",
  terminal: "M2.5 3h11v10h-11zM5 6.5l2 1.5-2 1.5M8.5 10h3",
  launch: "M8 1.8c2.1 1.5 3 3.9 2.6 7.4H5.4C5 5.7 5.9 3.3 8 1.8zM8 5.2a1.1 1.1 0 110 .01M5.4 9.2L3.6 11.6h2.2M10.6 9.2l1.8 2.4h-2.2M7 11.6h2l-1 2.6z",
  vault: "M2.5 2.8h11v9.7h-11zM4.2 12.5V14M11.8 12.5V14M7.6 5.3a2.4 2.4 0 110 4.8 2.4 2.4 0 010-4.8zM7.6 7.7h1.7M11.5 6v3.4",
  remote: "M5 1.8h6v12.4H5zM5 3.9h6M5 11.8h6M7.4 13h1.2",
  close: "M4 4l8 8M12 4l-8 8",
  min: "M3.5 8h9",
  max: "M3.5 3.5h9v9h-9z",
  restore: "M5.5 3.5h7v7M3.5 5.5h7v7h-7z",
  lock: "M4 7.5h8v6H4zM5.5 7.5V5.5a2.5 2.5 0 015 0v2",
  pin: "M6 2.5h4M6.8 2.5v3.6L4.5 9h7l-2.3-2.9V2.5M8 9v4.5",
  search: "M7 3a4 4 0 110 8 4 4 0 010-8zM10 10l3.5 3.5",
  play: "M5 3.5l7 4.5-7 4.5z",
  stop: "M4.5 4.5h7v7h-7z",
  plus: "M8 3v10M3 8h10",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9",
  up: "M8 3.5v9M4.5 7L8 3.5 11.5 7",
  down: "M8 12.5v-9M4.5 9L8 12.5 11.5 9",
  chevron: "M6 4l4 4-4 4",
  back: "M10 4L6 8l4 4",
  link: "M6.5 9.5l3-3M7 5l1.2-1.2a2.4 2.4 0 013.4 3.4L10.4 8.4M9 11l-1.2 1.2a2.4 2.4 0 01-3.4-3.4L5.6 7.6",
  warn: "M8 2.5l6 10.5H2zM8 6.5v3M8 11.2v.3",
  eye: "M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8zM8 6.2a1.8 1.8 0 110 3.6 1.8 1.8 0 010-3.6z",
  refresh: "M12.5 6A4.8 4.8 0 003.6 5.2M3.5 2.8v2.6h2.6M3.5 10a4.8 4.8 0 008.9.8M12.5 13.2v-2.6H9.9",
  folder: "M2 4V12.5h12V5.5H8L6.5 4z",
  file: "M4 2h5.5L12 4.5V14H4zM9.5 2v2.5H12",
  send: "M2.5 8L13.5 3l-3 10.5-2.5-4.5z",
  grid: "M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z",
  power: "M8 2v5.5M4.6 4.4a5 5 0 106.8 0",
  copy: "M5.5 5.5h7.5v8H5.5zM3 10.5V2.5h7.5",
  filter: "M2.5 3h11L9.2 8.2V13l-2.4-1.3V8.2z",
  bolt: "M9 1.8L3.8 9h3.7L7 14.2 12.2 7H8.5z",
  check: "M3.5 8.5l3 3 6-7",
};

export type IconName = keyof typeof P | AppId;

export function Icon({ name, size = 14, className, title }: { name: IconName; size?: number; className?: string; title?: string }) {
  const d = P[name] ?? P.grid;
  return (
    <svg className={"ico " + (className ?? "")} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden={title ? undefined : true}>
      {title ? <title>{title}</title> : null}
      <path d={d} />
    </svg>
  );
}
