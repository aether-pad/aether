/**
 * ChainTag.tsx — the chain badge (a pane of stained glass), the chain picker (one dropdown
 * with all 15 chains), the venue label and outside links (explorer, venue page) for a coin,
 * wallet or transaction.
 */
import { useEffect, useRef, useState } from "react";
import type { ChainId, MarketChain, MarketChainId } from "../../types/desktop.ts";
import { MARKET_CHAINS, marketInfo } from "../lib/market.ts";
import { chainOf, explorerAddress, explorerName, explorerToken, explorerTx, venueLabel, venueUrl } from "../lib/chain.ts";
import { openUrl } from "../lib/media.ts";

/** Glass: a pane of stained glass for a chain (any of the 15), with its short code. */
export function Glass({ chain, size, title }: { chain: string; size?: "sm" | "lg"; title?: string }) {
  const c = marketInfo(chain);
  return <span className={"glass " + c.id + (size ? " " + size : "")} title={title ?? c.name}>{c.short}</span>;
}
/** The same badge under its older name (trading chains). */
export const ChainBadge = ({ chain, title }: { chain: ChainId | string; title?: string }) => <Glass chain={chain} title={title} />;

/**
 * ChainPicker: the one chain control. A dropdown with every chain (glass badge, name, gas coin),
 * searchable, in the fixed order, Elysium first. `note` adds a short status per chain (for example
 * the launch status); `allow` greys out chains that cannot be chosen here and says why.
 */
export function ChainPicker({ value, onChange, chains = MARKET_CHAINS, note, allow, size, align, label = "Chain" }: {
  value: string; onChange: (id: MarketChainId) => void; chains?: MarketChain[];
  note?: (c: MarketChain) => { text: string; tone?: "live" | "deploying" } | null;
  allow?: (c: MarketChain) => true | string; size?: "sm"; align?: "right"; label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [kb, setKb] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const cur = chains.find((c) => c.id === value) ?? marketInfo(value);
  const needle = q.trim().toLowerCase();
  const list = needle ? chains.filter((c) => (c.name + " " + c.short + " " + c.native + " " + c.id).toLowerCase().includes(needle)) : chains;
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const pick = (c: MarketChain | undefined) => {
    if (!c || (allow && allow(c) !== true)) return;
    setOpen(false); setQ("");
    if (c.id !== value) onChange(c.id);
  };
  return (
    <div className={"chain-pick" + (open ? " open" : "") + (size ? " " + size : "")} ref={root}>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} aria-label={label + ": " + cur.name} title={label + ": " + cur.name + " (" + cur.native + ")"} data-aether-target="chain:picker"
        onClick={() => { setOpen((v) => !v); setKb(Math.max(0, chains.findIndex((c) => c.id === value))); }}>
        <Glass chain={cur.id} /><span>{cur.name}</span>
        <svg className="caret" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2 3.5 5 6.5 8 3.5" /></svg>
      </button>
      {open ? (
        <div className={"chain-menu" + (align === "right" ? " right" : "")}>
          <input className="input" autoFocus value={q} placeholder="Search 15 chains" aria-label="Search chains" spellCheck={false}
            onChange={(e) => { setQ(e.target.value); setKb(0); }}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
              else if (e.key === "ArrowDown") { e.preventDefault(); setKb((i) => Math.min(list.length - 1, i + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setKb((i) => Math.max(0, i - 1)); }
              else if (e.key === "Enter") { e.preventDefault(); pick(list[kb]); }
            }} />
          <div className="opts" role="listbox" aria-label={label}>
            {list.map((c, i) => {
              const ok = allow ? allow(c) : true;
              const n = note?.(c);
              return (
                <button type="button" key={c.id} role="option" aria-selected={c.id === value} disabled={ok !== true} title={ok === true ? c.name : ok}
                  className={"chain-row" + (c.id === value ? " on" : "") + (i === kb ? " kb" : "")} style={ok === true ? undefined : { opacity: 0.5, cursor: "default" }}
                  onMouseEnter={() => setKb(i)} onClick={() => pick(c)}>
                  <Glass chain={c.id} /><span className="nm">{c.name}</span>
                  {n ? <span className={"st" + (n.tone ? " " + n.tone : "")}>{n.text}</span> : null}
                  <span className="coin">{c.native}</span>
                </button>
              );
            })}
            {!list.length ? <div className="none">No chain matches “{q}”.</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function Venue({ pool }: { pool?: string }) {
  const l = venueLabel(pool);
  return l ? <span className="venue">{l}</span> : null;
}

/** A small button that opens an https link in the browser (or copies it when that is not possible). */
export function LinkBtn({ url, children, title }: { url: string; children: React.ReactNode; title?: string }) {
  const [note, setNote] = useState<string | null>(null);
  return (
    <button className="btn sm ghost" title={title ?? url} onClick={async (e) => {
      e.stopPropagation();
      const r = await openUrl(url);
      if (r !== "opened") { setNote(r === "copied" ? "link copied" : "cannot open"); setTimeout(() => setNote(null), 2000); }
    }}>{note ?? children}</button>
  );
}

/** Explorer and venue links for a coin. */
export function TokenLinks({ mint, pool, chain }: { mint: string; pool?: string; chain?: ChainId }) {
  const c = chain ?? chainOf(mint);
  const v = venueUrl(c, pool, mint);
  return (
    <div className="ext-links">
      <LinkBtn url={explorerToken(c, mint)}>{explorerName(c)}</LinkBtn>
      {v ? <LinkBtn url={v.url}>{v.label}</LinkBtn> : null}
    </div>
  );
}

export const AddressLink = ({ chain, address, children }: { chain: ChainId; address: string; children?: React.ReactNode }) =>
  <LinkBtn url={explorerAddress(chain, address)}>{children ?? explorerName(chain)}</LinkBtn>;

export const TxLink = ({ chain, sig, children }: { chain: ChainId; sig: string; children?: React.ReactNode }) =>
  <LinkBtn url={explorerTx(chain, sig)}>{children ?? explorerName(chain)}</LinkBtn>;
