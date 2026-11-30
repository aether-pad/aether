/**
 * media.ts — pictures and outside links for the launch, X and vault screens.
 *   imgSrc(url)  https pictures go through the image proxy (trencher://app/img); the
 *                demo transport's drawn pictures (data:image/…) are shown only in demo mode
 *   openUrl(url) opens an https link in the browser when the desktop offers a safe way to;
 *                otherwise it copies the link so the person can paste it
 */
import { link } from "./live.ts";
import { copyText } from "../ui/kit.tsx";

export function imgSrc(url?: string): string | undefined {
  if (!url) return undefined;
  if (url.startsWith("https://")) return "trencher://app/img?u=" + encodeURIComponent(url);
  if (link.get().demo && /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/.test(url)) return url;
  return undefined;
}

export const isWebLink = (u?: string) => !!u && /^https:\/\/[^\s/]+\.[^\s]+$/.test(u) && u.length <= 2000;

/** "opened" when the browser took it, "copied" when it went to the clipboard instead, "bad" for anything that is not a plain https link. */
export async function openUrl(url?: string): Promise<"opened" | "copied" | "bad"> {
  if (!isWebLink(url)) return "bad";
  const b = window.aether as unknown as { openUrl?: (u: string) => Promise<unknown> };
  if (typeof b?.openUrl === "function") {
    try { await b.openUrl(url!); return "opened"; } catch { /* fall back to copying */ }
  }
  return copyText(url!) ? "copied" : "bad";
}

export const hostOf = (u?: string) => { try { return u ? new URL(u).host.replace(/^www\./, "") : ""; } catch { return ""; } };
export const pathOf = (u?: string) => { try { return u ? new URL(u).pathname.replace(/\/$/, "") : ""; } catch { return ""; } };
