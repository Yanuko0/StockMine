"use client";
import { sb } from "./supabase";
import { Bar, dateToTs } from "./bars";
import { idbGet, idbSet } from "./idb";

export interface Stock { code: string; name: string; market: "TWSE" | "TPEX"; kind: string; industry?: string | null }
export interface Strategy {
  id: string; name: string; notify: boolean; owner: string; owner_name: string | null;
  conditions: { logic: "AND" | "OR"; conditions: Condition[]; note?: string };
}
/** 指標來源；KD 可帶參數 p（例 [60,3,3]），布林可帶 k（倍數） */
export type Src = { src: string; n?: number; v?: number; p?: number[]; k?: number };
export type CondKind =
  | "compare" | "cross" | "deduct" | "deduct3low" | "inst" | "mainforce" | "volratio"
  | "ma_align" | "ma_tangle" | "range" | "change" | "new_high" | "ma_turn" | "inst_ratio" | "broker_conc"
  | "div_yield" | "net_margin" | "universe" | "market" | "unsupported"
  | "gap_break" | "box_bottom" | "support_touch" | "in_group" | "group" | "vp_box"
  | "inst_rank" | "inst_turn" | "board_pct" | "op_ratio" | "limitup_ma";
/** 條件（欄位依 kind 不同；格式與 pipeline/twstock/screener.py 一致） */
export interface Condition {
  kind: CondKind;
  tf?: string; left?: Src; right?: Src; op?: string; a?: Src; b?: Src; dir?: string;
  n?: number; v?: number; who?: string; days?: number; ns?: number[]; pct?: number; lookback?: number;
  years?: number; type?: string; market?: string; mode?: string; label?: string;
  source?: "auto" | "mine" | "both"; zone?: number; max_range?: number; tol?: number; skip?: number;
  va?: number; bins?: number; max_height?: number; inside?: number; vol?: number; // vp_box：密集成交區箱型
  top?: number; within?: number; // inst_rank：排行前幾名；inst_turn：近幾日內轉向
  names?: string[];                                    // in_group：自訂族群名稱
  logic?: "AND" | "OR"; conditions?: Condition[];      // group：條件群組（可巢狀）
  tag_only?: boolean;                                  // group：只標示型態，不影響是否選出
  match?: "any" | "all";                               // limitup_ma：任一條 / 全部均線都碰到
}

function must<T>(r: { data: T | null; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

// ---------- 股票 ----------
let stockCache: Stock[] | null = null;
let stockLoading: Promise<Stock[]> | null = null;
const STOCK_KEY = "stocks_v2";
/** 股票清單：先用這台裝置存的（12 小時內），背景再更新；搜尋可以立刻出現 */
export async function allStocks(): Promise<Stock[]> {
  if (stockCache) return stockCache;
  try {
    const raw = localStorage.getItem(STOCK_KEY);
    if (raw) {
      const { ts, list } = JSON.parse(raw) as { ts: number; list: Stock[] };
      if (list?.length) {
        stockCache = list;
        if (Date.now() - ts > 12 * 3600_000) void fetchStocks();
        return list;
      }
    }
  } catch { /* 沒有快取 */ }
  return fetchStocks();
}
function fetchStocks(): Promise<Stock[]> {
  stockLoading ??= fetchStocksNow().finally(() => { stockLoading = null; });
  return stockLoading;
}
async function fetchStocksNow(): Promise<Stock[]> {
  const out: Stock[] = [];
  for (let from = 0; ; from += 1000) {
    let r: { data: unknown; error: { message: string } | null } = await sb().from("stocks").select("code,name,market,kind,industry").order("code").range(from, from + 999);
    if (r.error) r = await sb().from("stocks").select("code,name,market,kind").order("code").range(from, from + 999);
    const rows = must(r) as Stock[];
    out.push(...(rows as Stock[]));
    if (rows.length < 1000) break;
  }
  stockCache = out;
  try { localStorage.setItem(STOCK_KEY, JSON.stringify({ ts: Date.now(), list: out })); } catch { /* 容量不足 */ }
  return out;
}

// 最近看過的股票（這台裝置）
export function getRecent(): string[] {
  try { return JSON.parse(localStorage.getItem("recent") || "[]") as string[]; } catch { return []; }
}
export function pushRecent(code: string) {
  try { localStorage.setItem("recent", JSON.stringify([code, ...getRecent().filter((c) => c !== code)].slice(0, 12))); } catch { /* */ }
}

export async function searchStocks(q: string): Promise<Stock[]> {
  const s = q.trim();
  if (!s) return [];
  const list = await allStocks();
  return list
    .filter((x) => x.code.startsWith(s) || x.name.includes(s))
    .sort((a, b) => Number(!a.code.startsWith(s)) - Number(!b.code.startsWith(s)) || a.code.localeCompare(b.code))
    .slice(0, 20);
}

// ---------- K 線 ----------
// 日K 記憶體快取：切換股票、回上一頁都不用重抓（10 分鐘）
// ---------- 日K（省流量版）----------
// 1. 先看這台裝置的 IndexedDB；30 分鐘內看過就直接用，超過就只抓「最後一天以後」的幾筆
// 2. 從沒看過：先抓近 2 年（經過 /api/daily 共用快取），往左拉或切週K / 月K 才補更早的
const RECENT_YEARS = 2; // 跟 app/api/daily/route.ts 一致
const DAILY_FRESH_MS = 30 * 60_000;
type DailyRow = { date: string; open: number; high: number; low: number; close: number; volume: number };
type DailyRec = { v: 1; bars: Bar[]; full: boolean; checked: number };

const toBar = (r: DailyRow): Bar => ({
  timestamp: dateToTs(r.date), date: r.date, open: +r.open, high: +r.high, low: +r.low,
  close: +r.close, volume: Math.round(+r.volume / 1000), // 股 → 張
});

const dailyMem = new Map<string, { ts: number; p: Promise<DailyRec> }>();
const dailyFull = new Set<string>();

/** 打開個股：近 2 年（看過的話可能更多） */
export function getDaily(code: string): Promise<Bar[]> { return loadDaily(code, false).then((r) => r.bars); }
/** 資料庫裡全部的日K（往左拉到底、週K / 月K） */
export function getDailyAll(code: string): Promise<Bar[]> { return loadDaily(code, true).then((r) => r.bars); }
/** 是否已經拿到全部歷史（沒有更早的可以補） */
export function isDailyFull(code: string): boolean { return dailyFull.has(code); }
/** 滑鼠移到股票上：以前會先上網抓整包 10 年日K（很耗流量），現在只先打開這台裝置的存檔，不上網 */
export function prefetchDaily(code: string) {
  if (dailyMem.has(code)) return;
  void idbGet<DailyRec>(`d:${code}`).catch(() => null);
}

function loadDaily(code: string, wantFull: boolean): Promise<DailyRec> {
  const hit = dailyMem.get(code);
  if (hit && Date.now() - hit.ts < DAILY_FRESH_MS) {
    return hit.p.then((r) => (wantFull && !r.full ? reload() : r));
  }
  return reload();
  function reload() {
    const prev = hit?.p.catch(() => null) ?? Promise.resolve(null);
    const p = prev.then((m) => loadDailyNow(code, wantFull, m)).then((r) => { if (r.full) dailyFull.add(code); return r; });
    p.catch(() => dailyMem.delete(code));
    dailyMem.set(code, { ts: Date.now(), p });
    if (dailyMem.size > 40) dailyMem.delete(dailyMem.keys().next().value!);
    return p;
  }
}

async function loadDailyNow(code: string, wantFull: boolean, mem: DailyRec | null): Promise<DailyRec> {
  const key = `d:${code}`;
  let rec = mem ?? await idbGet<DailyRec>(key);
  if (rec && (rec.v !== 1 || !rec.bars?.length)) rec = null;
  if (!rec) {
    const { since, rows } = await fetchDailyShared(code, wantFull ? "all" : "recent");
    const bars = rows.map(toBar);
    // 上市不到 2 年的股票，近 2 年就是全部
    const full = wantFull || !bars.length || Date.parse(bars[0].date!) - Date.parse(since) > 30 * 86400000;
    rec = { v: 1, bars, full, checked: Date.now() };
    void idbSet(key, rec);
    return rec;
  }
  let changed = false;
  if (wantFull && !rec.full) {
    const first = rec.bars[0].date!;
    const older = (await fetchDailyRange(code, { before: first })).map(toBar);
    rec = { ...rec, bars: [...older, ...rec.bars], full: true };
    changed = true;
  }
  if (Date.now() - rec.checked > DAILY_FRESH_MS) {
    try {
      const last = rec.bars[rec.bars.length - 1].date!;
      const nw = (await fetchDailyRange(code, { from: last })).map(toBar); // 含最後一天（可能被修正）
      if (nw.length) rec = { ...rec, bars: [...rec.bars.filter((b) => b.date! < last), ...nw] };
      rec = { ...rec, checked: Date.now() };
      changed = true;
    } catch { /* 連不上就先用存檔 */ }
  }
  if (changed) void idbSet(key, rec);
  return rec;
}

/** 第一次看這檔：走 /api/daily（大家共用 30 分鐘快取）；不行就直接問 Supabase */
async function fetchDailyShared(code: string, scope: "recent" | "all"): Promise<{ since: string; rows: DailyRow[] }> {
  const since = scope === "all" ? "1990-01-01"
    : new Date(Date.now() + 8 * 3600_000 - RECENT_YEARS * 365 * 86400000).toISOString().slice(0, 10);
  try {
    const { data } = await sb().auth.getSession();
    const token = data.session?.access_token;
    if (token) {
      const r = await fetch(`/api/daily?code=${encodeURIComponent(code)}&scope=${scope}`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        const js = (await r.json()) as { since: string; rows: DailyRow[] };
        if (Array.isArray(js.rows)) return js;
      }
    }
  } catch { /* 改直接查 */ }
  return { since, rows: await fetchDailyRange(code, { from: since }) };
}

async function fetchDailyRange(code: string, o: { from?: string; before?: string }): Promise<DailyRow[]> {
  const rows: DailyRow[] = [];
  for (let from = 0; ; from += 1000) {
    let q = sb().from("daily_prices").select("date,open,high,low,close,volume").eq("code", code);
    if (o.from) q = q.gte("date", o.from);
    if (o.before) q = q.lt("date", o.before);
    const r = must(await q.order("date").range(from, from + 999)) as DailyRow[];
    rows.push(...r);
    if (r.length < 1000) break;
  }
  return rows;
}

export async function getMinute(code: string): Promise<Bar[]> {
  const { data, error } = await sb().storage.from("minute").download(`m1/${code}.json.gz`);
  if (error || !data) return [];
  let text: string;
  const buf = new Uint8Array(await data.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
    text = await new Response(ds).text();
  } else text = new TextDecoder().decode(buf);
  const js = JSON.parse(text) as { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[] };
  return js.t.map((t, i) => ({ timestamp: t, open: js.o[i], high: js.h[i], low: js.l[i], close: js.c[i], volume: js.v[i] }));
}

// ---------- 籌碼 ----------
export async function getInst(code: string, limit = 30) {
  return must(await sb().from("institutional").select("*").eq("code", code).order("date", { ascending: false }).limit(limit)) as {
    date: string; foreign_net: number; trust_net: number; dealer_net: number; total_net: number;
  }[];
}
export async function getMargin(code: string, limit = 30) {
  return must(await sb().from("margin").select("*").eq("code", code).order("date", { ascending: false }).limit(limit)) as {
    date: string; margin_buy: number; margin_sell: number; margin_balance: number;
    short_sell: number; short_buy: number; short_balance: number;
  }[];
}
export async function getMainForce(code: string, limit = 30) {
  return must(await sb().from("main_force").select("*").eq("code", code).order("date", { ascending: false }).limit(limit)) as {
    date: string; top_buy: number; top_sell: number; net: number; broker_cnt: number;
  }[];
}
export async function getBrokers(code: string, date: string) {
  return must(await sb().from("broker_daily").select("*").eq("code", code).eq("date", date).order("net", { ascending: false })) as {
    broker_id: string; broker_name: string; buy: number; sell: number; net: number; avg_price: number;
  }[];
}

// ---------- 使用者 ----------
export async function me() {
  const { data } = await sb().auth.getUser();
  return data.user;
}
export async function myName(): Promise<string> {
  const u = await me();
  if (!u) return "";
  const { data } = await sb().from("profiles").select("display_name").eq("id", u.id).maybeSingle();
  return data?.display_name || u.email?.split("@")[0] || "";
}

// ---------- 畫線 ----------
export interface DrawPoint { t: number; v: number }
export interface Drawing {
  id: string; code: string; kind: import("./tools").DrawKind; points: DrawPoint[];
  color: string; label: string | null; created_by: string; created_by_name: string | null; created_at: string;
  is_private?: boolean;
}
export async function getDrawings(code: string): Promise<Drawing[]> {
  const rows = must(await sb().from("drawings").select("*").eq("code", code).order("created_at")) as Drawing[];
  return rows.map((r) => ({ ...r, points: r.points.map((p) => ({ t: +p.t, v: +p.v })) }));
}
export async function addDrawing(d: Pick<Drawing, "code" | "kind" | "points" | "color" | "label"> & { is_private?: boolean }) {
  return must(await sb().from("drawings").insert({ ...d, created_by_name: await myName() }).select().single()) as Drawing;
}
export async function updateDrawing(id: string, patch: Partial<Pick<Drawing, "points" | "color" | "label" | "is_private">>) {
  must(await sb().from("drawings").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id));
}
export async function deleteDrawing(id: string) {
  must(await sb().from("drawings").delete().eq("id", id));
}
export function subscribeDrawings(code: string, onChange: () => void) {
  const ch = sb().channel(`drawings-${code}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "drawings", filter: `code=eq.${code}` }, onChange)
    .subscribe();
  return () => { sb().removeChannel(ch); };
}

// ---------- 分點 ----------
export interface BrokerRow {
  side: "buy" | "sell"; rank: number; broker_id: string; broker_name: string;
  buy: number; sell: number; net: number; avg_price: number | null; days: number;
  start_date: string; end_date: string;
}
// 全市場分點明細檔（bk/{code}.json.gz，最近 60 個交易日）；沒有檔案時改用資料庫（舊版，只有自選股）
type BkFile = { v: number; code: string; days: { d: string; b: [string, string, number, number, number | null][] }[] };
const bkCache = new Map<string, Promise<BkFile | null>>();
function getBrokerFile(code: string): Promise<BkFile | null> {
  if (!bkCache.has(code)) {
    bkCache.set(code, (async () => {
      const { data, error } = await sb().storage.from("minute").download(`bk/${code}.json.gz`);
      if (error || !data) return null;
      const buf = new Uint8Array(await data.arrayBuffer());
      let text: string;
      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
        text = await new Response(ds).text();
      } else text = new TextDecoder().decode(buf);
      return JSON.parse(text) as BkFile;
    })().catch(() => null));
    setTimeout(() => bkCache.delete(code), 600_000);
  }
  return bkCache.get(code)!;
}

// 分點名稱表 bk/_names.json（每天用最新抓到的正確名稱更新）：舊資料的名稱有亂碼時用這張表顯示
let brokerNamesP: Promise<Record<string, string>> | null = null;
function brokerNames(): Promise<Record<string, string>> {
  brokerNamesP ??= (async () => {
    const { data, error } = await sb().storage.from("minute").download("bk/_names.json");
    if (error || !data) return {};
    return JSON.parse(await data.text()) as Record<string, string>;
  })().catch(() => ({}));
  return brokerNamesP;
}

export async function brokerSummary(code: string, days: number): Promise<BrokerRow[]> {
  const [f, names] = await Promise.all([getBrokerFile(code), brokerNames()]);
  if (f && f.days.length) {
    const span = f.days.slice(-days);
    const acc = new Map<string, { name: string; buy: number; sell: number; amt: number; qty: number }>();
    for (const day of span) {
      for (const [id, name, buy, sell, avg] of day.b) {
        const a = acc.get(id) ?? { name: names[id] || name, buy: 0, sell: 0, amt: 0, qty: 0 };
        a.buy += buy; a.sell += sell;
        if (avg != null) { a.amt += avg * (buy + sell); a.qty += buy + sell; }
        acc.set(id, a);
      }
    }
    const all = [...acc.entries()].map(([id, a]) => ({
      broker_id: id, broker_name: a.name, buy: a.buy, sell: a.sell, net: a.buy - a.sell,
      avg_price: a.qty ? Math.round((a.amt / a.qty) * 100) / 100 : null,
    }));
    const base = { days: span.length, start_date: span[0].d, end_date: span[span.length - 1].d };
    const buys = all.filter((x) => x.net > 0).sort((a, b) => b.net - a.net).slice(0, 15)
      .map((x, i) => ({ ...x, ...base, side: "buy" as const, rank: i + 1 }));
    const sells = all.filter((x) => x.net < 0).sort((a, b) => a.net - b.net).slice(0, 15)
      .map((x, i) => ({ ...x, ...base, side: "sell" as const, rank: i + 1 }));
    return [...buys, ...sells];
  }
  const r = must(await sb().rpc("broker_summary", { p_code: code, p_days: days, p_top: 15 })) as BrokerRow[];
  return r.map((x) => ({ ...x, broker_name: names[x.broker_id] || x.broker_name, buy: +x.buy, sell: +x.sell, net: +x.net, avg_price: x.avg_price == null ? null : +x.avg_price }));
}
export async function brokerHistory(code: string, broker: string, days = 20) {
  const f = await getBrokerFile(code);
  if (f && f.days.length) {
    const out: { date: string; buy: number; sell: number; net: number; avg_price: number | null }[] = [];
    for (const day of [...f.days].reverse()) {
      const r = day.b.find((x) => x[0] === broker);
      if (r) out.push({ date: day.d, buy: r[2], sell: r[3], net: r[2] - r[3], avg_price: r[4] });
      if (out.length >= days) break;
    }
    return out;
  }
  return must(await sb().rpc("broker_history", { p_code: code, p_broker: broker, p_days: days })) as {
    date: string; buy: number; sell: number; net: number; avg_price: number | null;
  }[];
}

// ---------- 關注清單 ----------
let watchCache: { ts: number; p: Promise<string[]> } | null = null;
export function getWatchlist(): Promise<string[]> {
  if (watchCache && Date.now() - watchCache.ts < 60_000) return watchCache.p;
  const p = (async () => {
    const r = must(await sb().from("watchlist").select("code").order("created_at"));
    return (r as { code: string }[]).map((x) => x.code);
  })();
  watchCache = { ts: Date.now(), p };
  p.catch(() => { watchCache = null; });
  return p;
}
export const WATCH_EVENT = "stockmine-watch";
function watchChanged() { watchCache = null; window.dispatchEvent(new Event(WATCH_EVENT)); }

/** 報價（盤後）：最新收盤、漲跌、量，以及近 20 日收盤（走勢小圖） */
export interface Quote { code: string; date: string; close: number; prev: number | null; chg: number; pct: number; volume: number; spark: number[]; time?: string }

// ---------- 即時報價（盤中 / 收盤後到晚上排程跑完前，用證交所即時資料蓋過資料庫的收盤價） ----------
export type LiveQuote = {
  price: number | null; prev: number | null; open: number | null; high: number | null; low: number | null;
  vol: number | null; date: string; time: string;
};
const liveCache = new Map<string, { ts: number; q: LiveQuote | null }>();
/** 一次問很多檔；4 秒內問過的直接用快取。拿不到（證交所擋、沒網路）就回空的。 */
export async function getLiveQuotes(codes: string[]): Promise<Record<string, LiveQuote>> {
  const now = Date.now();
  const out: Record<string, LiveQuote> = {};
  const need: string[] = [];
  for (const c of new Set(codes)) {
    const hit = liveCache.get(c);
    if (hit && now - hit.ts < 4_000) { if (hit.q) out[c] = hit.q; } else need.push(c);
  }
  for (let i = 0; i < need.length; i += 120) {
    const part = need.slice(i, i + 120);
    try {
      const r = await fetch(`/api/live?codes=${part.join(",")}`, { signal: AbortSignal.timeout(8000) });
      const js = (await r.json()) as { quotes: Record<string, LiveQuote> };
      const t = twNow();
      for (const c of part) {
        let q: LiveQuote | null = js.quotes?.[c] ?? null;
        // 08:30～09:00 是開盤前試撮，不是成交價，不拿來畫今天的 K 棒
        if (q && q.date === t.date && t.min < 9 * 60) q = null;
        liveCache.set(c, { ts: now, q });
        if (q) out[c] = q;
      }
    } catch { /* 用收盤資料 */ }
  }
  return out;
}
/** 台灣時間 YYYY-MM-DD 與分鐘數 */
function twNow(d = new Date()) {
  const tw = new Date(d.getTime() + 8 * 3600 * 1000);
  return { date: tw.toISOString().slice(0, 10), min: tw.getUTCHours() * 60 + tw.getUTCMinutes() };
}
/** 盤中（09:00～13:35）：需要一直更新 */
export function marketOpen(d = new Date()) {
  const tw = new Date(d.getTime() + 8 * 3600 * 1000);
  const day = tw.getUTCDay(), m = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  return day >= 1 && day <= 5 && m >= 9 * 60 && m <= 13 * 60 + 35;
}
export function applyLive(q: Quote, l: LiveQuote | undefined): Quote {
  if (!l || l.price == null || !l.date || l.date < q.date) return q;
  const newer = l.date > q.date;
  const prev = l.prev ?? (newer ? q.close : q.prev);
  const close = l.price;
  const chg = prev != null ? close - prev : 0;
  const spark = newer ? [...q.spark.slice(-19), close] : [...q.spark.slice(0, -1), close];
  return { ...q, date: l.date, close, prev, chg, pct: prev ? (chg / prev) * 100 : 0, volume: l.vol ?? q.volume, spark, time: l.time };
}
/** 把即時報價接到日K 最後一根（今天還沒有日K 就新增一根） */
export function applyLiveBars(daily: Bar[], l: LiveQuote | undefined): Bar[] {
  if (!l || l.price == null || !l.date || !daily.length) return daily;
  const last = daily[daily.length - 1];
  if (!last.date || l.date < last.date) return daily;
  const price = l.price;
  const bar: Bar = {
    timestamp: dateToTs(l.date), date: l.date,
    open: l.open ?? price, high: Math.max(l.high ?? price, price), low: Math.min(l.low ?? price, price),
    close: price, volume: l.vol ?? (l.date === last.date ? last.volume : 0),
  };
  return l.date > last.date ? [...daily, bar] : [...daily.slice(0, -1), bar];
}
export async function getQuotes(codes: string[]): Promise<Record<string, Quote>> {
  if (!codes.length) return {};
  const since = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
  const rows: { code: string; date: string; close: number; volume: number }[] = [];
  for (let i = 0; i < codes.length; i += 30) {
    const part = codes.slice(i, i + 30);
    for (let from = 0; ; from += 1000) {
      const r = must(await sb().from("daily_prices").select("code,date,close,volume").in("code", part).gte("date", since)
        .order("code").order("date").range(from, from + 999)) as typeof rows;
      rows.push(...r);
      if (r.length < 1000) break;
    }
  }
  const by: Record<string, typeof rows> = {};
  rows.forEach((r) => (by[r.code] ??= []).push(r));
  const out: Record<string, Quote> = {};
  for (const [code, a] of Object.entries(by)) {
    const last = a[a.length - 1], prev = a[a.length - 2];
    const close = +last.close, pc = prev ? +prev.close : null;
    const chg = pc != null ? close - pc : 0;
    out[code] = { code, date: last.date, close, prev: pc, chg, pct: pc ? (chg / pc) * 100 : 0,
      volume: Math.round(+last.volume / 1000), spark: a.slice(-20).map((x) => +x.close) };
  }
  // 資料庫的收盤資料還沒進來（盤中、收盤後、排程延遲、週末前一天沒跑到）都用證交所即時 / 收盤價接上
  const live = await getLiveQuotes(Object.keys(out));
  for (const c of Object.keys(out)) out[c] = applyLive(out[c], live[c]);
  return out;
}

export async function addWatch(code: string) {
  must(await sb().from("watchlist").upsert({ code }));
  watchChanged();
  // 請後端馬上抓今天的分點（失敗不影響）
  try {
    const { data } = await sb().auth.getSession();
    await fetch("/api/trigger-broker", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token}` },
      body: JSON.stringify({ code }),
    });
  } catch { /* ignore */ }
}
export async function removeWatch(code: string) {
  must(await sb().from("watchlist").delete().eq("code", code));
  watchChanged();
}

// ---------- 策略 ----------
export async function getStrategies(): Promise<Strategy[]> {
  return must(await sb().from("strategies").select("*").order("created_at")) as Strategy[];
}
/** 儲存策略；回傳策略 ID（新增時是新的 ID） */
export async function saveStrategy(s: Partial<Strategy> & { name: string; conditions: Strategy["conditions"] }): Promise<string | null> {
  if (s.id) {
    must(await sb().from("strategies").update({ name: s.name, conditions: s.conditions, notify: s.notify ?? false,
      updated_at: new Date().toISOString() }).eq("id", s.id));
    return s.id;
  }
  const r = must(await sb().from("strategies").insert({ name: s.name, conditions: s.conditions, notify: s.notify ?? false,
    owner_name: await myName() }).select("id").single()) as { id: string };
  return r?.id ?? null;
}
// 個人範本（存在資料庫，只有自己看得到）
export type Template = { id: string; name: string; conditions: Strategy["conditions"] };
export async function getTemplates(): Promise<Template[]> {
  const r = await sb().from("strategy_templates").select("id,name,conditions").order("sort").order("created_at");
  if (r.error) return []; // 還沒跑 009 時不要整頁壞掉
  return (r.data ?? []) as Template[];
}
export async function saveTemplate(name: string, conditions: Strategy["conditions"]) {
  const cur = await sb().from("strategy_templates").select("id").eq("name", name).limit(1);
  const id = (cur.data?.[0] as { id: string } | undefined)?.id;
  if (id) must(await sb().from("strategy_templates").update({ conditions }).eq("id", id));
  else must(await sb().from("strategy_templates").insert({ name, conditions }));
}
export async function deleteTemplate(id: string) {
  must(await sb().from("strategy_templates").delete().eq("id", id));
}
export async function deleteStrategy(id: string) {
  must(await sb().from("strategies").delete().eq("id", id));
}
/** 刪掉某一天的選股結果（只能刪自己的策略；要先在 Supabase 執行 012_results_delete.sql） */
export async function deleteResult(strategyId: string, date: string) {
  const { error, count } = await sb().from("screen_results").delete({ count: "exact" }).eq("strategy_id", strategyId).eq("date", date);
  if (error) throw error;
  if (!count) throw new Error("沒有刪掉（請先在 Supabase 執行 012_results_delete.sql）");
}
export async function getResults(strategyId: string, limit = 20) {
  return must(await sb().from("screen_results").select("date,items,meta").eq("strategy_id", strategyId)
    .order("date", { ascending: false }).limit(limit)) as {
    date: string; items: ScreenItem[];
    meta: {
      total: number; minute_codes: number | null; empty_groups?: string[];
      funnel?: { single: number[]; cumul: number[] };
      diag?: Record<string, string>; // 逐檔：每條條件 1/0/?（?=盤中粗篩沒抓分K、沒檢查）| 日K 根數 | m=有分K
      prefilter?: { candidates: number; unknown: { single: number[]; cumul: number[] } }; // 盤中粗篩：只抓 candidates 檔的分K
      run_at?: string; // 這次選股跑完的時間
      coverage?: { minute: number; inst: number; mainforce: number; yields: number; margins: number };
    } | null;
  }[];
}

/** 請排程馬上用現有資料跑這個策略（盤中 → 盤中價；盤後 → 最新收盤） */
export async function triggerScreen(strategy: string): Promise<{ ok: boolean; error?: string }> {
  const { data } = await sb().auth.getSession();
  const r = await fetch("/api/screen-now", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token}` },
    body: JSON.stringify({ strategy }),
  });
  return r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
}
/** 「立即選股」在 GitHub 的執行狀況（since = 按下按鈕的時間） */
export type RunStep = { name: string; status: string; conclusion: string | null };
export type ScreenRun = { status: string; conclusion: string | null; url: string; created_at?: string; steps?: RunStep[]; typical?: number | null };
export async function screenRunStatus(since: string): Promise<ScreenRun | null> {
  const { data } = await sb().auth.getSession();
  const r = await fetch(`/api/screen-now?since=${encodeURIComponent(since)}`, {
    headers: { Authorization: `Bearer ${data.session?.access_token}` }, cache: "no-store",
  });
  const j = await r.json().catch(() => null) as { ok: boolean; typical?: number | null; run?: ScreenRun | null } | null;
  return j?.ok && j.run ? { ...j.run, typical: j.typical ?? null } : null;
}
/** 今天最新一次的盤中選股結果 */
export async function getLive(strategy: string) {
  const since = new Date(Date.now() - 20 * 3600e3).toISOString();
  const r = await sb().from("screen_live").select("ts,items,meta").eq("strategy_id", strategy).gte("ts", since)
    .order("ts", { ascending: false }).limit(1);
  if (r.error || !r.data?.length) return null;
  return r.data[0] as { ts: string; items: ScreenItem[]; meta: Awaited<ReturnType<typeof getResults>>[number]["meta"] };
}

export interface ScreenItem {
  code: string; name: string; close: number; chg_pct: number | null; volume: number;
  industry?: string | null; mcap?: number | null; // 市值（億）
  tags?: string[];                                // 符合哪幾個進場型態（例：① 突破）
}

// ---------- 自訂族群（只有自己看得到） ----------
export interface UserGroup { id: string; name: string; codes: string[]; sort: number }
export async function getGroups(): Promise<UserGroup[]> {
  try {
    return must(await sb().from("user_groups").select("id,name,codes,sort").order("sort").order("name")) as UserGroup[];
  } catch { return []; } // 還沒跑 006 升級時
}
export async function saveGroup(g: { id?: string; name: string; codes: string[]; sort?: number }) {
  const row = { name: g.name, codes: g.codes, sort: g.sort ?? 0, updated_at: new Date().toISOString() };
  if (g.id) must(await sb().from("user_groups").update(row).eq("id", g.id));
  else must(await sb().from("user_groups").insert(row));
}
export async function deleteGroup(id: string) {
  must(await sb().from("user_groups").delete().eq("id", id));
}

// ---------- 設定 / 狀態 ----------
export async function getSetting<T>(key: string, def: T): Promise<T> {
  const { data } = await sb().from("app_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as T) ?? def;
}
export async function setSetting(key: string, value: unknown) {
  must(await sb().from("app_settings").upsert({ key, value }));
}
export async function getJobRuns(limit = 20) {
  return must(await sb().from("job_runs").select("*").order("created_at", { ascending: false }).limit(limit)) as {
    id: number; job: string; run_date: string; status: string; message: string; created_at: string;
  }[];
}

// ---------- 分批建倉（私人） ----------
// 分批建倉規則：每一筆的進場條件、停損條件，用選股條件的格式（存在資料庫，只有自己看得到）
export interface TrancheEntry { name: string; logic: "AND" | "OR"; conditions: Condition[]; note?: string }
export interface TrancheRules {
  universe: "watch" | "all";
  entries: TrancheEntry[];
  stop: { name: string; tranches: number[]; logic: "AND" | "OR"; conditions: Condition[] };
}
export const DEFAULT_RULES: TrancheRules = {
  universe: "watch",
  entries: [
    { name: "第一筆", logic: "AND", conditions: [] },
    { name: "第二筆", logic: "AND", conditions: [] },
    { name: "第三筆", logic: "AND", conditions: [] },
  ],
  stop: { name: "停損", tranches: [1, 2], logic: "OR", conditions: [] },
};
export interface TranchePlan { capital: number; parts: number; notify: boolean; rules: TrancheRules }
export const DEFAULT_PLAN: TranchePlan = { capital: 300000, parts: 3, notify: true, rules: DEFAULT_RULES };

export async function getPlan(): Promise<TranchePlan | null> {
  const { data } = await sb().from("tranche_plans").select("*").maybeSingle();
  if (!data) return null;
  const r = (data.rules ?? null) as Partial<TrancheRules> | null;
  return { capital: +data.capital, parts: +data.parts, notify: data.notify,
    rules: r ? { ...DEFAULT_RULES, ...r, stop: { ...DEFAULT_RULES.stop, ...(r.stop ?? {}) } } : structuredClone(DEFAULT_RULES) };
}
export async function savePlan(p: TranchePlan) {
  const u = await me();
  must(await sb().from("tranche_plans").upsert({ owner: u?.id, capital: p.capital, parts: p.parts, notify: p.notify,
    rules: p.rules, updated_at: new Date().toISOString() }));
}

export interface Position {
  id: string; code: string; tranche: number; buy_date: string; buy_price: number; shares: number;
  status: "open" | "closed"; close_date: string | null; close_price: number | null; close_reason: string | null; note: string | null;
}
export async function getPositions(): Promise<Position[]> {
  const r = must(await sb().from("positions").select("*").order("buy_date", { ascending: false })) as Position[];
  return r.map((p) => ({ ...p, buy_price: +p.buy_price, close_price: p.close_price == null ? null : +p.close_price }));
}
export async function addPosition(p: Pick<Position, "code" | "tranche" | "buy_date" | "buy_price" | "shares"> & { note?: string }) {
  must(await sb().from("positions").insert(p));
}
export async function closePosition(id: string, price: number, reason: string, date = new Date().toISOString().slice(0, 10)) {
  must(await sb().from("positions").update({ status: "closed", close_price: price, close_reason: reason, close_date: date }).eq("id", id));
}
export async function deletePosition(id: string) {
  must(await sb().from("positions").delete().eq("id", id));
}

export interface TradeAlert { id: number; date: string; code: string; kind: string /* entry1、entry2…（第幾筆）或 stop */; price: number; level: number; message: string }
export async function getAlerts(limit = 100): Promise<TradeAlert[]> {
  const r = must(await sb().from("trade_alerts").select("*").order("date", { ascending: false }).order("kind").limit(limit)) as TradeAlert[];
  return r.map((a) => ({ ...a, price: +a.price, level: +a.level }));
}

export async function latestCloses(codes: string[]): Promise<Record<string, { close: number; date: string }>> {
  if (!codes.length) return {};
  const since = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
  const r = must(await sb().from("daily_prices").select("code,date,close").in("code", codes).gte("date", since).order("date")) as
    { code: string; date: string; close: number }[];
  const out: Record<string, { close: number; date: string }> = {};
  r.forEach((x) => { out[x.code] = { close: +x.close, date: x.date }; });
  return out;
}

// ---------- 首頁：大盤總覽（排程每天算好一份） ----------
export interface RankRow { code: string; name: string; close: number; pct: number; [k: string]: number | string }
export interface MarketSummary {
  date: string; prev_date: string;
  taiex: { close: number; chg: number | null; pct: number | null; spark: number[] } | null;
  breadth: { up: number; down: number; flat: number; limit_up: number; limit_down: number; amount: number; twse_amount: number; tpex_amount: number;
    dist?: number[]; month_high?: number; month_low?: number };
  industries: { name: string; count: number; up: number; down: number; pct: number; avg: number; leader: { code: string; name: string; pct: number } }[];
  inst: Partial<Record<"foreign_buy" | "foreign_sell" | "trust_buy" | "trust_sell", RankRow[]>>;
  movers: Partial<Record<"gainers" | "losers" | "amount", RankRow[]>>;
}
export function getMarketSummary(): Promise<MarketSummary | null> {
  return getSetting<MarketSummary | null>("market_summary", null);
}

// ---------------- 全球強勢族群（每天美股收盤後更新一次，只有最新一天） ----------------
export type GlobalMarket = "US" | "JP" | "KR" | "CN" | "EU";
export type GlobalMover = { sym: string; name: string; sub: string; market: GlobalMarket; pct: number; pct5: number | null; close: number; vol_ratio: number | null; date: string };
export type GlobalTw = { code: string; name: string; tier: 1 | 2 | 3; sub: string; lead: boolean; close: number | null; pct: number | null; amount: number };
export type GlobalTheme = {
  id: string; name: string; rank: number; avg: number; avg_all?: number; basis?: "US" | "ALL"; avg5: number | null; up: number; n: number;
  markets: Partial<Record<GlobalMarket, { avg: number; n: number }>>; synced: boolean; strong_markets: GlobalMarket[];
  lead_sub: string | null; subs: { sub: string; avg: number; n: number }[]; reason: string;
  movers: GlobalMover[]; tw: GlobalTw[]; news?: { sym: string; title: string; link: string; publisher: string }[];
};
export type GlobalThemes = { asof: string; dates: Partial<Record<GlobalMarket, string>>; tw_date: string | null; themes: GlobalTheme[]; failed: string[]; bad_codes: string[] };
export async function getGlobalThemes() {
  return getSetting<GlobalThemes | null>("global_themes", null);
}

// ---------------- 新聞熱度（最近 7 天，排程每 2 小時更新） ----------------
export type NewsCo = { code: string; name: string; n: number };
export type NewsHeat = { n7: number; n24: number; series: number[]; spike: number | null; sources: number; top_source: string | null; top_share: number | null; kw: string[]; co: NewsCo[] };
export type NewsStock = NewsHeat & { rank: number; code: string; name: string; industry: string | null; close: number | null; pct5: number | null; mf5: number | null; flags: string[] };
export type NewsGroup = NewsHeat & { name: string; kind: "題材" | "產業"; codes?: string[] };
export type NewsKeyword = NewsHeat & { k: string };
export type NewsStats = {
  asof: string; days: string[]; total: number; n24: number; with_stock: number; sources: { name: string; n: number }[];
  stocks: NewsStock[]; groups: NewsGroup[]; keywords: NewsKeyword[]; errors?: string[];
};
export type NewsItem = { id: string; ts: string; source: string | null; title: string; summary: string | null; url: string | null; codes: string[]; themes: string[]; keywords: string[] };
export async function getNewsStats() {
  return getSetting<NewsStats | null>("news_stats", null);
}
/** 新聞列表：可以依個股、題材、關鍵字、一組個股（產業）或標題文字篩選 */
export async function getNews(f: { code?: string; theme?: string; keyword?: string; codes?: string[]; q?: string; limit?: number } = {}): Promise<NewsItem[]> {
  let q = sb().from("news").select("id,ts,source,title,summary,url,codes,themes,keywords").order("ts", { ascending: false }).limit(f.limit ?? 60);
  if (f.code) q = q.contains("codes", [f.code]);
  if (f.theme) q = q.contains("themes", [f.theme]);
  if (f.keyword) q = q.contains("keywords", [f.keyword]);
  if (f.codes?.length) q = q.overlaps("codes", f.codes);
  if (f.q?.trim()) q = q.ilike("title", `%${f.q.trim().replace(/[%_]/g, "")}%`);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []) as NewsItem[];
}

// ---------------------------------------------------------------- 個股展望（新聞、目標價、偏多 / 偏空、機率、風險）
export type Reason = { k: string; t: string };
export type AiReason = { t: string; n: number[] };
export type StateStats = { n: number; win: number; mean: number; median: number; p10: number; p25: number; p75: number; p90: number; mae_med: number; mae_p10: number };
export type Outlook = {
  date: string; close: number; state: Record<string, string>; basis: "f" | "p" | "";
  stats: StateStats | null; base: StateStats;
  verdict: { side: "偏多" | "偏空" | "中性" | "資料不足"; p_up: number | null; p_down?: number; edge: number | null; se?: number; conf?: "高" | "中" | "低"; text: string };
  bull: Reason[]; bear: Reason[];
  risk: { atr: number; vol: number; vol_pct: number | null; level: "高" | "中" | "低"; stop: number; stop_pct: number; target: number | null; target_hist: number | null; rr: number | null; size_1pct: number | null };
  plan: string[];
  targets: { n: number; median?: number; high?: number; low?: number; upside?: number | null; up90?: number; down90?: number; bull?: number; bear?: number; last?: string } | null;
  ai: { bull: AiReason[]; bear: AiReason[]; one_line: string; model?: string; at?: string;
        news: { ts: string; title: string; url: string; source: string }[] } | null;
};
export type OutlookModel = {
  at: string; built?: string; horizon: number; years: number; ai_note?: string; base: StateStats;
  calib: { since?: string; n?: number; rows?: { bucket: string; n: number; pred: number; actual: number }[]; test_base?: number; train_base?: number; brier?: number; brier_base?: number; skill?: number | null };
  track: { n?: number; all_up?: number; bull_n?: number; bull_up?: number | null; bear_n?: number; bear_up?: number | null };
};
export type TargetPrice = {
  code: string; broker: string; target: number; date: string; prev: number | null; rating: string | null;
  stance: "多" | "中" | "空" | null; action: "up" | "down" | "keep" | "init" | null;
  title: string | null; url: string | null; source: string | null; origin: "rule" | "ai" | null;
};
export type StockNews = { ts: string; title: string; source: string; url: string; summary?: string };

export async function getOutlook(code: string) {
  const { data, error } = await sb().from("stock_outlook").select("date,data,updated_at").eq("code", code).maybeSingle();
  if (error) throw error;
  return data ? { ...(data.data as Outlook), updated_at: data.updated_at as string } : null;
}
export async function getOutlookModel() {
  return getSetting<OutlookModel | null>("outlook_model", null);
}
export async function getTargets(code: string, limit = 80): Promise<TargetPrice[]> {
  return must(await sb().from("target_prices").select("*").eq("code", code)
    .order("date", { ascending: false }).limit(limit)) as TargetPrice[];
}
/** 個股新聞：Google / Yahoo（30 天）＋ 我們新聞表裡標到這檔的，同標題只留一則，新的在前 */
export async function getStockNews(code: string, name: string, days = 30): Promise<StockNews[]> {
  const [ext, own] = await Promise.all([
    fetch(`/api/stock-news?code=${encodeURIComponent(code)}&name=${encodeURIComponent(name)}&days=${days}`)
      .then((r) => (r.ok ? r.json() : { items: [] })).then((j) => (j.items ?? []) as StockNews[]).catch(() => [] as StockNews[]),
    getNews({ code, limit: 40 }).catch(() => [] as NewsItem[]),
  ]);
  const key = (t: string) => t.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  const m = new Map<string, StockNews>();
  for (const x of [...own.map((n) => ({ ts: n.ts, title: n.title, source: n.source ?? "", url: n.url ?? "", summary: n.summary ?? "" })), ...ext]) {
    const k = key(x.title);
    if (!m.has(k)) m.set(k, x);
  }
  return [...m.values()].sort((a, b) => b.ts.localeCompare(a.ts));
}
