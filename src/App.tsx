import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { scanToken, checkFreshWallets, checkInterWalletTransfers, checkLpUnlocks, fetchRugCheckCreator, fmtPct, extractMintCandidate, searchDexTokens, simulateSell, BASE58_RE, type CheckAbortOpts, type CheckResult, type DexSearchHit, type InterWalletResult, type ScanResult, type SellSim, type Verdict } from './lib/scanner';
import { buildRiskSummary } from './lib/summary';
import { LANGS, LANG_NAMES, LANG_STORAGE_KEY, LOCALES, STRINGS, detectLang, type Dict, type Lang } from './lib/i18n';
import './App.css';

const EXAMPLES = [
  { label: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  { label: 'WIF', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm' },
  { label: 'POPCAT', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr' },
];

const VERDICT_CLASS: Record<Verdict, string> = {
  Aman: 'verdict-safe',
  Waspada: 'verdict-warn',
  'Berisiko Tinggi': 'verdict-danger',
};

/** v7.14 — sell sizes offered by the sell simulator (USD): small enough to
 *  be a typical first test, large enough that price impact is real. */
const SELL_SIZES = [50, 250, 1000];

/** v7.12.3 — short mint display for narrow screens: 7GCihg…YmW2hr. */
function shortMint(mint: string): string {
  return mint.length > 12 ? `${mint.slice(0, 6)}…${mint.slice(-4)}` : mint;
}

function verdictLabel(v: Verdict, t: Dict): string {
  return v === 'Aman' ? t.verdictAman : v === 'Waspada' ? t.verdictWaspada : t.verdictBerisiko;
}

function verdictText(v: Verdict, t: Dict): string {
  return v === 'Aman'
    ? t.verdictTextAman
    : v === 'Waspada'
      ? t.verdictTextWaspada
      : t.verdictTextBerisiko;
}

/** v7.12 — one-line "since last scan" diff: score delta, top-10 delta,
 *  verdict change — or the no-change line when nothing moved. */
function historyDiffText(
  d: { scoreDelta: number; top10Delta: number | null; prevVerdict: Verdict },
  v: Verdict,
  t: Dict,
): string {
  const parts: string[] = [];
  if (d.scoreDelta !== 0)
    parts.push(`${d.scoreDelta > 0 ? '▲' : '▼'} ${Math.abs(d.scoreDelta)} ${t.points}`);
  if (d.top10Delta != null && d.top10Delta !== 0)
    parts.push(`top-10 ${d.top10Delta > 0 ? '▲' : '▼'} ${Math.abs(d.top10Delta).toFixed(1)}%`);
  if (d.prevVerdict !== v)
    parts.push(t.historyVerdictChanged(verdictLabel(d.prevVerdict, t), verdictLabel(v, t)));
  // v7.12.7 — say outright whether the move was good or bad: "▲ 2 poin"
  // alone leaves a beginner guessing whether up is good for a safety score.
  // v7.13 (L9) — the same qualifier for a top-10-only move: a falling
  // top-10 share is good (less concentration), a rising one is bad, even
  // when the score itself did not move. Reuses the score better/worse
  // words — no top-10-specific key exists in the i18n dict.
  if (d.scoreDelta > 0) parts.push(t.historyBetter);
  else if (d.scoreDelta < 0) parts.push(t.historyWorse);
  else if (d.top10Delta != null && d.top10Delta < 0) parts.push(t.historyTop10Better);
  else if (d.top10Delta != null && d.top10Delta > 0) parts.push(t.historyTop10Worse);
  return parts.length === 0 ? t.historyNoChange : parts.join(' · ');
}

/** v7.12 — share card: renders the scan result as a 1080×1080 PNG on a
 *  canvas (dark navy, radar rings, score ring, verdict) — no dependency,
 *  no server round-trip. Long token names are truncated so the layout
 *  never overflows. */
function renderShareCard(res: ScanResult, t: Dict): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const W = 1080;
    const H = 1080;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('no 2d context'));
      return;
    }
    const color =
      res.score >= 80 ? '#22c55e' : res.score >= 50 ? '#f59e0b' : '#ef4444';
    ctx.fillStyle = '#0a0f1e';
    ctx.fillRect(0, 0, W, H);
    // Radar rings behind the score.
    ctx.strokeStyle = 'rgba(56,189,248,0.16)';
    ctx.lineWidth = 2;
    for (const r of [150, 280, 400]) {
      ctx.beginPath();
      ctx.arc(W / 2, 520, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 64px system-ui, sans-serif';
    ctx.fillText('RugRadar', W / 2, 110);
    // v7.13 (L11) — subtitle is the localized app tagline, not hardcoded
    // English. The tagline is long, so shrink the font until it fits.
    ctx.fillStyle = '#38bdf8';
    let subtitleSize = 28;
    ctx.font = `600 ${subtitleSize}px system-ui, sans-serif`;
    while (subtitleSize > 20 && ctx.measureText(t.tagline).width > W - 80) {
      subtitleSize -= 2;
      ctx.font = `600 ${subtitleSize}px system-ui, sans-serif`;
    }
    ctx.fillText(t.tagline, W / 2, 158);
    // v7.13 (M7) — truncate by rendered width, not char count: wide
    // CJK/emoji glyphs at 44px clip past the canvas at 30 chars, and
    // slice() can split a surrogate pair. Array.from keeps code points
    // whole; binary search finds the longest fitting prefix + ellipsis.
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 44px system-ui, sans-serif';
    const name = `${res.name} (${upperSymbol(res.symbol)})`;
    const maxNameWidth = W - 80;
    let shortName = name;
    if (ctx.measureText(name).width > maxNameWidth) {
      const chars = Array.from(name);
      let lo = 0;
      let hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ctx.measureText(`${chars.slice(0, mid).join('')}…`).width <= maxNameWidth)
          lo = mid;
        else hi = mid - 1;
      }
      shortName = `${chars.slice(0, lo).join('')}…`;
    }
    ctx.fillText(shortName, W / 2, 252);
    // Score ring.
    const cx = W / 2;
    const cy = 540;
    const r = 190;
    ctx.lineWidth = 26;
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + (res.score / 100) * Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = '800 150px system-ui, sans-serif';
    ctx.fillText(String(res.score), cx, cy + 55);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 30px system-ui, sans-serif';
    ctx.fillText('/ 100', cx, cy + 112);
    // Verdict + footer.
    ctx.fillStyle = color;
    ctx.font = '800 58px system-ui, sans-serif';
    ctx.fillText(verdictLabel(res.verdict, t), cx, 852);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 30px system-ui, sans-serif';
    ctx.fillText('dadapy04.github.io/rugradar', cx, 990);
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('canvas toBlob failed'))),
      'image/png',
    );
  });
}

function badgeLabel(c: CheckResult, t: Dict): string {
  // Unscored (extra) checks — every status maps explicitly, nothing
  // falls through to CAUTION by accident:
  //   pass → INFO (check ran, result fine)
  //   info → UNAVAILABLE / TIDAK TERSEDIA (data could not be read — not a risk signal)
  //   na   → N/A (check does not apply: bonding curve / Orca / Meteora)
  //   warn → CAUTION (genuinely concerning result)
  //   fail → DANGER (confirmed danger)
  if (!c.scored) {
    // v7.9.1 — the Sellable card is the one extra check whose 'pass' is a
    // positive verdict, not just information: a found sell route means the
    // token CAN be sold, so its badge reads SAFE (green pill comes from
    // the check-pass class, unchanged). Every other extra check keeps the
    // shared map (pass → INFO), including LP and Token Metadata.
    if (c.id === 'sellable' && c.status === 'pass') return t.badgePass;
    if (c.status === 'info') return t.badgeUnavailable;
    if (c.status === 'na') return t.badgeNa;
    if (c.status === 'pass') return t.badgeInfo;
    if (c.status === 'fail') return t.badgeFail;
    return t.badgeWarn;
  }
  // Holder check: show a concentration scale (Low/Medium/High), not a
  // generic SAFE/CAUTION/DANGER badge — more honest about what it measures.
  // Unread data shows UNAVAILABLE (grey), never a fake concentration level.
  if (c.id === 'holders') {
    if (c.status === 'info') return t.badgeUnavailable;
    return c.status === 'pass'
      ? t.holderLow
      : c.status === 'warn'
        ? t.holderMid
        : t.holderHigh;
  }
  // v7.12.7 — a mid-range Liquidity section (e.g. 23/30) must not read
  // like a verdict that contradicts a green overall verdict: neutral
  // CUKUP/FAIR instead of alarming WASPADA. Only Liquidity gets this —
  // a Token-2022 penalty stays alarming (a real, proven risk).
  if (c.id === 'liquidity' && c.status === 'warn' && c.score >= c.maxScore * 0.6)
    return t.badgeFair;
  return c.status === 'pass' ? t.badgePass : c.status === 'warn' ? t.badgeWarn : t.badgeFail;
}

/** Billions suffix per language (USD values). Only Indonesian uses 'M'
 *  (miliar); every other language uses the crypto-standard 'B'. */
const BILLION_SUFFIX: Record<Lang, string> = {
  id: 'M',
  en: 'B',
  zh: 'B',
  es: 'B',
  pt: 'B',
  ru: 'B',
  vi: 'B',
};

/** v7.13 (M18) — significant digits for ultra-tiny prices, in plain
 *  decimal notation (never scientific): 1e-12 → 0.000000000001. */
function fmtTinyUsd(n: number): string {
  const exp = Math.floor(Math.log10(n));
  const decimals = Math.max(0, -exp + 2); // 3 significant digits
  return n.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

function fmtUsd(n: number | null | undefined, lang: Lang): string {
  if (n == null || Number.isNaN(n)) return '—';
  const t = STRINGS[lang];
  if (n > 0 && n < 0.01) {
    // Tiny memecoin prices must never render in scientific notation
    // ("$3.08e-9"): up to 10 decimal places, trailing zeros trimmed.
    // Below 1e-10 toFixed(10) rounds to zero — use significant digits
    // instead, so a nonzero price never renders as "$0".
    if (n < 1e-10) return `$${fmtTinyUsd(n)}`;
    return `$${n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '')}`;
  }
  if (n > 0 && n < 1) return `$${Number(n.toPrecision(3))}`;
  // v7.14.3 — a non-breaking space before the suffix: "$22.8 K" used to
  // wrap as "$22.8" then "K" on the next line inside a narrow MARKET tile,
  // which reads like a different number.
  if (n >= 1_000_000_000)
    return `$${(n / 1_000_000_000).toFixed(2)}\u00A0${BILLION_SUFFIX[lang]}`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}\u00A0${t.million}`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}\u00A0${t.thousand}`;
  // v7.14.1 — money below $1,000 must never print four decimals
  // ("$25.7200" beside "$22.8 K", "$50.0000" in the sell line): at most
  // two, with trailing zeros trimmed, so $50 reads "$50".
  return `$${n.toFixed(2).replace(/\.?0+$/, '')}`;
}

export function fmtNum(n: number | null | undefined, lang: Lang): string {
  // v7.13 (L16) — defensive: null/undefined/NaN render as "—", never
  // throw or print "NaN".
  if (n == null || Number.isNaN(n)) return '—';
  // v7.12.4 — compact for big counts: a full 88-trillion supply
  // ("87,994,285,43…") clipped out of its ~175px stat cell on mobile
  // and read like 87 billion. 88.0T / 999.9M / 12.3K, exact below 10K.
  if (n >= 1_000_000_000_000) return `${(n / 1_000_000_000_000).toFixed(1)}\u00A0T`;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}\u00A0B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}\u00A0M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}\u00A0K`;
  return n.toLocaleString(LOCALES[lang], { maximumFractionDigits: 0 });
}

function fmtChange(pct: number | null | undefined): string {
  if (pct == null || Number.isNaN(pct)) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function shortAddr(a: string): string {
  return a.length > 8 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

/** Crypto-standard ticker: uppercase, keeping a leading "$" if present
 *  ("$WIF" stays "$WIF", "bonk" becomes "BONK"). */
function upperSymbol(s: string): string {
  return s.startsWith('$') ? `$${s.slice(1).toUpperCase()}` : s.toUpperCase();
}

/** v7.13 (M6) — errors are stored as CODES, never as frozen translated
 *  strings, so a language switch re-renders them in the new language.
 *  Dynamic values (e.g. a raw upstream message) travel as params. */
type ErrorCode =
  | 'empty'
  | 'evm'
  | 'invalid'
  | 'notMint'
  | 'mintNotFound'
  | 'pairGuidance'
  | 'generic'
  | 'pasteFailed'
  // v7.14 — ticker/name lookup outcomes.
  | 'searchEmpty'
  | 'searchFailed'
  | 'raw';

interface ScanError {
  code: ErrorCode;
  /** Raw message, only for code 'raw' (untranslatable upstream text). */
  raw?: string;
  /** Only for 'searchEmpty': the query the user typed. */
  q?: string;
}

function errorText(err: ScanError, t: Dict): string {
  switch (err.code) {
    case 'empty':
      return t.emptyMintError;
    case 'evm':
      return t.evmError;
    case 'invalid':
      return t.invalidError;
    case 'notMint':
      return t.notMintError;
    case 'mintNotFound':
      return t.mintNotFoundError;
    case 'pairGuidance':
      return t.pairGuidanceError;
    case 'pasteFailed':
      return t.pasteFailed;
    case 'searchEmpty':
      return t.searchEmpty(err.q ?? '');
    case 'searchFailed':
      return t.searchFailed;
    case 'generic':
      return t.genericError;
    case 'raw':
      return err.raw ?? t.genericError;
  }
}

/** Map a thrown error to a code by matching the scanner's translated
 *  messages across every locale (scanToken throws localized strings);
 *  anything unrecognised stays a 'raw' message shown as-is. */
function errorCodeFrom(e: unknown): ScanError {
  const msg = e instanceof Error ? e.message : '';
  if (!msg) return { code: 'generic' };
  for (const l of LANGS) {
    const d = STRINGS[l];
    if (msg === d.invalidError) return { code: 'invalid' };
    if (msg === d.notMintError) return { code: 'notMint' };
    if (msg === d.mintNotFoundError) return { code: 'mintNotFound' };
    if (msg === d.pairGuidanceError) return { code: 'pairGuidance' };
    if (msg === d.genericError) return { code: 'generic' };
    if (msg === d.emptyMintError) return { code: 'empty' };
    if (msg === d.evmError) return { code: 'evm' };
  }
  return { code: 'raw', raw: msg };
}

/** v7.13 (H2) — cancellation/deadline opts passed to the secondary
 *  checks (fresh wallets, inter-wallet transfers, LP unlocks).
 *  The opts type is scanner.ts's CheckAbortOpts; all three checks
 *  accept it as an optional trailing param. */

/** Token logo from the Metaplex metadata image (or the DexScreener image
 *  fallback); always falls back to a plain letter avatar — the first letter
 *  of the symbol — when the image is missing or fails to load, never an
 *  empty gray box. `small` renders the ~20px version for recent-scan chips. */
function TokenLogo({
  url,
  symbol,
  small,
}: {
  url: string | null;
  symbol: string;
  small?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const letter = (symbol.replace(/^\$/, '') || '?').charAt(0).toUpperCase();
  const cls = small ? 'token-logo token-logo-sm' : 'token-logo';
  if (!url || failed) {
    return (
      <div className={`${cls} token-logo-fallback`} aria-hidden="true">
        {letter}
      </div>
    );
  }
  return (
    <img
      src={url}
      alt=""
      className={cls}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

const THEME_STORAGE_KEY = 'rugradar-theme';
type Theme = 'light' | 'dark';

function detectTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // storage unavailable — fall back to light
  }
  return 'light';
}

/** v7.14 — Sederhana / Rinci. A first-time visitor (or anyone who does not
 *  want nine cards at once) lands on Sederhana; the full list is one tap
 *  away, so nothing is hidden — only deferred. Rinci is remembered, so a
 *  trader who wants everything never has to ask twice. */
const VIEW_KEY = 'rugradar-view';
type ViewMode = 'simple' | 'detail';

function detectView(): ViewMode {
  try {
    const saved = window.localStorage.getItem(VIEW_KEY);
    if (saved === 'simple' || saved === 'detail') return saved;
  } catch {
    // storage unavailable — default to the simplest view
  }
  return 'simple';
}

/** The core checks Sederhana always shows: the four scored ones, plus the
 *  honeypot/sell check — it is not scored, but "can I get out?" is the
 *  first question a trader asks, and it hosts the sell simulator. Every
 *  other extra check joins them only when it has something to report
 *  (warn / fail), so the short list never swallows a real problem. */
const CORE_CHECKS = new Set(['mint', 'freeze', 'holders', 'liquidity', 'sellable']);

/** v7.14 — score trend over the saved scans of the token on screen
 *  (oldest → newest). 0 sits at the bottom, 100 at the top. */
function ScoreSpark({ entries }: { entries: number[] }) {
  const w = 150;
  const h = 34;
  const pts = entries.map((score, i) => {
    const x = entries.length === 1 ? w / 2 : (i / (entries.length - 1)) * w;
    const y = h - (Math.max(0, Math.min(100, score)) / 100) * h;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      aria-hidden="true"
      focusable="false"
    >
      <polyline
        points={pts.join(' ')}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface RecentScan {
  mint: string;
  name: string;
  symbol: string;
  score: number;
  logoUrl: string | null;
}

const RECENT_KEY = 'rugradar-recent';
const RECENT_MAX = 8;

function loadRecent(): RecentScan[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (e): e is RecentScan =>
          typeof e === 'object' &&
          e !== null &&
          typeof (e as RecentScan).mint === 'string' &&
          typeof (e as RecentScan).name === 'string' &&
          typeof (e as RecentScan).symbol === 'string' &&
          typeof (e as RecentScan).score === 'number',
      )
      // Entries saved before v7.3 have no logoUrl — default to null
      // (letter avatar) instead of dropping the entry.
      .map((e) => ({
        ...e,
        logoUrl: typeof e.logoUrl === 'string' ? e.logoUrl : null,
      }))
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** v7.12 — score history: one entry per scan (mint, score, verdict,
 *  top-10 share, timestamp), newest first, max 20, persisted so a
 *  re-scan days later can show "since last scan". Separate from the
 *  recent-scans chips (which hold no top-10 or timestamp). */
interface HistoryEntry {
  mint: string;
  score: number;
  verdict: Verdict;
  top10: number | null;
  at: number; // epoch ms
}

const HISTORY_KEY = 'rugradar-history';
const HISTORY_MAX = 20;

function loadHistory(): HistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (e): e is HistoryEntry =>
          typeof e === 'object' &&
          e !== null &&
          typeof (e as HistoryEntry).mint === 'string' &&
          typeof (e as HistoryEntry).score === 'number' &&
          typeof (e as HistoryEntry).verdict === 'string' &&
          typeof (e as HistoryEntry).at === 'number',
      )
      .map((e) => ({
        ...e,
        top10: typeof e.top10 === 'number' ? e.top10 : null,
      }))
      .slice(0, HISTORY_MAX);
  } catch {
    return [];
  }
}

function recordHistoryEntry(entry: HistoryEntry): void {
  try {
    const next = [entry, ...loadHistory().filter((e) => e.mint !== entry.mint)].slice(
      0,
      HISTORY_MAX,
    );
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable — non-fatal
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      return true;
    } catch {
      return false;
    }
  }
}

/** Score gauge: SVG ring, 0-100. */
function Gauge({ score, ariaLabel }: { score: number; ariaLabel: string }) {
  const r = 78;
  const c = 2 * Math.PI * r;
  const offset = c - (score / 100) * c;
  // v7.10 (B8) — the ring color comes from the theme variables, not
  // hardcoded hex, so it matches the brighter dark palette too.
  const colorVar =
    score >= 80 ? 'var(--green)' : score >= 50 ? 'var(--amber)' : 'var(--red)';
  const verdictClass =
    score >= 80 ? 'gauge-safe' : score >= 50 ? 'gauge-warn' : 'gauge-danger';
  // v7.10 (UI 2) — animate 0 → score on mount: start at a full offset,
  // then flip to the target after paint so the CSS transition runs.
  // On a rescan the same transition carries the ring to the new score.
  const [animated, setAnimated] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setAnimated(true));
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <div className={`gauge ${verdictClass}`}>
      <svg viewBox="0 0 200 200" role="img" aria-label={ariaLabel}>
        <circle
          cx="100"
          cy="100"
          r={r}
          fill="none"
          className="gauge-track"
          strokeWidth="16"
        />
        <circle
          cx="100"
          cy="100"
          r={r}
          fill="none"
          className="gauge-ring"
          style={{ stroke: colorVar }}
          strokeWidth="16"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={animated ? offset : c}
          transform="rotate(-90 100 100)"
        />
        <text x="100" y="98" textAnchor="middle" className="gauge-score" style={{ fill: colorVar }}>
          {score}
        </text>
        <text x="100" y="122" textAnchor="middle" className="gauge-max">
          / 100
        </text>
      </svg>
    </div>
  );
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => detectLang());
  const [theme, setTheme] = useState<Theme>(() => detectTheme());
  const [mint, setMint] = useState('');
  const [loading, setLoading] = useState(false);
  // v7.13 (M6) — error stored as a code, translated at render time.
  const [error, setError] = useState<ScanError | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [copied, setCopied] = useState<'result' | 'link' | 'address' | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [loadingStep, setLoadingStep] = useState(0);
  // v7.13 (M6) — pair-note params, translated at render time.
  const [pairNote, setPairNote] = useState<{ name: string; symbol: string } | null>(null);
  const [recent, setRecent] = useState<RecentScan[]>(() => loadRecent());
  // v7.12 — diff vs the previous scan of this mint (null = first scan).
  const [historyDiff, setHistoryDiff] = useState<{
    scoreDelta: number;
    top10Delta: number | null;
    prevVerdict: Verdict;
    prevAt: number;
  } | null>(null);
  // v7.12 — share-card feedback (idle | done | failed).
  const [shareCardState, setShareCardState] = useState<'idle' | 'done' | 'failed'>('idle');
  // v7.13 (L7) — share-card render/share in progress (button guard).
  const [shareCardBusy, setShareCardBusy] = useState(false);
  // v7.12 — fresh-wallet share (secondary step; null = not applicable).
  const [freshWallets, setFreshWallets] = useState<
    null | 'checking' | { fresh: number; checked: number; unknown: number; total: number }
  >(null);
  // v7.12.5 — post-launch inter-wallet transfers (secondary step;
  // 'unavailable' = the check ran but nothing could be read).
  const [interWallet, setInterWallet] = useState<
    null | 'checking' | 'unavailable' | InterWalletResult
  >(null);
  // v7.12 — LP unlock countdown (secondary step; null = none / n/a).
  const [lpUnlock, setLpUnlock] = useState<
    null | 'checking' | { unlockAtMs: number; lockerType: string; lockerCount: number }
  >(null);
  const [batchText, setBatchText] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  // v7.13 (M6) — batch error stored as a code (+ count param), translated
  // at render time.
  type BatchError =
    | { code: 'batchEmpty' | 'batchMax' }
    | { code: 'batchInvalid'; count: number };
  const [batchError, setBatchError] = useState<BatchError | null>(null);
  const [batchRows, setBatchRows] = useState<
    {
      mint: string;
      status: 'pending' | 'scanning' | 'done' | 'error';
      name?: string;
      symbol?: string;
      score?: number;
      verdict?: Verdict;
      error?: ScanError;
    }[]
  >([]);
  // v7.14 — symbol search: shown when the input is a ticker/name ("WIF")
  // rather than a mint address.
  const [searchHits, setSearchHits] = useState<DexSearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  // v7.14 — sell-size simulation: the price impact of selling a real
  // amount, quoted on demand (the scan's honeypot probe is a fixed ~$1).
  const [sellSim, setSellSim] = useState<null | 'checking' | SellSim | 'none'>(null);
  const [sellAmount, setSellAmount] = useState(SELL_SIZES[1]);
  // v7.14 — Sederhana / Rinci, and the saved scan history of the token on
  // screen (for the score trend).
  const [viewMode, setViewMode] = useState<ViewMode>(() => detectView());
  const [scanHistory, setScanHistory] = useState<HistoryEntry[]>(() => loadHistory());
  const [methodOpen, setMethodOpen] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const resultRef = useRef<HTMLElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  // v7.13 (M4/H2) — synchronous in-flight guard + incrementing scan id:
  // setLoading(true) lands only after re-render, so two runScan calls in
  // one tick would both pass a `loading` check. The id also lets stale
  // secondaries abort (see the secondary-checks effect).
  const scanIdRef = useRef(0);
  const scanInFlightRef = useRef(false);

  const t = STRINGS[lang];

  // Apply the theme to <html> so the CSS variables switch, and persist it.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // storage unavailable — non-fatal
    }
  }, [theme]);

  // v7.14 — remember the view mode the same way, so a trader who chose
  // Rinci is never dropped back into Sederhana on the next visit.
  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_KEY, viewMode);
    } catch {
      // storage unavailable — non-fatal
    }
  }, [viewMode]);

  // v7.13 (L3) — set <html lang> at mount too, not only inside switchLang:
  // the shell script in index.html covers first paint, but React owns the
  // attribute from here on (e.g. after a language change + remount).
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  // Tick every 30s so the "updated X min ago" line stays fresh.
  useEffect(() => {
    if (!result) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [result]);

  // v7.13 (H2) — the three secondary steps run SEQUENTIALLY in one
  // effect, only AFTER a result renders, never blocking the 3-second
  // scan: fresh wallets first, then inter-wallet transfers (creator
  // fetch first — the amber rule needs it), then LP unlocks. They used
  // to fire in parallel and could trip the proxy's 120 req/min limit on
  // their own. Each step checks cancellation before writing state, so a
  // stale result never overwrites the new one; a new scan / language
  // switch / batch start bumps scanIdRef and aborts the chain.
  useEffect(() => {
    if (!result) {
      setFreshWallets(null);
      setInterWallet(null);
      setLpUnlock(null);
      return;
    }
    const myScanId = scanIdRef.current;
    const opts: CheckAbortOpts = {
      isCancelled: () => scanIdRef.current !== myScanId,
      deadlineMs: Date.now() + 90_000,
    };
    let cancelled = false;
    const isStale = () => cancelled || opts.isCancelled?.() === true;
    const hasHolders = !!result.top10Holders && result.top10Holders.length > 0;
    const holderAccounts = result.top10Holders?.map((h) => h.address) ?? [];
    const top5 = result.top10Holders?.slice(0, 5).map((h) => h.address) ?? [];
    const sinceMs =
      result.pairAgeDays != null ? Date.now() - result.pairAgeDays * 86_400_000 : null;
    const mint = result.mint;
    // LP unlocks run only when the LP is not effectively burned (the LP
    // check's own ≥95% "burned" line — a burned LP has nothing left to
    // unlock) and the token is not on a bonding curve (no LP yet). NOTE:
    // burnedPct can be null (e.g. BONK's top pair is an Orca pool with
    // no LP mint) while RugCheck still reports real lockers on other
    // pools — null must NOT skip the check. Unlike fresh/transfers, the
    // LP check does not need top-10 holders.
    const skipLp = result.isBondingCurve || (result.lpBurnedPct ?? 0) >= 95;
    void (async () => {
      if (!hasHolders) {
        setFreshWallets(null);
        setInterWallet(null);
      } else {
        setFreshWallets('checking');
        const fresh = await checkFreshWallets(holderAccounts, opts).catch(() => null);
        if (isStale()) return;
        setFreshWallets(fresh);
        setInterWallet('checking');
        // Capture before the await below — TS narrowing of top10Holders
        // does not survive across an await boundary.
        const creator = await fetchRugCheckCreator(mint).catch(() => null);
        if (isStale()) return;
        const r = await checkInterWalletTransfers(mint, top5, sinceMs, creator, opts).catch(() => null);
        if (isStale()) return;
        setInterWallet(r == null || r.checked === 0 ? 'unavailable' : r);
      }
      if (skipLp) {
        setLpUnlock(null);
        return;
      }
      setLpUnlock('checking');
      const lp = await checkLpUnlocks(mint, opts).catch(() => null);
      if (isStale()) return;
      setLpUnlock(lp);
    })();
    return () => {
      cancelled = true;
    };
  }, [result]);

  // Methodology modal (v7.10 B10): Escape closes, Tab is trapped
  // inside the modal, and focus returns to the trigger on close.
  useEffect(() => {
    if (!methodOpen) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const modal = modalRef.current;
    modal?.querySelector<HTMLButtonElement>('.modal-close')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMethodOpen(false);
        return;
      }
      if (e.key !== 'Tab' || !modal) return;
      const focusables = Array.from(
        modal.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previouslyFocused?.focus?.();
    };
  }, [methodOpen]);

  // Scroll the result into view when a scan finishes, so the verdict and
  // the reasons are visible on mobile without hunting for them.
  useEffect(() => {
    if (result && !loading) {
      // v7.13 (L13) — instant scroll when reduced motion is preferred.
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      resultRef.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
  }, [result, loading]);

  // Keep the browser tab title in sync with the UI language.
  useEffect(() => {
    document.title = STRINGS[lang].pageTitle;
  }, [lang]);

  // Stepped loading checklist: 1/3 mint → 2/3 holders → 3/3 market,
  // advancing every ~3s while a scan is running. The step clamps at 3/3
  // (it used to cycle back to 1/3, which would un-check finished steps
  // on a long scan) — step 3 stays active until the scan finishes.
  useEffect(() => {
    if (!loading) return;
    setLoadingStep(0);
    const id = window.setInterval(() => setLoadingStep((s) => Math.min(s + 1, 2)), 3000);
    return () => window.clearInterval(id);
  }, [loading]);

  async function runScan(address: string, useLang: Lang = lang, recordHistory = true) {
    // A scan is already running (e.g. Enter pressed while the buttons
    // are disabled) — ignore the duplicate so two scans cannot race.
    // v7.13 (H1/M4): guard on batchRunning too, and on a synchronous
    // in-flight ref — setLoading(true) lands only after re-render, so
    // two runScan calls in one tick would both pass a `loading` check.
    if (loading || batchRunning || scanInFlightRef.current) return;
    const raw = address.trim();
    if (!raw) {
      setError({ code: 'empty' });
      return;
    }
    // An EVM address must never be fed to the URL extractor — a long hex
    // string can contain a 32+ char base58-looking run by accident.
    // v7.13 (L1): case-insensitive — 0X… is EVM too.
    if (raw.toLowerCase().startsWith('0x')) {
      setError({ code: 'evm' });
      return;
    }
    // Smart input: a pasted DexScreener / Pump.fun / Birdeye / Solscan
    // link (or any text containing an address) yields the mint inside it.
    const candidate = extractMintCandidate(raw);
    if (!candidate || !BASE58_RE.test(candidate)) {
      // No usable address in the text — it may be a ticker or a name
      // ("WIF", "bonk"), which traders often have instead of the mint.
      // Look it up rather than only rejecting it.
      void lookupByName(raw);
      return;
    }
    if (candidate !== raw) setMint(candidate); // show the extracted address
    const addr = candidate;
    if (!BASE58_RE.test(addr)) {
      setError({ code: 'invalid' });
      return;
    }
    // v7.13 (M4): claim the in-flight slot synchronously and take a scan
    // id; only this id may write the result/error afterwards.
    scanInFlightRef.current = true;
    const myScanId = ++scanIdRef.current;
    setLoading(true);
    setError(null);
    // v7.13 (M3): the previous result stays on screen while the new scan
    // runs — on error only the error state is set, the good score is
    // never wiped. (pairNote/historyDiff are re-set on success below.)
    setCopyFailed(false);
    setShareCardState('idle');
    // v7.14 — the sell simulation and the search hits belong to the token
    // that WAS on screen, never to the one now being scanned. (v7.13 M3
    // keeps the previous result visible on error, so pairNote/historyDiff
    // are re-set on success instead of cleared here.)
    setSellSim(null);
    setSearchHits(null);
    try {
      const res = await scanToken(addr, useLang);
      // Stale completion (a newer scan started) — never overwrite it.
      if (scanIdRef.current !== myScanId) return;
      setResult(res);
      // v7.12 — score history + diff: compare against the previous scan
      // of this mint (if any) BEFORE recording the new one, so the diff
      // line shows score/top-10 movement and any verdict change. A
      // language-switch re-scan does not record a new entry (it would
      // pollute history with a same-minute duplicate) but still shows
      // the diff against the last real scan.
      const prev = loadHistory().find((e) => e.mint === res.mint) ?? null;
      setHistoryDiff(
        prev
          ? {
              scoreDelta: res.score - prev.score,
              top10Delta:
                res.top10SharePct != null && prev.top10 != null
                  ? res.top10SharePct - prev.top10
                  : null,
              prevVerdict: prev.verdict,
              prevAt: prev.at,
            }
          : null,
      );
      if (recordHistory) {
        recordHistoryEntry({
          mint: res.mint,
          score: res.score,
          verdict: res.verdict,
          top10: res.top10SharePct,
          at: Date.now(),
        });
        // Keep the on-screen trend in step with what was just recorded.
        setScanHistory(loadHistory());
      }
      // The scan may have resolved a pair address to its base token —
      // show the resolved mint in the input and the shareable link.
      setMint(res.mint);
      // v7.13 (M6): store the pair-note params, translate at render time.
      setPairNote(
        res.resolvedFromPair
          ? { name: res.name, symbol: upperSymbol(res.symbol) }
          : null,
      );
      // v7.13 (L6): a language-switch re-scan (recordHistory=false) must
      // not pollute Recents or rewrite ?mint= either.
      if (recordHistory) {
        // Recent scans: newest first, deduped by mint, max 8, persisted.
        const entry: RecentScan = {
          mint: res.mint,
          name: res.name,
          symbol: res.symbol,
          score: res.score,
          logoUrl: res.logoUrl,
        };
        setRecent((prev) => {
          const next = [entry, ...prev.filter((r) => r.mint !== res.mint)].slice(0, RECENT_MAX);
          try {
            window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
          } catch {
            // storage unavailable — non-fatal
          }
          return next;
        });
        try {
          window.history.replaceState(
            null,
            '',
            `${window.location.pathname}?mint=${encodeURIComponent(res.mint)}`,
          );
        } catch {
          // history API unavailable (e.g. file://) — non-fatal
        }
      }
    } catch (e) {
      // v7.13 (M3/M4/M6): only the error state changes — the previous
      // result stays on screen — the error is stored as a code, and a
      // stale completion never writes anything.
      if (scanIdRef.current !== myScanId) return;
      setError(errorCodeFrom(e));
    } finally {
      // Only the latest scan clears the loading state; the in-flight
      // slot is always released (a stale scan must never brick scanning).
      if (scanIdRef.current === myScanId) setLoading(false);
      scanInFlightRef.current = false;
    }
  }

  // v7.12 — batch scan: up to 10 mints, one per line, scanned
  // SEQUENTIALLY (each scan is ~10–25 RPC calls; parallel batches
  // would trip the proxy's 120 req/min per-IP limit). A row tap loads
  // the full single-scan result. Each completed row is recorded in the
  // score history (F1) so a later single scan diffs against it.
  async function runBatch() {
    if (batchRunning || loading) return;
    // v7.13 (M5): dedupe lines keeping the first occurrence (exact
    // strings after trim — mints are case-sensitive base58).
    // v7.13 (H2): a batch start bumps the scan id so stale secondaries
    // from the previous single scan abort.
    scanIdRef.current += 1;
    const lines = [
      ...new Set(
        batchText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (lines.length === 0) {
      setBatchError({ code: 'batchEmpty' });
      return;
    }
    if (lines.length > 10) {
      setBatchError({ code: 'batchMax' });
      return;
    }
    setBatchError(null);
    setBatchRows(lines.map((mint) => ({ mint, status: 'pending' as const })));
    setBatchRunning(true);
    setBatchProgress({ done: 0, total: lines.length });
    let invalid = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      setBatchRows((prev) =>
        prev.map((r, j) => (j === i ? { ...r, status: 'scanning' as const } : r)),
      );
      const candidate = extractMintCandidate(raw);
      if (!candidate || !BASE58_RE.test(candidate)) {
        invalid++;
        setBatchRows((prev) =>
          prev.map((r, j) =>
            j === i ? { ...r, status: 'error' as const, error: { code: 'invalid' as const } } : r,
          ),
        );
      } else {
        try {
          const res = await scanToken(candidate, lang);
          setBatchRows((prev) =>
            prev.map((r, j) =>
              j === i
                ? {
                    mint: res.mint,
                    status: 'done' as const,
                    name: res.name,
                    symbol: res.symbol,
                    score: res.score,
                    verdict: res.verdict,
                  }
                : r,
            ),
          );
          recordHistoryEntry({
            mint: res.mint,
            score: res.score,
            verdict: res.verdict,
            top10: res.top10SharePct,
            at: Date.now(),
          });
        } catch (e) {
          setBatchRows((prev) =>
            prev.map((r, j) =>
              j === i
                ? {
                    ...r,
                    status: 'error' as const,
                    error: errorCodeFrom(e),
                  }
                : r,
            ),
          );
        }
      }
      setBatchProgress({ done: i + 1, total: lines.length });
    }
    setBatchRunning(false);
    if (invalid > 0) setBatchError({ code: 'batchInvalid', count: invalid });
  }

  // Auto-run a scan when the page is opened with ?mint=<address> (shareable link).
  useEffect(() => {
    const m = new URLSearchParams(window.location.search).get('mint');
    if (m) {
      setMint(m);
      void runScan(m);
    }
    // Run once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function switchLang(next: Lang) {
    if (next === lang) return;
    setLang(next);
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // storage unavailable — non-fatal
    }
    document.documentElement.lang = next;
    // Re-scan the current token so check texts switch language too.
    // (recordHistory=false: a language switch is not a new scan.)
    if (result) {
      await runScan(result.mint, next, false);
    }
  }

  // v7.14 — a ticker/name typed instead of an address: look it up on
  // DexScreener and let the user tap the right token. "No match" is about
  // the query; a thrown error is about the API — different codes, so the
  // message follows the UI language like every other error.
  async function lookupByName(q: string) {
    const text = q.trim();
    if (text.length < 2) {
      setError({ code: 'invalid' });
      return;
    }
    setError(null);
    setResult(null);
    setSearchHits(null);
    setSellSim(null);
    setSearching(true);
    try {
      const hits = await searchDexTokens(text);
      setSearchHits(hits);
      if (hits.length === 0) setError({ code: 'searchEmpty', q: text });
    } catch {
      setError({ code: 'searchFailed' });
    } finally {
      setSearching(false);
    }
  }

  // v7.14 — quote a sell of `usd` worth of the scanned token and show what
  // comes back plus the price impact. 'none' covers both "no route at this
  // size" and "API unreachable": the honeypot check already reports a
  // missing route, so one neutral line here is enough.
  async function runSellSim(usd: number) {
    const res = result;
    const price = res?.priceUsd ?? null;
    if (!res || price == null) return;
    setSellSim('checking');
    const sim = await simulateSell(res.mint, res.decimals, price, usd).catch(() => null);
    setSellSim(sim ?? 'none');
  }

  function flashCopied(which: 'result' | 'link' | 'address') {
    setCopied(which);
    window.setTimeout(() => setCopied((c) => (c === which ? null : c)), 2000);
  }

  function clearInput() {
    setMint('');
    setError(null);
    setSearchHits(null);
    setSellSim(null);
    // The old result belongs to the cleared address — drop it too, so a
    // stale score does not stay on screen with an empty input.
    setResult(null);
    setPairNote(null);
    // Clearing the input also clears the shareable ?mint= link, so a stale
    // address is not re-scanned on the next reload.
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // history API unavailable — non-fatal
    }
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setMint(text.trim());
        setError(null);
      }
    } catch {
      // Clipboard read needs a user gesture + permission; on mobile
      // browsers it can be denied — show the friendly message instead.
      setError({ code: 'pasteFailed' });
    }
  }

  async function copyAddress() {
    if (!result) return;
    const ok = await copyText(result.mint);
    if (ok) {
      setCopyFailed(false);
      flashCopied('address');
    } else {
      setCopyFailed(true);
    }
  }

  async function shareResult() {
    if (!result) return;
    const url = `${window.location.origin}${window.location.pathname}?mint=${encodeURIComponent(result.mint)}`;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: t.shareTitle,
          text: t.shareText(result.name, upperSymbol(result.symbol), result.score),
          url,
        });
        return;
      } catch (e) {
        // User cancelled the share sheet — do nothing. Any other error
        // falls through to the copy-link fallback below.
        if (e instanceof Error && e.name === 'AbortError') return;
      }
    }
    const ok = await copyText(url);
    if (ok) {
      setCopyFailed(false);
      flashCopied('link');
    } else {
      setCopyFailed(true);
    }
  }

  // v7.12 — share card: render the result as a PNG, then prefer the
  // native share sheet (mobile) when it accepts files, otherwise
  // download the file. A cancelled share sheet is not an error.
  async function shareCardImage() {
    // v7.13 (L7): in-progress guard — a double-click rendered two
    // canvases / two share sheets.
    if (!result || shareCardBusy) return;
    setShareCardBusy(true);
    try {
      const blob = await renderShareCard(result, t);
      // v7.13 (L8): an empty sanitized symbol (e.g. "!!!") made
      // "rugradar--81.png" — fall back to the mint, then 'token'.
      const safeSymbol = result.symbol.toLowerCase().replace(/[^a-z0-9]/g, '');
      const fallback =
        result.mint.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'token';
      const file = new File(
        [blob],
        `rugradar-${safeSymbol || fallback}-${result.score}.png`,
        { type: 'image/png' },
      );
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: t.shareTitle,
          text: t.shareText(result.name, upperSymbol(result.symbol), result.score),
        });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
      setShareCardState('done');
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return; // user cancelled
      setShareCardState('failed');
    } finally {
      setShareCardBusy(false);
    }
  }

  async function copyResultText() {
    if (!result) return;
    const lines = sortedChecks
      .map((c) =>
        c.scored
          ? `• ${c.title}: ${c.score}/${c.maxScore}`
          : `• ${c.title}: ${c.status === 'pass' ? 'OK' : c.status === 'info' ? '?' : c.status === 'na' ? 'n/a' : '!'}`,
      )
      .join('\n');
    const ok = await copyText(
      t.copySummary({
        name: result.name,
        symbol: result.symbol,
        score: result.score,
        verdict: verdictLabel(result.verdict, t),
        checks: lines,
        mint: result.mint,
        summary: buildRiskSummary(result, lang),
      }),
    );
    if (ok) {
      setCopyFailed(false);
      flashCopied('result');
    } else {
      setCopyFailed(true);
    }
  }

  async function copyLink() {
    if (!result) return;
    const url = `${window.location.origin}${window.location.pathname}?mint=${encodeURIComponent(result.mint)}`;
    const ok = await copyText(url);
    if (ok) {
      setCopyFailed(false);
      flashCopied('link');
    } else {
      setCopyFailed(true);
    }
  }

  const change = result?.priceChange24hPct;
  const changeClass =
    change == null || change === 0 ? '' : change > 0 ? 'stat-pos' : 'stat-neg';
  // No trading pair found at all = the token has no market yet. A low score
  // from that alone should not read like a confirmed rug pull.
  const noMarket = result != null && result.pairUrl == null;
  // Risk level line under the gauge, derived from the verdict — the score
  // is a SAFETY score (100 = safest), so say the risk level explicitly.
  const riskLevelText =
    result == null
      ? ''
      : result.verdict === 'Aman'
        ? t.riskLow
        : result.verdict === 'Waspada'
          ? t.riskMid
          : t.riskHigh;
  // Which account types were actually excluded from the top-10
  // calculation (pool vault / burn address / exchange wallets).
  const excludedLabels = result
    ? [
        result.excludedKinds.pool ? t.excludedPool : null,
        result.excludedKinds.burn ? t.excludedBurn : null,
        result.excludedKinds.exchange ? t.excludedExchange : null,
      ].filter((s): s is string => s != null)
    : [];
  const holdersExcludedNote =
    excludedLabels.length > 0
      ? t.holdersExcludedNote(excludedLabels.join(', '))
      : t.holdersExcludedNone;

  // Market-context card: thin liquidity is dangerous even when the
  // authorities are revoked — the ratio is the honest signal for it.
  // The card shows the AGGREGATE liquidity/volume (all DEX pairs) and
  // the aggregate-based ratio, falling back to the top-pair ratio when
  // no aggregate is available. The scored liquidity check still uses
  // the top pair only — this is display-only.
  const displayRatioPct =
    result?.totalLiquidityRatioPct ?? result?.liquidityRatioPct ?? null;
  // v7.12.7 — a thin DEX-only ratio on a big coin (BONK 0.4%) reads as a
  // red alarm next to a green 81 score, but most of a big token's volume
  // lives on CEX, not DEX. When 24h volume is healthy (≥ $100K — the
  // same band the score calls full marks), the ratio is neutral context
  // with a one-line explanation, not an alarm. Only a thin ratio WITH
  // weak volume keeps the amber warning.
  const thinRatio = result != null && displayRatioPct != null && displayRatioPct < 1;
  const totalVol24h = result?.totalVolume24hUsd ?? result?.volume24hUsd ?? null;
  const healthyVolume = totalVol24h != null && totalVol24h >= 100_000;
  const thinLiquidity = thinRatio && !healthyVolume;
  const thinRatioCexNote = thinRatio && healthyVolume;
  const pairAgeText =
    result == null || result.pairAgeDays == null
      ? '—'
      : result.pairAgeDays < 1
        ? `< 1 ${t.days}`
        : `${Math.floor(result.pairAgeDays)} ${t.days}`;
  const ratioText =
    result == null || displayRatioPct == null ? '—' : fmtPct(displayRatioPct);

  // v7.10.1 (UI 7b) — failed checks first, and within a status group
  // the biggest point loss leads, so a judge scanning a red token sees
  // the reason immediately: for PYUSD the Token-2022 DANGER card (−35)
  // now leads, then Holder (−30), then Mint/Freeze (−20 each, stable
  // order). Unscored checks lose 0 points, so they sort after scored
  // ones in their group. Stable otherwise (Array.sort is stable).
  // Used by the check list and the copied text alike.
  const CHECK_RANK: Record<string, number> = { fail: 0, warn: 1, pass: 2, info: 3, na: 4 };
  const sortedChecks = result
    ? [...result.checks].sort(
        (a, b) =>
          CHECK_RANK[a.status] - CHECK_RANK[b.status] ||
          (b.maxScore - b.score) - (a.maxScore - a.score),
      )
    : [];
  // v7.14 — Sederhana lists the core checks plus anything that went wrong;
  // Rinci lists every check. `hiddenChecks` drives the expand button, so the
  // short list is never a dead end.
  const detail = viewMode === 'detail';
  const visibleChecks = detail
    ? sortedChecks
    : sortedChecks.filter(
        (c) => CORE_CHECKS.has(c.id) || c.status === 'warn' || c.status === 'fail',
      );
  const hiddenChecks = sortedChecks.length - visibleChecks.length;
  // Newest-first history for this mint, reversed so the sparkline reads
  // left (oldest) → right (newest).
  const mintTrend = result
    ? scanHistory
        .filter((e) => e.mint === result.mint)
        .slice(0, 12)
        .reverse()
    : [];

  function relativeUpdated(scannedAt: string): string {
    const mins = Math.max(
      0,
      Math.floor((nowTick - new Date(scannedAt).getTime()) / 60_000),
    );
    if (mins < 1) return t.updatedJustNow;
    if (mins < 60) return t.updatedMinutes(mins);
    return t.updatedHours(Math.floor(mins / 60));
  }

  return (
    <div className="page">
      <header className="hero">
        <div className="lang-row">
          <button
            type="button"
            className="theme-toggle"
            aria-label={theme === 'dark' ? t.themeToLight : t.themeToDark}
            title={theme === 'dark' ? t.themeToLight : t.themeToDark}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? (
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
          {/* v7.11 — 7-language select (was a 2-button ID/EN toggle).
            Native <select> keeps it compact in the header on mobile and
            works with keyboard/screen readers; switching re-scans. */}
          <select
            className="lang-select"
            value={lang}
            onChange={(e) => void switchLang(e.target.value as Lang)}
            disabled={loading || batchRunning}
            aria-label="Language / Bahasa"
          >
            {LANGS.map((l) => (
              <option key={l} value={l}>
                {LANG_NAMES[l]}
              </option>
            ))}
          </select>
        </div>
        <p className="eyebrow">{t.eyebrow}</p>
        <img src={`${import.meta.env.BASE_URL}logo.png`} className="brand-logo" alt="RugRadar logo" width={76} height={76} />
        <h1>
          Rug<span className="accent">Radar</span>
        </h1>
        <p className="tagline">{t.tagline}</p>
      </header>

      <main className="card">
        <div className="scan-bar">
          <label className="field-label" htmlFor="mint">
            {t.fieldLabel}
          </label>
          <div className="input-row">
          <div className="input-wrap">
            <input
              id="mint"
              type="text"
              value={mint}
              onChange={(e) => {
                const v = e.target.value;
                setMint(v);
                // v7.13 (L4): clear the error on ANY input change, not
                // only when the input becomes empty.
                setError(null);
                if (!v.trim()) clearInput();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void runScan(mint);
              }}
              placeholder={t.placeholder}
              title={mint || undefined}
              spellCheck={false}
              autoComplete="off"
            />
            {/* Paste + clear live INSIDE the input (right side): on mobile
              the input row is then just input + Scan button, no extra
              full-width Paste button eating vertical space. Paste is
              always visible; × only when there is text to clear. */}
            <div className="input-icons">
              <button
                type="button"
                className="input-paste-icon"
                aria-label={t.pasteInput}
                title={t.pasteInput}
                onClick={() => void pasteFromClipboard()}
                disabled={loading || batchRunning}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                  <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
                </svg>
              </button>
              {mint && (
                <button
                  type="button"
                  className="input-clear"
                  aria-label={t.clearInput}
                  title={t.clearInput}
                  onClick={clearInput}
                  disabled={loading || batchRunning}
                >
                  ×
                </button>
              )}
            </div>
          </div>
          <span className="btn-glow">
          <button
            className="btn-primary"
            onClick={() => void runScan(mint)}
            disabled={loading || batchRunning}
          >
            {loading ? t.scanningButton : t.scanButton}
          </button>
          </span>
          </div>
        </div>

        <div className="examples">
          <span>{t.tryExamples}</span>
          {EXAMPLES.map((ex) => (
            <button
              key={ex.label}
              className="chip"
              onClick={() => {
                setMint(ex.mint);
                void runScan(ex.mint);
              }}
              disabled={loading || batchRunning}
            >
              {ex.label}
            </button>
          ))}
        </div>

        {recent.length > 0 && (
          <div className="recent">
            <span>{t.recentScansTitle}</span>
            <span className="recent-hint">{t.recentHint}</span>
            {recent.map((r) => (
              <button
                key={r.mint}
                className="chip chip-recent"
                onClick={() => {
                  setMint(r.mint);
                  void runScan(r.mint);
                }}
                disabled={loading || batchRunning}
                title={r.name}
              >
                <TokenLogo url={r.logoUrl} symbol={r.symbol} small />
                {upperSymbol(r.symbol)} · {r.score}
              </button>
            ))}
          </div>
        )}

        {searching && <p className="search-note">{t.searchSearching}</p>}

        {/* v7.14 — a ticker/name instead of an address: tap the right
          token to scan it. Liquidity is shown because the same ticker is
          routinely reused by copycat tokens. */}
        {searchHits && searchHits.length > 0 && (
          <div className="search-results">
            <span className="search-title">{t.searchTitle}</span>
            {searchHits.map((h) => (
              <button
                key={h.mint}
                type="button"
                className="search-hit"
                onClick={() => {
                  setMint(h.mint);
                  setSearchHits(null);
                  void runScan(h.mint);
                }}
                disabled={loading || batchRunning}
                title={h.mint}
              >
                <TokenLogo url={h.logoUrl} symbol={h.symbol} small />
                <span className="search-hit-main">
                  <strong>
                    {upperSymbol(h.symbol)}
                    {/* v7.14.1 — verified tokens carry Jupiter's flag: the
                      canonical token of a ticker has it, copycats do not. */}
                    {h.verified && (
                      <span className="search-hit-verified" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </strong>
                  {/* Two different mints can share a name ("dog in a hat"
                    appears twice) — the short address tells them apart
                    before a scan is spent on the wrong one. */}
                  <span className="search-hit-name">
                    {h.name} · {h.mint.slice(0, 4)}…{h.mint.slice(-4)}
                  </span>
                </span>
                <span className="search-hit-liq">{fmtUsd(h.liquidityUsd, lang)}</span>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className="error">
            {errorText(error, t)}{' '}
            {/* v7.13 (L5) — retry affordance, same pattern as the
              holders-unavailable card's rescan button. */}
            <button
              type="button"
              className="btn-secondary check-retry"
              onClick={() => void runScan(mint)}
              disabled={loading || batchRunning}
            >
              {t.rescan}
            </button>
          </div>
        )}

        {loading && (
          <div className="loading">
            {/* v7.10 (UI 8) — a live checklist instead of one cycling line:
              finished steps get a check, the current step a spinner. */}
            <ul className="load-steps" aria-live="polite">
              {[t.loadingStep1, t.loadingStep2, t.loadingStep3].map((label, i) => (
                <li
                  key={i}
                  className={
                    i < loadingStep ? 'load-done' : i === loadingStep ? 'load-active' : 'load-pending'
                  }
                >
                  <span className="load-mark" aria-hidden="true">
                    {i < loadingStep ? (
                      '✓'
                    ) : i === loadingStep ? (
                      <span className="load-spinner" />
                    ) : (
                      '○'
                    )}
                  </span>
                  {label}
                </li>
              ))}
            </ul>
            <div className="skeleton" aria-hidden="true">
              <div className="sk-gauge" />
              <div className="sk-line" />
              <div className="sk-line short" />
              <div className="sk-stats">
                <div className="sk-stat" />
                <div className="sk-stat" />
                <div className="sk-stat" />
                <div className="sk-stat" />
              </div>
              <div className="sk-line" />
              <div className="sk-line short" />
            </div>
          </div>
        )}

        {!loading && !result && !error && (
          <div className="how">
            <strong>{t.howTitle}</strong>
            {/* v7.10 (UI 10) — numbered steps with icons instead of plain
              gray paragraphs. */}
            <ol className="how-steps">
              <li>
                <span className="how-num" aria-hidden="true">
                  1
                </span>
                <span>{t.howStep1}</span>
              </li>
              <li>
                <span className="how-num" aria-hidden="true">
                  2
                </span>
                <span>{t.howStep2}</span>
              </li>
              <li>
                <span className="how-num" aria-hidden="true">
                  3
                </span>
                <span>{t.howStep3}</span>
              </li>
            </ol>
          </div>
        )}

        {result && (
          <section className="result" ref={resultRef}>
            <div className="result-head">
              <div className="token-id">
                <TokenLogo url={result.logoUrl} symbol={result.symbol} />
                <div>
                  <h2>
                    {result.name}{' '}
                    <span className="symbol">({upperSymbol(result.symbol)})</span>
                  </h2>
                  <p className="mint-line">
                    <code className="mint-full">{result.mint}</code>
                    <code className="mint-short" title={result.mint}>
                      {shortMint(result.mint)}
                    </code>
                    <button
                      type="button"
                      className="mint-copy"
                      aria-label={t.copyAddress}
                      title={t.copyAddress}
                      onClick={() => void copyAddress()}
                    >
                      {copied === 'address' ? '✓' : '⧉'}
                    </button>
                  </p>
                  {result.isBondingCurve && (
                    <p>
                      <span className="bonding-badge">{t.bondingCurveLabel}</span>
                    </p>
                  )}
                </div>
              </div>
          </div>

          {pairNote && (
            <p className="pair-note">
              {t.pairConvertedNote(pairNote.name, pairNote.symbol)}
            </p>
          )}

          {/* v7.10 (UI 1) — verdict-first hero banner: the verdict IS the
            page now, not a card inside it. Ring left, verdict + risk
            summary right on desktop; stacked on mobile. */}
          <div className={`verdict-hero ${VERDICT_CLASS[result.verdict]}`}>
            <div className="hero-gauge">
              <Gauge score={result.score} ariaLabel={t.gaugeLabel(result.score)} />
              <p className="gauge-label">
                {t.safetyScoreLabel}
                {historyDiff && (
                  <span className="trend-arrow" aria-hidden="true">
                    {' '}
                    {historyDiff.scoreDelta > 0 ? '▲' : historyDiff.scoreDelta < 0 ? '▼' : '•'}
                  </span>
                )}
              </p>
              <p className="risk-level">{t.riskLevelLine(riskLevelText)}</p>
              <button
                type="button"
                className="method-btn"
                onClick={() => setMethodOpen(true)}
              >
                ⓘ {t.methodTitle}
              </button>
            </div>
            <div className="hero-verdict">
              <strong className="hero-verdict-label">{verdictLabel(result.verdict, t)}</strong>
              <span className="hero-verdict-text">
                {result.verdict === 'Berisiko Tinggi' && noMarket
                  ? t.verdictTextBerisikoNoMarket
                  : verdictText(result.verdict, t)}
              </span>
              {/* v7.4 — plain-language risk summary: rule-based, no AI.
                "Clean or trap?" in 2–3 sentences. Never gives buy advice
                — risk facts only. Recomputed at render time from the scan
                result, so it follows the ID/EN switch. */}
              <p className="risk-summary">{buildRiskSummary(result, lang)}</p>
            </div>
          </div>

          {/* v7.12 — score history diff: movement since the previous scan
            of this mint (score delta, top-10 delta, verdict change). */}
          {historyDiff && (
            <p className="history-diff">
              {t.historyDiffLabel} (
              {relativeUpdated(new Date(historyDiff.prevAt).toISOString())}):{' '}
              {historyDiffText(historyDiff, result.verdict, t)}
            </p>
          )}

          {/* v7.14 — score trend over the saved scans of this token: a
            snapshot becomes a direction. Hidden until there are two
            points, because one scan is not a trend. */}
          {mintTrend.length >= 2 && (
            <div className="history-trend">
              <span className="history-trend-title">{t.historyTrendTitle}</span>
              <ScoreSpark entries={mintTrend.map((e) => e.score)} />
              <span className="history-trend-hint">
                {t.historyTrendHint(String(mintTrend.length))}
              </span>
            </div>
          )}

          {/* v7.10 (UI 3) — Market and Token are their own sub-cards now. */}
          <div className="subcards">
            <div className="subcard">
              {/* Pasar: satu blok gabungan — market cap sekali saja,
                likuiditas/volume TOTAL semua pair DEX dengan nilai pair
                utama sebagai sub-catatan, rasio, umur pair, perubahan
                24j, dan transaksi buy/sell (metrik pasar, bukan token). */}
              <h4>{t.statsGroupMarket}</h4>
              <div className="stats">
                <div className="stat">
                  <span>{t.statsMarketCap}</span>
                  <strong>{fmtUsd(result.marketCapUsd, lang)}</strong>
                </div>
                <div className="stat">
                  <span>{t.marketTotalLiquidityLabel}</span>
                  <strong>
                    {fmtUsd(result.totalLiquidityUsd ?? result.liquidityUsd, lang)}
                  </strong>
                  {result.totalLiquidityUsd != null && (
                    <span className="stat-sub">
                      {t.marketTopPairNote(fmtUsd(result.liquidityUsd, lang))}
                    </span>
                  )}
                </div>
                <div className="stat">
                  <span>{t.marketTotalVolumeLabel}</span>
                  <strong>
                    {fmtUsd(result.totalVolume24hUsd ?? result.volume24hUsd, lang)}
                  </strong>
                  {result.totalVolume24hUsd != null && (
                    <span className="stat-sub">
                      {t.marketTopPairNote(fmtUsd(result.volume24hUsd, lang))}
                    </span>
                  )}
                </div>
                <div className="stat">
                  <span>{t.marketRatioLabel}</span>
                  <strong>{ratioText}</strong>
                </div>
                <div className="stat">
                  <span>{t.marketAgeLabel}</span>
                  <strong>{pairAgeText}</strong>
                </div>
                <div className="stat stat-price">
                  <span>{t.statsPrice}</span>
                  <strong>{fmtUsd(result.priceUsd, lang)}</strong>
                </div>
                <div className="stat">
                  <span>{t.statsPriceChange24h}</span>
                  <strong className={changeClass}>{fmtChange(result.priceChange24hPct)}</strong>
                </div>
                <div className="stat">
                  <span>{t.statsTxns24h}</span>
                  <strong>
                    {result.txns24hBuys == null || result.txns24hSells == null
                      ? '—'
                      : (
                        <>
                          <span className="stat-pos">
                            {fmtNum(result.txns24hBuys, lang)} {t.txnsBuy}
                          </span>
                          {' / '}
                          <span className="stat-neg">
                            {fmtNum(result.txns24hSells, lang)} {t.txnsSell}
                          </span>
                        </>
                      )}
                  </strong>
                </div>
              </div>
              {thinLiquidity && (
                <p className="market-warn">
                  {t.marketThinWarning(fmtPct(displayRatioPct))}
                </p>
              )}
              {thinRatioCexNote && (
                <p className="market-note">
                  {t.marketThinCexNote(fmtPct(displayRatioPct))}
                </p>
              )}
            </div>
            <div className="subcard">
              <h4>{t.statsGroupToken}</h4>
              <div className="stats">
                <div className="stat">
                  <span>{t.statsSupply}</span>
                  <strong>{fmtNum(result.supply, lang)}</strong>
                </div>
                <div className="stat">
                  <span>{t.statsTop10}</span>
                  <strong>{fmtPct(result.top10SharePct)}</strong>
                </div>
              </div>
            </div>
          </div>

          {/* v7.10 (UI 3) — the checks are their own sub-card too. */}
          <div className="subcard checks-card">
            <div className="checks-head">
              <h3>{t.checksHeading}</h3>
              {/* v7.14 — Sederhana / Rinci. Sederhana lists the core checks
                plus anything that actually went wrong; Rinci lists all of
                them. The choice is remembered. */}
              <div className="view-toggle" role="group" aria-label={t.viewLabel}>
                <button
                  type="button"
                  className={viewMode === 'simple' ? 'vt-btn vt-on' : 'vt-btn'}
                  aria-pressed={viewMode === 'simple'}
                  onClick={() => setViewMode('simple')}
                >
                  {t.viewSimple}
                </button>
                <button
                  type="button"
                  className={viewMode === 'detail' ? 'vt-btn vt-on' : 'vt-btn'}
                  aria-pressed={viewMode === 'detail'}
                  onClick={() => setViewMode('detail')}
                >
                  {t.viewDetail}
                </button>
              </div>
            </div>
            <ul className="checks">
              {visibleChecks.map((c, idx) => {
                // v7.12.7 — mid-range Liquidity (e.g. 23/30) gets a muted
                // card to match its neutral CUKUP/FAIR badge (see badgeLabel).
                const isMidRange =
                  c.id === 'liquidity' &&
                  c.status === 'warn' &&
                  c.scored &&
                  c.score >= c.maxScore * 0.6;
                // v7.12.7 — fresh-wallet warn fires only when ≥3 fresh AND
                // the pair is at least 7 days old: on a brand-new token,
                // fresh top holders are normal (everyone just bought in).
                const freshIsWarn =
                  freshWallets != null &&
                  freshWallets !== 'checking' &&
                  freshWallets.fresh >= 3 &&
                  (result.pairAgeDays == null || result.pairAgeDays >= 7);
                return (
                <li
                  key={c.id}
                  className={`check check-${c.status}${isMidRange ? ' check-mid' : ''}`}
                  style={{ '--i': idx } as CSSProperties}
                >
                  <div className="check-top">
                    <span className="check-badge">{badgeLabel(c, t)}</span>
                    <strong>{c.title}</strong>
                    <span className="check-points">
                      {c.scored
                        ? (c.scoreLabel ?? `${c.score}/${c.maxScore} ${t.points}`)
                        : t.extraCheck}
                    </span>
                  </div>
                  <p className="check-detail">{c.detail}</p>
                  {c.scored && c.lostReason && (
                    <p className="check-lost">
                      {t.lostLine(c.maxScore - c.score, c.lostReason)}
                    </p>
                  )}
                  <p className="check-expl">{c.explanation}</p>
                  {/* v7.14 — sell-size simulation: the card above proves a
                    route exists for ~$1, which says nothing about what a
                    real exit costs. Quoted on demand, per size. */}
                  {c.id === 'sellable' && result.priceUsd != null && (
                    <div className="sub-finding sell-sim">
                      <div className="sub-finding-head">
                        <span className="sub-finding-title">{t.sellSimTitle}</span>
                      </div>
                      <div className="sell-sim-sizes">
                        {SELL_SIZES.map((usd) => (
                          <button
                            key={usd}
                            type="button"
                            className={`chip${
                              sellAmount === usd && sellSim !== null ? ' chip-active' : ''
                            }`}
                            onClick={() => {
                              setSellAmount(usd);
                              void runSellSim(usd);
                            }}
                            disabled={sellSim === 'checking'}
                          >
                            ${fmtNum(usd, lang)}
                          </button>
                        ))}
                      </div>
                      {sellSim === 'checking' && (
                        <p className="check-note">{t.sellSimChecking}</p>
                      )}
                      {sellSim && sellSim !== 'checking' && (
                        <p className="sub-finding-text">
                          {sellSim === 'none'
                            ? t.sellSimFailed
                            : t.sellSimResult(
                                `$${fmtNum(sellSim.amountUsd, lang)}`,
                                sellSim.outSol != null
                                  ? `${sellSim.outSol.toFixed(3)} SOL`
                                  : '—',
                                sellSim.impactPct != null
                                  ? `${sellSim.impactPct.toFixed(2)}%`
                                  : '—',
                              )}
                        </p>
                      )}
                    </div>
                  )}
                  {c.id === 'holders' && (
                    <p className="check-note">{holdersExcludedNote}</p>
                  )}
                  {c.id === 'holders' && result.topHolders && result.topHolders.length > 0 && (
                    <div className="top-holders">
                      <strong>{t.topHoldersHeading}</strong>
                      <ul>
                        {result.topHolders.map((h) => (
                          <li key={h.address}>
                            <a
                              href={`https://solscan.io/account/${h.address}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              <code>{shortAddr(h.address)}</code>
                            </a>
                            <span>{fmtPct(h.sharePct)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {c.id === 'holders' && result.holdersUnavailable && (
                    <button
                      type="button"
                      className="btn-secondary check-retry"
                      onClick={() => void runScan(result.mint)}
                      disabled={loading || batchRunning}
                    >
                      {t.rescan}
                    </button>
                  )}
                  {/* v7.12 — fresh-wallet share in the top holders
                    (secondary check). v7.12.7: its own sub-section with
                    a title + INFO/WASPADA mini-badge, so an amber mark is
                    visibly attached to THIS finding — never mistaken for
                    the card's concentration badge. */}
                  {c.id === 'holders' && freshWallets === 'checking' && (
                    <p className="check-note">{t.freshChecking}</p>
                  )}
                  {c.id === 'holders' &&
                    freshWallets &&
                    freshWallets !== 'checking' && (
                      <div className="sub-finding">
                        <div className="sub-finding-head">
                          <span className="sub-finding-title">{t.freshSectionTitle}</span>
                          <span
                            className={`sub-finding-badge${freshIsWarn ? ' sub-finding-badge-warn' : ''}`}
                          >
                            {freshIsWarn ? t.badgeWarn : t.badgeInfo}
                          </span>
                        </div>
                        <p className="sub-finding-text">
                          {freshWallets.fresh === 0
                            ? t.freshNone
                            : t.freshLine(
                                String(freshWallets.fresh),
                                String(freshWallets.total),
                              )}
                          {freshWallets.unknown > 0
                            ? ` · ${t.freshUnknown(String(freshWallets.unknown))}`
                            : ''}
                        </p>
                        {freshWallets.fresh > 0 && (
                          <p className="sub-finding-expl">{t.freshExplanation}</p>
                        )}
                      </div>
                    )}
                  {/* v7.12.5 — post-launch inter-wallet transfers
                    (secondary check; v7.12.6: amber ONLY when the result
                    is suspicious — shared source is the creator, or ≥2
                    holders were fed within 7 days of launch. Otherwise
                    the same count shows as neutral info, with up to 3
                    concrete from → to examples). v7.12.7: own sub-section
                    like fresh wallets, so the neutral finding is visibly
                    separate from the card's amber concentration border. */}
                  {c.id === 'holders' && interWallet === 'checking' && (
                    <p className="check-note">{t.transfersChecking}</p>
                  )}
                  {c.id === 'holders' && interWallet === 'unavailable' && (
                    <p className="check-note">{t.transfersUnavailable}</p>
                  )}
                  {c.id === 'holders' &&
                    interWallet &&
                    interWallet !== 'checking' &&
                    interWallet !== 'unavailable' && (
                      <div className="sub-finding">
                        <div className="sub-finding-head">
                          <span className="sub-finding-title">{t.transfersSectionTitle}</span>
                          <span
                            className={`sub-finding-badge${
                              interWallet.suspicious ? ' sub-finding-badge-warn' : ''
                            }`}
                          >
                            {interWallet.suspicious ? t.badgeWarn : t.badgeInfo}
                          </span>
                        </div>
                        <p className="sub-finding-text">
                          {interWallet.involved === 0
                            ? t.transfersNone
                            : interWallet.suspicious
                              ? t.transfersLine(
                                  String(interWallet.involved),
                                  String(interWallet.total),
                                )
                              : t.transfersNeutral(
                                  String(interWallet.involved),
                                  String(interWallet.total),
                                )}
                        </p>
                        {interWallet.examples.length > 0 && (
                          <ul className="transfer-examples">
                            {interWallet.examples.map((e) => (
                              <li key={`${e.from}>${e.to}`}>
                                <code>
                                  {shortAddr(e.from)} → {shortAddr(e.to)}
                                </code>
                                {e.sharedSource ? ` · ${t.transfersSharedSource}` : ''}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  {c.id === 'bundle' && (
                    <span className="meta-links">
                      <a
                        href={`https://app.bubblemaps.io/sol/token/${result.mint}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Bubblemaps
                      </a>
                      <a
                        href={`https://rugcheck.xyz/tokens/${result.mint}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        RugCheck
                      </a>
                    </span>
                  )}
                  {/* v7.12.7 — when a bundle is suspected the total is
                    capped at 79; say so under the card, so a Caution
                    verdict on an otherwise clean token is never a mystery. */}
                  {c.id === 'bundle' && result.bundleSuspected && (
                    <p className="check-note">{t.bundleCapNote}</p>
                  )}
                  {/* v7.12 — LP unlock countdown (secondary check; only
                    shown when a future unlock exists). */}
                  {c.id === 'lp' && lpUnlock && lpUnlock !== 'checking' && (
                    <p className="check-note lp-unlock-warn">
                      {t.lpUnlockTitle}:{' '}
                      {t.lpUnlockWarning(
                        String(
                          Math.max(
                            1,
                            Math.ceil((lpUnlock.unlockAtMs - Date.now()) / 86_400_000),
                          ),
                        ),
                        new Date(lpUnlock.unlockAtMs).toLocaleDateString(LOCALES[lang]),
                      )}
                    </p>
                  )}
                </li>
                );
              })}
            </ul>
            {/* v7.14 — nothing is hidden in Sederhana: the remaining checks
              are one tap away. */}
            {hiddenChecks > 0 && (
              <button
                type="button"
                className="btn-secondary view-more"
                onClick={() => setViewMode('detail')}
              >
                {t.viewShowAll(String(sortedChecks.length))}
              </button>
            )}
          </div>

            <div className="share-row">
              <button type="button" className="btn-secondary" onClick={() => void copyResultText()}>
                {copied === 'result' ? t.copied : t.copyResult}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void copyLink()}>
                {copied === 'link' ? t.copied : t.copyLink}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void shareResult()}>
                {t.share}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void shareCardImage()}
                disabled={shareCardBusy}
              >
                {shareCardState === 'done' ? t.shareCardSaved : t.shareCardButton}
              </button>
              <button
                type="button"
                className="btn-secondary share-rescan"
                onClick={() => void runScan(result.mint)}
                disabled={loading || batchRunning}
              >
                {t.rescan}
              </button>
            </div>

            {shareCardState === 'failed' && <p className="copy-error">{t.shareCardFailed}</p>}
            {copyFailed && <p className="copy-error">{t.copyFailed}</p>}

            <p className="meta">
              {relativeUpdated(result.scannedAt)} · {t.scannedAt}{' '}
              {new Date(result.scannedAt).toLocaleString(LOCALES[lang])} · RPC:{' '}
              {result.rpcUsed.replace('https://', '').split('?')[0].replace(/\/$/, '')}
              {' · '}
              <span className="meta-links">
                {result.pairUrl && (
                  <a href={result.pairUrl} target="_blank" rel="noreferrer">
                    {t.viewOnDexscreener}
                  </a>
                )}
                <a
                  href={`https://solscan.io/token/${result.mint}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t.viewOnSolscan}
                </a>
                <a
                  href={`https://bubblemaps.io/sol/token/${result.mint}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t.viewOnBubblemaps}
                </a>
              </span>
            </p>
          </section>
        )}
      </main>

      {/* v7.12 — batch scan: up to 10 mints, one per line, sequential
        with progress; a row tap loads the full single-scan result. */}
      <section className="card batch-card">
        <h3>{t.batchTitle}</h3>
        <label className="field-label" htmlFor="batch-input">
          {t.batchPlaceholder}
        </label>
        <textarea
          id="batch-input"
          className="batch-input"
          value={batchText}
          onChange={(e) => setBatchText(e.target.value)}
          rows={4}
          disabled={batchRunning}
          placeholder={t.batchPlaceholder}
        />
        <div className="batch-actions">
          <span className="btn-glow">
          <button
            type="button"
            className="btn-primary"
            onClick={() => void runBatch()}
            disabled={batchRunning || loading}
          >
            {batchRunning && batchProgress
              ? t.batchScanning(batchProgress.done, batchProgress.total)
              : t.batchScanButton}
          </button>
          </span>
        </div>
        {batchError && (
          <p className="error">
            {batchError.code === 'batchInvalid'
              ? t.batchInvalidLines(batchError.count)
              : batchError.code === 'batchEmpty'
                ? t.batchEmptyError
                : t.batchMaxError}
          </p>
        )}
        {batchRows.length > 0 && (
          <div className="batch-results">
            {/* v7.13 (L15) — horizontal-overflow wrapper: a long unbroken
              token name must not push the table past the card at 390px. */}
            <div className="batch-table-wrap" style={{ overflowX: 'auto' }}>
            <table className="batch-table">
              <thead>
                <tr>
                  <th>{t.batchColToken}</th>
                  <th>{t.batchColScore}</th>
                  <th>{t.batchColVerdict}</th>
                </tr>
              </thead>
              <tbody>
                {batchRows.map((row, i) => (
                  <tr
                    key={`${row.mint}-${i}`}
                    className={row.status === 'done' ? 'batch-row-done' : undefined}
                    onClick={
                      row.status === 'done' && !batchRunning && !loading
                        ? () => void runScan(row.mint)
                        : undefined
                    }
                  >
                    <td>
                      {row.status === 'done'
                        ? `${row.name} (${upperSymbol(row.symbol ?? '???')})`
                        : shortAddr(row.mint)}
                    </td>
                    <td>
                      {row.status === 'done'
                        ? row.score
                        : row.status === 'scanning'
                          ? '…'
                          : '—'}
                    </td>
                    <td>
                      {row.status === 'done' && row.verdict ? (
                        <strong
                          className={
                            row.verdict === 'Aman'
                              ? 'batch-safe'
                              : row.verdict === 'Waspada'
                                ? 'batch-warn'
                                : 'batch-danger'
                          }
                        >
                          {verdictLabel(row.verdict, t)}
                        </strong>
                      ) : row.status === 'error' ? (
                        <span className="batch-err">
                          {row.error ? errorText(row.error, t) : ''}
                        </span>
                      ) : row.status === 'scanning' ? (
                        t.scanningButton
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <p className="batch-hint">{t.batchClickHint}</p>
          </div>
        )}
      </section>

      <footer className="footer">
        <p>
          <strong>{t.footerScoring}</strong>
        </p>
        <p>{t.footerDisclaimer}</p>
        {/* v7.10 (B9) — build label, so a bug report can be tied to a version. */}
        <p className="version">RugRadar v7.14.4</p>
      </footer>

      {methodOpen && (
        <div className="modal-backdrop" onClick={() => setMethodOpen(false)}>
          <div
            className="modal"
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-label={t.methodTitle}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <strong>{t.methodTitle}</strong>
              <button
                type="button"
                className="modal-close"
                aria-label={t.methodClose}
                onClick={() => setMethodOpen(false)}
              >
                ×
              </button>
            </div>
            <p>{t.methodIntro}</p>
            <h4>{t.methodWeightsTitle}</h4>
            <ul>
              <li>{t.methodWeightMint}</li>
              <li>{t.methodWeightFreeze}</li>
              <li>{t.methodWeightHolders}</li>
              <li>{t.methodWeightLiquidity}</li>
            </ul>
            <p>{t.methodHoldersNote}</p>
            <p>{t.methodLiquidityNote}</p>
            <h4>{t.methodPenaltyTitle}</h4>
            <p>{t.methodPenaltyText}</p>
            <h4>{t.methodBandsTitle}</h4>
            <ul>
              <li>{t.methodBandSafe}</li>
              <li>{t.methodBandCaution}</li>
              <li>{t.methodBandHigh}</li>
            </ul>
            <h4>{t.methodExclusionsTitle}</h4>
            <p>{t.methodExclusionsText}</p>
            <h4>{t.methodSourcesTitle}</h4>
            <p>{t.methodSourcesText}</p>
            <h4>{t.methodExtrasTitle}</h4>
            <p>{t.methodExtrasText}</p>
            <h4>{t.methodBundleTitle}</h4>
            <p>{t.methodBundleText}</p>
          </div>
        </div>
      )}
    </div>
  );
}
