import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowUp,
  BarChart3,
  Bell,
  Briefcase,
  Calculator as CalculatorIcon,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Check,
  ChevronDown,
  ClipboardCheck,
  ImagePlus,
  Info,
  ListOrdered,
  Loader2,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  Sparkles,
  Target,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Market = "A" | "HK" | "US";
type Side = "buy" | "sell";
type State = ApiResponse<typeof api, "getState">;
type Trade = State["trades"][number];
type Review = State["reviews"][number];

const MARKETS: Record<Market, { label: string; currency: string; symbolHint: string; lotHint: string; defaultLot: number }> = {
  A: { label: "A股", currency: "CNY", symbolHint: "如 600519", lotHint: "100 股一手，买入须为 100 的整数倍", defaultLot: 100 },
  HK: { label: "港股", currency: "HKD", symbolHint: "如 00700", lotHint: "每手股数因股票而异，下单前核对", defaultLot: 100 },
  US: { label: "美股", currency: "USD", symbolHint: "如 AAPL", lotHint: "1 股起，部分券商支持碎股", defaultLot: 1 },
};
const MARKET_KEYS: Market[] = ["A", "HK", "US"];
const EMOTIONS = ["冷静", "自信", "犹豫", "焦虑", "FOMO 追高", "恐慌", "报复性交易", "无聊手痒"];
const STRATEGY_SUGGESTIONS = ["趋势突破", "回踩买入", "价值低吸", "波段操作", "财报博弈", "打新", "止盈卖出", "止损卖出", "调仓换股"];

const DEFAULT_CHECKLIST: { id: string; label: string }[] = [
  { id: "trend", label: "趋势方向与大盘环境已确认，不逆势硬扛" },
  { id: "reason", label: "买入理由能用一句话说清，不是「感觉要涨」" },
  { id: "stop", label: "止损价已定好，跌破就执行，不临时改口" },
  { id: "size", label: "仓位已按单笔风险算过，在预算之内" },
  { id: "rr", label: "盈亏比至少 1.5 : 1，目标位有依据" },
  { id: "event", label: "财报、解禁、重大事件日期已查过" },
  { id: "liquidity", label: "流动性足够，能正常进出不被卡住" },
  { id: "emotion", label: "情绪平稳，不是追高、报复或手痒" },
];

function todayStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtMoney(value: number, market: Market, signed = false): string {
  const abs = Math.abs(value);
  const text = new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency: MARKETS[market].currency,
    minimumFractionDigits: abs >= 1000 ? 0 : 2,
    maximumFractionDigits: abs >= 1000 ? 0 : 2,
  }).format(abs);
  if (value < 0) return `-${text}`;
  return signed && value > 0 ? `+${text}` : text;
}

function fmtNum(value: number, digits = 2): string {
  return new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  }).format(value);
}

function fmtPct(value: number | null, signed = true): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const sign = signed && value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(2)}%`;
}

function pnlClass(value: number): string {
  if (value > 0) return "text-[var(--up)]";
  if (value < 0) return "text-[var(--down)]";
  return "text-[var(--dim)]";
}

/** 深蓝卡片上的红涨绿跌（提亮保证深底可读）。 */
function pnlClassOnDark(value: number): string {
  if (value > 0) return "text-[#ffa294]";
  if (value < 0) return "text-[#3ddc97]";
  return "text-white/80";
}

/** 三市场深海军蓝卡片底色：细腻渐变，顶部汇总与持仓分区标题共用。 */
const navyBg = "bg-[linear-gradient(135deg,#173763_0%,#102c52_48%,#0a2142_100%)]";

function parseNum(s: string): number | null {
  if (s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/* ---------- 持仓与盈亏计算（移动平均成本法） ----------
   sellEvents 为每笔平仓的已实现盈亏（含未清仓标的的部分卖出）；
   其中 cycleClosed 标记所属建清仓周期是否已结束——只有已结束周期
   的卖出计入「已清仓盈亏」，当前仍持有的那一轮全部不计。 */

interface Holding {
  key: string;
  market: Market;
  symbol: string;
  name: string;
  quantity: number;
  avgCost: number;
  realized: number;
  totalFees: number;
  lastDate: string;
}

interface SellEvent {
  trade: Trade;
  realized: number;
  /** 平仓对应的移动平均成本（卖出时）/ 开空均价（回补时）。 */
  costBasis: number;
  /** 本次实际平掉的股数（超卖部分不计入本次平仓）。 */
  closedQty: number;
  /** 分摊到平仓部分的费用。 */
  feeAllocated: number;
  /** 加权平均持仓天数（按买入时间加权）。 */
  holdDays: number;
  /** 所属建清仓周期是否已结束（该轮持仓归零或反手穿零）。
      未结束（当前仍持有，含部分卖出）为 false，不计入已清仓明细；
      清仓后重新买入只影响新一轮，旧周期事件保持 true。 */
  cycleClosed: boolean;
}

function computePositions(trades: Trade[]): { holdings: Holding[]; sellEvents: SellEvent[] } {
  const map = new Map<string, Holding>();
  const openTimeAvg = new Map<string, number>();
  const sellEvents: SellEvent[] = [];
  /* 当前建清仓周期内尚未定性的平仓事件：该轮持仓归零（或反手穿零，
     旧轮结束、新轮开始）时整轮标记 cycleClosed；到最后仍持有的那一轮
     保持 false，其部分卖出不进已清仓明细。 */
  const cycleEvents = new Map<string, SellEvent[]>();
  const recordEvent = (key: string, event: SellEvent) => {
    sellEvents.push(event);
    const pending = cycleEvents.get(key) ?? [];
    pending.push(event);
    cycleEvents.set(key, pending);
  };
  const dayMs = 86_400_000;
  const holdDaysOf = (key: string, date: string) => {
    const opened = openTimeAvg.get(key);
    if (opened === undefined) return 0;
    return Math.max(0, Math.round((new Date(`${date}T00:00:00`).getTime() - opened) / dayMs));
  };
  const sorted = [...trades].sort((a, b) =>
    a.tradeDate === b.tradeDate ? a.id - b.id : a.tradeDate < b.tradeDate ? -1 : 1,
  );
  for (const t of sorted) {
    const key = `${t.market}|${t.symbol}`;
    let h = map.get(key);
    if (!h) {
      h = {
        key,
        market: t.market,
        symbol: t.symbol,
        name: t.name,
        quantity: 0,
        avgCost: 0,
        realized: 0,
        totalFees: 0,
        lastDate: t.tradeDate,
      };
      map.set(key, h);
    }
    if (t.name) h.name = t.name;
    h.lastDate = t.tradeDate;
    h.totalFees += t.fee;
    const prevQty = h.quantity;
    const tradeTime = new Date(`${t.tradeDate}T00:00:00`).getTime();
    if (t.side === "buy") {
      if (h.quantity >= 0) {
        const prevTime = openTimeAvg.get(key) ?? tradeTime;
        openTimeAvg.set(
          key,
          h.quantity > 0
            ? (prevTime * h.quantity + tradeTime * t.quantity) / (h.quantity + t.quantity)
            : tradeTime,
        );
        h.avgCost = (h.quantity * h.avgCost + t.quantity * t.price + t.fee) / (h.quantity + t.quantity);
        h.quantity += t.quantity;
      } else {
        const cover = Math.min(t.quantity, -h.quantity);
        const feeAllocated = t.fee * (cover / t.quantity);
        const realized = (h.avgCost - t.price) * cover - feeAllocated;
        h.realized += realized;
        recordEvent(key, {
          trade: t,
          realized,
          costBasis: h.avgCost,
          closedQty: cover,
          feeAllocated,
          holdDays: holdDaysOf(key, t.tradeDate),
          cycleClosed: false,
        });
        h.quantity += t.quantity;
        if (h.quantity > 0) {
          const rest = t.quantity - cover;
          h.avgCost = (rest * t.price + t.fee * (rest / t.quantity)) / h.quantity;
          openTimeAvg.set(key, tradeTime);
        } else if (h.quantity === 0) {
          h.avgCost = 0;
          openTimeAvg.delete(key);
        }
      }
    } else {
      if (h.quantity > 0) {
        const sold = Math.min(t.quantity, h.quantity);
        const feeAllocated = t.fee * (sold / t.quantity);
        const realized = (t.price - h.avgCost) * sold - feeAllocated;
        h.realized += realized;
        recordEvent(key, {
          trade: t,
          realized,
          costBasis: h.avgCost,
          closedQty: sold,
          feeAllocated,
          holdDays: holdDaysOf(key, t.tradeDate),
          cycleClosed: false,
        });
        h.quantity -= t.quantity;
        if (h.quantity < 0) {
          h.avgCost = t.price;
          openTimeAvg.set(key, tradeTime);
        } else if (h.quantity === 0) {
          h.avgCost = 0;
          openTimeAvg.delete(key);
        }
      } else {
        const shortQty = -h.quantity;
        const prevTime = openTimeAvg.get(key) ?? tradeTime;
        openTimeAvg.set(
          key,
          shortQty > 0
            ? (prevTime * shortQty + tradeTime * t.quantity) / (shortQty + t.quantity)
            : tradeTime,
        );
        h.avgCost = (shortQty * h.avgCost + t.quantity * t.price - t.fee) / (shortQty + t.quantity);
        h.quantity -= t.quantity;
      }
    }
    /* 本轮持仓归零或反手穿零：这一轮建清仓周期结束，轮内全部卖出
       （含此前的部分卖出）计入已清仓；未归零则整轮继续待定。 */
    if (
      prevQty !== 0 &&
      (Math.abs(h.quantity) <= 1e-9 || (prevQty > 0) !== (h.quantity > 0))
    ) {
      for (const e of cycleEvents.get(key) ?? []) e.cycleClosed = true;
      cycleEvents.delete(key);
    }
  }
  return { holdings: [...map.values()], sellEvents };
}

/* ---------- 通用小组件 ---------- */

function SectionTitle({ icon, children, extra }: { icon: React.ReactNode; children: React.ReactNode; extra?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-base font-semibold text-[var(--text)]">
        <span className="text-[var(--dim)]">{icon}</span>
        {children}
      </h2>
      {extra}
    </div>
  );
}

const inputCls =
  "w-full min-w-0 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[var(--text)] shadow-none outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-[var(--dim)]/55 focus:border-[#173763]/55 focus:shadow-[0_0_0_3px_rgba(23,55,99,0.12)] dark:focus:border-[#7aa2d6]/55 dark:focus:shadow-[0_0_0_3px_rgba(122,162,214,0.18)]";
const labelCls = "mb-1 block text-xs font-medium text-[var(--dim)]";
const btnPrimary =
  "inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] transition active:scale-[0.98] disabled:opacity-40";
const btnGhost =
  "inline-flex min-h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] transition active:scale-[0.98] disabled:opacity-40";

/** 股票准则卡：操作指导页顶部，默认展开显眼显示，可折叠。
    白底深蓝编辑排版（衬线 + 蓝灰发丝线），与上方三市场深蓝卡同色系。
    文案为用户原话（「东。那你」笔误按通顺版「东西，那里」显示）。 */
const STOCK_PRINCIPLES: { numeral: string; rest: string }[] = [
  { numeral: "壹", rest: "不要因恐慌而全部贱价抛出股票。" },
  { numeral: "贰", rest: "对持有的好公司股票要有坚定的勇气。" },
  { numeral: "叁", rest: "要敢于低价买入好公司股票。" },
];

const serifFont = {
  fontFamily: '"Songti SC", "STSong", "Noto Serif SC", "SimSun", serif',
} as const;

/** 详情白卡（画像 / 记录共用）：纯白底 + 浅灰发丝边，无顶部装饰线、无阴影。 */
const plainCardCls =
  "relative overflow-hidden rounded-2xl border border-[#e6e7ea] bg-[var(--surface)] dark:border-[#262a33]";
const plainHairline = "border-[#e6e7ea] dark:border-[#262a33]";
const eyebrowCls =
  "text-[10px] font-medium uppercase tracking-[0.32em] text-[#7a8fb0] dark:text-[#7aa2d6]";

function StockPrinciplesCard() {
  const [open, setOpen] = useState(true);
  return (
    <section
      aria-label="股票准则"
      className="overflow-hidden rounded-[20px] border border-[#dbe4f0] bg-[var(--surface)] shadow-[0_10px_28px_-18px_rgba(10,33,66,0.35)] dark:border-[#26344a] dark:bg-[linear-gradient(160deg,#161f30_0%,#141c2a_55%,#111927_100%)]"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? "股票准则，点击折叠" : "股票准则，点击展开"}
        className="flex w-full items-end justify-between gap-3 px-5 pb-2.5 pt-3.5 text-left"
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          <span className="block text-[10px] font-medium uppercase tracking-[0.38em] text-[#7a8fb0] dark:text-[#7aa2d6]">
            Principles
          </span>
          <span
            className="mt-1 block text-[19px] font-semibold leading-none tracking-[0.14em] text-[#102c52] dark:text-[#dbe7f7]"
            style={serifFont}
          >
            股票准则
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 pb-0.5 text-[11px] text-[#7a8fb0] dark:text-[#8fa9c9]">
          {open ? "收起" : "展开"}
          <ChevronDown size={13} className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      {open && (
        <div className="px-5 pb-3.5">
          <span
            aria-hidden
            className="block h-px bg-[linear-gradient(90deg,#173763,rgba(23,55,99,0.18)_70%,transparent)] dark:bg-[linear-gradient(90deg,#7aa2d6,rgba(122,162,214,0.22)_70%,transparent)]"
          />
          <ol className="divide-y divide-[#e3eaf3] dark:divide-[#26344a]">
            {STOCK_PRINCIPLES.map((p) => (
              <li key={p.numeral} className="flex items-baseline gap-3.5 py-2">
                <span
                  aria-hidden
                  className="w-6 shrink-0 text-center text-[17px] font-semibold leading-none text-[#173763] dark:text-[#a9c4e8]"
                  style={serifFont}
                >
                  {p.numeral}
                </span>
                <span className="text-[14px] leading-[1.55] text-[#2b3a52] dark:text-[#d7e0ee]">
                  {p.rest}
                </span>
              </li>
            ))}
          </ol>
          <blockquote className="mt-1 border-l-2 border-[#173763]/50 py-0.5 pl-3.5 dark:border-[#7aa2d6]/60">
            <p
              className="text-[12.5px] italic leading-[1.6] text-[#54677f] dark:text-[#a9c4e8]"
              style={serifFont}
            >
              最好的投资往往就在眼前，留意你正在用的、正在喜欢的、正在花钱买的东西，那里往往就藏着下一个十倍股。
            </p>
          </blockquote>
          <blockquote className="mt-2.5 border-l-2 border-[#173763]/50 py-0.5 pl-3.5 dark:border-[#7aa2d6]/60">
            <p
              className="text-[12.5px] italic leading-[1.6] text-[#54677f] dark:text-[#a9c4e8]"
              style={serifFont}
            >
              敬畏周期，敬畏规律，敬畏人性的弱点。撒网前进场，收网前出局（人声鼎沸时，外行讨论，不相关的人讨论）。休渔期等待，理解上涨是为了更好的下跌。
            </p>
          </blockquote>
        </div>
      )}
    </section>
  );
}

/* ---------- 想买清单（操作指导页）：目标仓位按角色分组 ----------
   白卡与股票准则卡统一（白底、浅灰蓝细边框、深海军蓝标题/仓位、
   蓝灰梯度色带，无金色）。为什么买 / 什么条件买由用户添加时自己填，
   不预填；不显示现价（用户要求）。左滑直接删除（可撤销），
   点行编辑，长按拖动排序/换组，右上浅灰圆＋添加。 */

type WatchlistItem = State["watchlist"][number];
type WatchlistGroupKey = WatchlistItem["groupKey"];

const WATCHLIST_GROUPS: { key: WatchlistGroupKey; label: string; color: string }[] = [
  { key: "ballast", label: "压舱打底", color: "#173763" },
  { key: "growth", label: "增长引擎", color: "#4a6fa0" },
  { key: "defense", label: "防御弹药", color: "#8fa9c9" },
  { key: "satellite", label: "卫星观察", color: "#c3d2e6" },
];

function fmtTargetPct(v: number): string {
  return `${Number(v.toFixed(2))}%`;
}

function fmtAmountCompact(v: number): string {
  if (v >= 1e8) return `${Number((v / 1e8).toFixed(2))}亿`;
  if (v >= 1e4) return `${Number((v / 1e4).toFixed(2))}万`;
  return fmtNum(v, 0);
}

function WatchlistCard({
  items,
  knownSymbols,
}: {
  items: WatchlistItem[];
  knownSymbols: LocalSymbol[];
}) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidate();
  const { swipeOpenId, setSwipeOpenId } = useSwipeOpen();
  const [sheetItem, setSheetItem] = useState<WatchlistItem | "new" | null>(null);
  const [undoItem, setUndoItem] = useState<WatchlistItem | null>(null);
  const [notice, setNotice] = useState("");

  /* 长按拖动排序：长按 350ms 拾起（移动超过 10px 则让给滚动/左滑），
     拖动中 preview 即时重排——组内调序、拖过其他分组标题自动换组，
     分组 % 合计与色带按 preview 实时算；其他行 FLIP 让位动画，
     被拖行 transform 直写 DOM 1:1 跟手。松手乐观更新 + 服务端落库，
     失败回滚并提示。拖动中四组全显示（空组出虚线落点），
     左滑删除在拖动中禁用，松手后的 click 被吞掉不误开编辑。 */
  const [preview, setPreview] = useState<WatchlistItem[] | null>(null);
  const previewRef = useRef<WatchlistItem[] | null>(null);
  previewRef.current = preview;
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const displayItems = preview ?? items;
  const rowRefs = useRef(new Map<number, HTMLLIElement>());
  const headerRefs = useRef(new Map<WatchlistGroupKey, HTMLLIElement>());
  const flipPrevRef = useRef<Map<number, number> | null>(null);
  const suppressClickUntilRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressRef = useRef<{
    id: number;
    pointerId: number;
    startX: number;
    startY: number;
    lastY: number;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const dragRef = useRef<{
    id: number;
    pointerId: number;
    grabDy: number;
    lastClientY: number;
    dy: number;
    slotTop: number;
    original: WatchlistItem[];
    ended: boolean;
  } | null>(null);

  const totalPct = displayItems.reduce((s, i) => s + (i.targetPct ?? 0), 0);
  const groupSubtotal = (key: WatchlistGroupKey) =>
    displayItems.filter((i) => i.groupKey === key).reduce((s, i) => s + (i.targetPct ?? 0), 0);
  const groupedOf = (list: WatchlistItem[]) =>
    WATCHLIST_GROUPS.flatMap((g) => list.filter((i) => i.groupKey === g.key));

  const remove = useMutation({
    mutationFn: (item: WatchlistItem) => api.deleteWatchlistItem({ id: item.id }),
    onMutate: (item) => {
      setNotice("");
      setUndoItem(item);
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, watchlist: old.watchlist.filter((w) => w.id !== item.id) } : old,
      );
    },
    onError: (_e, item) => {
      setUndoItem((cur) => (cur?.id === item.id ? null : cur));
      setNotice(`删除「${item.name}」失败，已恢复，请重试`);
      invalidate();
    },
  });

  const restore = useMutation({
    mutationFn: (item: WatchlistItem) =>
      api.saveWatchlistItem({
        id: null,
        market: item.market,
        symbol: item.symbol,
        name: item.name,
        groupKey: item.groupKey,
        targetPct: item.targetPct,
        amount: item.amount,
        whyBuy: item.whyBuy,
        buyCondition: item.buyCondition,
      }),
    onSuccess: () => {
      setUndoItem(null);
      invalidate();
    },
    onError: () => setNotice("恢复失败，请重新添加这只标的"),
  });

  const reorder = useMutation({
    mutationFn: (args: { next: WatchlistItem[]; previous: WatchlistItem[] }) =>
      api.reorderWatchlist({
        items: args.next.map((i) => ({ id: i.id, groupKey: i.groupKey })),
      }),
    onError: (_e, args) => {
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, watchlist: args.previous } : old,
      );
      setNotice("顺序保存失败，已恢复到拖动前，请重试");
    },
  });

  const captureFlipRects = () => {
    const map = new Map<number, number>();
    for (const [id, el] of rowRefs.current) map.set(id, el.getBoundingClientRect().top);
    flipPrevRef.current = map;
  };

  const applyDragTransform = () => {
    const drag = dragRef.current;
    if (!drag) return;
    const el = rowRefs.current.get(drag.id);
    if (!el) return;
    drag.dy = drag.lastClientY - drag.grabDy - drag.slotTop;
    el.style.transform = `translateY(${drag.dy}px) scale(1.02)`;
  };

  /* preview 变化后：其他行从旧位置 FLIP 滑到新位置让位；
     被拖行按新槽位重算 transform，视觉位置钉在手指上不跳。 */
  useLayoutEffect(() => {
    const prev = flipPrevRef.current;
    flipPrevRef.current = null;
    const drag = dragRef.current;
    if (prev) {
      for (const [id, top] of prev) {
        if (drag && id === drag.id) continue;
        const el = rowRefs.current.get(id);
        if (!el) continue;
        el.getAnimations().forEach((a) => a.cancel());
        const delta = top - el.getBoundingClientRect().top;
        if (Math.abs(delta) > 0.5) {
          el.animate(
            [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0px)" }],
            { duration: 230, easing: "cubic-bezier(0.32,0.72,0,1)" },
          );
        }
      }
    }
    if (drag) {
      const el = rowRefs.current.get(drag.id);
      if (el) {
        drag.slotTop = el.getBoundingClientRect().top - drag.dy;
        applyDragTransform();
      }
    }
    // applyDragTransform 只读 refs，不参与依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview]);

  const updateInsertion = (clientY: number) => {
    const drag = dragRef.current;
    if (!drag || drag.ended) return;
    const current = previewRef.current ?? groupedOf(items);
    // 目标分组：手指越过哪个分组标题，就归哪个组（标题上方归上一组）
    let target: WatchlistGroupKey = WATCHLIST_GROUPS[0]?.key ?? "ballast";
    for (const g of WATCHLIST_GROUPS) {
      const head = headerRefs.current.get(g.key);
      if (head && clientY >= head.getBoundingClientRect().top - 4) target = g.key;
    }
    const dragged = current.find((i) => i.id === drag.id);
    if (!dragged) return;
    const perGroup = new Map<WatchlistGroupKey, WatchlistItem[]>();
    for (const g of WATCHLIST_GROUPS) {
      perGroup.set(
        g.key,
        current.filter((i) => i.groupKey === g.key && i.id !== drag.id),
      );
    }
    const targetRows = perGroup.get(target) ?? [];
    let index = 0;
    for (const row of targetRows) {
      const el = rowRefs.current.get(row.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientY > rect.top + rect.height / 2) index += 1;
    }
    targetRows.splice(index, 0, { ...dragged, groupKey: target });
    const next = WATCHLIST_GROUPS.flatMap((g) => perGroup.get(g.key) ?? []);
    const same =
      next.length === current.length &&
      next.every((item, i) => item.id === current[i]?.id && item.groupKey === current[i]?.groupKey);
    if (same) return;
    captureFlipRects();
    previewRef.current = next;
    setPreview(next);
  };

  const endDrag = (commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.ended) return;
    drag.ended = true;
    suppressClickUntilRef.current = Date.now() + 700;
    const finalItems = previewRef.current ?? drag.original;
    const changed =
      finalItems.length !== drag.original.length ||
      finalItems.some(
        (item, i) => item.id !== drag.original[i]?.id || item.groupKey !== drag.original[i]?.groupKey,
      );
    if (commit && changed) {
      const previous = queryClient.getQueryData<State>(["state"])?.watchlist ?? items;
      const perGroup = new Map<WatchlistGroupKey, number>();
      const withOrder = finalItems.map((item) => {
        const next = (perGroup.get(item.groupKey) ?? 0) + 1;
        perGroup.set(item.groupKey, next);
        return { ...item, sortOrder: next };
      });
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, watchlist: withOrder } : old,
      );
      reorder.mutate({ next: finalItems, previous });
    }
    const settle = () => {
      const el = rowRefs.current.get(drag.id);
      if (el) {
        el.style.transition = "transform 230ms cubic-bezier(0.32,0.72,0,1)";
        el.style.transform = "translateY(0px) scale(1)";
      }
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        dragRef.current = null;
        captureFlipRects();
        const settledEl = rowRefs.current.get(drag.id);
        if (settledEl) {
          settledEl.style.transition = "";
          settledEl.style.transform = "";
        }
        previewRef.current = null;
        setPreview(null);
        setDraggingId(null);
      }, 240);
    };
    if (!commit && changed) {
      // 取消：先把 preview 还原（被拖行仍钉在手指处），再滑回原槽位
      captureFlipRects();
      previewRef.current = drag.original;
      setPreview(drag.original);
      requestAnimationFrame(settle);
    } else {
      settle();
    }
  };

  /* 拖动中的全局监听：跟手移动、松手落位、Esc/取消还原；
     touchmove 非 passive 阻止页面滚动抢手势；贴边自动滚动。 */
  useEffect(() => {
    if (draggingId === null) return;
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.ended || e.pointerId !== drag.pointerId) return;
      drag.lastClientY = e.clientY;
      applyDragTransform();
      updateInsertion(e.clientY);
    };
    const onUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      endDrag(true);
    };
    const onCancel = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      endDrag(false);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.cancelable) e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") endDrag(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("keydown", onKey);
    // 贴边自动滚动：手指停在视口上下边缘时滚动页面并重算插入位
    let raf = 0;
    const tick = () => {
      const drag = dragRef.current;
      if (drag && !drag.ended) {
        const y = drag.lastClientY;
        const edge = 72;
        let dy = 0;
        if (y < edge) dy = -Math.ceil((edge - y) / 6);
        else if (y > window.innerHeight - edge) dy = Math.ceil((y - (window.innerHeight - edge)) / 6);
        if (dy !== 0) {
          window.scrollBy(0, dy);
          applyDragTransform();
          updateInsertion(y);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKey);
      cancelAnimationFrame(raf);
    };
    // updateInsertion/endDrag 读当次 preview，preview 变化时重绑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draggingId, preview]);

  useEffect(
    () => () => {
      if (pressRef.current) clearTimeout(pressRef.current.timer);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    },
    [],
  );

  const cancelPress = () => {
    if (!pressRef.current) return;
    clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };

  const activateDrag = (item: WatchlistItem, pointerId: number, clientY: number) => {
    pressRef.current = null;
    const el = rowRefs.current.get(item.id);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    captureFlipRects();
    dragRef.current = {
      id: item.id,
      pointerId,
      grabDy: clientY - rect.top,
      lastClientY: clientY,
      dy: 0,
      slotTop: rect.top,
      original: groupedOf(items),
      ended: false,
    };
    setNotice("");
    setSwipeOpenId(null);
    suppressClickUntilRef.current = Date.now() + 700;
    setDraggingId(item.id);
    previewRef.current = groupedOf(items);
    setPreview(previewRef.current);
    try {
      navigator.vibrate?.(12);
    } catch {
      /* 不支持震动的设备静默 */
    }
  };

  const onRowPointerDown = (e: React.PointerEvent, item: WatchlistItem) => {
    if (draggingId !== null) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cancelPress();
    const pointerId = e.pointerId;
    const timer = setTimeout(() => {
      const press = pressRef.current;
      if (press && press.id === item.id) activateDrag(item, pointerId, press.lastY);
    }, 350);
    pressRef.current = {
      id: item.id,
      pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      timer,
    };
  };

  const onRowPointerMove = (e: React.PointerEvent) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== e.pointerId) return;
    press.lastY = e.clientY;
    if (Math.hypot(e.clientX - press.startX, e.clientY - press.startY) > 10) cancelPress();
  };

  const bandBase = Math.max(totalPct, 100);

  return (
    <section
      aria-label="想买清单"
      className="relative overflow-hidden rounded-[20px] border border-[#dbe4f0] bg-[var(--surface)] px-5 py-4 shadow-[0_10px_28px_-18px_rgba(10,33,66,0.35)] dark:border-[#26344a] dark:bg-[linear-gradient(160deg,#161f30_0%,#141c2a_55%,#111927_100%)]"
    >
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-medium uppercase tracking-[0.38em] text-[#7a8fb0] dark:text-[#7aa2d6]">
            Target Allocation
          </p>
          <h2
            className="mt-1 text-[19px] font-semibold leading-none tracking-[0.14em] text-[#102c52] dark:text-[#dbe7f7]"
            style={serifFont}
          >
            想买清单
          </h2>
          <p className="mt-1.5 text-[12.5px] tabular-nums text-[#7a8fb0] dark:text-[#8fa9c9]">
            {displayItems.length} 只 · 目标仓位合计 {fmtTargetPct(totalPct)}
            {totalPct > 100 && <span className="text-[#d92d20] dark:text-[#f97066]"> · 超过 100%</span>}
            {displayItems.length > 1 && <span> · 长按拖动排序</span>}
          </p>
        </div>
        <button
          type="button"
          aria-label="添加想买的标的"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#eef2f8] text-[#173763] transition active:scale-95 dark:bg-[#22314a] dark:text-[#a9c4e8]"
          onClick={() => setSheetItem("new")}
        >
          <Plus size={18} />
        </button>
      </div>

      {displayItems.length > 0 && (
        <div
          className="relative mt-3 flex h-1.5 overflow-hidden rounded-full bg-[#e8eef6] dark:bg-white/10"
          role="img"
          aria-label={`仓位配比：${WATCHLIST_GROUPS.map(
            (g) => `${g.label} ${fmtTargetPct(groupSubtotal(g.key))}`,
          ).join("，")}`}
        >
          {WATCHLIST_GROUPS.map((g) => {
            const sub = groupSubtotal(g.key);
            if (sub <= 0) return null;
            return (
              <span
                key={g.key}
                className="h-full shrink-0 transition-[width] duration-200 ease-out"
                style={{ width: `${(sub / bandBase) * 100}%`, backgroundColor: g.color }}
              />
            );
          })}
        </div>
      )}

      {displayItems.length === 0 ? (
        <p className="relative mt-5 text-sm leading-relaxed text-[#7a8fb0] dark:text-[#8fa9c9]">
          还没有想买的标的。点右上角＋添加，写下目标仓位、为什么买、什么条件买。
        </p>
      ) : (
        <ul className="relative">
          {WATCHLIST_GROUPS.flatMap((g) => {
            const rows = displayItems.filter((i) => i.groupKey === g.key);
            if (rows.length === 0 && draggingId === null) return [];
            const sub = groupSubtotal(g.key);
            const header = (
              <li
                key={`head-${g.key}`}
                ref={(el) => {
                  if (el) headerRefs.current.set(g.key, el);
                  else headerRefs.current.delete(g.key);
                }}
                className="mt-3 pb-1"
              >
                <div className="flex items-center gap-3">
                  <h3 className="shrink-0 text-[13px] font-semibold tracking-[0.18em] text-[#173763] dark:text-[#a9c4e8]">
                    {g.label}
                  </h3>
                  <span
                    aria-hidden
                    className="h-px flex-1 bg-[linear-gradient(90deg,rgba(23,55,99,0.28),transparent)] dark:bg-[linear-gradient(90deg,rgba(122,162,214,0.35),transparent)]"
                  />
                  {(sub > 0 || draggingId !== null) && (
                    <span className="shrink-0 font-mono text-xs tabular-nums text-[#8a97a8] dark:text-[#7d90ad]">
                      {fmtTargetPct(sub)}
                    </span>
                  )}
                </div>
              </li>
            );
            if (rows.length === 0) {
              return [
                header,
                <li
                  key={`empty-${g.key}`}
                  aria-hidden
                  className="mt-1 flex h-11 items-center justify-center rounded-xl border border-dashed border-[#c3d2e6] text-xs text-[#8a97a8] dark:border-[#33465f] dark:text-[#7d90ad]"
                >
                  拖到这里
                </li>,
              ];
            }
            return [
              header,
              ...rows.map((item, idx) => (
                <li
                  key={item.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(item.id, el);
                    else rowRefs.current.delete(item.id);
                  }}
                  className={
                    draggingId === item.id
                      ? "relative z-30 rounded-xl bg-[var(--surface)] shadow-[0_18px_38px_-12px_rgba(10,33,66,0.5)] will-change-transform dark:bg-[#1a2436]"
                      : "relative"
                  }
                >
                  <SwipeDeleteRow
                    id={item.id}
                    openId={swipeOpenId}
                    setOpenId={setSwipeOpenId}
                    deleteLabel={`删除想买标的 ${item.name}`}
                    foregroundClassName={
                      draggingId === item.id
                        ? "rounded-xl bg-[var(--surface)] dark:bg-[#1a2436]"
                        : "bg-[var(--surface)] dark:bg-[#141c2a]"
                    }
                    hideDeleteWhenClosed
                    disabled={draggingId !== null}
                    onDelete={() => remove.mutate(item)}
                  >
                    <button
                      type="button"
                      aria-label={`编辑想买标的 ${item.name}，长按拖动调整顺序`}
                      className={`flex w-full select-none gap-3 py-2.5 text-left transition active:opacity-80 [-webkit-touch-callout:none] ${
                        idx > 0 && draggingId !== item.id
                          ? "border-t border-[#e9eef5] dark:border-[#26344a]"
                          : ""
                      }`}
                      onPointerDown={(e) => onRowPointerDown(e, item)}
                      onPointerMove={onRowPointerMove}
                      onPointerUp={cancelPress}
                      onPointerCancel={cancelPress}
                      onContextMenu={(e) => {
                        if (pressRef.current || draggingId !== null) e.preventDefault();
                      }}
                      onClick={() => {
                        if (Date.now() < suppressClickUntilRef.current) return;
                        setSheetItem(item);
                      }}
                    >
                      <span className="w-[46px] shrink-0 pt-[2px]">
                        {item.targetPct !== null ? (
                          <span className="font-mono text-[15px] font-semibold leading-none tabular-nums text-[#173763] dark:text-[#a9c4e8]">
                            {fmtTargetPct(item.targetPct)}
                          </span>
                        ) : (
                          <span className="text-xs tracking-[0.14em] text-[#9aa7ba] dark:text-[#7d90ad]">观察</span>
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="text-[15px] font-medium leading-5 text-[#1c2b42] dark:text-[#e6edf7]">
                            {item.name}
                          </span>
                          {item.symbol ? (
                            <span className="font-mono text-[11.5px] tabular-nums text-[#8a97a8] dark:text-[#7d90ad]">
                              {item.symbol}
                            </span>
                          ) : (
                            <span className="text-[11.5px] text-[#b0bccd] dark:text-[#66788f]">代码待确认</span>
                          )}
                          {item.amount !== null && (
                            <span className="text-[11.5px] tabular-nums text-[#8a97a8] dark:text-[#7d90ad]">
                              打算买 {fmtAmountCompact(item.amount)}
                            </span>
                          )}
                        </span>
                        <span
                          className={`mt-1 block text-[12px] leading-[1.55] ${
                            item.whyBuy
                              ? "text-[#54677f] dark:text-[#a9bcd4]"
                              : "text-[#b0bccd] dark:text-[#66788f]"
                          }`}
                        >
                          <span className="text-[#9aa7ba] dark:text-[#7d90ad]">为什么买 · </span>
                          {item.whyBuy || "还没填，点这里写"}
                        </span>
                        <span
                          className={`mt-0.5 block text-[12px] leading-[1.55] ${
                            item.buyCondition
                              ? "font-medium text-[#173763] dark:text-[#c8dbf2]"
                              : "text-[#b0bccd] dark:text-[#66788f]"
                          }`}
                        >
                          <span className="font-normal text-[#7a8fb0] dark:text-[#8fa9c9]">什么条件买 · </span>
                          {item.buyCondition || "还没填，点这里写"}
                        </span>
                      </span>
                    </button>
                  </SwipeDeleteRow>
                </li>
              )),
            ];
          })}
        </ul>
      )}

      {notice && (
        <p role="status" className="relative mt-3 text-xs text-[#d92d20] dark:text-[#f97066]">
          {notice}
        </p>
      )}

      {sheetItem !== null && (
        <WatchlistSheet
          item={sheetItem === "new" ? null : sheetItem}
          knownSymbols={knownSymbols}
          onClose={() => setSheetItem(null)}
          onDelete={
            sheetItem === "new"
              ? undefined
              : () => {
                  const target = sheetItem;
                  setSheetItem(null);
                  remove.mutate(target);
                }
          }
        />
      )}
      {undoItem && (
        <UndoToast
          message={`已删除 ${undoItem.name}`}
          onUndo={() => restore.mutate(undoItem)}
          onDismiss={() => setUndoItem(null)}
        />
      )}
    </section>
  );
}

function WatchlistSheet({
  item,
  knownSymbols,
  onClose,
  onDelete,
}: {
  item: WatchlistItem | null;
  knownSymbols: LocalSymbol[];
  onClose: () => void;
  onDelete?: () => void;
}) {
  const invalidate = useInvalidate();
  const [symbolQuery, setSymbolQuery] = useState(item?.symbol ?? "");
  const [symbol, setSymbol] = useState(item?.symbol ?? "");
  const [market, setMarket] = useState<Market | null>(item?.market ?? null);
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [name, setName] = useState(item?.name ?? "");
  const [groupKey, setGroupKey] = useState<WatchlistGroupKey>(item?.groupKey ?? "satellite");
  const [targetPct, setTargetPct] = useState(
    item?.targetPct !== null && item?.targetPct !== undefined ? String(item.targetPct) : "",
  );
  const [amount, setAmount] = useState(
    item?.amount !== null && item?.amount !== undefined ? String(item.amount) : "",
  );
  const [whyBuy, setWhyBuy] = useState(item?.whyBuy ?? "");
  const [buyCondition, setBuyCondition] = useState(item?.buyCondition ?? "");
  const [formError, setFormError] = useState("");

  const save = useMutation({
    mutationFn: () =>
      api.saveWatchlistItem({
        id: item?.id ?? null,
        market: symbol ? market : null,
        symbol,
        name: name.trim(),
        groupKey,
        targetPct: parseNum(targetPct),
        amount: parseNum(amount),
        whyBuy: whyBuy.trim(),
        buyCondition: buyCondition.trim(),
      }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: (e) => setFormError(e.message),
  });

  const pickSymbol = (c: Candidate) => {
    setSelected(c);
    setSymbolQuery(c.symbol);
    setSymbol(c.symbol);
    setMarket(c.market);
    setName(c.name);
  };

  const onSymbolQueryChange = (v: string) => {
    setSymbolQuery(v);
    const trimmed = v.trim();
    if (!trimmed) {
      setSelected(null);
      setSymbol("");
      setMarket(null);
      return;
    }
    if (selected && trimmed.toUpperCase() !== selected.symbol) setSelected(null);
    // 手打代码（字母/数字/点）直接作为代码；打中文名是在联想搜索，不当代码存
    if (/^[A-Za-z0-9.]{1,20}$/.test(trimmed)) setSymbol(trimmed.toUpperCase());
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setFormError("请填写标的名称。");
    if (symbol && !market) return setFormError("填了代码请选择市场（A股 / 港股 / 美股），或清空代码只存名称。");
    const pct = parseNum(targetPct);
    if (targetPct.trim() !== "" && (pct === null || pct <= 0 || pct > 100))
      return setFormError("目标仓位要大于 0 且不超过 100%，观察中的标的可以留空。");
    const amt = parseNum(amount);
    if (amount.trim() !== "" && (amt === null || amt <= 0))
      return setFormError("打算买金额要大于 0，不填也可以。");
    setFormError("");
    save.mutate();
  };

  const amountNum = parseNum(amount);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={item ? `编辑想买标的 ${item.name}` : "添加想买的标的"}
    >
      <button type="button" aria-label="关闭想买清单抽屉" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={submit}
        onKeyDown={(e) => {
          // 拼音组合中的回车只确认拼音，不提交表单
          if (e.key === "Enter" && ((e.nativeEvent as KeyboardEvent).isComposing || e.keyCode === 229))
            e.preventDefault();
        }}
        className="sheet-up relative max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-[var(--surface)] p-5 pb-safe text-[var(--text)] sm:rounded-3xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">{item ? "编辑想买标的" : "添加想买的标的"}</h3>
            <p className="mt-1 text-[13px] text-[var(--dim)]">
              为什么买、什么条件买都由你自己写。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface-alt)] text-[var(--dim)] transition active:scale-95"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4">
          <SymbolSearch
            id="watchlist-symbol"
            label="标的（输入代码 / 名称 / 拼音联想带入，可选）"
            value={symbolQuery}
            onChange={onSymbolQueryChange}
            onSelect={pickSymbol}
            knownSymbols={knownSymbols}
            placeholder="如 515450、红利低波、黄金ETF、VOO、hldb"
          />
          {selected && <SelectedChip c={selected} extra="市场与货币已自动带入" />}
          {!symbol && (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              代码还没定可以先不填，只存名称，之后点开再补。
            </p>
          )}
        </div>

        <div className="mt-3">
          <label className={labelCls} htmlFor="watchlist-name">
            名称 *
          </label>
          <input
            {...FIELDS.saveWatchlistItem.name}
            id="watchlist-name"
            aria-label="标的名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如 红利低波"
            className={inputCls}
          />
        </div>

        <div className="mt-3">
          <span className={labelCls}>市场</span>
          <div className="flex rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-0.5" role="group" aria-label="标的市场">
            {(
              [
                [null, "代码未定"],
                ["A", "A股"],
                ["HK", "港股"],
                ["US", "美股"],
              ] as [Market | null, string][]
            ).map(([key, label]) => (
              <button
                key={label}
                type="button"
                aria-pressed={market === key}
                onClick={() => setMarket(key)}
                className={`flex-1 rounded-md px-2 py-1.5 text-sm font-medium ${
                  market === key ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {symbol && market && (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              {symbol} · {MARKETS[market].label} · {MARKETS[market].currency}，现价会自动显示在清单里。
            </p>
          )}
        </div>

        <div className="mt-3">
          <span className={labelCls}>分组</span>
          <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="想买清单分组">
            {WATCHLIST_GROUPS.map((g) => (
              <button
                key={g.key}
                type="button"
                aria-pressed={groupKey === g.key}
                onClick={() => setGroupKey(g.key)}
                className={`rounded-lg border px-1 py-2 text-[13px] font-medium transition active:scale-[0.98] ${
                  groupKey === g.key
                    ? "border-[#173763] bg-[#173763] text-white dark:border-[#7aa2d6] dark:bg-[#7aa2d6] dark:text-[#0b2142]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="watchlist-pct">
              目标仓位（%）
            </label>
            <input
              {...FIELDS.saveWatchlistItem.targetPct}
              id="watchlist-pct"
              aria-label="目标仓位百分比"
              value={targetPct}
              onChange={(e) => setTargetPct(e.target.value)}
              placeholder="如 30，观察可留空"
              inputMode="decimal"
              className={`${inputCls} font-mono tabular-nums`}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="watchlist-amount">
              打算买金额（可选）
            </label>
            <input
              {...FIELDS.saveWatchlistItem.amount}
              id="watchlist-amount"
              aria-label="打算买金额"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="如 200000"
              inputMode="decimal"
              className={`${inputCls} font-mono tabular-nums`}
            />
            {amountNum !== null && amountNum >= 10000 && (
              <p className="mt-1 text-xs tabular-nums text-[var(--dim)]">≈ {fmtAmountCompact(amountNum)}</p>
            )}
          </div>
        </div>

        <div className="mt-3">
          <label className={labelCls} htmlFor="watchlist-why">
            为什么买
          </label>
          <textarea
            {...FIELDS.saveWatchlistItem.whyBuy}
            id="watchlist-why"
            aria-label="为什么买"
            value={whyBuy}
            onChange={(e) => setWhyBuy(e.target.value)}
            placeholder="为什么买它？写给你自己看"
            rows={2}
            className={`${inputCls} resize-none leading-6`}
          />
        </div>
        <div className="mt-3">
          <label className={labelCls} htmlFor="watchlist-condition">
            什么条件买
          </label>
          <textarea
            {...FIELDS.saveWatchlistItem.buyCondition}
            id="watchlist-condition"
            aria-label="什么条件买"
            value={buyCondition}
            onChange={(e) => setBuyCondition(e.target.value)}
            placeholder="到什么条件就买？写给你自己看"
            rows={2}
            className={`${inputCls} resize-none leading-6`}
          />
        </div>

        {formError && (
          <p role="alert" className="mt-3 text-sm text-[var(--up)]">
            {formError}
          </p>
        )}

        <button
          type="submit"
          disabled={save.isPending}
          className={`mt-4 min-h-11 w-full rounded-full text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40 ${navyBg}`}
        >
          {save.isPending ? "保存中…" : item ? "保存修改" : "加入想买清单"}
        </button>
        {onDelete && (
          <button
            type="button"
            className="mt-2 min-h-11 w-full rounded-full text-sm font-medium text-[var(--up)] transition active:scale-[0.98]"
            onClick={onDelete}
          >
            删除这只
          </button>
        )}
      </form>
    </div>
  );
}

function fmtClock(iso: string): string {
  return new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function MarketPicker({ value, onChange, ariaLabel }: { value: Market; onChange: (m: Market) => void; ariaLabel: string }) {
  return (
    <div className="flex rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-0.5" role="group" aria-label={ariaLabel}>
      {MARKET_KEYS.map((m) => (
        <button
          key={m}
          type="button"
          aria-pressed={value === m}
          onClick={() => onChange(m)}
          className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium ${
            value === m ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"
          }`}
        >
          {MARKETS[m].label}
        </button>
      ))}
    </div>
  );
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["state"] });
}

/** 「确认删除」/菜单等临时状态的自动取消：点该按钮/菜单以外的任意区域
    （空白、其他行、顶部汇总）、按 Esc、滚动页面、或约 5 秒无操作，
    都恢复普通状态。带 data-keep-confirm 的元素自身点击不触发取消，
    且取消不拦截被点元素的正常动作（如点另一条的编辑照常打开）。
    同一时间只允许一条待确认由各组件的单值状态保证。 */
function useAutoDismiss(key: string | number | null, onDismiss: () => void) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    if (key === null) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest("[data-keep-confirm]")) return;
      dismissRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissRef.current();
    };
    const onScroll = () => dismissRef.current();
    const timer = setTimeout(() => dismissRef.current(), 5000);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll);
    };
  }, [key]);
}


/* ---------- 左滑删除（iOS 式 swipe-to-delete） ----------
   跟手拖动、两端阻尼、过阈值吸附展开露出红色删除、未过回弹；
   方向锁定：先判定横/竖，竖滑交给页面滚动不打架（touch-action: pan-y）。
   同时只展开一条；点空白、滑/点其他条、滚动列表、Esc 自动收起。
   点删除直接删除 + 底部撤销 toast（UndoToast），防误删。 */

const SWIPE_DELETE_W = 76;

function useSwipeOpen() {
  const [openId, setOpenId] = useState<number | null>(null);
  useEffect(() => {
    if (openId === null) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest("[data-swipe-row]")) return;
      setOpenId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenId(null);
    };
    const onScroll = () => setOpenId(null);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll);
    };
  }, [openId]);
  return { swipeOpenId: openId, setSwipeOpenId: setOpenId };
}

function SwipeDeleteRow({
  id,
  openId,
  setOpenId,
  onDelete,
  deleteLabel,
  foregroundClassName = "bg-[var(--surface)]",
  hideDeleteWhenClosed = false,
  disabled = false,
  children,
}: {
  id: number;
  openId: number | null;
  setOpenId: (id: number | null) => void;
  onDelete: () => void;
  deleteLabel: string;
  /** 前景底色：深色卡片上用透明前景时配合 hideDeleteWhenClosed，
      关闭状态藏起红色删除钮，避免透过前景露出来。 */
  foregroundClassName?: string;
  hideDeleteWhenClosed?: boolean;
  /** 长按拖动排序进行中时禁用左滑，避免两个手势打架。 */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const open = openId === id;
  const [dragX, setDragX] = useState<number | null>(null);
  const gesture = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    base: number;
    locked: "h" | "v" | null;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);

  const offset = dragX ?? (open ? -SWIPE_DELETE_W : 0);

  const damp = (raw: number) => {
    if (raw > 0) return raw * 0.25;
    if (raw < -SWIPE_DELETE_W) return -SWIPE_DELETE_W + (raw + SWIPE_DELETE_W) * 0.35;
    return raw;
  };

  return (
    <div data-swipe-row className="relative overflow-hidden">
      <button
        type="button"
        aria-label={deleteLabel}
        aria-hidden={!open && dragX === null}
        tabIndex={open ? 0 : -1}
        className={`absolute inset-y-0 right-0 flex items-center justify-center bg-[#d92d20] text-sm font-medium text-white ${
          hideDeleteWhenClosed && !open && dragX === null ? "invisible" : ""
        }`}
        style={{ width: SWIPE_DELETE_W }}
        onClick={() => {
          setOpenId(null);
          onDelete();
        }}
      >
        删除
      </button>
      <div
        className={`relative ${foregroundClassName}`}
        style={{
          transform: `translateX(${offset}px)`,
          transition: dragX === null ? "transform 240ms cubic-bezier(0.32,0.72,0,1)" : "none",
          touchAction: "pan-y",
        }}
        onPointerDown={(e) => {
          if (e.pointerType === "mouse" && e.button !== 0) return;
          if (openId !== null && openId !== id) setOpenId(null);
          gesture.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            base: open ? -SWIPE_DELETE_W : 0,
            locked: null,
            moved: false,
          };
        }}
        onPointerMove={(e) => {
          if (disabled) {
            gesture.current = null;
            setDragX(null);
            return;
          }
          const g = gesture.current;
          if (!g || g.pointerId !== e.pointerId) return;
          const dx = e.clientX - g.startX;
          const dy = e.clientY - g.startY;
          if (g.locked === null) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            g.locked = Math.abs(dx) > Math.abs(dy) ? "h" : "v";
            if (g.locked === "h") {
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* 捕获失败不影响拖动 */
              }
            }
          }
          if (g.locked !== "h") return;
          g.moved = true;
          setDragX(damp(g.base + dx));
        }}
        onPointerUp={(e) => {
          const g = gesture.current;
          if (!g || g.pointerId !== e.pointerId) return;
          gesture.current = null;
          if (g.locked === "h") {
            suppressClick.current = true;
            const raw = g.base + (e.clientX - g.startX);
            setOpenId(raw < -SWIPE_DELETE_W / 2 ? id : null);
          } else if (open && !g.moved) {
            // 展开状态点前景任意处收起，不触发原点击（如手风琴展开）
            suppressClick.current = true;
            setOpenId(null);
          }
          setDragX(null);
        }}
        onPointerCancel={() => {
          gesture.current = null;
          setDragX(null);
        }}
        onClickCapture={(e) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}

/** 删除后的撤销提示：固定底部，几秒内可恢复，超时自动消失。 */
function UndoToast({
  message,
  onUndo,
  onDismiss,
}: {
  message: string;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  useEffect(() => {
    const t = setTimeout(onDismiss, 6000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message]);
  return (
    <div
      role="status"
      className="bottom-safe-offset-5 fixed inset-x-0 z-50 mx-auto flex w-fit max-w-[92vw] items-center gap-3 rounded-full bg-[#171a21] py-2 pl-4 pr-2 text-sm text-white shadow-[0_12px_32px_-8px_rgba(0,0,0,0.5)] dark:bg-[#eceef2] dark:text-[#171a21]"
    >
      <span className="min-w-0 truncate">{message}</span>
      <button
        type="button"
        className="min-h-9 shrink-0 rounded-full bg-white/15 px-3.5 font-medium transition active:scale-95 dark:bg-black/10"
        onClick={onUndo}
      >
        撤销
      </button>
    </div>
  );
}

/* ---------- 标的联动查询输入框（速度优先） ----------
   1) 本地秒出：用户历史标的 + 最近选过 + 内置常用索引前端即时匹配，
      输入即出候选（大小写不敏感，Voo=VOO），不等网络。
   2) 远程补充：150ms 防抖后跨三市场查询（服务端腾讯/东财/Yahoo 并行
      竞速 + 缓存），结果与本地合并去重；过期请求由 react-query 按
      queryKey 丢弃。选中后自动切换市场/货币/每手（父组件处理）。
   3) 现价异步补：候选先显示代码/名称/市场，现价/涨跌/港股每手随后
      批量补上；选中时价格还没到，补到后经 onEnrich 回填（不覆盖手改价）。
   4) 打开抽屉 / 聚焦时不默认展开常用列表，开始输入后才出候选，
      清空输入即收起；查不到或超时如实提示可手动填写。 */

type Candidate = ApiResponse<typeof api, "searchSymbols">["candidates"][number];

function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

interface LocalSymbol extends Candidate {
  aliases: string[];
}

function localSym(
  market: Market,
  symbol: string,
  name: string,
  type: string,
  exchange: string,
  lotSize: number | null,
  aliases: string[] = [],
): LocalSymbol {
  return {
    market,
    symbol,
    name,
    type,
    exchange,
    lotSize,
    currency: MARKETS[market].currency,
    price: null,
    changePct: null,
    aliases,
  };
}

/** 内置常用标的索引：常见 ETF 与龙头，输入即时匹配，不等远程查询。 */
const LOCAL_SYMBOLS: LocalSymbol[] = [
  // 用户常用
  localSym("US", "VOO", "标普500ETF-Vanguard", "ETF", "纽交所", 1, ["标普500", "sp500", "vanguard", "bp500"]),
  localSym("US", "QQQM", "纳斯达克100指数ETF-Invesco", "ETF", "纳斯达克", 1, ["纳指100", "纳斯达克100", "invesco"]),
  localSym("US", "BRK.B", "伯克希尔B", "股票", "纽交所", 1, ["伯克希尔", "伯克希尔b", "brk.b", "brk-b", "berkshire"]),
  localSym("A", "515450", "红利低波50ETF南方", "ETF", "上交所", 100, ["红利低波", "红利", "hldb"]),
  localSym("A", "518880", "黄金ETF华安", "ETF", "上交所", 100, ["黄金", "hjetf"]),
  localSym("HK", "00700", "腾讯控股", "股票", "港交所", 100, ["腾讯", "txkg", "tencent"]),
  // A股 ETF 与龙头
  localSym("A", "512890", "红利低波ETF华泰柏瑞", "ETF", "上交所", 100, ["红利低波", "红利", "hldb"]),
  localSym("A", "510300", "沪深300ETF华泰柏瑞", "ETF", "上交所", 100, ["沪深300", "hs300"]),
  localSym("A", "510050", "上证50ETF华夏", "ETF", "上交所", 100, ["上证50", "sz50"]),
  localSym("A", "159915", "创业板ETF易方达", "ETF", "深交所", 100, ["创业板", "cyb"]),
  localSym("A", "588000", "科创50ETF华夏", "ETF", "上交所", 100, ["科创50", "kc50"]),
  localSym("A", "563360", "A500ETF华泰柏瑞", "ETF", "上交所", 100, ["中证A500", "A500", "a500etf"]),
  localSym("A", "512880", "证券ETF国泰", "ETF", "上交所", 100, ["证券", "zqetf"]),
  localSym("A", "600519", "贵州茅台", "股票", "上交所", 100, ["茅台", "gzmt"]),
  localSym("A", "000858", "五粮液", "股票", "深交所", 100, ["wly"]),
  localSym("A", "601318", "中国平安", "股票", "上交所", 100, ["平安", "zgpa"]),
  localSym("A", "600036", "招商银行", "股票", "上交所", 100, ["招行", "zsyh"]),
  localSym("A", "000001", "平安银行", "股票", "深交所", 100, ["payh"]),
  localSym("A", "300750", "宁德时代", "股票", "深交所", 100, ["宁德", "ndsd"]),
  localSym("A", "002594", "比亚迪", "股票", "深交所", 100, ["byd"]),
  localSym("A", "600900", "长江电力", "股票", "上交所", 100, ["cjdl"]),
  localSym("A", "601899", "紫金矿业", "股票", "上交所", 100, ["zjky"]),
  localSym("A", "688981", "中芯国际", "股票", "上交所", 100, ["zxgj"]),
  localSym("A", "000333", "美的集团", "股票", "深交所", 100, ["美的", "mdjt"]),
  localSym("A", "002415", "海康威视", "股票", "深交所", 100, ["海康", "hkws"]),
  // 港股龙头
  localSym("HK", "09988", "阿里巴巴-W", "股票", "港交所", 100, ["阿里巴巴", "阿里", "albb"]),
  localSym("HK", "03690", "美团-W", "股票", "港交所", 100, ["美团", "mt"]),
  localSym("HK", "01810", "小米集团-W", "股票", "港交所", 200, ["小米", "xmjt"]),
  localSym("HK", "00941", "中国移动", "股票", "港交所", 500, ["zgyd"]),
  localSym("HK", "01299", "友邦保险", "股票", "港交所", 200, ["友邦", "ybbx"]),
  localSym("HK", "02318", "中国平安", "股票", "港交所", 500, ["平安", "zgpa"]),
  localSym("HK", "00883", "中国海洋石油", "股票", "港交所", 1000, ["中海油", "zghysy"]),
  localSym("HK", "00388", "香港交易所", "股票", "港交所", 100, ["港交所", "xgjys"]),
  localSym("HK", "01024", "快手-W", "股票", "港交所", 100, ["快手", "ks"]),
  localSym("HK", "09618", "京东集团-SW", "股票", "港交所", 50, ["京东", "jdjt"]),
  localSym("HK", "09888", "百度集团-SW", "股票", "港交所", 50, ["百度", "bdjt"]),
  localSym("HK", "02800", "盈富基金", "ETF", "港交所", 500, ["恒生", "yfjj"]),
  localSym("HK", "03033", "南方恒生科技", "ETF", "港交所", null, ["恒生科技", "hskj"]),
  // 美股 ETF 与龙头
  localSym("US", "QQQ", "纳斯达克100ETF-Invesco", "ETF", "纳斯达克", 1, ["纳指100", "纳斯达克100"]),
  localSym("US", "SPY", "标普500ETF-SPDR", "ETF", "纽交所", 1, ["标普500", "sp500"]),
  localSym("US", "IVV", "标普500ETF-iShares", "ETF", "纽交所", 1, ["标普500", "sp500"]),
  localSym("US", "VTI", "全美股市ETF-Vanguard", "ETF", "纽交所", 1, ["vanguard"]),
  localSym("US", "SCHD", "红利ETF-Schwab", "ETF", "纽交所", 1, ["红利", "schwab"]),
  localSym("US", "GLD", "黄金ETF-SPDR", "ETF", "纽交所", 1, ["黄金", "gold"]),
  localSym("US", "TLT", "20年期美债ETF-iShares", "ETF", "纳斯达克", 1, ["美债"]),
  localSym("US", "AAPL", "苹果", "股票", "纳斯达克", 1, ["pg", "apple"]),
  localSym("US", "MSFT", "微软", "股票", "纳斯达克", 1, ["wr", "microsoft"]),
  localSym("US", "NVDA", "英伟达", "股票", "纳斯达克", 1, ["ywd", "nvidia"]),
  localSym("US", "AMZN", "亚马逊", "股票", "纳斯达克", 1, ["ymx", "amazon"]),
  localSym("US", "GOOGL", "谷歌", "股票", "纳斯达克", 1, ["gg", "google", "alphabet"]),
  localSym("US", "META", "Meta Platforms", "股票", "纳斯达克", 1, ["脸书", "facebook"]),
  localSym("US", "TSLA", "特斯拉", "股票", "纳斯达克", 1, ["tsl", "tesla"]),
  localSym("US", "AVGO", "博通", "股票", "纳斯达克", 1, ["bt", "broadcom"]),
  localSym("US", "AMD", "超威半导体", "股票", "纳斯达克", 1, ["amd"]),
  localSym("US", "NFLX", "奈飞", "股票", "纳斯达克", 1, ["nf", "netflix"]),
  localSym("US", "COST", "好市多", "股票", "纳斯达克", 1, ["hsd", "costco"]),
  localSym("US", "BABA", "阿里巴巴", "股票", "纽交所", 1, ["阿里", "albb"]),
];

const RECENT_STORAGE_KEY = "symbol-search-recent-v1";

function loadRecentSymbols(): Candidate[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Candidate[];
    return Array.isArray(parsed) ? parsed.filter((c) => c && c.symbol && c.market).slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveRecentSymbol(c: Candidate) {
  try {
    const rest = loadRecentSymbols().filter(
      (r) => !(r.market === c.market && r.symbol === c.symbol),
    );
    const entry: Candidate = { ...c, price: null, changePct: null };
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify([entry, ...rest].slice(0, 8)));
  } catch {
    /* 存储不可用时忽略，不影响查询 */
  }
}

/** 用户历史交易里出现过的标的，作为本地索引最优先的一部分。 */
function knownCandidates(trades: Trade[]): LocalSymbol[] {
  const map = new Map<string, LocalSymbol>();
  for (const t of trades) {
    const key = `${t.market}|${t.symbol}`;
    map.set(key, {
      market: t.market,
      symbol: t.symbol,
      name: t.name || t.symbol,
      type: /ETF/i.test(t.name) ? "ETF" : "股票",
      exchange: t.market === "HK" ? "港交所" : "",
      currency: MARKETS[t.market].currency,
      lotSize: t.market === "HK" ? null : MARKETS[t.market].defaultLot,
      price: null,
      changePct: null,
      aliases: [],
    });
  }
  return [...map.values()];
}

function localMatchScore(c: LocalSymbol, q: string): number | null {
  const symbol = c.symbol.toLowerCase();
  const name = c.name.toLowerCase();
  const aliases = c.aliases.map((a) => a.toLowerCase());
  if (symbol === q || symbol.replace(/^0+/, "") === q.replace(/^0+/, "")) return 0;
  if (symbol.startsWith(q)) return 1;
  if (name.startsWith(q)) return 2;
  if (aliases.some((a) => a === q || a.startsWith(q))) return 3;
  if (name.includes(q)) return 4;
  if (aliases.some((a) => a.includes(q))) return 5;
  if (symbol.includes(q)) return 6;
  return null;
}

function CandidateMeta({ c }: { c: Candidate }) {
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[var(--dim)]">
      <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 font-medium text-[var(--text)]">
        {MARKETS[c.market].label}
      </span>
      {c.type && <span>{c.type}</span>}
      {c.exchange && <span>{c.exchange}</span>}
      <span>{c.currency}</span>
      {c.lotSize !== null && <span>每手 {fmtNum(c.lotSize, 0)} 股</span>}
    </span>
  );
}

function SymbolSearch({
  id,
  label,
  value,
  onChange,
  onSelect,
  onEnrich,
  knownSymbols,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  onSelect: (c: Candidate) => void;
  /** 选中后现价/每手异步补到时回调，父组件只回填未手改的字段。 */
  onEnrich?: (c: Candidate) => void;
  knownSymbols?: LocalSymbol[];
  placeholder: string;
}) {
  /* 打开抽屉 / 聚焦输入框时不默认展开常用列表（会挡住下方表单），
     用户开始输入后才出联想候选，清空输入收起。 */
  const [open, setOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [recent, setRecent] = useState<Candidate[]>(() => loadRecentSymbols());
  const [slow, setSlow] = useState(false);
  const trimmed = value.trim();
  const debounced = useDebounced(trimmed, 150);

  // 本地索引：历史标的 > 最近选过 > 内置常用，输入即时匹配
  const localIndex = useMemo<LocalSymbol[]>(() => {
    const byKey = new Map<string, LocalSymbol>();
    for (const c of LOCAL_SYMBOLS) byKey.set(`${c.market}|${c.symbol}`, c);
    for (const c of recent) {
      const key = `${c.market}|${c.symbol}`;
      const base = byKey.get(key);
      byKey.set(key, { ...(base ?? c), ...c, aliases: base?.aliases ?? [] });
    }
    for (const c of knownSymbols ?? []) {
      const key = `${c.market}|${c.symbol}`;
      const base = byKey.get(key);
      byKey.set(key, {
        ...(base ?? c),
        ...c,
        name: c.name !== c.symbol ? c.name : (base?.name ?? c.name),
        type: base?.type ?? c.type,
        exchange: base?.exchange ?? c.exchange,
        lotSize: c.lotSize ?? base?.lotSize ?? null,
        aliases: base?.aliases ?? [],
      });
    }
    const priority = (c: LocalSymbol) => {
      const key = `${c.market}|${c.symbol}`;
      if ((knownSymbols ?? []).some((k) => `${k.market}|${k.symbol}` === key)) return 0;
      if (recent.some((r) => `${r.market}|${r.symbol}` === key)) return 1;
      return 2;
    };
    return [...byKey.values()].sort((a, b) => priority(a) - priority(b));
  }, [knownSymbols, recent]);

  const localCandidates = useMemo<Candidate[]>(() => {
    if (!trimmed) return [];
    const q = trimmed.toLowerCase().replace(/\s+/g, "");
    return localIndex
      .map((c, i) => ({ c, i, score: localMatchScore(c, q) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => (a.score ?? 9) - (b.score ?? 9) || a.i - b.i)
      .slice(0, 8)
      .map(({ c }) => c);
  }, [localIndex, trimmed]);

  // 远程补充：跨三市场，缓存同关键词；queryKey 变化自动丢弃过期结果
  const query = useQuery({
    queryKey: ["symbolSearch", debounced.toLowerCase()],
    queryFn: () => api.searchSymbols({ query: debounced }),
    enabled: open && !composing && debounced.length >= 1,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 10 * 60_000,
    retry: false,
  });

  const merged = useMemo<Candidate[]>(() => {
    if (!trimmed) return [];
    const byKey = new Map<string, Candidate>();
    for (const c of localCandidates) byKey.set(`${c.market}|${c.symbol}`, c);
    // 远程结果只在与当前输入对应时合并（防抖窗口内不串话）
    if (debounced === trimmed) {
      for (const c of query.data?.candidates ?? []) {
        const key = `${c.market}|${c.symbol}`;
        const existing = byKey.get(key);
        if (!existing) byKey.set(key, c);
        else if (existing.lotSize === null && c.lotSize !== null) {
          byKey.set(key, { ...existing, lotSize: c.lotSize });
        }
      }
    }
    return [...byKey.values()].slice(0, 10);
  }, [trimmed, localCandidates, debounced, query.data]);

  // 现价/涨跌/港股每手异步补全，不阻塞候选显示
  const enrichItems = useMemo(
    () =>
      merged
        .filter((c) => c.price === null || (c.market === "HK" && c.lotSize === null))
        .map((c) => ({ market: c.market, symbol: c.symbol })),
    [merged],
  );
  const enrichKey = enrichItems.map((i) => `${i.market}|${i.symbol}`).join(",");
  const enrichQuery = useQuery({
    queryKey: ["candidateQuotes", enrichKey],
    queryFn: () => api.getCandidateQuotes({ items: enrichItems }),
    enabled: open && enrichItems.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const candidates = useMemo<Candidate[]>(() => {
    const quotes = new Map(
      (enrichQuery.data?.quotes ?? []).map((q) => [`${q.market}|${q.symbol}`, q]),
    );
    if (quotes.size === 0) return merged;
    return merged.map((c) => {
      const q = quotes.get(`${c.market}|${c.symbol}`);
      if (!q) return c;
      return {
        ...c,
        price: c.price ?? q.price,
        changePct: c.changePct ?? q.changePct,
        lotSize: c.lotSize ?? q.lotSize,
      };
    });
  }, [merged, enrichQuery.data]);

  const showPanel = open && trimmed.length >= 1;
  const remoteSettled = debounced === trimmed && !query.isFetching && query.data !== undefined;
  const searching = trimmed.length >= 1 && (debounced !== trimmed || query.isFetching);

  useEffect(() => {
    setHighlight(0);
  }, [trimmed]);

  // 超过约 2.2 秒远程还没结果：给出可手动填写的出口，不无限转
  useEffect(() => {
    setSlow(false);
    if (!open || !trimmed) return;
    const t = setTimeout(() => setSlow(true), 2200);
    return () => clearTimeout(t);
  }, [open, trimmed]);

  const pick = (c: Candidate) => {
    saveRecentSymbol(c);
    setRecent(loadRecentSymbols());
    onSelect(c);
    setOpen(false);
    if ((c.price === null || (c.market === "HK" && c.lotSize === null)) && onEnrich) {
      void api
        .getQuote({ market: c.market, symbol: c.symbol })
        .then((r) => {
          if (r.price !== null || r.lotSize !== null) {
            onEnrich({
              ...c,
              price: r.price ?? c.price,
              changePct: r.changePct ?? c.changePct,
              lotSize: r.lotSize ?? c.lotSize,
            });
          }
        })
        .catch(() => {
          /* 补价失败保留手动填写，不打扰 */
        });
    }
  };

  return (
    <div className="relative">
      <label className={labelCls} htmlFor={id}>
        {label}
      </label>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--dim)]" />
        <input
          id={id}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            /* 输入后才展开候选，清空收起；拼音组合中不展开不查询 */
            if (!composing && !(e.nativeEvent as InputEvent).isComposing)
              setOpen(e.target.value.trim().length >= 1);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            setComposing(false);
            onChange(e.currentTarget.value);
            setOpen(e.currentTarget.value.trim().length >= 1);
          }}
          onBlur={() => {
            setTimeout(() => setOpen(false), 150);
          }}
          onKeyDown={(e) => {
            // 拼音组合输入中：回车是确认拼音，不能拿来选候选/移动高亮
            if ((e.nativeEvent as KeyboardEvent).isComposing || e.keyCode === 229) return;
            if (!showPanel) {
              if (e.key === "ArrowDown" && trimmed.length >= 1) {
                e.preventDefault();
                setOpen(true);
              }
              return;
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setHighlight((h) => Math.min(h + 1, candidates.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setHighlight((h) => Math.max(h - 1, 0));
            } else if (e.key === "Enter" && candidates[highlight]) {
              e.preventDefault();
              pick(candidates[highlight]);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-expanded={showPanel}
          aria-controls={`${id}-listbox`}
          className={`${inputCls} pl-8 pr-8`}
        />
        {searching && (
          <Loader2
            size={15}
            aria-label="查询中"
            className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 animate-spin text-[var(--dim)]"
          />
        )}
      </div>
      {showPanel && (
        <div
          id={`${id}-listbox`}
          role="listbox"
          aria-label="标的候选"
          className="absolute left-0 right-0 top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-lg"
        >
          {candidates.length === 0 ? (
            searching && !slow ? (
              <div className="px-3 py-3" aria-label="查询中">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="skeleton mb-2.5 last:mb-0">
                    <div className="h-3.5 w-2/5 rounded bg-[var(--surface-alt)]" />
                    <div className="mt-1.5 h-3 w-3/5 rounded bg-[var(--surface-alt)]" />
                  </div>
                ))}
                <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--dim)]">
                  <Loader2 size={12} className="animate-spin" /> 查询中「{trimmed}」…
                </p>
              </div>
            ) : (
              <p className="px-3 py-3 text-sm text-[var(--dim)]">
                {remoteSettled && query.data?.status === "error"
                  ? "行情查询暂时不可用，可直接手动填写代码、名称和价格。"
                  : `未找到与「${trimmed}」匹配的标的，可换个代码或名称，或直接手动填写。`}
              </p>
            )
          ) : (
            <>
              <ul>
                {candidates.map((c, i) => (
                  <li key={`${c.market}|${c.symbol}`}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === highlight}
                      aria-label={`选择 ${c.name} ${c.symbol} ${MARKETS[c.market].label}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHighlight(i)}
                      onClick={() => pick(c)}
                      className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left ${
                        i === highlight ? "bg-[var(--surface-alt)]" : ""
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="font-medium text-[var(--text)]">{c.name}</span>
                          <span className="font-mono text-xs text-[var(--dim)]">{c.symbol}</span>
                        </span>
                        <CandidateMeta c={c} />
                      </span>
                      <span className="shrink-0 text-right">
                        {c.price !== null ? (
                          <>
                            <span className="block font-mono text-sm font-medium tabular-nums">
                              {fmtNum(c.price, c.price < 10 ? 3 : 2)}
                            </span>
                            {c.changePct !== null && (
                              <span className={`block font-mono text-xs tabular-nums ${pnlClass(c.changePct)}`}>
                                {c.changePct > 0 ? "+" : ""}
                                {c.changePct.toFixed(2)}%
                              </span>
                            )}
                          </>
                        ) : enrichQuery.isFetching ? (
                          <span className="skeleton block h-4 w-14 rounded bg-[var(--surface-alt)]" aria-label="现价加载中" />
                        ) : (
                          <span className="text-xs text-[var(--dim)]">现价暂无</span>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <p className="flex items-center gap-1.5 border-t border-[var(--border)] px-3 py-1.5 text-[11px] text-[var(--dim)]">
                {searching ? (
                  <>
                    <Loader2 size={11} className="shrink-0 animate-spin" /> 正在补充更多候选…
                  </>
                ) : (
                  <span>
                    {trimmed
                      ? `来源：本地常用索引${query.data?.source ? ` · ${query.data.source}` : ""} · 现价为查询时刻行情，选中后自动带入，可修改`
                      : "点选即带入代码、名称、市场与现价"}
                  </span>
                )}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SelectedChip({ c, extra }: { c: Candidate; extra?: string }) {
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-xs text-[var(--dim)]">
      <Check size={13} className="shrink-0 text-[var(--down)]" />
      <span className="font-medium text-[var(--text)]">
        {c.name} {c.symbol}
      </span>
      <span>
        {MARKETS[c.market].label} · {c.type} · {c.currency}
        {c.lotSize !== null ? ` · 每手 ${fmtNum(c.lotSize, 0)} 股` : ""}
        {c.price !== null ? ` · 现价 ${fmtNum(c.price, c.price < 10 ? 3 : 2)}` : ""}
      </span>
      {extra && <span>{extra}</span>}
    </p>
  );
}

/* ---------- 一句话智能识别记交易 ----------
   本地规则解析即时出预览（不等网络、不依赖外部密钥）：方向、标的
   （本地索引：历史/最近/常用，含代码/中文名/拼音首字母）、金额与
   股数区分、整手取整、日期、费用、策略/情绪/理由。标的不在本地
   索引时走现有远程联想补充；缺单价时用现价预填并标注估算。
   关键字段不静默猜测：识别不唯一给候选点选，缺失字段在预览里
   高亮待确认且可直接改，确认后才保存。 */

interface ParsedTrade {
  raw: string;
  side: Side | null;
  clearAll: boolean;
  candidate: Candidate | null;
  alternatives: Candidate[];
  /** 本地没识别出标的时，拿这个词去远程联想。 */
  symbolQuery: string | null;
  /** 代码是用户明写的但本地索引没有，待远程核实名称/每手。 */
  symbolUnverified: boolean;
  price: number | null;
  quantity: number | null;
  /** 用户写的总金额（与股数二选一或并存校验）。 */
  amount: number | null;
  lots: number | null;
  fee: number | null;
  feePct: number | null;
  tradeDate: string;
  dateExplicit: boolean;
  strategy: string;
  emotion: string;
  reason: string;
  /** 无单位裸数字，股还是元不确定，预览里让用户选。 */
  ambiguousBare: number | null;
  /** 卖出一半/半仓：股数按当前持仓一半算。 */
  half?: boolean;
  /** 句中有负数：不静默翻正，预览标待核对。 */
  hasNegative?: boolean;
  notes: string[];
  /** 来自图片识别：即使标的没识别出来也显示确认卡标待确认，不隐藏。 */
  fromImage?: boolean;
  /** 图上明写了代码：直接锁定该标的，不给候选点选。 */
  symbolLocked?: boolean;
}

interface QuickOverride {
  side?: Side;
  candidate?: Candidate;
  price?: string;
  quantity?: string;
  fee?: string;
  tradeDate?: string;
  ambiguousAs?: "shares" | "amount";
}

interface ResolvedTrade {
  parsed: ParsedTrade;
  side: Side | null;
  candidate: Candidate | null;
  alternatives: Candidate[];
  price: number | null;
  priceFromCurrent: boolean;
  quantity: number | null;
  amountActual: number | null;
  fee: number;
  tradeDate: string;
  notes: string[];
  missing: string[];
  ready: boolean;
  searching: boolean;
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
function cnToNum(s: string): number | null {
  if (!s) return null;
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
  let total = 0;
  let section = 0;
  let digit = 0;
  let seen = false;
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      digit = CN_DIGITS[ch] ?? 0;
      seen = true;
    } else if (ch in units) {
      const u = units[ch] ?? 1;
      seen = true;
      if (u >= 10000) {
        section = (section + digit) * u;
        total += section;
        section = 0;
      } else {
        section += (digit === 0 ? 1 : digit) * u;
      }
      digit = 0;
    } else {
      return null;
    }
  }
  const v = total + section + digit;
  return seen && v > 0 ? v : null;
}

/** 数字 token：阿拉伯（含小数）或中文数字；scale 为紧跟的 万/千/亿/k/w。 */
const NUM_SRC = String.raw`(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百千万亿]+)`;
function numValue(token: string, scale?: string): number | null {
  let v: number | null;
  if (/^\d/.test(token)) v = Number(token);
  else v = cnToNum(token);
  if (v === null || !Number.isFinite(v)) return null;
  if (scale) {
    const mult: Record<string, number> = { 万: 10000, 千: 1000, 亿: 100000000, k: 1000, K: 1000, w: 10000, W: 10000 };
    v *= mult[scale] ?? 1;
  }
  return v;
}

function shiftDateStr(base: Date, days: number): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseTradeDate(rest: string): { date: string; explicit: boolean; rest: string } {
  const today = new Date();
  const valid = (y: number, m: number, d: number) => {
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d
      ? shiftDateStr(dt, 0)
      : null;
  };
  // 时刻不是价格：10点 / 10:30 先去掉
  rest = rest.replace(/\d{1,2}\s*[:：]\s*\d{2}(?::\d{2})?/g, " ").replace(/\d{1,2}\s*点(?:\d{1,2}\s*分?)?/g, " ");
  let m = rest.match(/(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)(?![股元块手%])/);
  if (m) {
    const date = valid(Number(m[1]), Number(m[2]), Number(m[3]));
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  m = rest.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const date = valid(Number(m[1]), Number(m[2]), Number(m[3]));
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  m = rest.match(/(\d{4})年(\d{1,2})月(\d{1,2})[日号]?/);
  if (m) {
    const date = valid(Number(m[1]), Number(m[2]), Number(m[3]));
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  m = rest.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (m) {
    let date = valid(today.getFullYear(), Number(m[1]), Number(m[2]));
    if (date && date > todayStr()) date = valid(today.getFullYear() - 1, Number(m[1]), Number(m[2]));
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  m = rest.match(/(?<![\d.])(\d{1,2})[-/](\d{1,2})(?![\d.])/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12 && Number(m[2]) >= 1 && Number(m[2]) <= 31) {
    let date = valid(today.getFullYear(), Number(m[1]), Number(m[2]));
    if (date && date > todayStr()) date = valid(today.getFullYear() - 1, Number(m[1]), Number(m[2]));
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  m = rest.match(/(本月|这个月)?\s*(\d{1,2})[日号](?!\d)/);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 31) {
    let date = valid(today.getFullYear(), today.getMonth() + 1, Number(m[2]));
    if (date && !m[1] && date > todayStr()) {
      const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      date = valid(prev.getFullYear(), prev.getMonth() + 1, Number(m[2]));
    }
    if (date) return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  const rel: [RegExp, number][] = [
    [/大前天/, -3],
    [/前天/, -2],
    [/昨天|昨日/, -1],
    [/今天|今日/, 0],
    [/明天|明日/, 1],
  ];
  for (const [re, days] of rel) {
    const hit = rest.match(re);
    if (hit) return { date: shiftDateStr(today, days), explicit: true, rest: rest.replace(hit[0], " ") };
  }
  m = rest.match(/(\d+)\s*天前/);
  if (m) return { date: shiftDateStr(today, -Number(m[1])), explicit: true, rest: rest.replace(m[0], " ") };
  const dowMap: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
  m = rest.match(/(上周|上星期|本周|这周|本星期|这星期|周|星期)([一二三四五六日天])/);
  if (m) {
    const target = dowMap[m[2] ?? ""] ?? 1;
    const dow = today.getDay() === 0 ? 7 : today.getDay();
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (dow - 1));
    let date: string;
    if (m[1]?.startsWith("上")) date = shiftDateStr(monday, -7 + (target - 1));
    else if (m[1] === "周" || m[1] === "星期") {
      let diff = target - dow;
      if (diff > 0) diff -= 7;
      date = shiftDateStr(today, diff);
    } else date = shiftDateStr(monday, target - 1);
    return { date, explicit: true, rest: rest.replace(m[0], " ") };
  }
  return { date: todayStr(), explicit: false, rest };
}

function buildLocalIndex(trades: Trade[]): LocalSymbol[] {
  const byKey = new Map<string, LocalSymbol>();
  for (const c of LOCAL_SYMBOLS) byKey.set(`${c.market}|${c.symbol}`, c);
  for (const c of loadRecentSymbols()) {
    const key = `${c.market}|${c.symbol}`;
    const base = byKey.get(key);
    byKey.set(key, { ...(base ?? c), ...c, aliases: base?.aliases ?? [] });
  }
  for (const c of knownCandidates(trades)) {
    const key = `${c.market}|${c.symbol}`;
    const base = byKey.get(key);
    byKey.set(key, {
      ...(base ?? c),
      ...c,
      name: c.name !== c.symbol ? c.name : (base?.name ?? c.name),
      type: base?.type ?? c.type,
      exchange: base?.exchange ?? c.exchange,
      lotSize: c.lotSize ?? base?.lotSize ?? null,
      aliases: base?.aliases ?? [],
    });
  }
  return [...byKey.values()];
}

const SIDE_WORDS: { re: RegExp; side: Side; clear?: boolean }[] = [
  { re: /清仓|全部卖出|卖光|全卖/, side: "sell", clear: true },
  // 止盈/止损作动作时是卖出；止损位/止损价是计划位，不算方向
  { re: /减仓|止盈(?!位|价|线)|止损(?!位|价|线)|卖出|卖掉|卖了|卖|\bsell\b/i, side: "sell" },
  { re: /加仓|补仓|抄底|低吸|定投|建仓|买入|买进|买了|买|\bbuy\b/i, side: "buy" },
];

function parseOneTrade(
  rawSegment: string,
  index: LocalSymbol[],
  knownKeys: Set<string>,
): ParsedTrade {
  const notes: string[] = [];
  // 全角转半角、千分位逗号去掉
  let rest = rawSegment
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[，。；：．％＄]/g, (ch) => ({ "，": ",", "。": ".", "；": ";", "：": ":", "．": ".", "％": "%", "＄": "$" })[ch] ?? ch)
    .trim();
  const original = rest;

  // 方向：取句中最早出现的方向词
  let side: Side | null = null;
  let clearAll = false;
  let earliest = Infinity;
  for (const w of SIDE_WORDS) {
    const hit = original.match(w.re);
    if (hit && hit.index !== undefined && hit.index < earliest) {
      earliest = hit.index;
      side = w.side;
      clearAll = !!w.clear;
    }
  }
  if (/全部卖出|卖光|全卖/.test(original)) clearAll = true;

  // 策略 / 情绪
  let strategy = "";
  for (const s of [...STRATEGY_SUGGESTIONS, "定投", "网格交易", "止盈", "止损"]) {
    if ((s === "止盈" || s === "止损") && !new RegExp(`${s}(?![位价线])`).test(original)) continue;
    if (original.includes(s)) {
      strategy = s;
      break;
    }
  }
  let emotion = "";
  for (const e of EMOTIONS) {
    if (original.toLowerCase().includes(e.toLowerCase().replace(" 追高", ""))) {
      emotion = e;
      break;
    }
  }
  if (!emotion && /fomo/i.test(original)) emotion = "FOMO 追高";

  // 理由：因为…… 句式优先
  let reason = "";
  const because = rest.match(/因为([^,;]+)/);
  if (because?.[1]) {
    reason = because[1].trim().slice(0, 200);
    rest = rest.replace(because[0], " ");
  }

  // 日期
  const dateParsed = parseTradeDate(rest);
  rest = dateParsed.rest;

  // 费用：手续费5元 / 佣金0.1% / 费用 12.5
  let fee: number | null = null;
  let feePct: number | null = null;
  // 万分之三 / 千分之三 / 佣金万三 是费率，不是金额
  const feeRateMatch =
    rest.match(new RegExp(String.raw`(?:手续费|佣金|税费|费用|费率)?\s*万分之\s*(${NUM_SRC})`)) ??
    rest.match(new RegExp(String.raw`(?:手续费|佣金|税费|费用|费率)?\s*千分之\s*(${NUM_SRC})`));
  const feeWanMatch = feeRateMatch
    ? null
    : rest.match(new RegExp(String.raw`(?:手续费|佣金|税费|费用)\s*万\s*(${NUM_SRC})`));
  if (feeRateMatch?.[1]) {
    const v = numValue(feeRateMatch[1]);
    if (v !== null) feePct = feeRateMatch[0].includes("万分之") ? v / 100 : v / 10;
    rest = rest.replace(feeRateMatch[0], " ");
  } else if (feeWanMatch?.[1]) {
    const v = numValue(feeWanMatch[1]);
    if (v !== null) feePct = v / 100;
    rest = rest.replace(feeWanMatch[0], " ");
  }
  const feeMatch =
    feePct !== null
      ? null
      : rest.match(
          new RegExp(String.raw`(?:手续费|佣金|税费|费用|费率)\s*[:]?\s*(${NUM_SRC})\s*(%|元|块)?`),
        );
  if (feeMatch?.[1]) {
    const v = numValue(feeMatch[1]);
    if (v !== null) {
      if (feeMatch[2] === "%") feePct = v;
      else fee = v;
    }
    rest = rest.replace(feeMatch[0], " ");
  }

  // 负数不静默翻正（日期已先去掉，BRK-B 的连字符后是字母不受影响）
  const hasNegative = /-\s*\d/.test(rest);
  // 涨跌幅/回撤/仓位百分比与目标价/止损位不是成交价，先去掉防污染单价
  rest = rest
    .replace(new RegExp(String.raw`(?:目标价|目标|止损位|止损价|止盈位|止盈价)\s*[:]?\s*${NUM_SRC}`, "g"), " ")
    .replace(/\d+(?:\.\d+)?\s*%/g, " ");

  // 显式单价：单价1.512 / @675.39 / 成交价 359 / 1.512元每股
  let price: number | null = null;
  const priceMatch =
    rest.match(new RegExp(String.raw`(?:单价|成交价|成本价|买入价|卖出价|价格|价位|每股|@)\s*[:]?[$¥]?\s*(${NUM_SRC})`)) ??
    rest.match(new RegExp(String.raw`(${NUM_SRC})\s*元\s*[/每]\s*股`));
  if (priceMatch?.[1]) {
    price = numValue(priceMatch[1]);
    rest = rest.replace(priceMatch[0], " ");
  }

  // 标的：本地索引最长 token 匹配（代码/名称/别名/拼音首字母）
  let candidate: Candidate | null = null;
  let alternatives: Candidate[] = [];
  let symbolQuery: string | null = null;
  let symbolUnverified = false;
  const lowerRest = rest.toLowerCase();
  let bestLen = 0;
  let bestToken = "";
  const hits: { c: LocalSymbol; len: number; token: string }[] = [];
  for (const c of index) {
    const tokens = [c.symbol, c.name, ...c.aliases];
    for (const token of tokens) {
      if (!token || token.length < 2) continue;
      const t = token.toLowerCase();
      // 纯字母别名要求词边界，避免误伤英文词
      const idx = /^[a-z]+$/.test(t)
        ? lowerRest.search(new RegExp(`(^|[^a-z])${t}([^a-z]|$)`))
        : lowerRest.indexOf(t);
      if (idx < 0) continue;
      if (token.length > bestLen) {
        bestLen = token.length;
        bestToken = token;
        hits.length = 0;
        hits.push({ c, len: token.length, token });
      } else if (token.length === bestLen && !hits.some((h) => h.c.market === c.market && h.c.symbol === c.symbol)) {
        hits.push({ c, len: token.length, token });
      }
    }
  }
  if (hits.length > 0) {
    const cands = hits.map((h) => h.c);
    if (cands.length === 1) {
      candidate = cands[0] ?? null;
    } else {
      const known = cands.filter((c) => knownKeys.has(`${c.market}|${c.symbol}`));
      if (known.length === 1) {
        candidate = known[0] ?? null;
        alternatives = cands;
        notes.push(`「${bestToken}」有多个标的，已按你的持仓/历史识别，可点选切换`);
      } else {
        alternatives = cands;
      }
    }
    // 从 rest 中去掉命中的 token（大小写不敏感）
    const esc = bestToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    rest = rest.replace(new RegExp(esc, "i"), " ");
  } else {
    // 明写的代码：6 位 A股 / 0 开头 5 位港股 / 美股代码（含 BRK.B 这类带点类别股）
    const codeA = rest.match(/(?<!\d)(\d{6})(?!\d)/);
    const codeHK = rest.match(/(?<!\d)(0\d{4})(?!\d)/);
    const codeUSDotted = rest.match(/(?<![A-Za-z])([A-Za-z]{1,5}[.\-][A-Za-z]{1,2})(?![A-Za-z])/);
    const codeUS = rest.match(/(?<![A-Za-z.])([A-Z]{1,5})(?![A-Za-z.])/);
    // 港股短代码（700 / 9988）：有手数语境且后面不跟股/元时才认，补零到 5 位核实
    const hkShortHit =
      !codeA && !codeHK && /手/.test(rest)
        ? rest.match(/(?<!\d)(\d{3,4})(?!\d)(?!\s*(?:股|元|块|%|\.|手))/)
        : null;
    // 短代码须在手数之前出现（700 2手），手数之后的三位数是价格不是代码
    const codeHKShort =
      hkShortHit && hkShortHit.index !== undefined && hkShortHit.index < rest.search(/手/)
        ? hkShortHit
        : null;
    const stopWords = new Set(["ETF", "CNY", "HKD", "USD", "FOMO"]);
    if (codeA?.[1]) {
      candidate = { market: "A", symbol: codeA[1], name: codeA[1], type: "", exchange: "", currency: "CNY", lotSize: 100, price: null, changePct: null };
      symbolQuery = codeA[1];
      symbolUnverified = true;
      rest = rest.replace(codeA[0], " ");
    } else if (codeHK?.[1]) {
      candidate = { market: "HK", symbol: codeHK[1], name: codeHK[1], type: "", exchange: "港交所", currency: "HKD", lotSize: null, price: null, changePct: null };
      symbolQuery = codeHK[1];
      symbolUnverified = true;
      rest = rest.replace(codeHK[0], " ");
    } else if (codeHKShort?.[1]) {
      const padded = codeHKShort[1].padStart(5, "0");
      const localHit = index.find((c) => c.market === "HK" && c.symbol === padded);
      candidate = localHit ?? { market: "HK", symbol: padded, name: padded, type: "", exchange: "港交所", currency: "HKD", lotSize: null, price: null, changePct: null };
      symbolQuery = localHit ? null : padded;
      symbolUnverified = !localHit;
      rest = rest.replace(codeHKShort[0], " ");
    } else if (codeUSDotted?.[1]) {
      const sym = codeUSDotted[1].toUpperCase().replace("-", ".");
      candidate = { market: "US", symbol: sym, name: sym, type: "", exchange: "", currency: "USD", lotSize: 1, price: null, changePct: null };
      symbolQuery = sym;
      symbolUnverified = true;
      rest = rest.replace(codeUSDotted[0], " ");
    } else if (codeUS?.[1] && !stopWords.has(codeUS[1])) {
      candidate = { market: "US", symbol: codeUS[1], name: codeUS[1], type: "", exchange: "", currency: "USD", lotSize: 1, price: null, changePct: null };
      symbolQuery = codeUS[1];
      symbolUnverified = true;
      rest = rest.replace(codeUS[0], " ");
    } else {
      // 剩余中文/拼音片段作为远程联想词
      const cleaned = rest
        .replace(/清仓|全部卖出|卖光|全卖|减仓|止盈|止损|卖出|卖掉|卖了|加仓|补仓|抄底|低吸|定投|建仓|买入|买进|买了|买卖/g, " ")
        .replace(new RegExp(NUM_SRC, "g"), " ")
        .replace(/[手股元块钱万千亿%$,.;:@/]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const chunk = cleaned.split(" ").find((w) => w.length >= 2 && !STRATEGY_SUGGESTIONS.includes(w) && !EMOTIONS.includes(w));
      if (chunk && !/^\d+$/.test(chunk)) symbolQuery = chunk.slice(0, 20);
    }
  }

  // 数量与金额
  let quantity: number | null = null;
  let amount: number | null = null;
  let lots: number | null = null;
  let ambiguousBare: number | null = null;

  // 一半 / 半仓（卖出语境）：股数在 resolve 里按持仓一半算
  const half = /(?:一半|半仓)/.test(rest);
  if (half) rest = rest.replace(/一半|半仓/g, " ");
  const lotsMatch = rest.match(new RegExp(String.raw`(${NUM_SRC})\s*手(半)?`));
  if (lotsMatch?.[1]) {
    const base = numValue(lotsMatch[1]);
    lots = base === null ? null : base + (lotsMatch[2] ? 0.5 : 0);
    rest = rest.replace(lotsMatch[0], " ");
  } else if (/半手/.test(rest)) {
    lots = 0.5;
    rest = rest.replace(/半手/, " ");
  }
  const sharesMatch =
    rest.match(new RegExp(String.raw`(${NUM_SRC})\s*(万|千|亿)?\s*股`)) ??
    rest.match(/(\d+(?:\.\d+)?)\s*shares?\b/i);
  if (sharesMatch?.[1]) {
    quantity = numValue(sharesMatch[1], sharesMatch[2]);
    rest = rest.replace(sharesMatch[0], " ");
  }
  // 金额：10万 / 2万元 / 100000元 / $5000 / 投入5千 / 1万5 / 一万五 / 10w / 5k美元
  const colloquialWan = rest.match(/(\d+(?:\.\d+)?)\s*万\s*(\d)\s*(千)?\s*(?:元|块钱|块)?(?!\d)/);
  const chineseAmount = colloquialWan
    ? null
    : rest.match(/([一二两三四五六七八九十百千]+[万亿][一二两三四五六七八九十百千]*)(?:元|块钱|块)?/);
  if (colloquialWan?.[1] && colloquialWan[2]) {
    amount = Number(colloquialWan[1]) * 10000 + Number(colloquialWan[2]) * 1000;
    rest = rest.replace(colloquialWan[0], " ");
  } else if (chineseAmount?.[1]) {
    // 口语「一万五」= 15000，不是 10005
    const colloquialCn = chineseAmount[1].match(/^(.+万)([一二两三四五六七八九])$/);
    const v = colloquialCn?.[1] && colloquialCn[2]
      ? (cnToNum(colloquialCn[1]) ?? 0) + (CN_DIGITS[colloquialCn[2]] ?? 0) * 1000
      : cnToNum(chineseAmount[1]);
    if (v !== null) {
      amount = v;
      rest = rest.replace(chineseAmount[0], " ");
    }
  }
  const amountMatch = amount !== null ? null : rest.match(
    new RegExp(
      String.raw`(?:金额|投入|总共|一共|共计|花了|花)?\s*[$¥]\s*(${NUM_SRC})\s*(万|千|亿|k|K|w|W)?` +
        String.raw`|(${NUM_SRC})\s*(万元|万|千元|千|亿元|亿|[wW](?:元)?|[kK](?:美元|港元|元)?|美元|港元|港币|人民币|元|块钱|块)`,
    ),
  );
  if (amountMatch) {
    const token = amountMatch[1] ?? amountMatch[3] ?? "";
    const scaleRaw = amountMatch[2] ?? amountMatch[4] ?? "";
    const scale = scaleRaw.replace(/(?:美元|港元|元)$/, "");
    const v = numValue(token, scale || undefined);
    const plainYuan = /^(元|块钱|块|美元|港元|港币|人民币)$/.test(scaleRaw);
    if (v !== null) {
      // 已有股数/手数且没单价时，「359元」更像单价而非总金额
      if (plainYuan && price === null && (quantity !== null || lots !== null)) {
        price = v;
      } else {
        amount = v;
      }
    }
    rest = rest.replace(amountMatch[0], " ");
  }
  // 裸数字：结合已有字段判断，判断不了的标待确认
  const bareMatches = [...rest.matchAll(new RegExp(NUM_SRC, "g"))]
    .map((mm) => ({ text: mm[0], value: numValue(mm[0]) }))
    .filter((b) => b.value !== null && b.value > 0) as { text: string; value: number }[];
  for (const bare of bareMatches) {
    if (price === null && (quantity !== null || lots !== null || amount !== null || clearAll)) {
      price = bare.value;
      rest = rest.replace(bare.text, " ");
    } else if (price !== null && quantity === null && lots === null && amount === null && !clearAll) {
      ambiguousBare = bare.value;
      rest = rest.replace(bare.text, " ");
    } else if (price === null && quantity === null && lots === null && amount === null && !clearAll) {
      if (bare.text.includes(".")) {
        price = bare.value;
      } else {
        ambiguousBare = bare.value;
      }
      rest = rest.replace(bare.text, " ");
    }
  }

  // 剩余自由文本进理由，不丢弃（去掉方向词/策略/情绪/虚词）
  if (!reason) {
    let leftover = rest;
    if (strategy) leftover = leftover.replace(strategy, " ");
    if (emotion) leftover = leftover.replace(emotion.replace(" 追高", ""), " ");
    leftover = leftover
      .replace(/清仓|全部卖出|卖光|全卖|减仓|止盈|止损|卖出|卖掉|卖了|加仓|补仓|抄底|低吸|定投|建仓|买入|买进|买了|买卖|买|卖|\bbuy\b|\bsell\b/gi, " ")
      .replace(new RegExp(NUM_SRC, "g"), " ")
      .replace(/[手股元块钱万千亿%$,.;:@/、]/g, " ");
    leftover = leftover
      .replace(/投入|花了|目标|回撤|跌了|涨了|情绪|策略|理由|备注|然后|一下|的|了|我|把|将|在|以|按|每|个|是|和|与/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (leftover.length >= 2 && leftover !== symbolQuery) reason = leftover.slice(0, 200);
  }

  return {
    raw: rawSegment.trim(),
    side,
    clearAll,
    candidate,
    alternatives,
    symbolQuery,
    symbolUnverified,
    price,
    quantity,
    amount,
    lots,
    fee,
    feePct,
    tradeDate: dateParsed.date,
    dateExplicit: dateParsed.explicit,
    strategy,
    emotion,
    reason,
    ambiguousBare,
    half,
    hasNegative,
    notes,
  };
}

function splitQuickTrades(text: string): string[] {
  const out: string[] = [];
  for (const chunk of text.split(/[;；\n]+/)) {
    // 逗号分两笔：「买入515450 100股 1.5，卖出VOO 1股 675」拆开；
    // 「因为跌多了，买入…」左半没有方向词，不拆，理由不丢。
    let rest = chunk;
    for (;;) {
      const m = rest.match(
        /^(.+?)[,，]\s*((?:昨天|前天|大前天|今天|上周[一二三四五六日天]|周[一二三四五六日天])?\s*(?:买入|卖出|清仓|加仓|减仓|建仓|补仓|抄底|定投|止盈|止损).*)$/,
      );
      if (!m?.[1] || !m[2] || !/(?:买入|卖出|清仓|加仓|减仓|建仓|补仓|抄底|定投|止盈|止损|买|卖)/.test(m[1]))
        break;
      out.push(m[1].trim());
      rest = m[2];
    }
    if (rest.trim()) out.push(rest.trim());
  }
  return out.filter((x) => x.length > 0);
}

interface QuickEnrichment {
  candidates?: Candidate[];
  quotePrice?: number | null;
  quoteLotSize?: number | null;
  settled: boolean;
}

/** 候选显示名：中文简称优先，不用英文全称。本地索引有中文名的用本地名；
    远程英文名含 A500 的统一显示「中证A500ETF」（563360 显示本地名
    A500ETF华泰柏瑞）；其余无中文名只显示中文类别，不露英文。 */
function candidateDisplayName(c: Candidate): string {
  const local = LOCAL_SYMBOLS.find((s) => s.market === c.market && s.symbol === c.symbol);
  if (local) return local.name;
  if (/[一-鿿]/.test(c.name)) return c.name;
  if (/a500/i.test(c.name)) return "中证A500ETF";
  if (c.name === c.symbol) return c.name;
  // 无中文名时不展示英文全称/片段，以中文类别 + 代码标识
  return /etf|fund/i.test(c.name) || /etf|基金/i.test(c.type) ? "ETF标的" : "标的";
}

/** 候选合并：本地优先候选（如 A500 的 563360）排第一，远程结果补在后面，
    同标的去重且名称换成中文简称。 */
function mergeAlternatives(first: Candidate[], rest: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of [...first, ...rest]) {
    const key = `${c.market}|${c.symbol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c, name: candidateDisplayName(c) });
  }
  return out;
}

function resolveQuickTrade(
  parsed: ParsedTrade,
  override: QuickOverride,
  enrich: QuickEnrichment | undefined,
  holdingQty: number | null,
  knownKeys: Set<string>,
): ResolvedTrade {
  const notes = [...parsed.notes];
  const missing: string[] = [];
  const side = override.side ?? parsed.side;
  if (!side) missing.push("方向（买入/卖出）");

  // 标的：手动点选 > 本地识别 > 远程结果（精确代码/唯一/已知持仓优先）
  let candidate: Candidate | null = override.candidate ?? parsed.candidate;
  let alternatives: Candidate[] = parsed.alternatives;
  const remote = enrich?.candidates ?? [];
  if (parsed.symbolLocked && candidate && !override.candidate) {
    // 图上明写代码：直接锁定，远程只补名称/每手，不给候选
    const exact = remote.find(
      (c) => c.symbol.toUpperCase().replace("-", ".") === candidate?.symbol.toUpperCase().replace("-", ".") && c.market === candidate?.market,
    );
    if (exact) {
      candidate = {
        ...exact,
        symbol: candidate.symbol,
        name: candidateDisplayName(exact),
        lotSize: exact.lotSize ?? candidate.lotSize,
      };
    } else {
      candidate = { ...candidate, name: candidateDisplayName(candidate) };
    }
    alternatives = [];
  } else if (remote.length > 0) {
    if (candidate && parsed.symbolUnverified) {
      const exact = remote.find(
        (c) => c.symbol.toUpperCase().replace("-", ".") === candidate?.symbol.toUpperCase().replace("-", ".") && c.market === candidate?.market,
      );
      if (exact) candidate = { ...exact, symbol: candidate.symbol, name: candidateDisplayName(exact) };
      else if (alternatives.length === 0)
        alternatives = mergeAlternatives([candidate], remote.slice(0, 4));
    } else if (!candidate) {
      const known = remote.filter((c) => knownKeys.has(`${c.market}|${c.symbol}`));
      if (alternatives.length > 0) {
        // 本地优先候选（如名称含 A500 时的 563360）排第一，远程补后
        alternatives = mergeAlternatives(alternatives, remote);
      } else if (remote.length === 1) {
        candidate = remote[0] ? { ...remote[0], name: candidateDisplayName(remote[0]) } : null;
      } else if (known.length === 1) {
        candidate = known[0] ? { ...known[0], name: candidateDisplayName(known[0]) } : null;
        alternatives = mergeAlternatives([], remote);
        notes.push("多个匹配标的，已按你的持仓/历史识别，可点选切换");
      } else {
        alternatives = mergeAlternatives([], remote);
      }
    }
  } else if (alternatives.length > 0) {
    alternatives = mergeAlternatives(alternatives, []);
  }
  const searching = !!parsed.symbolQuery && !enrich?.settled && !override.candidate;
  if (!candidate) {
    missing.push(searching ? "标的（查询中…）" : alternatives.length > 0 ? "标的（请点选）" : "标的");
  } else if (parsed.symbolUnverified && enrich?.settled && remote.length === 0 && !override.candidate) {
    notes.push(`代码 ${candidate.symbol} 未在行情源核实到，请确认无误`);
  }
  if (candidate && parsed.symbolUnverified && searching && !override.candidate)
    missing.push("标的核实中…");
  if (parsed.hasNegative) missing.push("句中有负数，请核对");

  const lotSize =
    candidate?.lotSize ?? enrich?.quoteLotSize ?? (candidate && candidate.market !== "HK" ? MARKETS[candidate.market].defaultLot : null);

  // 单价：预览手改 > 句中单价 > 现价估算
  let price: number | null = null;
  let priceFromCurrent = false;
  if (override.price !== undefined) price = parseNum(override.price);
  else if (parsed.price !== null) price = parsed.price;
  else if (enrich?.quotePrice) {
    price = enrich.quotePrice;
    priceFromCurrent = true;
    notes.push("单价按现价预填，可改");
  }
  if (price === null || price <= 0) missing.push("单价");

  // 股数：预览手改 > 句中股数 > 手数换算 > 清仓持仓 > 金额÷单价整手取整
  let quantity: number | null = null;
  let budget = parsed.amount;
  if (parsed.ambiguousBare !== null && override.ambiguousAs === "amount") budget = parsed.ambiguousBare;
  if (override.quantity !== undefined) quantity = parseNum(override.quantity);
  else if (parsed.quantity !== null) quantity = parsed.quantity;
  else if (parsed.ambiguousBare !== null && override.ambiguousAs === "shares") quantity = parsed.ambiguousBare;
  else if (parsed.lots !== null) {
    if (lotSize !== null) {
      quantity = parsed.lots * lotSize;
      notes.push(`${fmtNum(parsed.lots, parsed.lots % 1 ? 1 : 0)} 手 × 每手 ${fmtNum(lotSize, 0)} 股`);
    } else {
      missing.push(enrich?.settled ? "每手股数（未查到，请在股数框直接填股数）" : "每手股数（查询中…）");
    }
  } else if (parsed.half) {
    if (holdingQty !== null && holdingQty > 0) {
      quantity = holdingQty / 2;
      notes.push(`一半：按当前持仓 ${fmtNum(holdingQty, 0)} 股的一半 ${fmtNum(quantity, 0)} 股`);
    } else {
      missing.push("一半股数（未找到该标的持仓）");
    }
  } else if (parsed.clearAll) {
    if (holdingQty !== null && holdingQty > 0) {
      quantity = holdingQty;
      notes.push(`清仓：按当前持仓 ${fmtNum(holdingQty, 0)} 股`);
    } else {
      missing.push("清仓股数（未找到该标的持仓）");
    }
  } else if (budget !== null && price !== null && price > 0) {
    const step = side === "sell" && candidate?.market !== "HK" ? 1 : (lotSize ?? 1);
    if (candidate?.market === "HK" && lotSize === null) {
      missing.push(enrich?.settled ? "每手股数（未查到，请在股数框直接填股数）" : "每手股数（查询中…）");
    } else {
      quantity = Math.floor(budget / price / step) * step;
      if (quantity <= 0) {
        quantity = null;
        missing.push(`股数（金额不足一手约 ${candidate ? fmtMoney(price * step, candidate.market) : ""}）`);
      } else if (candidate) {
        const actual = quantity * price;
        notes.push(
          `金额 ${fmtMoney(budget, candidate.market)} ÷ 单价 ${fmtNum(price, 3)}，按${step > 1 ? `每手 ${fmtNum(step, 0)} 股` : "整股"}取整 ${fmtNum(quantity, 0)} 股，实际约 ${fmtMoney(actual, candidate.market)}，余 ${fmtMoney(budget - actual, candidate.market)}`,
        );
      }
    }
  }
  if (quantity === null && !missing.some((x) => x.includes("股数") || x.includes("每手"))) {
    missing.push(
      parsed.ambiguousBare !== null && !override.ambiguousAs
        ? `「${fmtNum(parsed.ambiguousBare, 0)}」是股数还是金额`
        : budget !== null
          ? "股数（补单价后按金额换算）"
          : "股数（或总金额）",
    );
  }
  if (quantity !== null && quantity <= 0) missing.push("股数");

  const amountActual = price !== null && quantity !== null ? price * quantity : null;
  let fee = 0;
  if (override.fee !== undefined) fee = parseNum(override.fee) ?? 0;
  else if (parsed.fee !== null) fee = parsed.fee;
  else if (parsed.feePct !== null && amountActual !== null) {
    fee = Math.round(amountActual * parsed.feePct) / 100;
    notes.push(`费用按 ${parsed.feePct}% 估算`);
  }

  if (fee < 0) missing.push("费用不能为负");
  if (fee > 1e9) missing.push("费用过大，请核对");
  if (price !== null && price > 1e9) missing.push("单价过大，请核对");
  if (quantity !== null && quantity > 1e12) missing.push("股数过大，请核对");
  if (
    candidate && side === "buy" && quantity !== null && lotSize !== null && lotSize > 1 &&
    quantity % lotSize !== 0
  )
    notes.push(`买入数量不是每手 ${fmtNum(lotSize, 0)} 股的整数倍，请核对`);

  const tradeDate = override.tradeDate ?? parsed.tradeDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) missing.push("日期");
  else {
    const [yy = 0, mm = 0, dd = 0] = tradeDate.split("-").map(Number);
    const dt = new Date(yy, mm - 1, dd);
    if (dt.getFullYear() !== yy || dt.getMonth() !== mm - 1 || dt.getDate() !== dd)
      missing.push("日期不存在，请核对");
    else if (tradeDate > todayStr()) missing.push("日期是未来，请核对");
  }

  return {
    parsed,
    side,
    candidate,
    alternatives,
    price,
    priceFromCurrent,
    quantity,
    amountActual,
    fee,
    tradeDate,
    notes,
    missing,
    ready: missing.length === 0 && !!side && !!candidate && price !== null && price > 0 && quantity !== null && quantity > 0,
    searching,
  };
}

const QUICK_EXAMPLES = [
  "买入515450 10万，单价1.512",
  "卖出VOO 1股 675.39",
  "昨天买入腾讯 2手 359",
  "加仓红利低波 2万元",
  "清仓QQQM",
];

type RecognizedTrade = ApiResponse<typeof api, "recognizeTradeImage">["trades"][number];

/** 图片识别结果转成与一句话解析相同的结构，走同一套预览确认卡：
    识别不出的字段留空标待确认，不编造；代码待远程联想核实名称/市场。 */
function parsedFromImage(t: RecognizedTrade, seq: number): ParsedTrade {
  const notes: string[] = ["图片识别，请核对后再保存"];
  if (t.note) notes.push(t.note);
  const symbol = t.symbol?.trim().toUpperCase() ?? "";
  let market: Market | null = t.market;
  if (!market && symbol) {
    if (/^\d{6}$/.test(symbol)) market = "A";
    else if (/^0\d{4}$/.test(symbol)) market = "HK";
    else if (/^[A-Z][A-Z0-9.]*$/.test(symbol)) market = "US";
  }
  const localHit = symbol
    ? LOCAL_SYMBOLS.find((s) => s.symbol === symbol && (!market || s.market === market))
    : undefined;
  if (localHit && !market) market = localHit.market;
  const candidate: Candidate | null =
    symbol && market
      ? {
          market,
          symbol,
          name: localHit?.name || t.name?.trim() || symbol,
          type: localHit?.type ?? "",
          exchange: localHit?.exchange ?? "",
          currency: MARKETS[market].currency,
          lotSize: localHit?.lotSize ?? (market === "HK" ? null : MARKETS[market].defaultLot),
          price: null,
          changePct: null,
        }
      : null;
  // 无代码但名称含 A500：563360 A500ETF华泰柏瑞必须进候选并排第一
  const nameText = t.name?.trim() ?? "";
  const a500Local = LOCAL_SYMBOLS.find((s) => s.symbol === "563360");
  const alternatives: Candidate[] =
    !candidate && /a500/i.test(nameText) && a500Local ? [{ ...a500Local }] : [];
  if (!t.tradeDate) notes.push("图片未识别出日期，默认今天，请核对");
  if (t.fee === null) notes.push("图片未识别出费用，按 0 计算，可改");
  return {
    raw: `图片识别#${seq}`,
    side: t.side,
    clearAll: false,
    candidate,
    alternatives,
    symbolQuery: symbol || t.name?.trim() || null,
    symbolUnverified: !!candidate,
    symbolLocked: !!candidate,
    price: t.price,
    quantity: t.quantity,
    amount: null,
    lots: t.quantity === null ? t.lots : null,
    fee: t.fee,
    feePct: null,
    tradeDate: t.tradeDate ?? todayStr(),
    dateExplicit: !!t.tradeDate,
    strategy: "",
    emotion: "",
    reason: "",
    ambiguousBare: null,
    notes,
    fromImage: true,
  };
}

/** 选图后压缩成 JPEG 再上传识别：长边压到 1800px，截图文字仍清晰，体积小。 */
async function fileToJpegBase64(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("这张图片打不开，换一张试试"));
      el.src = url;
    });
    const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext("2d");
    if (!g) throw new Error("图片处理失败，换一张试试");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
    return { dataBase64: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType: "image/jpeg" };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function QuickTradePanel({
  trades,
  focusNonce,
  resetNonce,
  inputTabIndex,
  saving,
  saveError,
  onSave,
  onToManual,
  onContentChange,
  pendingImageFiles,
  onPendingImageFilesConsumed,
  pendingText,
  onPendingTextConsumed,
  onTextChange,
}: {
  trades: Trade[];
  /** 递增即聚焦输入框（点按同帧已同步 focus，这里是挂载/预填路径的兜底）。 */
  focusNonce: number;
  /** 递增即清空草稿（保存成功后），面板常驻 DOM 不卸载也不会重复保存。 */
  resetNonce: number;
  inputTabIndex: number;
  saving: boolean;
  saveError: string;
  onSave: (resolved: ResolvedTrade[]) => void;
  onToManual: (resolved: ResolvedTrade) => void;
  /** 内容高度变化（确认卡出现/消失、识别状态、输入增高）时通知抽屉适度增高。 */
  onContentChange?: () => void;
  /** 底部输入条图片入口选好的截图：抽屉展开后直接识别，不用再点一次。 */
  pendingImageFiles?: { nonce: number; files: File[] } | null;
  /** 消费后清空父组件的待识别文件，关掉重开不会重复识别同一批截图。 */
  onPendingImageFilesConsumed?: () => void;
  /** 卡上方建议胶囊点选的示例句：填入输入框并保持键盘。 */
  pendingText?: { nonce: number; text: string } | null;
  onPendingTextConsumed?: () => void;
  onTextChange?: (hasText: boolean) => void;
}) {
  const [text, setText] = useState("");
  /* 已提交文本：拼音组合输入期间只更新显示、不解析不查远程，
     组合结束才提交解析，避免拼音字母触发预览跳动与无谓查询。 */
  const [committedText, setCommittedText] = useState("");
  const composingRef = useRef(false);
  const saveLockRef = useRef(false);
  const imageQueueRef = useRef<File[]>([]);
  const imageBusyRef = useRef(false);
  const [imageParsed, setImageParsed] = useState<ParsedTrade[]>([]);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageStatus, setImageStatus] = useState("");
  const [hint, setHint] = useState("");
  const recognizedFilesRef = useRef<Set<string>>(new Set());
  const imageSeqRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const [overrides, setOverrides] = useState<Record<string, QuickOverride>>({});
  const [enrichMap, setEnrichMap] = useState<Record<string, QuickEnrichment>>({});
  const requestedRef = useRef<Map<string, number>>(new Map());
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const focusInputAtEnd = () => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      /* 部分浏览器对 textarea 选区受限时忽略 */
    }
  };

  useEffect(() => {
    if (focusNonce > 0) focusInputAtEnd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNonce]);

  useEffect(() => {
    if (resetNonce === 0) return;
    setText("");
    setCommittedText("");
    composingRef.current = false;
    saveLockRef.current = false;
    setImageParsed([]);
    setOverrides({});
    setImageStatus("");
    setHint("");
    recognizedFilesRef.current.clear();
  }, [resetNonce]);

  useEffect(() => {
    onTextChange?.(committedText.trim().length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [committedText]);

  useEffect(() => {
    if (!pendingText) return;
    // 胶囊只在无草稿时可见；万一已有草稿，追加为新一段，绝不覆盖
    const next = text.trim()
      ? `${text.replace(/[；;\s]+$/, "")}；${pendingText.text}`
      : pendingText.text;
    setText(next);
    setCommittedText(next);
    requestAnimationFrame(focusInputAtEnd);
    onPendingTextConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingText]);

  // 输入框单行起步（48px），长文自动增高，上限 3 行后框内滚动。
  // 用 layout effect 在绘制前量高，避免逐字输入时先塌后涨闪烁跳光标。
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const st = el.scrollTop;
    el.style.height = "34px";
    if (text) el.style.height = `${Math.min(Math.max(el.scrollHeight, 34), 96)}px`;
    el.scrollTop = st;
  }, [text]);

  const index = useMemo(() => buildLocalIndex(trades), [trades]);
  const knownKeys = useMemo(
    () => new Set(knownCandidates(trades).map((c) => `${c.market}|${c.symbol}`)),
    [trades],
  );
  const holdings = useMemo(() => computePositions(trades).holdings, [trades]);
  const segments = useMemo(() => splitQuickTrades(committedText), [committedText]);
  const parsedList = useMemo(
    () => [...segments.map((s) => parseOneTrade(s, index, knownKeys)), ...imageParsed],
    [segments, index, knownKeys, imageParsed],
  );
  /* 预览手改按「方向+标的」签名存（图片段按识别序号），不按原文/段位存：
     继续输入改数字不冲掉手改；删掉前一段，后段手改也不会串到别的标的上。 */
  const segKey = (i: number, parsed: ParsedTrade) => {
    if (parsed.fromImage) return `img|${parsed.raw}`;
    const sig = `${parsed.side ?? "?"}|${parsed.candidate ? `${parsed.candidate.market}|${parsed.candidate.symbol}` : (parsed.symbolQuery ?? parsed.alternatives[0]?.symbol ?? "?")}`;
    let occ = 0;
    for (let j = 0; j < i; j++) {
      const q = parsedList[j];
      if (!q || q.fromImage) continue;
      const qs = `${q.side ?? "?"}|${q.candidate ? `${q.candidate.market}|${q.candidate.symbol}` : (q.symbolQuery ?? q.alternatives[0]?.symbol ?? "?")}`;
      if (qs === sig) occ += 1;
    }
    return `seg|${sig}|${occ}`;
  };
  const overrideOf = (i: number, parsed: ParsedTrade) => overrides[segKey(i, parsed)] ?? {};
  const setOverride = (i: number, parsed: ParsedTrade, patch: QuickOverride) =>
    setOverrides((prev) => ({
      ...prev,
      [segKey(i, parsed)]: { ...(prev[segKey(i, parsed)] ?? {}), ...patch },
    }));
  // 文本删空即清掉文本段手改，下一句从干净状态解析（图片段保留）
  useEffect(() => {
    if (committedText.trim()) return;
    setOverrides((prev) => {
      const kept = Object.fromEntries(Object.entries(prev).filter(([k]) => k.startsWith("img|")));
      return Object.keys(kept).length === Object.keys(prev).length ? prev : kept;
    });
  }, [committedText]);

  const enrichOf = (parsed: ParsedTrade, override: QuickOverride): QuickEnrichment | undefined => {
    const byQuery = parsed.symbolQuery ? enrichMap[`q:${parsed.symbolQuery}`] : undefined;
    const cand = override.candidate ?? parsed.candidate ?? byQuery?.candidates?.[0];
    const byQuote = cand ? enrichMap[`p:${cand.market}|${cand.symbol}`] : undefined;
    if (!byQuery && !byQuote) return undefined;
    return {
      candidates: byQuery?.candidates,
      quotePrice: byQuote?.quotePrice ?? cand?.price ?? null,
      quoteLotSize: byQuote?.quoteLotSize ?? cand?.lotSize ?? null,
      settled: (byQuery?.settled ?? true) && (byQuote?.settled ?? true),
    };
  };

  const resolvedList = parsedList.map((parsed, i) => {
    const override = overrideOf(i, parsed);
    const cand = override.candidate ?? parsed.candidate;
    const holding = cand
      ? holdings.find((h) => h.market === cand.market && h.symbol === cand.symbol)
      : undefined;
    return resolveQuickTrade(parsed, override, enrichOf(parsed, override), holding?.quantity ?? null, knownKeys);
  });

  // 远程补充：本地没识别出的标的走联想；缺单价/每手时补现价（防抖+缓存）
  useEffect(() => {
    const jobs: { key: string; run: () => Promise<QuickEnrichment> }[] = [];
    parsedList.forEach((parsed, i) => {
      const override = overrideOf(i, parsed);
      if (parsed.symbolQuery && !override.candidate) {
        const key = `q:${parsed.symbolQuery}`;
        if (Date.now() - (requestedRef.current.get(key) ?? 0) > 5 * 60_000) {
          jobs.push({
            key,
            run: async () => {
              try {
                const r = await api.searchSymbols({ query: parsed.symbolQuery ?? "" });
                return { candidates: r.candidates, settled: true };
              } catch {
                return { candidates: [], settled: true };
              }
            },
          });
        }
      }
      const resolved = resolvedList[i];
      const cand = resolved?.candidate;
      const needQuote =
        cand &&
        ((parsed.price === null && override.price === undefined) ||
          (cand.lotSize === null && (parsed.lots !== null || parsed.amount !== null)));
      if (cand && needQuote) {
        const key = `p:${cand.market}|${cand.symbol}`;
        // 现价只缓存 60 秒：面板常驻不卸载，隔很久再记同一标的不能用旧现价估算
        if (Date.now() - (requestedRef.current.get(key) ?? 0) > 60_000) {
          jobs.push({
            key,
            run: async () => {
              try {
                const r = await api.getQuote({ market: cand.market, symbol: cand.symbol });
                return { quotePrice: r.price, quoteLotSize: r.lotSize, settled: true };
              } catch {
                return { quotePrice: null, quoteLotSize: null, settled: true };
              }
            },
          });
        }
      }
    });
    if (jobs.length === 0) return;
    const timer = setTimeout(() => {
      for (const job of jobs) {
        const ttl = job.key.startsWith("p:") ? 60_000 : 5 * 60_000;
        if (Date.now() - (requestedRef.current.get(job.key) ?? 0) <= ttl) continue;
        requestedRef.current.set(job.key, Date.now());
        void job.run().then((result) =>
          setEnrichMap((prev) => ({ ...prev, [job.key]: result })),
        );
      }
    }, 300);
    return () => clearTimeout(timer);
    // resolvedList 每次渲染重算，靠 requestedRef 防重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedList, overrides, focusNonce]);

  // 输入过程中不弹确认卡：至少识别出标的（或有候选可点选）才显示预览确认卡；
  // 只有方向词/不完整输入时只显示输入框和示例，不显示待确认卡与补齐按钮。
  const visibleList = resolvedList
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.candidate !== null || r.alternatives.length > 0 || r.parsed.fromImage);
  /* 保存只认看得见的预览卡：残留的半句（如只打了「买入」）没有卡片
     可补，不该堵住图片识别等已就绪记录的保存。 */
  const visibleResolved = visibleList.map(({ r }) => r);
  const allReady = visibleResolved.length > 0 && visibleResolved.every((r) => r.ready);
  useEffect(() => {
    if (!saving) saveLockRef.current = false;
  }, [saving]);
  const trySave = () => {
    if (visibleResolved.length > 30) {
      setHint("一次最多记录 30 笔，请分批保存");
      return;
    }
    if (!allReady) {
      if (!committedText.trim() && imageParsed.length === 0)
        setHint("先说一句，如：买入515450 10万");
      return;
    }
    if (saving || saveLockRef.current) return;
    setHint("");
    saveLockRef.current = true;
    onSave(visibleResolved);
  };

  // 内容增减后通知抽屉重新量高（确认卡/识别状态/输入增高）
  const visibleCount = visibleList.length;
  useEffect(() => {
    onContentChange?.();
    // onContentChange 只触发抽屉量高，不参与依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleCount, imageStatus, imageBusy, committedText]);

  const recognizeFiles = async (files: FileList | File[] | null) => {
    const allPicked = files ? Array.from(files).slice(0, 4) : [];
    // 同一张截图重复选：不重复识别、不重复记账
    const picked = allPicked.filter((f) => {
      const fp = `${f.name}|${f.size}|${f.lastModified}`;
      if (recognizedFilesRef.current.has(fp)) return false;
      recognizedFilesRef.current.add(fp);
      return true;
    });
    if (allPicked.length > 0 && picked.length === 0) {
      if (fileRef.current) fileRef.current.value = "";
      setImageStatus("这张截图已经识别过了，在下方确认卡核对保存即可");
      return;
    }
    // 立刻清掉文件框：识别失败/忙碌时重选同一张图也能再次触发
    if (fileRef.current) fileRef.current.value = "";
    if (picked.length === 0) return;
    // 忙碌时排队而不是静默吞掉，连点选图逐批识别不重复不丢失
    imageQueueRef.current.push(...picked);
    if (imageBusyRef.current) {
      setImageStatus("正在识别截图…");
      return;
    }
    imageBusyRef.current = true;
    setImageBusy(true);
    setImageStatus("正在识别截图…");
    let found = 0;
    let failed = "";
    try {
      while (imageQueueRef.current.length > 0) {
        const batch = imageQueueRef.current.splice(0, 4);
        for (const file of batch) {
          try {
            const { dataBase64, mimeType } = await fileToJpegBase64(file);
            const r = await api.recognizeTradeImage({ dataBase64, mimeType, today: todayStr() });
            if (r.trades.length === 0)
              recognizedFilesRef.current.delete(`${file.name}|${file.size}|${file.lastModified}`);
            if (r.trades.length > 0) {
              found += r.trades.length;
              setImageParsed((prev) => [
                ...prev,
                ...r.trades.map((t) => parsedFromImage(t, ++imageSeqRef.current)),
              ]);
            }
          } catch (e) {
            recognizedFilesRef.current.delete(`${file.name}|${file.size}|${file.lastModified}`);
            // 单张失败不中断其余截图，最后如实汇总
            failed = e instanceof Error ? e.message : "图片识别失败，换一张截图，或转手动填写";
          }
        }
      }
    } finally {
      imageBusyRef.current = false;
      setImageBusy(false);
      if (fileRef.current) fileRef.current.value = "";
      setImageStatus(
        found > 0
          ? `已识别 ${found} 笔，在下方确认卡核对后保存${failed ? "（有截图识别失败，可重试）" : ""}`
          : failed || "没识别出成交记录，换一张清晰的成交截图，或转手动填写",
      );
    }
  };

  // 底部输入条选图后展开抽屉：同一批文件只识别一次
  const handledImageNonceRef = useRef(0);
  useEffect(() => {
    if (!pendingImageFiles || handledImageNonceRef.current === pendingImageFiles.nonce) return;
    handledImageNonceRef.current = pendingImageFiles.nonce;
    const files = pendingImageFiles.files;
    onPendingImageFilesConsumed?.();
    void recognizeFiles(files);
    // recognizeFiles 只读当次文件与 imageBusy，不参与依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingImageFiles]);

  const fieldCls =
    "w-full min-w-0 rounded-lg border bg-[var(--surface)] px-2 py-1.5 font-mono text-sm tabular-nums text-[var(--text)] outline-none transition focus:border-[#173763]/55 focus:shadow-[0_0_0_3px_rgba(23,55,99,0.12)] dark:focus:border-[#7aa2d6]/55";

  return (
    <section
      data-quick-panel
      aria-label="一句话智能识别记交易"
      className="flex flex-col"
    >
      {/* 咔皮式输入行：无下划线，输入与右下圆钮同一行，底对齐 */}
      <div
        className="flex items-end gap-1"
        onClick={(e) => {
          // 键盘收起后点输入行空白处重新聚焦（按钮/输入框本身不抢）
          if ((e.target as HTMLElement).closest("button, input, textarea")) return;
          focusInputAtEnd();
        }}
      >
        <label className="sr-only" htmlFor="quick-trade-text">
          一句话描述交易
        </label>
        <textarea
          ref={inputRef}
          id="quick-trade-text"
          form=""
          enterKeyHint="send"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          tabIndex={inputTabIndex}
          maxLength={2000}
          value={text}
          onChange={(e) => {
            setHint("");
            setText(e.target.value);
            if (!composingRef.current && !(e.nativeEvent as InputEvent).isComposing)
              setCommittedText(e.target.value);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setText(e.currentTarget.value);
            setCommittedText(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            // 键盘「发送」= 确认记录；拼音组合中的回车只确认拼音
            if (e.key !== "Enter" || e.shiftKey) return;
            if ((e.nativeEvent as KeyboardEvent).isComposing || e.keyCode === 229) return;
            e.preventDefault();
            trySave();
          }}
          placeholder="说一句，如：买入515450 10万"
          rows={1}
          className="min-h-[34px] w-full min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-0 py-[5px] text-base leading-6 text-[var(--text)] shadow-none outline-none [scrollbar-width:none] placeholder:text-[var(--dim)]/55 [&::-webkit-scrollbar]:hidden"
        />
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          tabIndex={-1}
          aria-label="选择成交截图"
          className="hidden"
          onChange={(e) => void recognizeFiles(e.target.files)}
        />
        <button
          type="button"
          aria-label="图片识别，选或拍成交截图"
          disabled={imageBusy}
          onClick={() => fileRef.current?.click()}
          className="flex h-9 min-h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95 disabled:opacity-50"
        >
          {imageBusy ? <Loader2 size={19} className="animate-spin" /> : <Plus size={23} strokeWidth={1.8} />}
        </button>
        <button
          type="button"
          aria-label="确认记录"
          disabled={!allReady || saving}
          onClick={trySave}
          className={`flex h-[34px] min-h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full text-white transition active:scale-95 ${
            allReady && !saving ? "bg-[#4a73e8]" : "bg-[#b7c6f7] dark:bg-[#3d4f7d]"
          }`}
        >
          {saving ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={18} strokeWidth={2.4} />}
        </button>
      </div>
      {imageStatus && (
        <p role="status" className="mt-2 text-xs text-[var(--dim)]">
          {imageStatus}
        </p>
      )}
      {(hint || text.length >= 2000) && (
        <p role="status" className="mt-2 text-xs text-[var(--warn)]">
          {text.length >= 2000 ? "已达 2000 字上限，超出部分没有记下，请分批输入" : hint}
        </p>
      )}

      {visibleList.map(({ r, i }) => {
        const override = overrideOf(i, r.parsed);
        const cand = r.candidate;
        const missingPrice = r.price === null || r.price <= 0;
        const missingQty = r.quantity === null || r.quantity <= 0;
        return (
          <article
            key={segKey(i, r.parsed)}
            aria-label={`第 ${i + 1} 笔识别预览`}
            className="mt-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-md px-1.5 py-0.5 text-xs font-semibold text-white ${
                      r.side === "buy" ? "bg-[var(--up)]" : r.side === "sell" ? "bg-[var(--down)]" : "bg-[var(--dim)]"
                    }`}
                  >
                    {r.parsed.clearAll ? "清仓" : r.side === "buy" ? "买入" : r.side === "sell" ? "卖出" : "方向待确认"}
                  </span>
                  {cand ? (
                    <span className="font-medium text-[var(--text)]">
                      {cand.name !== cand.symbol ? cand.name : cand.symbol}
                      <span className="ml-1.5 font-mono text-xs text-[var(--dim)]">{cand.symbol}</span>
                    </span>
                  ) : (
                    <span className="font-medium text-[var(--warn)]">
                      {r.searching ? "标的查询中…" : "标的待确认"}
                    </span>
                  )}
                </div>
                {cand && (
                  <p className="mt-0.5 text-xs text-[var(--dim)]">
                    {MARKETS[cand.market].label} · {cand.currency}
                    {cand.lotSize !== null ? ` · 每手 ${fmtNum(cand.lotSize, 0)} 股` : ""}
                    {r.priceFromCurrent ? " · 单价按现价估算" : ""}
                  </p>
                )}
              </div>
              <div className="shrink-0 text-right">
                <p className="font-mono text-base font-semibold tabular-nums text-[var(--text)]">
                  {cand && r.amountActual !== null ? fmtMoney(r.amountActual, cand.market) : "—"}
                </p>
                <p className="font-mono text-xs tabular-nums text-[var(--dim)]">
                  {r.price !== null && r.quantity !== null
                    ? `${fmtNum(r.price, 3)} × ${fmtNum(r.quantity, 0)} 股`
                    : "金额待确认"}
                </p>
              </div>
            </div>

            {r.alternatives.length > 0 && (r.alternatives.length > 1 || !cand) && (
              <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="选择标的">
                {r.alternatives.slice(0, 6).map((c) => (
                  <button
                    key={`${c.market}|${c.symbol}`}
                    type="button"
                    aria-pressed={cand?.market === c.market && cand?.symbol === c.symbol}
                    onClick={() => setOverride(i, r.parsed, { candidate: c })}
                    className={`min-h-8 rounded-full px-2.5 py-1 text-xs transition active:scale-[0.97] ${
                      cand?.market === c.market && cand?.symbol === c.symbol
                        ? "bg-[#173763] font-medium text-white"
                        : "bg-[var(--surface-alt)] text-[var(--dim)]"
                    }`}
                  >
                    {candidateDisplayName(c)} {c.symbol} · {MARKETS[c.market].label}
                  </button>
                ))}
              </div>
            )}

            {r.parsed.ambiguousBare !== null && !override.ambiguousAs && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--warn)]">
                <span>「{fmtNum(r.parsed.ambiguousBare, 0)}」是股数还是金额？</span>
                <button
                  type="button"
                  onClick={() => setOverride(i, r.parsed, { ambiguousAs: "shares" })}
                  className="min-h-8 rounded-full bg-[var(--surface-alt)] px-2.5 py-1 font-medium text-[var(--text)]"
                >
                  {fmtNum(r.parsed.ambiguousBare, 0)} 股
                </button>
                <button
                  type="button"
                  onClick={() => setOverride(i, r.parsed, { ambiguousAs: "amount" })}
                  className="min-h-8 rounded-full bg-[var(--surface-alt)] px-2.5 py-1 font-medium text-[var(--text)]"
                >
                  {fmtNum(r.parsed.ambiguousBare, 0)} 元
                </button>
              </div>
            )}

            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div>
                <label className={labelCls} htmlFor={`quick-price-${i}`}>
                  单价{missingPrice ? " · 待确认" : ""}
                </label>
                <input
                  {...FIELDS.addTrade.price}
                  id={`quick-price-${i}`}
                  aria-label={`第 ${i + 1} 笔单价`}
                  value={override.price ?? (r.price !== null ? String(r.price) : "")}
                  onChange={(e) => setOverride(i, r.parsed, { price: e.target.value })}
                  placeholder="0.00"
                  inputMode="decimal"
                  className={`${fieldCls} ${missingPrice ? "border-[var(--warn)]" : "border-[var(--border)]"}`}
                />
              </div>
              <div>
                <label className={labelCls} htmlFor={`quick-qty-${i}`}>
                  股数{missingQty ? " · 待确认" : ""}
                </label>
                <input
                  {...FIELDS.addTrade.quantity}
                  id={`quick-qty-${i}`}
                  aria-label={`第 ${i + 1} 笔股数`}
                  value={override.quantity ?? (r.quantity !== null ? String(r.quantity) : "")}
                  onChange={(e) => setOverride(i, r.parsed, { quantity: e.target.value })}
                  placeholder="股"
                  inputMode="decimal"
                  className={`${fieldCls} ${missingQty ? "border-[var(--warn)]" : "border-[var(--border)]"}`}
                />
              </div>
              <div>
                <label className={labelCls} htmlFor={`quick-date-${i}`}>
                  日期{r.parsed.dateExplicit ? "" : " · 今天"}
                </label>
                <input
                  id={`quick-date-${i}`}
                  aria-label={`第 ${i + 1} 笔交易日期`}
                  type="date"
                  value={r.tradeDate}
                  onChange={(e) => setOverride(i, r.parsed, { tradeDate: e.target.value })}
                  className={`${fieldCls} border-[var(--border)]`}
                />
              </div>
              <div>
                <label className={labelCls} htmlFor={`quick-fee-${i}`}>
                  费用
                </label>
                <input
                  {...FIELDS.addTrade.fee}
                  id={`quick-fee-${i}`}
                  aria-label={`第 ${i + 1} 笔费用`}
                  value={override.fee ?? (r.fee ? String(r.fee) : "")}
                  onChange={(e) => setOverride(i, r.parsed, { fee: e.target.value })}
                  placeholder="0"
                  inputMode="decimal"
                  className={`${fieldCls} border-[var(--border)]`}
                />
              </div>
            </div>

            {(r.parsed.strategy || r.parsed.emotion || r.parsed.reason) && (
              <p className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-xs text-[var(--dim)]">
                {r.parsed.strategy && (
                  <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5">策略：{r.parsed.strategy}</span>
                )}
                {r.parsed.emotion && (
                  <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5">情绪：{r.parsed.emotion}</span>
                )}
                {r.parsed.reason && <span>理由：{r.parsed.reason}</span>}
              </p>
            )}
            {r.notes.map((n) => (
              <p key={n} className="mt-1 text-xs text-[var(--dim)]">
                {n}
              </p>
            ))}
            {r.missing.length > 0 && (
              <p role="alert" className="mt-1.5 flex items-center gap-1 text-xs font-medium text-[var(--warn)]">
                <AlertTriangle size={12} className="shrink-0" />
                待确认：{r.missing.join("、")}，可在上方直接补填
              </p>
            )}
            <div className="mt-2 flex items-center justify-between">
              <div className="flex overflow-hidden rounded-lg border border-[var(--border)]" role="group" aria-label="切换方向">
                {(["buy", "sell"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={r.side === s}
                    onClick={() => setOverride(i, r.parsed, { side: s })}
                    className={`min-h-8 px-3 py-1 text-xs font-medium ${
                      r.side === s
                        ? s === "buy"
                          ? "bg-[var(--up)] text-white"
                          : "bg-[var(--down)] text-white"
                        : "bg-[var(--surface)] text-[var(--dim)]"
                    }`}
                  >
                    {s === "buy" ? "买入" : "卖出"}
                  </button>
                ))}
              </div>
              <span className="flex items-center">
                {r.parsed.fromImage && (
                  <button
                    type="button"
                    aria-label={`移除第 ${i + 1} 笔图片识别结果`}
                    onClick={() =>
                      setImageParsed((prev) =>
                        prev.filter((p) => p.raw !== r.parsed.raw),
                      )
                    }
                    className="min-h-8 px-2 py-1 text-xs font-medium text-[var(--dim)]"
                  >
                    移除这笔
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onToManual(r);
                    if (r.parsed.fromImage)
                      setImageParsed((prev) => prev.filter((p) => p.raw !== r.parsed.raw));
                    else {
                      const rest = segments.filter((_, j) => j !== i).join("；");
                      setText(rest);
                      setCommittedText(rest);
                    }
                  }}
                  className="min-h-8 px-2 py-1 text-xs font-medium text-[#173763] dark:text-[#7aa2d6]"
                >
                  转手动填写
                </button>
              </span>
            </div>
          </article>
        );
      })}

      {visibleList.length > 0 && (
        <>
          <button
            type="button"
            disabled={!allReady || saving}
            onClick={trySave}
            className={`mt-2.5 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl text-sm font-semibold text-white transition active:scale-[0.99] disabled:opacity-40 ${navyBg}`}
          >
            <Check size={16} />
            {saving
              ? "保存中…"
              : allReady
                ? visibleResolved.length > 1
                  ? `确认记录全部 ${visibleResolved.length} 笔`
                  : "确认记录这笔"
                : "补齐待确认项后可保存"}
          </button>
          {saveError && (
            <p role="alert" className="mt-1.5 text-xs text-[var(--warn)]">
              {saveError}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/* ---------- 主组件 ---------- */

type Tab = "guide" | "trades" | "holdings" | "review";
interface Prefill {
  market: Market;
  price: string;
  quantity: string;
  nonce: number;
  candidate?: Candidate | null;
  /** 从持仓页空市场「记一笔」进入：清空表单只预选市场，并显示这条提示。 */
  resetNotice?: string;
  /** 交易计划阶梯「记一笔」预填：方向、标的与提示文案。 */
  side?: Side;
  symbol?: string;
  name?: string;
  notice?: string;
  /** 持仓菜单「卖出」预填：当前持仓股数，抽屉提供「全部清仓」快捷并校验不超持仓。 */
  maxSellQty?: number;
}

type Quote = State["quotes"][number];

/* ---------- 同花顺式刷新：增量合并，只变数字 ----------
   交易时段约 3 秒静默取价；合并时只替换价格/涨跌/昨收真正变化的
   条目（更新时间按分钟推进，跟到当前分钟），没变的保留原对象、
   全部没变返回原 Map，页面零重渲染；结构/滚动/抽屉/输入/选中态
   不受影响。休市不取价并标休市；切后台停、回前台补一次；抽屉
   打开或输入聚焦时暂停，关闭/失焦后立即补。手动按钮与下拉保留。 */

/** 各市场常规交易时段（与服务端 isMarketOpen 同口径，不含节假日）。 */
function isMarketOpenClient(market: Market, now = new Date()): boolean {
  const tz = market === "US" ? "America/New_York" : "Asia/Shanghai";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = get("weekday");
  if (weekday === "Sat" || weekday === "Sun") return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  if (market === "A") return (mins >= 570 && mins < 690) || (mins >= 780 && mins < 900);
  if (market === "HK") return (mins >= 570 && mins < 720) || (mins >= 780 && mins < 960);
  return mins >= 570 && mins < 960;
}

/** 三市场开/休市状态；状态签名变化时才 setState，平时零重渲染。 */
function useMarketStatus(): Record<Market, boolean> {
  const read = (): Record<Market, boolean> => ({
    A: isMarketOpenClient("A"),
    HK: isMarketOpenClient("HK"),
    US: isMarketOpenClient("US"),
  });
  const [status, setStatus] = useState<Record<Market, boolean>>(read);
  useEffect(() => {
    const t = setInterval(() => {
      setStatus((prev) => {
        const next = read();
        return prev.A === next.A && prev.HK === next.HK && prev.US === next.US ? prev : next;
      });
    }, 15_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return status;
}

function quoteKeyOf(q: { market: string; symbol: string }): string {
  return `${q.market}|${q.symbol}`;
}

/**
 * 增量合并报价：只替换真正变化的条目，没变返回原 Map（零重渲染）。
 * 变化判定：新标的 / 手动价状态变化 / 价格·涨跌·昨收变化 /
 * 更新时间推进到新的一分钟（「HH:MM 更新」跟到当前分钟）。
 * 比现有条目更旧的来包（定时任务推送的旧快照）不回退显示。
 * authoritative=true 为整包同步：手动价条目被删（恢复自动）时同步移除。
 */
function mergeQuotes(
  prev: Map<string, Quote> | null,
  incoming: Quote[],
  authoritative = false,
): Map<string, Quote> {
  if (prev === null) return new Map(incoming.map((q) => [quoteKeyOf(q), q]));
  let next: Map<string, Quote> | null = null;
  for (const q of incoming) {
    const key = quoteKeyOf(q);
    const old = prev.get(key);
    if (!old) {
      next ??= new Map(prev);
      next.set(key, q);
      continue;
    }
    if (old === q) continue;
    const oldTs = new Date(old.updatedAt).getTime();
    const newTs = new Date(q.updatedAt).getTime();
    const changed =
      old.isManual !== q.isManual ||
      old.currentPrice !== q.currentPrice ||
      old.changePct !== q.changePct ||
      old.prevClose !== q.prevClose ||
      Math.floor(newTs / 60_000) > Math.floor(oldTs / 60_000);
    // 更旧的来包不回退（手动价状态变化除外，须即时生效）
    if (changed && (newTs >= oldTs || old.isManual !== q.isManual)) {
      next ??= new Map(prev);
      next.set(key, q);
    }
  }
  if (authoritative) {
    for (const [key, q] of prev) {
      if (q.isManual && !incoming.some((d) => quoteKeyOf(d) === key)) {
        next ??= new Map(prev);
        next.delete(key);
      }
    }
  }
  return next ?? prev;
}

/** 抽屉（底部弹层）打开或输入聚焦时暂停报价更新；全屏详情页不暂停。 */
function isQuotePaused(): boolean {
  const el = document.activeElement as HTMLElement | null;
  const typing =
    !!el &&
    (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
  return typing || !!document.querySelector('[role="dialog"]:not([data-fullscreen])');
}

/* 首屏秒开：上次数据缓存本地，打开先渲染缓存、后台拉新无感替换，
   不再白屏/骨架等 getState。缓存只在本机浏览器。 */
const STATE_CACHE_KEY = "gu-piao-state-cache-v1";
function loadCachedState(): { at: number; data: State } | null {
  try {
    const raw = localStorage.getItem(STATE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; data?: State };
    const d = parsed.data;
    if (!d || !Array.isArray(d.trades) || !Array.isArray(d.reviews) || !Array.isArray(d.quotes)) return null;
    if (!Array.isArray(d.plans)) d.plans = [];
    if (!Array.isArray(d.profiles)) d.profiles = [];
    if (!Array.isArray(d.dividends)) d.dividends = [];
    if (!Array.isArray(d.watchlist)) d.watchlist = [];
    if (!d.cycleTags || typeof d.cycleTags !== "object") d.cycleTags = {};
    for (const q of d.quotes) q.prevClose = q.prevClose ?? null;
    for (const p of d.profiles) p.note = p.note ?? "";
    // 旧版本缓存补齐新字段，避免首屏渲染缺字段
    if (!d.emailAlerts) {
      d.emailAlerts = {
        config: { enabled: true, to: "", host: "", port: 465, secure: true, user: "", from: "", hasPassword: false },
        logs: [],
      };
    }
    for (const plan of d.plans) {
      plan.alertEnabled = plan.alertEnabled ?? true;
      plan.stopAlertedAt = plan.stopAlertedAt ?? null;
      plan.stopAlertFailCount = plan.stopAlertFailCount ?? 0;
      for (const step of [...plan.takeProfits, ...plan.addSteps]) {
        step.executedTradeId = step.executedTradeId ?? null;
        step.executedPrice = step.executedPrice ?? null;
        step.executedShares = step.executedShares ?? null;
        step.alertedAt = step.alertedAt ?? null;
        step.alertFailCount = step.alertFailCount ?? 0;
      }
    }
    return { at: typeof parsed.at === "number" ? parsed.at : 0, data: d };
  } catch {
    return null;
  }
}

/* 非持仓标签页 memo：报价更新时不重渲染指导/记录/复盘页 */
const GuideTabMemo = memo(GuideTab);
const TradesTabMemo = memo(TradesTab);
const HoldingsTabMemo = memo(HoldingsTab);
const ReviewTabMemo = memo(ReviewTab);

export function App() {
  const [tab, setTab] = useState<Tab>("guide");
  const [prefill, setPrefill] = useState<Prefill | null>(null);
  const [editTradeRequest, setEditTradeRequest] = useState<{ id: number; nonce: number } | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const [refreshFailures, setRefreshFailures] = useState<Set<string>>(new Set());
  const [cached] = useState(loadCachedState);
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    initialData: cached?.data,
    initialDataUpdatedAt: cached?.at,
    // 整包数据不因过期/切前台/重连自动重拉；现价走同花顺式增量轮询
    // 单独合并（见 mergeQuotes），不整页刷新
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });
  const data = state.data;
  const queryClient = useQueryClient();

  // 数据变化后防抖写本地缓存，下次打开秒渲染
  useEffect(() => {
    if (!data) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(STATE_CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
      } catch {
        /* 存储不可用时静默 */
      }
    }, 400);
    return () => clearTimeout(t);
  }, [data]);

  const { holdings, sellEvents } = useMemo(
    () => computePositions(data?.trades ?? []),
    [data?.trades],
  );
  /* 显示报价层（同花顺式增量）：整包数据（getState/定时任务推送）与
     轮询结果都经 mergeQuotes 增量合并——只变变化的数字，没变零渲染；
     抽屉打开/输入聚焦时暂停合并，关闭/失焦后补齐。 */
  const [displayQuotes, setDisplayQuotes] = useState<Map<string, Quote> | null>(null);
  const dataRef = useRef<State | undefined>(undefined);
  dataRef.current = data;
  useEffect(() => {
    if (!data) return;
    if (isQuotePaused()) return; // 暂停中：等关闭/失焦时统一补齐
    setDisplayQuotes((prev) => mergeQuotes(prev, data.quotes, true));
  }, [data]);
  const quoteMap = useMemo(() => {
    if (displayQuotes) return displayQuotes;
    const m = new Map<string, Quote>();
    for (const q of data?.quotes ?? []) m.set(quoteKeyOf(q), q);
    return m;
  }, [data?.quotes, displayQuotes]);

  const openHoldings = useMemo(() => holdings.filter((h) => h.quantity !== 0), [holdings]);
  const openKeys = openHoldings.map((h) => h.key).sort().join(",");
  const heldMarkets = useMemo(
    () => [...new Set(openHoldings.map((h) => h.market))],
    // openKeys 变化才重算持仓市场集合
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [openKeys],
  );
  const marketStatus = useMarketStatus();
  const anyHeldMarketOpen = heldMarkets.some((m) => marketStatus[m]);

  /* 现价刷新（同花顺式）：交易时段约 4 秒静默增量取价，只更新变化的
     价格/涨跌/市值/盈亏数字，无转圈、无闪动、无跳动；价格没变零渲染；
     切后台停、回前台补一次；休市不取价；抽屉/输入暂停、关闭后补；
     手动按钮与下拉刷新保留。手工价服务端跳过，不会被覆盖。 */
  const refreshInFlightRef = useRef(false);
  const pendingManualRef = useRef(false);
  const refreshIconRef = useRef<HTMLSpanElement>(null);
  const doRefreshRef = useRef<(force: boolean, manual?: boolean, poll?: boolean) => Promise<void>>(
    async () => {},
  );
  doRefreshRef.current = async (force: boolean, manual = false, poll = false) => {
    if (!openKeys) return;
    if (refreshInFlightRef.current) {
      if (manual) pendingManualRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    try {
      const r = await api.refreshQuotes({ force, poll });
      setRefreshFailures((prev) => {
        const next = new Set(r.failed);
        return prev.size === next.size && [...next].every((k) => prev.has(k)) ? prev : next;
      });
      if (r.alertsSent > 0 || r.alertsFailed > 0) {
        // 提醒已发送/失败：刷新整包数据更新档位「已提醒」状态与日志
        void queryClient.invalidateQueries({ queryKey: ["state"] });
      }
      if (r.quotes.length > 0) {
        // 增量合并进缓存：全部没变（同分钟内价格未动）原样返回、零重渲染
        queryClient.setQueryData<State>(["state"], (old) => {
          if (!old) return old;
          const merged = mergeQuotes(
            new Map(old.quotes.map((q) => [quoteKeyOf(q), q])),
            r.quotes,
          );
          const changed =
            merged.size !== old.quotes.length ||
            old.quotes.some((q) => merged.get(quoteKeyOf(q)) !== q);
          return changed ? { ...old, quotes: [...merged.values()] } : old;
        });
        // 显示层同步增量合并；抽屉/输入暂停中则等关闭后补齐
        if (!isQuotePaused()) {
          setDisplayQuotes((prev) => mergeQuotes(prev, r.quotes));
        }
      }
    } catch {
      // 取价失败保留上次价格，持仓行小字标注，不打扰；集合没变不重渲染
      if (!poll) {
        setRefreshFailures((prev) => {
          const next = new Set(openKeys.split(","));
          return prev.size === next.size && [...next].every((k) => prev.has(k)) ? prev : next;
        });
      }
    } finally {
      refreshInFlightRef.current = false;
      if (pendingManualRef.current) {
        pendingManualRef.current = false;
        void doRefreshRef.current(true, true);
      }
    }
  };

  /* 轮询主循环：打开/持仓变化先补一次；交易时段每 3 秒取价（上次
     完成后再排下一次，不重叠）；暂停时 1 秒探一次（不取价不渲染）；
     休市 30 秒探一次等开盘；切后台停、回前台立即补一次。 */
  useEffect(() => {
    if (!openKeys) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const anyOpen = () => heldMarkets.some((m) => isMarketOpenClient(m));
    const schedule = (ms: number) => {
      if (stopped) return;
      timer = setTimeout(() => void tick(), ms);
    };
    const tick = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      if (isQuotePaused()) {
        schedule(1000);
        return;
      }
      if (!anyOpen()) {
        schedule(30_000);
        return;
      }
      await doRefreshRef.current(false, false, true);
      schedule(3000);
    };
    // 打开页面/持仓变化补一次（休市时服务端降频：快照新则跳过）
    void (async () => {
      if (document.visibilityState === "visible" && !isQuotePaused()) {
        await doRefreshRef.current(false, false, anyOpen());
      }
      schedule(anyOpen() ? 3000 : 30_000);
    })();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (timer) clearTimeout(timer);
        void (async () => {
          if (!isQuotePaused()) await doRefreshRef.current(false, false, anyOpen());
          schedule(anyOpen() ? 3000 : 30_000);
        })();
      } else if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKeys]);

  /* 抽屉关闭/输入失焦后立即补齐显示并补取一次价 */
  useEffect(() => {
    let wasPaused = isQuotePaused();
    const check = () => {
      const paused = isQuotePaused();
      if (wasPaused && !paused) {
        const d = dataRef.current;
        if (d) setDisplayQuotes((prev) => mergeQuotes(prev, d.quotes, true));
        if (
          document.visibilityState === "visible" &&
          heldMarkets.some((m) => isMarketOpenClient(m))
        ) {
          void doRefreshRef.current(false, false, true);
        }
      }
      wasPaused = paused;
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    const onFocusOut = () => setTimeout(check, 0);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusout", onFocusOut);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKeys]);

  /* 下拉刷新（同花顺式）：页面顶部下拉松开触发手动刷新，浮层指示不推挤布局 */
  const [pullState, setPullState] = useState<{ dy: number; refreshing: boolean } | null>(null);
  useEffect(() => {
    let startY = 0;
    let startX = 0;
    let pulling = false;
    const onStart = (e: TouchEvent) => {
      pulling = false;
      if (e.touches.length !== 1 || window.scrollY > 0) return;
      if (document.querySelector('[role="dialog"]')) return;
      const t = e.touches[0];
      if (!t) return;
      startY = t.clientY;
      startX = t.clientX;
      pulling = true;
    };
    const onMove = (e: TouchEvent) => {
      if (!pulling || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const dy = t.clientY - startY;
      const dx = Math.abs(t.clientX - startX);
      if (dy <= 0 || dx > dy) {
        setPullState((prev) => (prev && !prev.refreshing ? null : prev));
        return;
      }
      setPullState({ dy: Math.min(dy, 110), refreshing: false });
    };
    const onEnd = () => {
      if (!pulling) return;
      pulling = false;
      setPullState((prev) => {
        if (prev && prev.dy >= 72 && !prev.refreshing) {
          void doRefreshRef.current(true, true).finally(() => setPullState(null));
          return { dy: 72, refreshing: true };
        }
        return null;
      });
    };
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  const summary = useMemo(() => {
    return MARKET_KEYS.map((market) => {
      const hs = holdings.filter((h) => h.market === market);
      const open = hs.filter((h) => h.quantity !== 0);
      let marketValue = 0;
      let unrealized = 0;
      let missingQuote = 0;
      for (const h of open) {
        const q = quoteMap.get(h.key);
        if (q === undefined) {
          missingQuote += 1;
        } else {
          marketValue += q.currentPrice * h.quantity;
          unrealized += (q.currentPrice - h.avgCost) * h.quantity;
        }
      }
      const realized = hs.reduce((s, h) => s + h.realized, 0);
      const hasQuote = open.length > 0 && missingQuote < open.length;
      return { market, openCount: open.length, marketValue, unrealized, realized, missingQuote, hasQuote };
    });
  }, [holdings, quoteMap]);

  const handlePrefill = useCallback((p: Prefill) => {
    setPrefill(p);
    setTab("trades");
  }, []);
  const handlePrefillHandled = useCallback(() => setPrefill(null), []);
  const handleEditTrade = useCallback((tradeId: number) => {
    setEditTradeRequest({ id: tradeId, nonce: Date.now() });
    setTab("trades");
  }, []);
  const handleRecordTrade = useCallback((market: Market) => {
    setPrefill({
      market,
      price: "",
      quantity: "",
      nonce: Date.now(),
      candidate: null,
      resetNotice: `已预选${MARKETS[market].label}，输入代码或名称联动查询，或直接手动填写。`,
    });
    setTab("trades");
  }, []);
  const handleRestoreAuto = useCallback(() => void doRefreshRef.current(true, true), []);
  const handleCheckAlerts = useCallback(async () => {
    const r = await api.refreshQuotes({ force: true });
    if (r.quotes.length > 0) {
      setDisplayQuotes((prev) => mergeQuotes(prev, r.quotes));
    }
    await queryClient.invalidateQueries({ queryKey: ["state"] });
    return { alertsSent: r.alertsSent, alertsFailed: r.alertsFailed };
  }, [queryClient]);

  const tabs: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: "guide", label: "操作指导", icon: <ClipboardCheck size={17} /> },
    { key: "trades", label: "交易记录", icon: <ListOrdered size={17} /> },
    { key: "holdings", label: "持仓", icon: <Briefcase size={17} /> },
    { key: "review", label: "复盘", icon: <BarChart3 size={17} /> },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      {/* 下拉刷新指示：浮层显示，不推挤页面布局 */}
      {pullState && (
        <div
          aria-hidden
          className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center"
          style={{ transform: `translateY(${Math.max(0, pullState.dy - 36)}px)` }}
        >
          <span className="mt-safe flex items-center gap-1.5 rounded-full bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--dim)] shadow-md ring-1 ring-[var(--border)]">
            <RefreshCw size={12} className={pullState.refreshing ? "animate-spin" : undefined} />
            {pullState.refreshing ? "刷新中" : pullState.dy >= 72 ? "松开刷新" : "下拉刷新"}
          </span>
        </div>
      )}
      <div className="mx-auto w-full max-w-5xl px-4 pb-16">
        {/* 顶部汇总：A股、港股、美股三张深蓝卡始终完整显示，空市场也显示零值 */}
        <section aria-label="持仓盈亏总览" className="pt-safe">
          <div className="mt-4">
            <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {summary.map((x) => {
                const empty = x.openCount === 0;
                const showValue = empty || x.hasQuote;
                return (
                  <li
                    key={x.market}
                    className={`relative overflow-hidden rounded-2xl px-4 py-3.5 text-white shadow-[0_10px_24px_-12px_rgba(10,33,66,0.55)] ring-1 ring-inset ring-white/10 ${navyBg}`}
                  >
                    <span aria-hidden className="pointer-events-none absolute -right-10 -top-16 h-32 w-32 rounded-full bg-white/10 blur-2xl" />
                    <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
                    <div className="relative flex items-baseline justify-between gap-3">
                      <span className="text-[15px] font-semibold tracking-wide">
                        {MARKETS[x.market].label}
                        <span className="ml-1.5 text-xs font-normal tracking-wider text-white/55">
                          {MARKETS[x.market].currency}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-white/60">
                        {x.openCount > 0 && !marketStatus[x.market] && (
                          <span className="rounded-full bg-white/12 px-1.5 py-0.5 text-[10px] leading-none text-white/70">
                            休市
                          </span>
                        )}
                        {x.openCount} 只持仓
                      </span>
                    </div>
                    <div
                      className={`relative mt-1.5 font-mono text-[26px] font-semibold leading-none tracking-tight tabular-nums ${
                        empty ? "text-white/75" : "text-white"
                      }`}
                    >
                      {showValue ? fmtMoney(x.marketValue, x.market) : "—"}
                    </div>
                    <div className="relative mt-2.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs tabular-nums">
                      <span className="whitespace-nowrap text-white/55">
                        未实现{" "}
                        <span className={`font-mono font-medium ${showValue ? pnlClassOnDark(x.unrealized) : "text-white/80"}`}>
                          {showValue ? fmtMoney(x.unrealized, x.market, true) : "—"}
                        </span>
                      </span>
                      <span className="whitespace-nowrap text-white/55">
                        已实现{" "}
                        <span className={`font-mono font-medium ${pnlClassOnDark(x.realized)}`}>
                          {fmtMoney(x.realized, x.market, true)}
                        </span>
                      </span>
                      {x.missingQuote > 0 && (
                        <span className="whitespace-nowrap text-white/45">{x.missingQuote} 只取价中</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[11px] text-[var(--dim)]">
              <span className="min-w-0 leading-relaxed">
                {openHoldings.length > 0
                  ? anyHeldMarketOpen
                    ? "交易时段现价自动更新，只变数字不刷页面；下拉或点右侧按钮手动刷新"
                    : "休市中，现价为最近价；下拉或点右侧按钮手动刷新"
                  : "三种货币分开统计，不做汇率换算"}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {openHoldings.length > 0 && (
                  <button
                    type="button"
                    aria-label="立即刷新现价"
                    className="-my-2 flex h-11 w-11 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
                    onClick={() => {
                      // 手动刷新时图标转圈
                      refreshIconRef.current?.classList.add("animate-spin");
                      void doRefreshRef.current(true, true).finally(() =>
                        refreshIconRef.current?.classList.remove("animate-spin"),
                      );
                    }}
                  >
                    <span ref={refreshIconRef} className="inline-flex"><RefreshCw size={14} /></span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label="汇总口径说明"
                  aria-expanded={showInfo}
                  className="-my-2 flex h-11 w-11 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
                  onClick={() => setShowInfo((v) => !v)}
                >
                  <Info size={14} />
                </button>
              </span>
            </div>
            {showInfo && (
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
                市值与未实现盈亏按现价计算（新浪财经，Yahoo Finance 备用）；交易时段现价每几秒静默更新，只变数字不刷页面，休市不取价并标休市；切后台停、回前台补一次，抽屉打开或输入时暂停；手动改过的价格不会被覆盖。三种货币分开统计，不做汇率换算。
              </p>
            )}
          </div>
        </section>

        {/* 标签页 */}
        <nav aria-label="工作台栏目" className="sticky top-0 z-20 -mx-4 mt-3 bg-[var(--bg)] px-4 py-2">
          <div className="flex rounded-xl bg-[var(--surface-alt)] p-1">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                aria-pressed={tab === t.key}
                onClick={() => setTab(t.key)}
                className={`flex min-h-10 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-1 py-2 text-sm transition active:scale-[0.98] ${
                  tab === t.key
                    ? "bg-[var(--surface)] font-semibold text-[var(--text)] shadow-sm"
                    : "font-medium text-[var(--dim)]"
                }`}
              >
                <span className="hidden sm:inline-flex">{t.icon}</span>
                {t.label}
              </button>
            ))}
          </div>
        </nav>

        {state.isPending && (
          <div className="mt-4 space-y-3" aria-label="正在加载">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
                <div className="h-4 w-1/3 rounded bg-[var(--surface-alt)]" />
                <div className="mt-3 h-3 w-2/3 rounded bg-[var(--surface-alt)]" />
                <div className="mt-2 h-3 w-1/2 rounded bg-[var(--surface-alt)]" />
              </div>
            ))}
          </div>
        )}
        {state.error && !data && (
          <div className="mt-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 text-center">
            <p className="text-sm text-[var(--text)]">数据加载失败：{state.error.message}</p>
            <button type="button" className={`${btnGhost} mt-3`} onClick={() => state.refetch()}>
              重新加载
            </button>
          </div>
        )}

        <div key={tab} className="tab-fade">
        {data && tab === "guide" && (
          <GuideTabMemo
            trades={data.trades}
            watchlist={data.watchlist}
            checklist={data.checklist}
            calcDefaults={data.calcDefaults}
            onPrefill={handlePrefill}
          />
        )}
        {data && tab === "trades" && (
          <TradesTabMemo
            trades={data.trades}
            prefill={prefill}
            onPrefillHandled={handlePrefillHandled}
            editTradeRequest={editTradeRequest}
          />
        )}
        {data && tab === "holdings" && (
          <HoldingsTabMemo
            trades={data.trades}
            holdings={holdings}
            quoteMap={quoteMap}
            plans={data.plans}
            profiles={data.profiles}
            dividends={data.dividends}
            onEditTrade={handleEditTrade}
            calcDefaults={data.calcDefaults}
            refreshFailures={refreshFailures}
            emailAlerts={data.emailAlerts}
            onCheckAlerts={handleCheckAlerts}
            onRecordTrade={handleRecordTrade}
            onRestoreAuto={handleRestoreAuto}
            onPrefill={handlePrefill}
          />
        )}
        {data && tab === "review" && (
          <ReviewTabMemo
            trades={data.trades}
            sellEvents={sellEvents}
            holdings={holdings}
            quoteMap={quoteMap}
            reviews={data.reviews}
            plans={data.plans}
            profiles={data.profiles}
            dividends={data.dividends}
            cycleTags={data.cycleTags}
            calcDefaults={data.calcDefaults}
            emailAlerts={data.emailAlerts}
            onCheckAlerts={handleCheckAlerts}
            onEditTrade={handleEditTrade}
          />
        )}
        </div>
      </div>
    </div>
  );
}

/* ---------- 操作指导：检查清单 + 仓位计算器 ---------- */

function GuideTab({
  trades,
  watchlist,
  checklist,
  calcDefaults,
  onPrefill,
}: {
  trades: Trade[];
  watchlist: State["watchlist"];
  checklist: State["checklist"];
  calcDefaults: State["calcDefaults"];
  onPrefill: (p: Prefill) => void;
}) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [newItem, setNewItem] = useState("");
  const [confirmDeleteItemId, setConfirmDeleteItemId] = useState<string | null>(null);
  useAutoDismiss(confirmDeleteItemId, () => setConfirmDeleteItemId(null));
  const items = [...DEFAULT_CHECKLIST, ...checklist.custom];
  const checkedSet = new Set(checklist.checked);
  const doneCount = items.filter((i) => checkedSet.has(i.id)).length;
  const allDone = items.length > 0 && doneCount === items.length;

  /* 乐观更新：点击瞬间先改本地缓存（勾选/删除线/进度即时变化），
     服务端保存后台防抖合并（400ms 内多次勾选只发一次），失败回滚并提示。
     连续快速点多项不排队、不等网络。 */
  const pendingChecklistRef = useRef<State["checklist"] | null>(null);
  const savingChecklistRef = useRef(false);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const lastSavedChecklistRef = useRef(checklist);

  const flushChecklistSave = async () => {
    if (savingChecklistRef.current || !pendingChecklistRef.current) return;
    const payload = pendingChecklistRef.current;
    pendingChecklistRef.current = null;
    savingChecklistRef.current = true;
    try {
      await api.saveChecklist(payload);
      lastSavedChecklistRef.current = payload;
    } catch {
      if (!pendingChecklistRef.current) {
        const rollback = lastSavedChecklistRef.current;
        queryClient.setQueryData<State>(["state"], (old) =>
          old ? { ...old, checklist: rollback } : old,
        );
        setNotice("检查清单保存失败，已恢复到上次状态");
      }
      // 若已有更新的勾选在等待，它保存的是完整状态，会覆盖这次失败
    } finally {
      savingChecklistRef.current = false;
      if (pendingChecklistRef.current) void flushChecklistSave();
    }
  };

  const applyChecklist = (next: State["checklist"]) => {
    queryClient.setQueryData<State>(["state"], (old) => (old ? { ...old, checklist: next } : old));
    pendingChecklistRef.current = next;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => void flushChecklistSave(), 400);
  };

  // 其他动作触发整页数据刷新时，别让旧的服务端清单盖掉还没保存的勾选
  useEffect(() => {
    const pending = pendingChecklistRef.current;
    if (pending && JSON.stringify(pending) !== JSON.stringify(checklist)) {
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, checklist: pending } : old,
      );
    } else if (!pending && !savingChecklistRef.current) {
      lastSavedChecklistRef.current = checklist;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checklist]);

  const toggle = (id: string) => {
    const next = new Set(checkedSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    applyChecklist({ checked: [...next], custom: checklist.custom });
  };

  const addCustom = () => {
    const label = newItem.trim();
    if (!label) return;
    const id = `custom-${Date.now()}`;
    applyChecklist({ checked: checklist.checked, custom: [...checklist.custom, { id, label }] });
    setNewItem("");
  };

  const removeCustom = (id: string) => {
    setConfirmDeleteItemId(null);
    applyChecklist({
      checked: checklist.checked.filter((c) => c !== id),
      custom: checklist.custom.filter((c) => c.id !== id),
    });
  };

  return (
    <div className="mt-2 space-y-5">
      <div className="space-y-3">
        <StockPrinciplesCard />
        <WatchlistCard items={watchlist} knownSymbols={knownCandidates(trades)} />
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4" aria-label="交易前检查清单">
        <SectionTitle
          icon={<ClipboardCheck size={18} />}
          extra={
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs text-[var(--dim)]"
              onClick={() => applyChecklist({ checked: [], custom: checklist.custom })}
            >
              <RotateCcw size={13} /> 重置勾选
            </button>
          }
        >
          交易前检查清单
        </SectionTitle>
        <div className="mb-3">
          <div className="flex items-center justify-between text-xs text-[var(--dim)]">
            <span>{allDone ? "全部通过，可以按计划下单" : "下单前逐项过一遍，全部勾上再动手"}</span>
            <span className="font-mono tabular-nums">
              {doneCount}/{items.length}
            </span>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--surface-alt)]">
            <div
              className={`h-full rounded-full transition-[width] duration-150 ${allDone ? "bg-[var(--down)]" : "bg-[var(--accent)]"}`}
              style={{ width: `${items.length ? (doneCount / items.length) * 100 : 0}%` }}
            />
          </div>
        </div>
        <ul className="divide-y divide-[var(--border)]">
          {items.map((item) => {
            const checked = checkedSet.has(item.id);
            const isCustom = item.id.startsWith("custom-");
            return (
              <li key={item.id} className="flex items-center gap-2 py-1">
                <label className="flex flex-1 cursor-pointer items-center gap-2.5 py-1.5">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(item.id)}
                    className="h-5 w-5 shrink-0 accent-[#173763] transition-transform dark:accent-[#7aa2d6]"
                    aria-label={item.label}
                  />
                  <span className={`text-sm ${checked ? "text-[var(--dim)] line-through" : "text-[var(--text)]"}`}>
                    {item.label}
                  </span>
                </label>
                {isCustom &&
                  (confirmDeleteItemId === item.id ? (
                    <button
                      type="button"
                      data-keep-confirm
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--up)] px-2 py-1 text-xs font-medium text-white"
                      onClick={() => removeCustom(item.id)}
                    >
                      确认删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-keep-confirm
                      aria-label={`删除检查项：${item.label}`}
                      className="p-1.5 text-[var(--dim)]"
                      onClick={() => setConfirmDeleteItemId(item.id)}
                    >
                      <Trash2 size={15} />
                    </button>
                  ))}
              </li>
            );
          })}
        </ul>
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            addCustom();
          }}
        >
          <input
            value={newItem}
            onChange={(e) => setNewItem(e.target.value)}
            placeholder="加一条自己的检查项，如：不在尾盘冲动下单"
            aria-label="新的检查项"
            className={inputCls}
          />
          <button type="submit" className={btnGhost} disabled={!newItem.trim()}>
            <Plus size={15} /> 添加
          </button>
        </form>
        {notice && (
          <p role="status" className="mt-2 text-xs text-[var(--warn)]">
            {notice}
          </p>
        )}
      </section>

      <Calculator
        knownSymbols={knownCandidates(trades)}
        calcDefaults={calcDefaults}
        checklistDone={allDone}
        checklistProgress={`${doneCount}/${items.length}`}
        onPrefill={onPrefill}
      />

      <details className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 lg:col-span-2">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
          <NotebookPen size={16} className="text-[var(--dim)]" /> 纪律规则参考
          <span className="ml-auto text-xs font-normal text-[var(--dim)]">展开</span>
        </summary>
        <div className="mt-3 grid grid-cols-1 gap-3 text-sm leading-relaxed text-[var(--dim)] sm:grid-cols-2 lg:grid-cols-4">
          <p>
            <strong className="text-[var(--text)]">单笔风险先行。</strong>
            先定这一笔最多亏多少钱（常见做法是总资金的 1%–2%），再用止损距离反推股数，而不是先定股数再祈祷。
          </p>
          <p>
            <strong className="text-[var(--text)]">盈亏比过关再做。</strong>
            目标收益至少是止损亏损的 1.5 倍；胜率 40% 配 2:1 盈亏比，长期期望仍为正。
          </p>
          <p>
            <strong className="text-[var(--text)]">止损不商量。</strong>
            入场前写下止损价，触及就执行；把止损往下挪，等于把一笔小亏变成不可控的大亏。
          </p>
          <p>
            <strong className="text-[var(--text)]">每笔都留痕。</strong>
            记下理由、策略和情绪，复盘时才能分清是策略失效，还是执行走样。
          </p>
        </div>
        <p className="mt-3 text-xs text-[var(--dim)]">
          只做规则化的检查与测算，不接券商、不自动下单，也不提供个股买卖建议。
        </p>
      </details>
      </div>
    </div>
  );
}

function Calculator({
  knownSymbols,
  calcDefaults,
  checklistDone,
  checklistProgress,
  onPrefill,
}: {
  knownSymbols: LocalSymbol[];
  calcDefaults: State["calcDefaults"];
  checklistDone: boolean;
  checklistProgress: string;
  onPrefill: (p: Prefill) => void;
}) {
  const invalidate = useInvalidate();
  const [market, setMarket] = useState<Market>("A");
  const [direction, setDirection] = useState<"long" | "short">("long");
  const [capital, setCapital] = useState("");
  const [riskPct, setRiskPct] = useState("1");
  const [entry, setEntry] = useState("");
  const [stop, setStop] = useState("");
  const [target, setTarget] = useState("");
  const [lotSize, setLotSize] = useState("100");
  const [maxPosPct, setMaxPosPct] = useState("");
  const [notice, setNotice] = useState("");
  const [symbolQuery, setSymbolQuery] = useState("");
  const [selected, setSelected] = useState<Candidate | null>(null);
  const entryTouchedRef = useRef(false);
  const selectedSymbolRef = useRef<string | null>(null);

  const applyDefaults = (m: Market) => {
    const d = calcDefaults[m];
    setCapital(d ? String(d.capital) : "");
    setRiskPct(d ? String(d.riskPct) : "1");
    setLotSize(d ? String(d.lotSize) : String(MARKETS[m].defaultLot));
    setMaxPosPct(d && d.maxPosPct > 0 ? String(d.maxPosPct) : "");
  };

  // 首次进入时套用 A股 的已存默认值
  const appliedRef = useRef(false);
  useEffect(() => {
    if (!appliedRef.current) {
      appliedRef.current = true;
      applyDefaults("A");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calcDefaults]);

  const switchMarket = (m: Market) => {
    setMarket(m);
    applyDefaults(m);
    setNotice("");
    setSelected(null);
  };

  const pickSymbol = (c: Candidate) => {
    setSelected(c);
    selectedSymbolRef.current = `${c.market}|${c.symbol}`;
    setSymbolQuery(c.symbol);
    if (c.market !== market) {
      setMarket(c.market);
      applyDefaults(c.market);
    }
    if (c.lotSize !== null) setLotSize(String(c.lotSize));
    if (!entryTouchedRef.current && c.price !== null) {
      setEntry(String(c.price));
    }
    setNotice(
      `已带入${c.name}（${MARKETS[c.market].label} · ${c.currency}${c.lotSize !== null ? ` · 每手 ${c.lotSize} 股` : ""}${c.price !== null && !entryTouchedRef.current ? ` · 入场价预填现价 ${c.price}` : ""}），都可修改。`,
    );
  };

  // 选中时现价/每手还没补到：补到后回填，不覆盖手改过的入场价
  const enrichSymbol = (c: Candidate) => {
    if (selectedSymbolRef.current !== `${c.market}|${c.symbol}`) return;
    setSelected((prev) => (prev && prev.symbol === c.symbol && prev.market === c.market ? c : prev));
    if (c.lotSize !== null) setLotSize(String(c.lotSize));
    if (!entryTouchedRef.current && c.price !== null) setEntry(String(c.price));
  };

  const saveDefaults = useMutation({
    mutationFn: () =>
      api.saveCalcDefaults({
        calcDefaults: {
          ...calcDefaults,
          [market]: {
            capital: parseNum(capital) ?? 0,
            riskPct: parseNum(riskPct) ?? 0,
            lotSize: Math.max(1, Math.round(parseNum(lotSize) ?? MARKETS[market].defaultLot)),
            maxPosPct: parseNum(maxPosPct) ?? 0,
          },
        },
      }),
    onSuccess: () => {
      invalidate();
      setNotice(`已保存为${MARKETS[market].label}的默认参数`);
    },
    onError: () => setNotice("保存失败，请重试"),
  });

  const cap = parseNum(capital);
  const risk = parseNum(riskPct);
  const entryP = parseNum(entry);
  const stopP = parseNum(stop);
  const targetP = parseNum(target);
  const lot = Math.max(1, Math.round(parseNum(lotSize) ?? MARKETS[market].defaultLot));
  const maxPos = parseNum(maxPosPct);

  const warnings: string[] = [];
  let result: {
    shares: number;
    lots: number;
    riskAmount: number;
    actualRisk: number;
    positionValue: number;
    positionPct: number;
    reward: number | null;
    rr: number | null;
    cappedByPosition: boolean;
  } | null = null;

  if (cap !== null && risk !== null && entryP !== null && stopP !== null) {
    if (cap <= 0) warnings.push("总资金要大于 0");
    if (risk <= 0) warnings.push("单笔风险比例要大于 0");
    if (entryP <= 0 || stopP <= 0) warnings.push("入场价和止损价要大于 0");
    if (direction === "long" && stopP >= entryP) warnings.push("做多时止损价应低于入场价");
    if (direction === "short" && stopP <= entryP) warnings.push("做空时止损价应高于入场价");
    if (targetP !== null) {
      if (direction === "long" && targetP <= entryP) warnings.push("做多时目标价应高于入场价");
      if (direction === "short" && targetP >= entryP) warnings.push("做空时目标价应低于入场价");
    }
    const perShareRisk = Math.abs(entryP - stopP);
    if (warnings.length === 0 && perShareRisk > 0) {
      const riskAmount = (cap * risk) / 100;
      let shares = Math.floor(riskAmount / perShareRisk / lot) * lot;
      let cappedByPosition = false;
      if (maxPos !== null && maxPos > 0) {
        const capShares = Math.floor(((cap * maxPos) / 100) / entryP / lot) * lot;
        if (capShares < shares) {
          shares = capShares;
          cappedByPosition = true;
        }
      }
      result = {
        shares,
        lots: shares / lot,
        riskAmount,
        actualRisk: shares * perShareRisk,
        positionValue: shares * entryP,
        positionPct: cap > 0 ? (shares * entryP) / cap : 0,
        reward: targetP !== null ? shares * Math.abs(targetP - entryP) : null,
        rr: targetP !== null ? Math.abs(targetP - entryP) / perShareRisk : null,
        cappedByPosition,
      };
    }
  }

  const numField = (
    label: string,
    value: string,
    set: (v: string) => void,
    placeholder: string,
    suffix?: string,
  ) => (
    <div>
      <label className={labelCls} htmlFor={`calc-${label}`}>
        {label}
        {suffix ? `（${suffix}）` : ""}
      </label>
      <input
        id={`calc-${label}`}
        value={value}
        onChange={(e) => set(e.target.value)}
        placeholder={placeholder}
        inputMode="decimal"
        className={`${inputCls} font-mono tabular-nums`}
      />
    </div>
  );

  return (
    <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4" aria-label="仓位计算器">
      <SectionTitle icon={<CalculatorIcon size={18} />}>仓位计算器 · 止盈止损测算</SectionTitle>
      <div className="grid grid-cols-2 gap-2">
        <MarketPicker value={market} onChange={switchMarket} ariaLabel="计算器市场" />
        <div className="flex rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-0.5" role="group" aria-label="方向">
          {(
            [
              ["long", "做多买入"],
              ["short", "做空"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={direction === key}
              onClick={() => setDirection(key)}
              className={`flex-1 rounded-md px-2 py-1.5 text-sm font-medium ${
                direction === key ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--dim)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        {MARKETS[market].label} · {MARKETS[market].currency} · {MARKETS[market].lotHint}
      </p>

      <div className="mt-3">
        <SymbolSearch
          id="calc-symbol"
          label="标的（输入代码 / 名称 / 拼音联动查询，可选）"
          value={symbolQuery}
          onChange={(v) => {
            setSymbolQuery(v);
            if (selected && v !== selected.symbol) setSelected(null);
          }}
          onSelect={pickSymbol}
          onEnrich={enrichSymbol}
          knownSymbols={knownSymbols}
          placeholder="如 腾讯、00700、515450、红利低波、VOO、txkg"
        />
        {selected && <SelectedChip c={selected} extra="市场、货币、每手股数已自动带入" />}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-3">
        {numField("总资金", capital, setCapital, "如 500000", MARKETS[market].currency)}
        {numField("单笔风险", riskPct, setRiskPct, "如 1", "%")}
        {numField("入场价", entry, (v) => { entryTouchedRef.current = true; setEntry(v); }, "计划买入价")}
        {numField("止损价", stop, setStop, direction === "long" ? "低于入场价" : "高于入场价")}
        {numField("目标价（止盈）", target, setTarget, "可选，用于算盈亏比")}
        {market === "HK"
          ? numField("每手股数", lotSize, setLotSize, "查该股每手股数", "股/手")
          : numField("单票仓位上限", maxPosPct, setMaxPosPct, "可选，如 30", "%")}
        {market === "HK" && numField("单票仓位上限", maxPosPct, setMaxPosPct, "可选，如 30", "%")}
      </div>

      {warnings.length > 0 && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-sm text-[var(--warn)]">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <span>{warnings.join("；")}</span>
        </div>
      )}

      {result ? (
        <div className="mt-4 rounded-xl bg-[var(--surface-alt)] p-4">
          {result.shares > 0 ? (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3">
                <span className="text-sm text-[var(--dim)]">建议{direction === "long" ? "买入" : "卖出"}</span>
                <span className="font-mono text-3xl font-semibold tabular-nums">{fmtNum(result.shares, 0)}</span>
                <span className="text-sm text-[var(--dim)]">
                  股{lot > 1 ? `（${fmtNum(result.lots, 0)} 手）` : ""}
                </span>
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm tabular-nums">
                <div>
                  <dt className="text-xs text-[var(--dim)]">占用资金</dt>
                  <dd className="font-mono">{fmtMoney(result.positionValue, market)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--dim)]">仓位占比</dt>
                  <dd className="font-mono">{fmtPct(result.positionPct, false)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--dim)]">触及止损亏损</dt>
                  <dd className="font-mono text-[var(--down)]">-{fmtMoney(result.actualRisk, market)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[var(--dim)]">风险预算</dt>
                  <dd className="font-mono">{fmtMoney(result.riskAmount, market)}</dd>
                </div>
                {result.reward !== null && (
                  <div>
                    <dt className="text-xs text-[var(--dim)]">到达目标盈利</dt>
                    <dd className="font-mono text-[var(--up)]">+{fmtMoney(result.reward, market)}</dd>
                  </div>
                )}
                {result.rr !== null && (
                  <div>
                    <dt className="text-xs text-[var(--dim)]">盈亏比</dt>
                    <dd className={`font-mono font-semibold ${result.rr >= 1.5 ? "text-[var(--down)]" : "text-[var(--warn)]"}`}>
                      {result.rr.toFixed(2)} : 1
                    </dd>
                  </div>
                )}
              </dl>
              {result.rr !== null && result.rr < 1.5 && (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--warn)]">
                  <AlertTriangle size={13} /> 盈亏比低于 1.5 : 1，这笔交易的赔率不划算，考虑等更好的入场点或放弃。
                </p>
              )}
              {result.cappedByPosition && (
                <p className="mt-2 text-xs text-[var(--dim)]">股数已被单票仓位上限压低，实际风险小于预算。</p>
              )}
              {!checklistDone && (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--warn)]">
                  <AlertTriangle size={13} /> 检查清单还差几项（已完成 {checklistProgress}），过完再下单。
                </p>
              )}
              {direction === "long" && (
                <button
                  type="button"
                  className={`${btnPrimary} mt-3 w-full`}
                  onClick={() =>
                    onPrefill({ market, price: entry, quantity: String(result.shares), nonce: Date.now(), candidate: selected })
                  }
                >
                  <Check size={16} /> 按此股数去记一笔买入
                </button>
              )}
            </>
          ) : (
            <p className="flex items-start gap-2 text-sm text-[var(--warn)]">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              按当前风险预算连一手都买不起（每手 {lot} 股）。要么止损太远、要么风险预算太小——这笔交易不适合现在的资金量。
            </p>
          )}
        </div>
      ) : (
        warnings.length === 0 && (
          <p className="mt-4 rounded-xl bg-[var(--surface-alt)] px-4 py-3 text-sm text-[var(--dim)]">
            填入总资金、单笔风险、入场价和止损价，这里会算出该买多少股、占用多少仓位、止损时亏多少；再填目标价可看盈亏比。
          </p>
        )
      )}

      <div className="mt-3 flex items-center gap-3">
        <button type="button" className={btnGhost} onClick={() => saveDefaults.mutate()} disabled={saveDefaults.isPending}>
          <Save size={15} /> 保存为{MARKETS[market].label}默认参数
        </button>
        {notice && (
          <span role="status" className="text-xs text-[var(--dim)]">
            {notice}
          </span>
        )}
      </div>
    </section>
  );
}

/* ---------- 交易记录 ---------- */

interface TradeForm {
  market: Market;
  side: Side;
  symbol: string;
  name: string;
  price: string;
  quantity: string;
  fee: string;
  tradeDate: string;
  reason: string;
  strategy: string;
  emotion: string;
}

const emptyForm = (): TradeForm => ({
  market: "A",
  side: "buy",
  symbol: "",
  name: "",
  price: "",
  quantity: "",
  fee: "",
  tradeDate: todayStr(),
  reason: "",
  strategy: "",
  emotion: "",
});

/** 交易记录三行网格的下两行（详情盈亏页与主记录页共用）：
    价格 / 金额、数量（卖出负数）/ 税费+右箭头。
    灰标签左对齐、等宽数值右对齐，两列严格对齐（金额行预留箭头位）。 */
function TradeGridLines({
  side,
  price,
  quantity,
  fee,
  market,
  compact = false,
}: {
  side: "buy" | "sell";
  price: number;
  quantity: number;
  fee: number;
  market: Market;
  /** 详情盈亏页用放大前的尺寸；主记录页保持放大后。 */
  compact?: boolean;
}) {
  const labelCls = compact
    ? "shrink-0 text-[13px] leading-[18px] text-[#6b7280] dark:text-[#9aa1ad]"
    : "shrink-0 text-sm leading-5 text-[#6b7280] dark:text-[#9aa1ad]";
  const valueCls = compact
    ? "font-mono text-sm font-medium leading-[18px] tabular-nums text-[#171a21] dark:text-[#eceef2]"
    : "font-mono text-[15px] font-medium leading-5 tabular-nums text-[#171a21] dark:text-[#eceef2]";
  const cellCls = "flex items-baseline justify-between gap-2";
  const chevronCls = compact ? "w-4" : "w-[18px]";
  return (
    <span className={`${compact ? "mt-0.5" : "mt-1"} block`}>
      <span className={`grid grid-cols-2 ${compact ? "gap-x-5" : "gap-x-6"}`}>
        <span className={cellCls}>
          <span className={labelCls}>价格</span>
          <span className={valueCls}>{fmtPrice(price)}</span>
        </span>
        <span className={cellCls}>
          <span className={labelCls}>金额</span>
          <span className="flex items-baseline">
            <span className={valueCls}>{fmtMoney(price * quantity, market)}</span>
            <span aria-hidden className={`${chevronCls} shrink-0`} />
          </span>
        </span>
      </span>
      <span className={`mt-0.5 grid grid-cols-2 ${compact ? "gap-x-5" : "gap-x-6"}`}>
        <span className={cellCls}>
          <span className={labelCls}>数量</span>
          <span className={valueCls}>
            {side === "sell" ? `-${fmtNum(quantity, 4)}` : fmtNum(quantity, 4)}
          </span>
        </span>
        <span className={cellCls}>
          <span className={labelCls}>{side === "sell" ? "税费" : "费用"}</span>
          <span className="flex items-center">
            <span className={valueCls}>{fmtMoney(fee, market)}</span>
            <ChevronRight size={compact ? 15 : 16} aria-hidden className={`${chevronCls} shrink-0 text-[#c3cad4] dark:text-[#4b5563]`} />
          </span>
        </span>
      </span>
    </span>
  );
}

function TradesTab({
  trades,
  prefill,
  onPrefillHandled,
  editTradeRequest,
}: {
  trades: Trade[];
  prefill: Prefill | null;
  onPrefillHandled: () => void;
  editTradeRequest: { id: number; nonce: number } | null;
}) {
  const invalidate = useInvalidate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<TradeForm>(emptyForm);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  useAutoDismiss(confirmDeleteId, () => setConfirmDeleteId(null));
  const { swipeOpenId, setSwipeOpenId } = useSwipeOpen();
  const [undoTrade, setUndoTrade] = useState<Trade | null>(null);
  const [filterMarket, setFilterMarket] = useState<"all" | Market>("all");
  const [filterSide, setFilterSide] = useState<"all" | Side>("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [showForm, setShowForm] = useState(false);
  /* 抽屉收起动画：先平滑滑下再卸载，重置动作延到动画结束，
     避免内容在收起途中突变；打开时取消未完成的收起。 */
  const [closingForm, setClosingForm] = useState(false);
  /* 输入条与输入卡是同一个元素（entry shell）：关闭时是底部胶囊条，
     打开时变形展开为卡片，底边逐帧贴键盘顶边一起升降；关闭逆向
     收回胶囊条。shellH 是卡片目标高，变形由 CSS 过渡完成。 */
  const entryOpen = showForm && !closingForm;
  const shellRef = useRef<HTMLDivElement>(null);
  const shellWrapRef = useRef<HTMLDivElement>(null);
  const [shellH, setShellHState] = useState(56);
  const shellHRef = useRef(56);
  /* 高度目标变化 ≤2px 不重启过渡：逐字输入反复量高时卡片不抖 */
  const setShellH = (h: number) => {
    if (Math.abs(h - shellHRef.current) <= 2) return;
    shellHRef.current = h;
    setShellHState(h);
  };
  /* 打开会话序号：保存中关闭又重开新草稿时，旧保存的成功回调
     不得关掉/清掉新草稿。每次 openForm 递增。 */
  const entrySessionRef = useRef(0);
  const submitLockRef = useRef(false);
  const undoLockRef = useRef(false);
  const quickSavedSigRef = useRef<Set<string>>(new Set());
  /** AI 卡上次量得的内容高：点条时同步用作展开目标，变形与键盘同帧启动。 */
  const lastAiHRef = useRef(114);
  const [quickHasText, setQuickHasText] = useState(false);
  const [pendingQuickText, setPendingQuickText] = useState<{ nonce: number; text: string } | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openForm = (targetH?: number) => {
    entrySessionRef.current += 1;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
    // 目标高在点按同一帧定好：高度过渡与键盘升起同速同曲线一起出来，
    // 不等挂载后量高再二次启动过渡。
    if (targetH !== undefined) setShellH(targetH);
    else if (!closingForm) setShellH(lastAiHRef.current);
    setClosingForm(false);
    setShowForm(true);
  };
  const closeForm = (cleanup?: () => void) => {
    if (closeTimerRef.current) return;
    // 先收键盘，卡片与键盘同步下滑，不跳动
    (document.activeElement as HTMLElement | null)?.blur?.();
    setClosingForm(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setShowForm(false);
      setClosingForm(false);
      cleanup?.();
    }, 260);
  };
  // 记一笔抽屉分段：默认 AI 一句话模式（不摊开手动表单），切到手动才显示原表单
  const [entryMode, setEntryMode] = useState<"ai" | "manual">("ai");
  const [focusNonce, setFocusNonce] = useState(0);
  const [quickResetNonce, setQuickResetNonce] = useState(0);
  /* 底部常驻输入条（咔皮记账式）：点条展开 AI 卡片并聚焦贴键盘，
     图片图标直接选图识别，「手动」展开手动表单；关闭时卡片收回、
     输入条同步滑回。选图在条上完成（保留用户手势），文件交给面板识别。 */
  const [pendingImageFiles, setPendingImageFiles] = useState<{ nonce: number; files: File[] } | null>(null);
  const barFileRef = useRef<HTMLInputElement>(null);
  const [quickSaveError, setQuickSaveError] = useState("");
  const [quickSaved, setQuickSaved] = useState<{ ids: number[]; label: string } | null>(null);
  const priceTouchedRef = useRef(false);
  /* iOS 键盘附件条（^ v 完成）按页面全部表单字段算：AI 模式打开时
     手动表单已从 DOM 移除，其余输入框 tabIndex=-1 隔离，只剩一句话
     输入框一个可聚焦字段。原值存 ref，关闭/切手动时恢复。 */
  const tabRestoreRef = useRef<Map<HTMLElement, number>>(new Map());
  const isolateOtherInputs = () => {
    document
      .querySelectorAll<HTMLElement>("input, textarea, select")
      .forEach((el) => {
        if (el.id === "quick-trade-text" || el.closest("[data-quick-panel]")) return;
        if (!tabRestoreRef.current.has(el)) tabRestoreRef.current.set(el, el.tabIndex);
        el.tabIndex = -1;
      });
  };
  const restoreOtherInputs = () => {
    tabRestoreRef.current.forEach((v, el) => {
      el.tabIndex = v;
    });
    tabRestoreRef.current.clear();
  };
  /* 点按同帧同步聚焦：面板常驻 DOM，点条的 click 处理里先隔离其他
     输入框、解除 inert/hidden，再直接 focus——键盘与卡片变形在同一
     帧启动一起升起，不等 React 渲染后的 effect。 */
  const focusQuickSync = () => {
    isolateOtherInputs();
    document.getElementById("quick-panel-wrap")?.classList.remove("hidden");
    shellRef.current?.querySelector("form")?.removeAttribute("inert");
    const el = document.getElementById("quick-trade-text") as HTMLTextAreaElement | null;
    if (el) {
      el.tabIndex = 0;
      el.focus({ preventScroll: true });
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        /* 忽略选区受限 */
      }
    }
  };
  const openEntry = (mode: "ai" | "manual", focusAi = mode === "ai") => {
    // 手动草稿没保存就关掉再打开：保留已填内容，不清掉重填
    const hasManualDraft =
      editingId === null &&
      (form.symbol.trim() || form.name.trim() || form.price.trim() || form.quantity.trim() || form.reason.trim());
    setEditingId(null);
    if (!hasManualDraft) {
      setSelected(null);
      priceTouchedRef.current = false;
      setForm(emptyForm());
      setSellLimit(null);
    }
    setFormError("");
    setQuickSaveError("");
    setEntryMode(mode);
    if (focusAi) setFocusNonce((n) => n + 1);
    // 不重置 quickHasText：草稿关闭后保留，胶囊显隐须与草稿一致，
    // 否则重开时胶囊误显、点选会覆盖已有草稿
    openForm(mode === "ai" ? lastAiHRef.current : Math.round(window.innerHeight * 0.85));
  };

  /* 卡片目标高：手动填写 / 编辑展开到约 85% 视口高，字段打开即
     直接可见不折叠，提交按钮吸底在滚动区之外。AI 模式贴合内容高
     （上限 78% 视口），确认卡出现增高、消失回落。键盘在时高度
     不超过可视区，底边贴键盘由下方逐帧跟随负责。 */
  const drawerMeasureRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!showForm) return;
    const shell = shellRef.current;
    if (!shell) return;
    let lockedWidth = window.innerWidth;
    let baseVh = window.innerHeight;
    const isManual = editingId !== null || entryMode === "manual";
    const measure = () => {
      const vv = window.visualViewport;
      const inset = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      // AI 卡贴合内容高、不随键盘升降改高（底边贴键盘整体升降）；
      // 手动长表单才按可视区封顶，且只在键盘停稳后量，避免逐帧改目标。
      // 键盘打开时 AI 卡也封顶到可视区内：预览卡增高不把顶边/输入行推出屏幕
      const cap = vv && inset > 0 ? Math.max(240, Math.round(vv.height - 14)) : Infinity;
      let target: number;
      if (isManual) {
        target = Math.round(baseVh * 0.85);
      } else {
        // AI：按面板自然内容高量（子元素高+间距，不受拉伸影响），
        // 高度贴合内容不留空白，确认卡出现时增高、消失时回落，
        // 高度变化走 shell 的过渡，与键盘升降同一曲线。
        const head = shell.querySelector<HTMLElement>("[data-drawer-head]");
        const panel = shell.querySelector<HTMLElement>("[data-quick-panel]");
        let natural = 0;
        if (panel) {
          const cs = getComputedStyle(panel);
          natural += parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2;
          for (const child of Array.from(panel.children)) {
            const el = child as HTMLElement;
            natural += el.getBoundingClientRect().height + parseFloat(getComputedStyle(el).marginTop || "0");
          }
        }
        target = Math.round(
          Math.min(
            Math.max((head?.getBoundingClientRect().height ?? 0) + 10 + natural + 32, 112),
            Math.round(baseVh * 0.78),
          ),
        );
        if (target <= 220) lastAiHRef.current = target;
      }
      setShellH(Math.min(target, cap));
    };
    drawerMeasureRef.current = () => requestAnimationFrame(measure);
    measure();
    const panel = shell.querySelector<HTMLElement>("[data-quick-panel]");
    const ro = panel ? new ResizeObserver(() => measure()) : null;
    if (panel && ro) ro.observe(panel);
    const onResize = () => {
      if (window.innerWidth !== lockedWidth) {
        lockedWidth = window.innerWidth;
        baseVh = window.innerHeight;
      }
      measure();
    };
    window.addEventListener("resize", onResize);
    // 键盘升降途中不改高：停稳 280ms 后再量一次（手动表单封顶用）
    let vvTimer: ReturnType<typeof setTimeout> | null = null;
    const onVvResize = () => {
      if (vvTimer) clearTimeout(vvTimer);
      vvTimer = setTimeout(measure, 280);
    };
    window.visualViewport?.addEventListener("resize", onVvResize);
    return () => {
      drawerMeasureRef.current = null;
      ro?.disconnect();
      if (vvTimer) clearTimeout(vvTimer);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onVvResize);
    };
  }, [showForm, entryMode, editingId]);

  /* 键盘跟随：打开/关闭期间逐帧把 shell 底边钉在可视区底边（键盘
     顶边）上并重叠 1px 防发丝缝，紧贴一起升降，无间隙、无跳变。先按
     visualViewport 推算位移，再用实际 rect 校正——iOS 上 fixed 元素
     本身可能已随可视区移动，校正可消除双重位移造成的悬空。 */
  useEffect(() => {
    if (!showForm) return;
    const wrap = shellWrapRef.current;
    const shell = shellRef.current;
    if (!wrap || !shell) return;
    if (closingForm) {
      // 关闭：位移交给与键盘同速同曲线的过渡，卡与键盘一起落下
      // 收回底部条，不再逐帧钉底边（否则与边距/安全区过渡打架跳动）。
      wrap.style.transition = "transform 250ms ease-out";
      wrap.style.transform = "";
      return () => {
        wrap.style.transition = "";
      };
    }
    wrap.style.transition = "";
    let raf = 0;
    let lastTy: number | null = null;
    const tick = () => {
      const vv = window.visualViewport;
      if (vv) {
        // 目标底边 = 可视区底边（键盘顶边）上方 10px 悬浮间距；以
        // 实际 rect 逐帧校正位移，消除 iOS fixed 随可视区移动的双重
        // 位移，卡与键盘一起升降、间距恒定。位移只向上（键盘收起时
        // 回到安全区静置位，不被推进 Home 指示条区）。
        const diff = vv.offsetTop + vv.height - 10 - shell.getBoundingClientRect().bottom;
        if (Math.abs(diff) > 0.5) {
          const ty = Math.min(0, (lastTy ?? 0) + diff);
          if (ty !== lastTy) {
            lastTy = ty;
            wrap.style.transform = Math.abs(ty) < 0.5 ? "" : `translateY(${ty}px)`;
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [showForm, closingForm]);
  /* AI 卡打开期间保持其他输入框隔离；关闭或切手动恢复原 tabIndex。 */
  useEffect(() => {
    if (!entryOpen || editingId !== null || entryMode !== "ai") return;
    isolateOtherInputs();
    return () => restoreOtherInputs();
    // isolate/restore 只读写 ref 与 DOM
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryOpen, editingId, entryMode]);
  /* 持仓菜单「卖出」的持仓上限：仅当表单仍是该标的卖出时生效，
     提供「全部清仓」快捷并校验数量不超持仓。 */
  const [sellLimit, setSellLimit] = useState<{
    market: Market;
    symbol: string;
    quantity: number;
  } | null>(null);

  useEffect(() => {
    if (prefill) {
      openForm(prefill.resetNotice ? lastAiHRef.current : Math.round(window.innerHeight * 0.85));
      setEditingId(null);
      setFormError("");
      priceTouchedRef.current = prefill.price !== "";
      setSelected(prefill.candidate ?? null);
      setSellLimit(
        prefill.maxSellQty !== undefined && prefill.symbol
          ? { market: prefill.market, symbol: prefill.symbol, quantity: prefill.maxSellQty }
          : null,
      );
      if (prefill.resetNotice) {
        // 空市场「记一笔」：进 AI 一句话模式，不摊开手动表单
        setEntryMode("ai");
        setFocusNonce((n) => n + 1);
        setForm({ ...emptyForm(), market: prefill.market, side: "buy" });
        setNotice("");
      } else {
        // 计算器/计划阶梯/持仓卖出预填：直接进手动表单核对
        setEntryMode("manual");
        if (prefill.maxSellQty !== undefined) {
          // 持仓卖出：干净表单，日期今天，数量待填（可点全部清仓）
          setForm({
            ...emptyForm(),
            market: prefill.market,
            side: "sell",
            symbol: prefill.symbol ?? "",
            name: prefill.name ?? "",
            price: prefill.price,
            quantity: "",
          });
        } else {
          setForm((f) => ({
            ...f,
            market: prefill.market,
            side: prefill.side ?? "buy",
            price: prefill.price,
            quantity: prefill.quantity,
            symbol: prefill.symbol ?? prefill.candidate?.symbol ?? f.symbol,
            name: prefill.name ?? prefill.candidate?.name ?? f.name,
          }));
        }
        setNotice(
          prefill.notice ??
            (prefill.candidate
              ? "已按仓位计算结果预填标的、价格与股数，核对后保存即可。"
              : "已按仓位计算结果预填价格与股数，补上标的后保存即可。"),
        );
      }
      onPrefillHandled();
    }
    // onPrefillHandled 只清空 prefill，不参与触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  const set = (patch: Partial<TradeForm>) => setForm((f) => ({ ...f, ...patch }));

  const pickSymbol = (c: Candidate) => {
    setSelected(c);
    setForm((f) => ({
      ...f,
      market: c.market,
      symbol: c.symbol,
      name: c.name,
      price: !priceTouchedRef.current && c.price !== null ? String(c.price) : f.price,
    }));
    setNotice(
      `已带入${c.name}（${MARKETS[c.market].label} · ${c.currency}${c.lotSize !== null ? ` · 每手 ${c.lotSize} 股` : ""}${c.price !== null && !priceTouchedRef.current ? ` · 成交价预填现价 ${c.price}` : ""}），都可修改。`,
    );
  };

  // 选中时现价还没补到：补到后回填成交价，不覆盖手改过的价格
  const enrichSymbol = (c: Candidate) => {
    setSelected((prev) => (prev && prev.symbol === c.symbol && prev.market === c.market ? c : prev));
    if (!priceTouchedRef.current && c.price !== null) {
      setForm((f) =>
        f.symbol.trim().toUpperCase() === c.symbol && f.market === c.market
          ? { ...f, price: String(c.price) }
          : f,
      );
    }
  };

  const save = useMutation({
    mutationFn: async (args: TradeForm & { id: number | null; session: number }) => {
      const payload = {
        market: args.market,
        side: args.side,
        symbol: args.symbol.trim(),
        name: args.name.trim(),
        price: parseNum(args.price) ?? 0,
        quantity: parseNum(args.quantity) ?? 0,
        fee: parseNum(args.fee) ?? 0,
        tradeDate: args.tradeDate,
        reason: args.reason.trim(),
        strategy: args.strategy.trim(),
        emotion: args.emotion,
      };
      if (args.id !== null) return api.updateTrade({ id: args.id, ...payload });
      return api.addTrade(payload);
    },
    onSuccess: (_data, args) => {
      submitLockRef.current = false;
      invalidate();
      // 保存期间已关闭并重开新草稿：只刷新数据，不关卡不清草稿
      if (args.session !== entrySessionRef.current) return;
      const wasEditing = editingId !== null;
      closeForm(() => {
        setNotice(wasEditing ? "已保存修改。" : "已记下一笔。");
        setEditingId(null);
        setSelected(null);
        setSellLimit(null);
        priceTouchedRef.current = false;
        setForm((f) => ({ ...emptyForm(), market: f.market, tradeDate: f.tradeDate }));
      });
    },
    onError: (e, args) => {
      submitLockRef.current = false;
      if (args.session === entrySessionRef.current) setFormError(`保存失败：${e.message}`);
    },
  });

  // 一句话识别确认保存：逐笔落库，成功后关抽屉并给可撤销提示
  const saveQuick = useMutation({
    mutationFn: async (vars: { list: ResolvedTrade[]; session: number }) => {
      const ids: number[] = [];
      for (const [idx, r] of vars.list.entries()) {
        if (!r.candidate || !r.side || r.price === null || r.quantity === null) continue;
        // 部分保存失败后重试：已落库的笔跳过，不重复记录
        const sig = `${idx}|${r.candidate.market}|${r.candidate.symbol}|${r.side}`;
        if (quickSavedSigRef.current.has(sig)) continue;
        const created = await api.addTrade({
          market: r.candidate.market,
          side: r.side,
          symbol: r.candidate.symbol,
          name: r.candidate.name !== r.candidate.symbol ? r.candidate.name : "",
          price: r.price,
          quantity: r.quantity,
          fee: r.fee,
          tradeDate: r.tradeDate,
          reason: r.parsed.reason,
          strategy: r.parsed.strategy,
          emotion: r.parsed.emotion,
        });
        quickSavedSigRef.current.add(sig);
        ids.push(created.id);
      }
      return ids;
    },
    onSuccess: (ids, vars) => {
      const resolvedList = vars.list;
      invalidate();
      setQuickSaveError("");
      quickSavedSigRef.current.clear();
      // 保存期间已重开新草稿：不关卡、不清新草稿，撤销提示照常给
      if (vars.session === entrySessionRef.current) {
        closeForm();
        setQuickResetNonce((n) => n + 1);
      }
      const first = resolvedList[0];
      const label =
        resolvedList.length > 1
          ? `已记录 ${resolvedList.length} 笔交易`
          : first?.candidate
            ? `已记录${first.side === "buy" ? "买入" : "卖出"} ${first.candidate.name} ${fmtNum(first.quantity ?? 0, 0)} 股`
            : "已记录这笔交易";
      setQuickSaved({ ids, label });
      setNotice("");
    },
    onError: (e) => {
      invalidate();
      setQuickSaveError(`保存失败：${e.message}。已保存的笔数请在记录列表核对，可左滑删除。`);
    },
  });

  const undoQuickSave = useMutation({
    mutationFn: async (ids: number[]) => {
      for (const id of ids) await api.deleteTrade({ id });
    },
    onSuccess: () => {
      undoLockRef.current = false;
      invalidate();
      setQuickSaved(null);
      setNotice("已撤销刚才记录的交易。");
    },
    onError: (e) => {
      undoLockRef.current = false;
      setNotice(`撤销失败：${e.message}`);
    },
  });

  // 识别结果转手动表单：已识别字段预填，未识别的在表单里补
  const quickToManual = (r: ResolvedTrade) => {
    setEditingId(null);
    setSellLimit(null);
    priceTouchedRef.current = r.price !== null;
    setSelected(r.candidate);
    setForm({
      market: r.candidate?.market ?? "A",
      side: r.side ?? "buy",
      symbol: r.candidate?.symbol ?? r.parsed.symbolQuery ?? "",
      name: r.candidate && r.candidate.name !== r.candidate.symbol ? r.candidate.name : "",
      price: r.price !== null ? String(r.price) : "",
      quantity: r.quantity !== null ? String(r.quantity) : "",
      fee: r.fee ? String(r.fee) : "",
      tradeDate: r.tradeDate,
      reason: r.parsed.reason,
      strategy: r.parsed.strategy,
      emotion: r.parsed.emotion,
    });
    setFormError("");
    setEntryMode("manual");
    setNotice("已把识别结果带到手动填写，核对补齐后保存即可。");
  };

  const remove = useMutation({
    mutationFn: (args: { id: number; viaSwipe?: boolean }) => api.deleteTrade({ id: args.id }),
    // 乐观删除：点确认/左滑删除瞬间行消失、持仓汇总即时重算，失败回滚
    onMutate: async (args) => {
      setConfirmDeleteId(null);
      setSwipeOpenId(null);
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const previous = queryClient.getQueryData<State>(["state"]);
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, trades: old.trades.filter((t) => t.id !== args.id) } : old,
      );
      return { previous };
    },
    onSuccess: (_data, args) => {
      invalidate();
      if (!args.viaSwipe) setNotice("已删除该笔记录，持仓与统计已重新计算。");
    },
    onError: (e, _args, context) => {
      if (context?.previous) queryClient.setQueryData(["state"], context.previous);
      setUndoTrade(null);
      setNotice(`删除失败：${e.message}`);
    },
  });

  const undoDeleteTrade = useMutation({
    mutationFn: (t: Trade) =>
      api.addTrade({
        market: t.market,
        side: t.side,
        symbol: t.symbol,
        name: t.name,
        price: t.price,
        quantity: t.quantity,
        fee: t.fee,
        tradeDate: t.tradeDate,
        reason: t.reason,
        strategy: t.strategy,
        emotion: t.emotion,
      }),
    onSuccess: () => {
      invalidate();
      setUndoTrade(null);
      setNotice("已恢复该笔记录。");
    },
    onError: (e) => setNotice(`恢复失败：${e.message}`),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (save.isPending || submitLockRef.current) return;
    setFormError("");
    if (!form.symbol.trim()) return setFormError("请填写标的代码，或输入名称从候选里选择。");
    if (/[\u4e00-\u9fff]/.test(form.symbol.trim()))
      return setFormError("标的栏里还是名称：请从候选下拉里点选，或手动改成股票代码。");
    const price = parseNum(form.price);
    if (price === null || price <= 0) return setFormError("成交价要大于 0。");
    const qty = parseNum(form.quantity);
    if (qty === null || qty <= 0) return setFormError("数量要大于 0。");
    if (
      sellLimit &&
      form.side === "sell" &&
      form.market === sellLimit.market &&
      form.symbol.trim().toUpperCase() === sellLimit.symbol &&
      qty > sellLimit.quantity + 1e-9
    )
      return setFormError(`卖出数量不能超过当前持仓 ${fmtNum(sellLimit.quantity, 4)} 股。`);
    if (!/^[A-Za-z0-9.\-]+$/.test(form.symbol.trim()))
      return setFormError("标的代码只能是字母、数字、点或连字符，请核对。");
    if (price > 1e9) return setFormError("成交价过大，请核对。");
    if (qty > 1e12) return setFormError("数量过大，请核对。");
    const fee = parseNum(form.fee);
    if (form.fee.trim() !== "" && (fee === null || fee < 0)) return setFormError("费用不能为负数。");
    if (fee !== null && fee > 1e9) return setFormError("费用过大，请核对。");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.tradeDate)) return setFormError("请选择交易日期。");
    {
      const [yy = 0, mm = 0, dd = 0] = form.tradeDate.split("-").map(Number);
      const dt = new Date(yy, mm - 1, dd);
      if (dt.getFullYear() !== yy || dt.getMonth() !== mm - 1 || dt.getDate() !== dd)
        return setFormError("交易日期不存在，请核对。");
      if (form.tradeDate > todayStr()) return setFormError("交易日期不能是未来，请核对。");
    }
    submitLockRef.current = true;
    save.mutate({ ...form, id: editingId, session: entrySessionRef.current });
  };

  const startEdit = (t: Trade) => {
    setEntryMode("manual");
    setEditingId(t.id);
    setSelected(null);
    setSellLimit(null);
    priceTouchedRef.current = true;
    setForm({
      market: t.market,
      side: t.side,
      symbol: t.symbol,
      name: t.name,
      price: String(t.price),
      quantity: String(t.quantity),
      fee: t.fee ? String(t.fee) : "",
      tradeDate: t.tradeDate,
      reason: t.reason,
      strategy: t.strategy,
      emotion: t.emotion,
    });
    setFormError("");
    openForm(Math.round(window.innerHeight * 0.85));
  };

  // 从自动复盘明细跳过来编辑某笔
  const handledEditNonceRef = useRef(0);
  useEffect(() => {
    if (!editTradeRequest || handledEditNonceRef.current === editTradeRequest.nonce) return;
    const target = trades.find((t) => t.id === editTradeRequest.id);
    if (target) {
      handledEditNonceRef.current = editTradeRequest.nonce;
      startEdit(target);
    }
    // startEdit 只读 target
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editTradeRequest, trades]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...trades]
      .sort((a, b) => (a.tradeDate === b.tradeDate ? b.id - a.id : a.tradeDate < b.tradeDate ? 1 : -1))
      .filter((t) => filterMarket === "all" || t.market === filterMarket)
      .filter((t) => filterSide === "all" || t.side === filterSide)
      .filter(
        (t) =>
          !q ||
          t.symbol.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.strategy.toLowerCase().includes(q),
      );
  }, [trades, filterMarket, filterSide, search]);

  /** 每笔卖出的已实现盈亏（移动平均成本，含未清仓部分卖出），记录行右侧小字显示。 */
  const realizedByTrade = useMemo(() => {
    const m = new Map<number, number>();
    for (const e of computePositions(trades).sellEvents)
      m.set(e.trade.id, (m.get(e.trade.id) ?? 0) + e.realized);
    return m;
  }, [trades]);

  /** 按日期分组（filtered 已按日期倒序），组头显示笔数与当日净额（卖出为正、买入为负，分货币）。 */
  const grouped = useMemo(() => {
    const groups: { date: string; rows: Trade[]; netByMarket: Map<Market, number> }[] = [];
    for (const t of filtered) {
      let g = groups[groups.length - 1];
      if (!g || g.date !== t.tradeDate) {
        g = { date: t.tradeDate, rows: [], netByMarket: new Map() };
        groups.push(g);
      }
      g.rows.push(t);
      const amt = t.price * t.quantity;
      g.netByMarket.set(
        t.market,
        (g.netByMarket.get(t.market) ?? 0) + (t.side === "sell" ? amt - t.fee : -(amt + t.fee)),
      );
    }
    return groups;
  }, [filtered]);

  const amount = (parseNum(form.price) ?? 0) * (parseNum(form.quantity) ?? 0);
  const qtyNum = parseNum(form.quantity);
  const activeSellLimit =
    sellLimit &&
    form.side === "sell" &&
    form.market === sellLimit.market &&
    form.symbol.trim().toUpperCase() === sellLimit.symbol
      ? sellLimit
      : null;
  const hkLot =
    selected && selected.market === "HK" && selected.symbol === form.symbol.trim().toUpperCase()
      ? selected.lotSize
      : null;
  const lotWarning =
    form.market === "A" && form.side === "buy" && qtyNum !== null && qtyNum % 100 !== 0
      ? "A股买入须为 100 股的整数倍，请核对数量。"
      : form.market === "HK" && qtyNum !== null && hkLot !== null && qtyNum % hkLot !== 0
        ? `该股每手 ${hkLot} 股，当前数量不是整手，请核对（碎股卖出除外）。`
        : form.market === "HK" && qtyNum !== null
          ? "港股每手股数因股票而异，请核对数量是否为整手。"
          : "";

  return (
    <div className="mt-2 pb-24">
      {/* 遮罩：随卡片展开淡入，关闭淡出 */}
      <div
        aria-hidden
        onClick={() =>
          closeForm(() => {
            if (editingId !== null) {
              setSelected(null);
              priceTouchedRef.current = false;
              setForm(emptyForm());
              setSellLimit(null);
            }
            setEditingId(null);
          })
        }
        className="fixed inset-0 z-30 bg-black/35 transition-opacity duration-[250ms] ease-out"
        style={{
          opacity: entryOpen ? 1 : 0,
          pointerEvents: entryOpen ? "auto" : "none",
          backdropFilter: showForm ? "blur(7px)" : undefined,
          WebkitBackdropFilter: showForm ? "blur(7px)" : undefined,
        }}
      />
      {/* 输入条 ⇄ 输入卡：同一个元素变形。关闭时是底部胶囊条，点开后
          高度/宽度/圆角连续过渡为卡片，底边逐帧贴键盘一起升降；
          关闭逆向收回胶囊条。条面与卡面在壳内交叉淡入。 */}
      <div
        ref={shellWrapRef}
        className="pb-safe fixed inset-x-0 bottom-0 z-40 flex flex-col items-center justify-end transition-[padding-bottom] duration-[250ms] ease-out will-change-transform"
        style={{ paddingBottom: entryOpen ? 0 : undefined }}
      >
        {/* 卡上方建议胶囊（咔皮式）：与卡、键盘同乘一位移一起升降；
            输入后淡出但占位保留，卡位不跳。 */}
        {showForm && editingId === null && entryMode === "ai" && (
          <div
            aria-label="示例"
            className="mb-2.5 flex w-[min(576px,calc(100%-24px))] flex-col items-start gap-2 pl-1.5 transition-[opacity,transform] duration-[250ms] ease-out"
            style={{
              opacity: entryOpen && !quickHasText ? 1 : 0,
              transform: entryOpen && !quickHasText ? "none" : "translateY(6px)",
              pointerEvents: entryOpen && !quickHasText ? "auto" : "none",
            }}
          >
            {QUICK_EXAMPLES.slice(0, 3).map((ex, i) => (
              <button
                key={ex}
                type="button"
                aria-label={`填入示例：${ex}`}
                onClick={() => {
                  focusQuickSync();
                  setPendingQuickText({ nonce: Date.now(), text: ex });
                }}
                style={{ animationDelay: `${60 + i * 45}ms` }}
                className="entry-pill-in flex h-[30px] min-h-[30px] items-center whitespace-nowrap rounded-full bg-[var(--surface)] px-3 text-[13px] text-[var(--text)] shadow-[0_4px_14px_rgba(0,0,0,0.16)] transition active:scale-[0.97]"
              >
                {ex.split(/[， ]/)[0]}
              </button>
            ))}
          </div>
        )}
        <div
          ref={shellRef}
          role={showForm ? "dialog" : undefined}
          aria-modal={showForm || undefined}
          aria-label={showForm ? (editingId !== null ? "编辑交易记录" : "记一笔交易") : undefined}
          className="entry-shell relative overflow-hidden border shadow-[0_12px_34px_-10px_rgba(0,0,0,0.35)] transition-[height,width,border-radius,margin-bottom,background-color,border-color] duration-[250ms] ease-out"
          style={{
            height: entryOpen ? shellH : 56,
            width: entryOpen ? "min(576px, calc(100% - 24px))" : "min(576px, calc(100% - 32px))",
            // 咔皮式悬浮白卡：左右内缩 12、四角圆角 24、距键盘 10
            borderRadius: entryOpen ? 24 : 999,
            borderColor: entryOpen ? "transparent" : "var(--border)",
            marginBottom: entryOpen ? 10 : 12,
            backgroundColor: entryOpen
              ? "var(--surface)"
              : "color-mix(in srgb, var(--surface) 72%, transparent)",
            backdropFilter: "blur(18px) saturate(1.4)",
            WebkitBackdropFilter: "blur(18px) saturate(1.4)",
          }}
        >
      <div
        aria-hidden={entryOpen}
        className="entry-face absolute inset-0 flex items-center gap-1 p-1.5 transition-opacity duration-150"
        style={{ opacity: entryOpen ? 0 : 1, pointerEvents: entryOpen ? "none" : "auto" }}
      >
        <button
          type="button"
          aria-label="说一句记交易，打开 AI 记一笔"
          tabIndex={entryOpen ? -1 : 0}
          onClick={() => { focusQuickSync(); openEntry("ai"); }}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-full py-1 pl-1.5 pr-2 text-left transition active:scale-[0.99]"
        >
          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white ${navyBg}`}>
            <Sparkles size={16} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[15px] text-[var(--dim)]">说一句记交易…</span>
        </button>
        <button
          type="button"
          aria-label="图片识别，选或拍成交截图"
          tabIndex={entryOpen ? -1 : 0}
          onClick={() => barFileRef.current?.click()}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#173763] transition active:scale-95 active:bg-[#173763]/[0.08] dark:text-[#a9c4e8] dark:active:bg-[#7aa2d6]/15"
        >
          <ImagePlus size={21} />
        </button>
        <input
          ref={barFileRef}
          type="file"
          accept="image/*"
          multiple
          tabIndex={-1}
          aria-label="选择成交截图识别"
          className="hidden"
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files).slice(0, 4) : [];
            e.target.value = "";
            if (files.length === 0) return;
            setPendingImageFiles({ nonce: Date.now(), files });
            openEntry("ai", false);
          }}
        />
        <button
          type="button"
          aria-label="手动填写交易"
          tabIndex={entryOpen ? -1 : 0}
          onClick={(e) => { e.currentTarget.blur(); openEntry("manual"); }}
          className="flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[#173763]/[0.08] px-3.5 text-sm font-medium text-[#173763] transition active:scale-[0.97] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]"
        >
          <NotebookPen size={15} /> 手动
        </button>
      </div>
      <form
        onSubmit={submit}
        onFocus={(e) => {
          // 键盘弹出时整框上移贴键盘（高度不变），再滚抽屉内部内容区，
          // 把聚焦的输入框带到键盘上方可见处
          const el = e.target as HTMLElement;
          if (
            !(el instanceof HTMLInputElement) &&
            !(el instanceof HTMLTextAreaElement) &&
            !(el instanceof HTMLSelectElement)
          )
            return;
          const reveal = () => {
            if (document.activeElement !== el) return;
            const scroller = shellRef.current?.querySelector<HTMLElement>("[data-drawer-scroll]");
            if (!scroller) return;
            const vv = window.visualViewport;
            const visibleBottom = (vv ? vv.offsetTop + vv.height : window.innerHeight) - 12;
            const rect = el.getBoundingClientRect();
            if (rect.bottom > visibleBottom) {
              scroller.scrollBy({ top: rect.bottom - visibleBottom + 12, behavior: "smooth" });
            }
          };
          window.setTimeout(reveal, 320);
          window.setTimeout(reveal, 700);
        }}
        inert={!entryOpen}
        aria-hidden={!entryOpen}
        className="entry-face absolute inset-0 flex h-full w-full flex-col px-[18px] pb-4 pt-4 transition-opacity duration-150"
        style={{
          opacity: entryOpen ? 1 : 0,
          pointerEvents: entryOpen ? "auto" : "none",
        }}
      >
    <div data-drawer-head className="mb-2.5 flex h-9 shrink-0 items-center justify-between">
      <h2 className="text-[15px] font-semibold text-[var(--text)]">
        {editingId !== null ? "编辑这笔交易" : "记一笔"}
      </h2>
      <div className="flex items-center gap-1">
        {editingId === null && (
          <button
            type="button"
            tabIndex={entryOpen ? 0 : -1}
            aria-label={entryMode === "ai" ? "切换到手动填写" : "切换到 AI 记一笔"}
            onClick={() => {
              const next = entryMode === "ai" ? "manual" : "ai";
              if (next === "ai") {
                focusQuickSync();
                setFocusNonce((n) => n + 1);
              } else {
                (document.getElementById("quick-trade-text") as HTMLTextAreaElement | null)?.blur();
              }
              setEntryMode(next);
            }}
            className="flex h-9 min-h-9 items-center gap-1 whitespace-nowrap px-1.5 text-[13px] text-[var(--dim)] transition active:scale-[0.97]"
          >
            <ArrowLeftRight size={14} />
            {entryMode === "ai" ? "手动填写" : "AI记一笔"}
          </button>
        )}
        <button
          type="button"
          tabIndex={entryOpen ? 0 : -1}
          aria-label="关闭交易表单"
          className="flex h-9 min-h-9 w-9 items-center justify-center text-[var(--dim)] transition active:scale-95"
          onClick={() =>
            closeForm(() => {
              if (editingId !== null) {
                setSelected(null);
                priceTouchedRef.current = false;
                setForm(emptyForm());
                setSellLimit(null);
              }
              setEditingId(null);
            })
          }
        >
          <X size={18} />
        </button>
      </div>
    </div>

    {/* 手动抽屉展开约 85% 视口高，字段打开即见；AI 贴合内容高。
        键盘弹出整框上移贴键盘；提交按钮在滚动区外吸底，不遮挡字段 */}
    <div
      data-drawer-scroll
      className={`min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] ${
        editingId === null && entryMode === "ai" ? "" : "pb-4"
      }`}
    >
    {/* AI 模式：只显示一句话输入 + 预览卡，手动字段一律不出现；
        切到手动时面板隐藏保留已输入文字，切回不丢 */}
    {editingId === null && (
      <div id="quick-panel-wrap" className={entryMode === "ai" ? "entry-panel-in" : "hidden"}>
        <QuickTradePanel
          trades={trades}
          focusNonce={focusNonce}
          resetNonce={quickResetNonce}
          inputTabIndex={entryOpen && entryMode === "ai" ? 0 : -1}
          saving={saveQuick.isPending}
          saveError={quickSaveError}
          onSave={(resolvedList) =>
            saveQuick.mutate({ list: resolvedList, session: entrySessionRef.current })
          }
          onToManual={quickToManual}
          onContentChange={() => drawerMeasureRef.current?.()}
          pendingImageFiles={pendingImageFiles}
          onPendingImageFilesConsumed={() => setPendingImageFiles(null)}
          pendingText={pendingQuickText}
          onPendingTextConsumed={() => setPendingQuickText(null)}
          onTextChange={setQuickHasText}
        />
        {notice && (
          <p role="status" className="mt-1 text-xs text-[var(--dim)]">
            {notice}
          </p>
        )}
      </div>
    )}

    {showForm && (editingId !== null || entryMode === "manual") && (
    <div className="entry-panel-in">
    <div className="grid grid-cols-2 gap-2">
      <MarketPicker value={form.market} onChange={(m) => {
        if (selected && selected.market !== m) {
          setSelected(null);
          priceTouchedRef.current = false;
          set({ market: m, symbol: "", name: "", price: "" });
          setNotice("已切换市场，请重新选择标的。");
        } else set({ market: m });
      }} ariaLabel="交易市场" />
      <div className="flex rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-0.5" role="group" aria-label="买入或卖出">
        {(
          [
            ["buy", "买入"],
            ["sell", "卖出"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={form.side === key}
            onClick={() => set({ side: key })}
            className={`flex-1 rounded-md px-2 py-1.5 text-sm font-medium ${
              form.side === key
                ? key === "buy"
                  ? "bg-[var(--up)] text-white"
                  : "bg-[var(--down)] text-white"
                : "text-[var(--dim)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>

    <div className="mt-3">
      <SymbolSearch
        id="trade-symbol"
        label="标的（输入代码 / 名称 / 拼音联动查询）*"
        value={form.symbol}
        onChange={(v) => {
          set({ symbol: v });
          if (selected && v.trim().toUpperCase() !== selected.symbol) setSelected(null);
        }}
        onSelect={pickSymbol}
        onEnrich={enrichSymbol}
        knownSymbols={knownCandidates(trades)}
        placeholder="如 腾讯、00700、515450、红利低波、VOO、txkg"
      />
      {selected && <SelectedChip c={selected} extra="名称、市场、货币已自动带入" />}
    </div>

    <div className="mt-3 grid grid-cols-2 gap-3">
      <div>
        <label className={labelCls} htmlFor="trade-name">股票名称（选中后自动带入，可改）</label>
        <input
          {...FIELDS.addTrade.name}
          id="trade-name"
          value={form.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="如 贵州茅台"
          className={inputCls}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-price">成交价（{MARKETS[form.market].currency}）*</label>
        <input
          id="trade-price"
          value={form.price}
          onChange={(e) => {
            priceTouchedRef.current = true;
            set({ price: e.target.value });
          }}
          placeholder="0.00"
          inputMode="decimal"
          className={`${inputCls} font-mono tabular-nums`}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-quantity">数量（股）*</label>
        <input
          id="trade-quantity"
          value={form.quantity}
          onChange={(e) => set({ quantity: e.target.value })}
          placeholder={form.market === "A" ? "100 的整数倍" : "股数"}
          inputMode="decimal"
          className={`${inputCls} font-mono tabular-nums`}
        />
        {activeSellLimit && (
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="whitespace-nowrap text-xs tabular-nums text-[var(--dim)]">
              当前持仓 {fmtNum(activeSellLimit.quantity, 4)} 股
            </span>
            <button
              type="button"
              aria-label="全部清仓，填满持仓股数"
              className="min-h-8 shrink-0 whitespace-nowrap rounded-full bg-[#173763]/[0.08] px-3 text-xs font-medium text-[#173763] transition active:scale-[0.97] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]"
              onClick={() => set({ quantity: String(activeSellLimit.quantity) })}
            >
              全部清仓
            </button>
          </div>
        )}
        {activeSellLimit && qtyNum !== null && qtyNum > activeSellLimit.quantity + 1e-9 && (
          <p role="alert" className="mt-1 text-xs text-[var(--warn)]">
            超过当前持仓 {fmtNum(activeSellLimit.quantity, 4)} 股，请改小数量。
          </p>
        )}
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-fee">费用（佣金+税费）</label>
        <input
          id="trade-fee"
          value={form.fee}
          onChange={(e) => set({ fee: e.target.value })}
          placeholder="0"
          inputMode="decimal"
          className={`${inputCls} font-mono tabular-nums`}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-date">交易日期 *</label>
        <input
          id="trade-date"
          type="date"
          value={form.tradeDate}
          onChange={(e) => set({ tradeDate: e.target.value })}
          className={`${inputCls} font-mono`}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-strategy">策略标签</label>
        <input
          {...FIELDS.addTrade.strategy}
          id="trade-strategy"
          value={form.strategy}
          onChange={(e) => set({ strategy: e.target.value })}
          placeholder="如 趋势突破"
          list="strategy-suggestions"
          className={inputCls}
        />
        <datalist id="strategy-suggestions">
          {STRATEGY_SUGGESTIONS.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </div>
      <div>
        <label className={labelCls} htmlFor="trade-emotion">当时情绪</label>
        <select
          id="trade-emotion"
          value={form.emotion}
          onChange={(e) => set({ emotion: e.target.value })}
          className={inputCls}
        >
          <option value="">未记录</option>
          {EMOTIONS.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      </div>
    </div>

    <div className="mt-3">
      <label className={labelCls} htmlFor="trade-reason">交易理由（入场/离场依据、止损位）</label>
      <textarea
        {...FIELDS.addTrade.reason}
        id="trade-reason"
        value={form.reason}
        onChange={(e) => set({ reason: e.target.value })}
        placeholder="如：放量突破前高回踩确认，止损设在突破位下方 3%，目标前高上方一倍波幅。"
        rows={3}
        className={inputCls}
      />
    </div>

    {lotWarning && <p className="mt-2 text-xs text-[var(--warn)]">{lotWarning}</p>}
    {amount > 0 && (
      <p className="mt-2 text-sm text-[var(--dim)]">
        成交金额约{" "}
        <span className="font-mono font-medium text-[var(--text)] tabular-nums">
          {fmtMoney(amount, form.market)}
        </span>
        {parseNum(form.fee) ? `，含费用 ${fmtMoney(parseNum(form.fee) ?? 0, form.market)}` : ""}
      </p>
    )}
    {formError && (
      <p role="alert" className="mt-2 text-sm text-[var(--warn)]">
        {formError}
      </p>
    )}
    </div>
    )}
    </div>

    {showForm && (editingId !== null || entryMode === "manual") && (
      <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] pt-3">
        <button type="submit" className={`${btnPrimary} w-full`} disabled={save.isPending}>
          {save.isPending ? "保存中…" : editingId !== null ? "保存修改" : `记录这笔${form.side === "buy" ? "买入" : "卖出"}`}
        </button>
        {notice && (
          <p role="status" className="mt-2 text-xs text-[var(--dim)]">
            {notice}
          </p>
        )}
      </div>
    )}
      </form>
        </div>
      </div>

      <div className="mb-3 flex items-center justify-between px-1">
        <h2 className="text-sm font-semibold">
          交易记录
          <span className="ml-1.5 text-xs font-normal text-[var(--dim)]">共 {trades.length} 笔</span>
        </h2>
      </div>

      {notice && !showForm && (
        <p role="status" className="mb-2 px-1 text-xs text-[var(--dim)]">
          {notice}
        </p>
      )}
      <section aria-label="交易记录列表" className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3.5 pb-2 pt-3.5">
        <div className="relative">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜代码、名称或策略"
            aria-label="搜索交易记录"
            disabled={showForm}
            className={`${inputCls} rounded-full py-1.5 pl-9`}
          />
        </div>
        <div className="mt-2.5 flex items-stretch gap-2">
          <div className="flex flex-[1.45] rounded-full bg-[var(--surface-alt)] p-0.5" role="group" aria-label="按市场筛选">
            {([["all", "全部"], ...MARKET_KEYS.map((m) => [m, MARKETS[m].label] as const)] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={filterMarket === v}
                onClick={() => setFilterMarket(v as "all" | Market)}
                className={`min-h-8 flex-1 whitespace-nowrap rounded-full px-1 text-[12.5px] transition active:scale-[0.97] ${
                  filterMarket === v
                    ? "bg-[#173763] font-medium text-white shadow-sm dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                    : "text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex flex-1 rounded-full bg-[var(--surface-alt)] p-0.5" role="group" aria-label="按买入卖出筛选">
            {([["all", "全部"], ["buy", "买入"], ["sell", "卖出"]] as const).map(([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={filterSide === v}
                onClick={() => setFilterSide(v)}
                className={`min-h-8 flex-1 whitespace-nowrap rounded-full px-1 text-[12.5px] transition active:scale-[0.97] ${
                  filterSide === v
                    ? "bg-[#173763] font-medium text-white shadow-sm dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                    : "text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {trades.length === 0 ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">
            还没有交易记录。用底部输入条说一句，或点「手动」记下第一笔，持仓、盈亏和胜率都会自动算出来。
          </p>
        ) : filtered.length === 0 ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">没有符合筛选条件的记录，换个关键词或市场试试。</p>
        ) : (
          <div className="mt-1">
            {grouped.map((g) => (
              <div key={g.date}>
                <div className="sticky top-[60px] z-10 -mx-3.5 flex items-baseline justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)]/95 px-3.5 pb-1.5 pt-3 backdrop-blur">
                  <span className="text-[13px] font-semibold tabular-nums">
                    {g.date}
                    <span className="ml-1.5 text-[11px] font-normal text-[var(--dim)]">
                      {["周日", "周一", "周二", "周三", "周四", "周五", "周六"][new Date(`${g.date}T00:00:00`).getDay()] ?? ""} · {g.rows.length} 笔
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--dim)]">
                    净额{" "}
                    {[...g.netByMarket.entries()]
                      .map(([m, v]) => fmtMoney(v, m, true))
                      .join(" · ")}
                  </span>
                </div>
                <ul className="divide-y divide-[var(--border)]/70">
                  {g.rows.map((t) => {
                    const realized = t.side === "sell" ? realizedByTrade.get(t.id) : undefined;
                    return (
                      <li key={t.id}>
                        <SwipeDeleteRow
                          id={t.id}
                          openId={swipeOpenId}
                          setOpenId={setSwipeOpenId}
                          deleteLabel={`左滑删除 ${t.symbol} 这笔记录`}
                          onDelete={() => {
                            setUndoTrade(t);
                            remove.mutate({ id: t.id, viaSwipe: true });
                          }}
                        >
                          <div className="flex items-start py-2.5">
                            <button
                              type="button"
                              aria-label={`编辑 ${t.symbol} 这笔记录`}
                              className="block min-h-0 min-w-0 flex-1 text-left transition active:scale-[0.995]"
                              onClick={() => startEdit(t)}
                            >
                              <span className="flex items-center gap-2">
                                <span
                                  className={`shrink-0 text-base font-semibold leading-[22px] ${
                                    t.side === "buy" ? "text-[var(--up)]" : "text-[var(--down)]"
                                  }`}
                                >
                                  {t.side === "buy" ? "买入" : "卖出"}
                                </span>
                                <span className="min-w-0 truncate text-[14.5px] font-semibold leading-5">
                                  {t.name || t.symbol}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--dim)]">
                                  {t.symbol} · {MARKETS[t.market].label}
                                </span>
                                {(t.strategy || t.emotion || t.reason) && (
                                  <span className="min-w-0 flex-1 truncate text-[11px] leading-4 text-[var(--dim)]">
                                    {[t.strategy, t.emotion && `情绪 · ${t.emotion}`, t.reason]
                                      .filter(Boolean)
                                      .join("　")}
                                  </span>
                                )}
                                <Pencil size={13} aria-hidden className="shrink-0 text-[#9aa1ad]" />
                                {realized !== undefined && (
                                  <span
                                    className={`ml-auto shrink-0 font-mono text-[15px] font-semibold leading-5 tabular-nums ${pnlClass(realized)}`}
                                  >
                                    {fmtMoney(realized, t.market, true)}
                                  </span>
                                )}
                              </span>
                              <TradeGridLines
                                side={t.side}
                                price={t.price}
                                quantity={t.quantity}
                                fee={t.fee}
                                market={t.market}
                              />
                            </button>
                            {confirmDeleteId === t.id ? (
                              <button
                                type="button"
                                data-keep-confirm
                                className="ml-1 shrink-0 rounded-lg bg-[var(--up)] px-2 py-1 text-xs font-medium text-white"
                                onClick={() => remove.mutate({ id: t.id })}
                                disabled={remove.isPending}
                              >
                                确认删除
                              </button>
                            ) : (
                              <button
                                type="button"
                                data-keep-confirm
                                aria-label={`删除 ${t.symbol} 这笔记录`}
                                className="-mr-1 hidden shrink-0 p-1.5 text-[var(--dim)] sm:block"
                                onClick={() => setConfirmDeleteId(t.id)}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </SwipeDeleteRow>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
      {undoTrade && (
        <UndoToast
          key={`del-${undoTrade.id}`}
          message={`已删除 ${undoTrade.name || undoTrade.symbol} 这笔记录`}
          onUndo={() => {
            if (undoLockRef.current || undoDeleteTrade.isPending) return;
            undoLockRef.current = true;
            undoDeleteTrade.mutate(undoTrade, {
              onSettled: () => {
                undoLockRef.current = false;
              },
            });
          }}
          onDismiss={() => setUndoTrade(null)}
        />
      )}
      {quickSaved && (
        <UndoToast
          key={`quick-${quickSaved.ids.join("-")}`}
          message={quickSaved.label}
          onUndo={() => {
            if (undoLockRef.current || undoQuickSave.isPending) return;
            undoLockRef.current = true;
            undoQuickSave.mutate(quickSaved.ids);
          }}
          onDismiss={() => setQuickSaved(null)}
        />
      )}
    </div>
  );
}

/* ---------- 交易计划：点持仓打开详情抽屉 ----------
   每只标的（市场+代码）一份用户自设计划：仓位上限、止盈档、下跌
   加仓阶梯、止损风控、持有逻辑。详情对照自动刷新的现价显示进度、
   阶梯触发状态与加满模拟；不预填任何数值建议。清仓后计划保留。 */

type Plan = State["plans"][number];
type PlanStatus = Plan["status"];
const PLAN_STATUS_LABEL: Record<PlanStatus, string> = {
  active: "进行中",
  done: "已完成",
  abandoned: "已放弃",
};

function fmtPrice(v: number): string {
  return fmtNum(v, v < 10 ? 3 : v < 100 ? 3 : 2);
}

function planBadge(
  plan: Plan | undefined,
  price: number | undefined,
): { text: string; tone: "alert" | "navy" | "dim" } | null {
  if (!plan) return null;
  if (plan.status !== "active") return { text: `计划 · ${PLAN_STATUS_LABEL[plan.status]}`, tone: "dim" };
  if (price !== undefined) {
    if (plan.addSteps.some((s) => !s.executed && price <= s.triggerPrice))
      return { text: "已触发加仓档", tone: "alert" };
    if (plan.takeProfits.some((s) => !s.executed && price >= s.price))
      return { text: "已触发减仓档", tone: "alert" };
    if (plan.stopPrice !== null && price <= plan.stopPrice)
      return { text: "已触及止损价", tone: "alert" };
    const nextAdd = plan.addSteps
      .filter((s) => !s.executed && s.triggerPrice < price)
      .sort((a, b) => b.triggerPrice - a.triggerPrice)[0];
    const nextTp = plan.takeProfits
      .filter((s) => !s.executed && s.price > price)
      .sort((a, b) => a.price - b.price)[0];
    const addPct = nextAdd ? ((nextAdd.triggerPrice - price) / price) * 100 : null;
    const tpPct = nextTp ? ((nextTp.price - price) / price) * 100 : null;
    // 加仓/减仓哪边离现价更近，徽标就报哪边
    if (addPct !== null && (tpPct === null || Math.abs(addPct) <= Math.abs(tpPct)))
      return { text: `计划 · 距加仓 ${addPct.toFixed(1)}%`, tone: "navy" };
    if (tpPct !== null) return { text: `计划 · 距减仓 +${tpPct.toFixed(1)}%`, tone: "navy" };
  }
  return { text: "计划 · 进行中", tone: "navy" };
}

function effectiveCapAmount(plan: Plan, calcDefaults: State["calcDefaults"]): number | null {
  if (plan.maxAmount !== null) return plan.maxAmount;
  const capital = plan.totalCapital ?? calcDefaults[plan.market]?.capital ?? null;
  if (plan.maxPct !== null && capital !== null && capital > 0) return (capital * plan.maxPct) / 100;
  return null;
}

function stepShares(
  step: { triggerPrice: number; shares: number | null; amount: number | null },
  lot: number,
): number | null {
  if (step.shares !== null) return step.shares;
  if (step.amount !== null && step.triggerPrice > 0)
    return Math.max(0, Math.floor(step.amount / step.triggerPrice / lot) * lot);
  return null;
}

function planPayload(plan: Plan, patch: Partial<Plan>) {
  const p = { ...plan, ...patch };
  return {
    market: p.market,
    symbol: p.symbol,
    name: p.name,
    maxAmount: p.maxAmount,
    maxShares: p.maxShares,
    maxPct: p.maxPct,
    totalCapital: p.totalCapital,
    stopPrice: p.stopPrice,
    maxLossAmount: p.maxLossAmount,
    maxLossPct: p.maxLossPct,
    stopNote: p.stopNote,
    logic: p.logic,
    status: p.status,
    takeProfits: p.takeProfits,
    addSteps: p.addSteps,
    alertEnabled: p.alertEnabled,
    stopAlertedAt: p.stopAlertedAt,
    stopAlertFailCount: p.stopAlertFailCount,
  };
}

const newStepId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const numStr = (v: number | null) => (v === null ? "" : String(v));
const roundTo = (v: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

interface TpDraft {
  id: string;
  price: string;
  reducePct: string;
  reduceShares: string;
  executed: boolean;
  executedDate: string | null;
  executedTradeId: number | null;
  executedPrice: number | null;
  executedShares: number | null;
  alertedAt: string | null;
  alertFailCount: number;
}
interface AddDraft {
  id: string;
  triggerPrice: string;
  dropPct: string;
  shares: string;
  amount: string;
  executed: boolean;
  executedDate: string | null;
  executedTradeId: number | null;
  executedPrice: number | null;
  executedShares: number | null;
  alertedAt: string | null;
  alertFailCount: number;
}
interface PlanDraft {
  status: PlanStatus;
  maxAmount: string;
  maxShares: string;
  maxPct: string;
  totalCapital: string;
  stopPrice: string;
  maxLossAmount: string;
  maxLossPct: string;
  stopNote: string;
  logic: string;
  takeProfits: TpDraft[];
  addSteps: AddDraft[];
}

function draftFromPlan(plan: Plan | undefined, holding: Holding): PlanDraft {
  const dropOf = (trigger: number) =>
    holding.avgCost > 0 ? String(roundTo(((holding.avgCost - trigger) / holding.avgCost) * 100, 2)) : "";
  return {
    status: plan?.status ?? "active",
    maxAmount: numStr(plan?.maxAmount ?? null),
    maxShares: numStr(plan?.maxShares ?? null),
    maxPct: numStr(plan?.maxPct ?? null),
    totalCapital: numStr(plan?.totalCapital ?? null),
    stopPrice: numStr(plan?.stopPrice ?? null),
    maxLossAmount: numStr(plan?.maxLossAmount ?? null),
    maxLossPct: numStr(plan?.maxLossPct ?? null),
    stopNote: plan?.stopNote ?? "",
    logic: plan?.logic ?? "",
    takeProfits: (plan?.takeProfits ?? []).map((s) => ({
      id: s.id,
      price: String(s.price),
      reducePct: numStr(s.reducePct),
      reduceShares: numStr(s.reduceShares),
      executed: s.executed,
      executedDate: s.executedDate,
      executedTradeId: s.executedTradeId,
      executedPrice: s.executedPrice,
      executedShares: s.executedShares,
      alertedAt: s.alertedAt,
      alertFailCount: s.alertFailCount,
    })),
    addSteps: (plan?.addSteps ?? []).map((s) => ({
      id: s.id,
      triggerPrice: String(s.triggerPrice),
      dropPct: dropOf(s.triggerPrice),
      shares: numStr(s.shares),
      amount: numStr(s.amount),
      executed: s.executed,
      executedDate: s.executedDate,
      executedTradeId: s.executedTradeId,
      executedPrice: s.executedPrice,
      executedShares: s.executedShares,
      alertedAt: s.alertedAt,
      alertFailCount: s.alertFailCount,
    })),
  };
}

/** 计划详情里一档的展示模型：减仓（tp）与加仓（add）共用行渲染。 */
interface StepView {
  kind: "tp" | "add";
  id: string;
  title: string;
  planPrice: number;
  detail: string;
  tradeQty: number | null;
  executed: boolean;
  executedDate: string | null;
  executedTradeId: number | null;
  executedPrice: number | null;
  executedShares: number | null;
  triggered: boolean;
  isNext: boolean;
  alertedAt: string | null;
  alertFailCount: number;
}

/* ---------- 投资画像：六分类 + 五问（每只股票/基金一份） ----------
   按市场+代码服务端持久化，清仓保留、重买自动关联；不替用户定类、
   不预填内容，空字段淡色引导，点任意一项即可编辑，乐观更新保存。 */

type SymbolProfile = State["profiles"][number];
type Dividend = State["dividends"][number];
type ProfileCategory = NonNullable<SymbolProfile["category"]>;
type GrowthSpeed = NonNullable<SymbolProfile["growthSpeed"]>;
type UnderstandLevel = NonNullable<SymbolProfile["understandLevel"]>;
type ProfilePayload = Omit<SymbolProfile, "id" | "createdAt" | "updatedAt">;
type ProfileTextKey = "whatBuy" | "whyBuy" | "howEarn" | "growthNote";

const PROFILE_CATEGORIES: { key: ProfileCategory; label: string; hint: string }[] = [
  { key: "slow_growth", label: "缓慢增长型", hint: "增速慢、靠股息" },
  { key: "stable_growth", label: "稳定增长型", hint: "稳健中速、抗跌" },
  { key: "fast_growth", label: "快速增长型", hint: "高增速小盘成长" },
  { key: "cyclical", label: "周期性", hint: "随经济/商品周期起伏" },
  { key: "turnaround", label: "困境反转型", hint: "困境中待反转" },
  { key: "asset_rich", label: "资产富余型", hint: "资产价值被低估" },
];

function profileCategoryLabel(category: SymbolProfile["category"]): string | null {
  return PROFILE_CATEGORIES.find((c) => c.key === category)?.label ?? null;
}

const PROFILE_TEXT_QUESTIONS: {
  key: "whatBuy" | "whyBuy" | "howEarn";
  label: string;
  guide: string;
  placeholder: string;
  field: typeof FIELDS.saveSymbolProfile.whatBuy;
}[] = [
  {
    key: "whatBuy",
    label: "买的是什么",
    guide: "还没写：一句话说清它是什么？",
    placeholder: "一句话说清：它卖什么、给谁，或这只基金装的是什么",
    field: FIELDS.saveSymbolProfile.whatBuy,
  },
  {
    key: "whyBuy",
    label: "为什么买",
    guide: "还没写：为什么买它？",
    placeholder: "买入逻辑：便宜、成长、股息，还是组合里缺这一块？",
    field: FIELDS.saveSymbolProfile.whyBuy,
  },
  {
    key: "howEarn",
    label: "靠什么赚钱",
    guide: "还没写：它靠什么赚钱？",
    placeholder: "盈利来源：卖产品、收租、利息、股息，还是资产增值？",
    field: FIELDS.saveSymbolProfile.howEarn,
  },
];

/** 画像/笔记共用保存：乐观更新本地缓存，失败回滚并提示。 */
function useSaveSymbolProfile(holding: Holding, profile: SymbolProfile | undefined) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");

  const currentPayload = (): ProfilePayload => {
    const latest =
      queryClient
        .getQueryData<State>(["state"])
        ?.profiles.find((p) => p.market === holding.market && p.symbol === holding.symbol) ??
      profile;
    return {
      market: holding.market,
      symbol: holding.symbol,
      name: holding.name || latest?.name || "",
      category: latest?.category ?? null,
      whatBuy: latest?.whatBuy ?? "",
      whyBuy: latest?.whyBuy ?? "",
      howEarn: latest?.howEarn ?? "",
      growthSpeed: latest?.growthSpeed ?? null,
      growthNote: latest?.growthNote ?? "",
      understandLevel: latest?.understandLevel ?? null,
      note: latest?.note ?? "",
    };
  };

  const save = useMutation({
    mutationFn: (payload: ProfilePayload) => api.saveSymbolProfile(payload),
    // 乐观更新：点选/保存瞬间先改本地，失败回滚并提示
    onMutate: async (payload) => {
      setError("");
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const previous = queryClient.getQueryData<State>(["state"]);
      const now = new Date().toISOString();
      queryClient.setQueryData<State>(["state"], (old) => {
        if (!old) return old;
        const existing = old.profiles.find(
          (p) => p.market === payload.market && p.symbol === payload.symbol,
        );
        const next: SymbolProfile = {
          ...payload,
          id: existing?.id ?? -1,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        return {
          ...old,
          profiles: [
            ...old.profiles.filter(
              (p) => !(p.market === payload.market && p.symbol === payload.symbol),
            ),
            next,
          ],
        };
      });
      return { previous };
    },
    onError: (e, _payload, context) => {
      if (context?.previous) queryClient.setQueryData(["state"], context.previous);
      setError(`画像保存失败：${e.message}`);
    },
  });

  const patch = (p: Partial<ProfilePayload>) => save.mutate({ ...currentPayload(), ...p });

  return { patch, isPending: save.isPending, error };
}

function SymbolProfileSection({
  holding,
  profile,
}: {
  holding: Holding;
  profile: SymbolProfile | undefined;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState<ProfileTextKey | null>(null);
  const [draft, setDraft] = useState("");
  const { patch, isPending: savePending, error } = useSaveSymbolProfile(holding, profile);

  const startEdit = (key: ProfileTextKey, value: string) => {
    setEditing(key);
    setDraft(value);
  };
  const commitEdit = () => {
    if (!editing) return;
    patch({ [editing]: draft.trim() } as Partial<ProfilePayload>);
    setEditing(null);
  };

  const category = PROFILE_CATEGORIES.find((c) => c.key === profile?.category);
  const filledCount =
    (profile?.category ? 1 : 0) +
    (profile?.whatBuy ? 1 : 0) +
    (profile?.whyBuy ? 1 : 0) +
    (profile?.howEarn ? 1 : 0) +
    (profile?.growthSpeed ? 1 : 0) +
    (profile?.understandLevel ? 1 : 0);

  /* 画像区配色与全页一致：白/灰卡 + 深海军蓝选中态。 */
  const plainCard = plainCardCls;
  const navyBtn =
    "bg-[#173763] font-medium text-[#ffffff] transition active:scale-[0.97]";
  const navyOutlineBtn =
    "font-medium text-[#173763] ring-1 ring-inset ring-[#173763]/35 transition active:scale-[0.97] dark:text-[#a9c4e8]";

  const renderEditor = (
    key: ProfileTextKey,
    label: string,
    field: typeof FIELDS.saveSymbolProfile.whatBuy,
    placeholder: string,
    rows: number,
  ) => (
    <div className="min-w-0 flex-1">
      <label className={labelCls} htmlFor={`profile-${holding.key}-${key}`}>
        {label}
      </label>
      <textarea
        {...field}
        id={`profile-${holding.key}-${key}`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        rows={rows}
        autoFocus
        className={`${inputCls} resize-none leading-6`}
      />
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          className={`${btnGhost} min-h-9 rounded-full px-4`}
          onClick={() => setEditing(null)}
        >
          取消
        </button>
        <button
          type="button"
          className={`min-h-9 rounded-full px-5 text-sm ${navyBtn}`}
          onClick={commitEdit}
        >
          保存
        </button>
      </div>
    </div>
  );

  const ringR = 17;
  const ringC = 2 * Math.PI * ringR;
  const growthScale: { key: GrowthSpeed; label: string }[] = [
    { key: "slow", label: "慢" },
    { key: "steady", label: "稳" },
    { key: "cyclical", label: "周期波动" },
    { key: "fast", label: "快" },
  ];
  const understandScale: { key: UnderstandLevel; label: string; selectedCls: string }[] = [
    {
      key: "dont_know",
      label: "不懂",
      selectedCls:
        "bg-[#f6e3e0] font-semibold text-[#a63a2e] ring-[#d8a49c] dark:bg-[#3a2320] dark:text-[#e8a79c] dark:ring-[#6e4038]",
    },
    {
      key: "partial",
      label: "半懂",
      selectedCls:
        "bg-[#eef3fa] font-semibold text-[#173763] ring-[#b9cbe4] dark:bg-[#1c2a42] dark:text-[#a9c4e8] dark:ring-[#33415c]",
    },
    {
      key: "know",
      label: "懂",
      selectedCls:
        "bg-[#e2efe4] font-semibold text-[#2e6b45] ring-[#a3c6ab] dark:bg-[#1d2f23] dark:text-[#9fd0ae] dark:ring-[#3d5c47]",
    },
  ];
  const numerals = ["壹", "贰", "叁"];

  return (
    <section aria-label="投资画像" className="space-y-3">
      {/* 画像总览：分类大字 + 完整度环；更换展开六分类网格 */}
      <div className={`${plainCard} relative overflow-hidden px-4 py-3.5`}>
        {pickerOpen ? (
          <div>
            <p className="text-[13px] font-semibold tracking-wide text-[#173763] dark:text-[#a9c4e8]">
              选一类 · 六分类
            </p>
            <div className="mt-2 grid grid-cols-3 gap-2" role="group" aria-label="选择股票分类">
              {PROFILE_CATEGORIES.map((c) => {
                const selected = profile?.category === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    aria-pressed={selected}
                    aria-label={`${c.label}：${c.hint}`}
                    className={`relative rounded-xl px-3 py-2.5 text-left transition active:scale-[0.98] ${
                      selected
                        ? "bg-[#eef3fa] ring-2 ring-inset ring-[#173763] dark:bg-[#1c2a42]"
                        : "bg-white/70 ring-1 ring-inset ring-[#e6e7ea] dark:bg-white/[0.04] dark:ring-[#262a33]"
                    }`}
                    onClick={() => {
                      patch({ category: c.key });
                      setPickerOpen(false);
                    }}
                  >
                    {selected && (
                      <span className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-[#173763] text-[#ffffff]">
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                    <span className="block pr-4 text-sm font-semibold leading-tight">
                      {c.label}
                    </span>
                    <span className="mt-1 block text-xs leading-snug text-[var(--dim)]">
                      {c.hint}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="mt-1.5 flex items-center justify-between">
              {category ? (
                <button
                  type="button"
                  className="min-h-10 px-1 text-sm text-[var(--dim)]"
                  onClick={() => {
                    patch({ category: null });
                    setPickerOpen(false);
                  }}
                >
                  清除分类
                </button>
              ) : (
                <span className="text-xs text-[var(--dim)]">基金 / ETF 同样可选这六类</span>
              )}
              <button
                type="button"
                className="min-h-10 px-1 text-sm font-medium text-[#173763] dark:text-[#a9c4e8]"
                onClick={() => setPickerOpen(false)}
              >
                收起
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold tracking-[0.18em] text-[#173763] dark:text-[#a9c4e8]">
                投资画像
              </p>
              <p
                style={serifFont}
                className="mt-1 truncate text-[25px] font-semibold leading-tight"
              >
                {category ? category.label : "未分类"}
              </p>
              <p className="mt-1 truncate text-[13px] text-[var(--dim)]">
                {category
                  ? category.hint
                  : "六类选一类，点右侧「去选」"}
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-center gap-1">
              <div
                className="relative h-12 w-12"
                role="status"
                aria-label={`画像完整度，已填 ${filledCount}/6`}
              >
                <svg viewBox="0 0 44 44" className="h-12 w-12 -rotate-90" aria-hidden>
                  <circle
                    cx="22"
                    cy="22"
                    r={ringR}
                    fill="none"
                    strokeWidth="3.5"
                    className="stroke-[#e6e7ea] dark:stroke-[#262a33]"
                  />
                  <circle
                    cx="22"
                    cy="22"
                    r={ringR}
                    fill="none"
                    stroke="#2f5b9a"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    strokeDasharray={ringC}
                    strokeDashoffset={ringC * (1 - filledCount / 6)}
                    className="transition-[stroke-dashoffset] duration-500"
                  />
                </svg>
                <span className="absolute inset-0 flex items-center justify-center font-mono text-xs font-semibold tabular-nums">
                  {savePending ? "…" : `${filledCount}/6`}
                </span>
              </div>
              <button
                type="button"
                aria-label={category ? "更换分类" : "选择投资分类（未分类）"}
                className={`min-h-8 rounded-full px-3 text-xs ${navyOutlineBtn}`}
                onClick={() => setPickerOpen(true)}
              >
                {category ? "更换" : "去选"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 五问前三问：紧凑横卡 */}
      {PROFILE_TEXT_QUESTIONS.map((q, i) => {
        const value = profile?.[q.key] ?? "";
        return (
          <div key={q.key} className={`${plainCard} flex items-start gap-3 px-4 py-3`}>
            <span
              aria-hidden
              style={serifFont}
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#eef3fa] text-[13px] font-semibold text-[#173763] dark:bg-[#1c2a42] dark:text-[#a9c4e8]"
            >
              {numerals[i]}
            </span>
            {editing === q.key ? (
              renderEditor(q.key, q.label, q.field, q.placeholder, 2)
            ) : (
              <button
                type="button"
                aria-label={`编辑：${q.label}`}
                className="flex min-w-0 flex-1 items-start gap-2 text-left"
                onClick={() => startEdit(q.key, value)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-semibold tracking-wide text-[#173763] dark:text-[#a9c4e8]">
                    {q.label}
                  </span>
                  {value ? (
                    <span className="mt-1 line-clamp-2 block whitespace-pre-wrap text-[15px] leading-snug">
                      {value}
                    </span>
                  ) : (
                    <span className="mt-1 block truncate text-sm leading-snug text-[var(--dim)]/80">
                      {q.guide}
                    </span>
                  )}
                </span>
                {value ? (
                  <Pencil size={14} className="mt-1 shrink-0 text-[var(--dim)]/60" />
                ) : (
                  <span
                    className={`mt-0.5 shrink-0 rounded-full px-3 py-1.5 text-xs ${navyBtn}`}
                  >
                    去写
                  </span>
                )}
              </button>
            )}
          </div>
        );
      })}

      {/* 增长刻度 + 懂不懂：并排两张小卡 */}
      <div className="grid grid-cols-2 items-stretch gap-3">
        <div className={`${plainCard} px-3.5 py-3`}>
          <p className="text-[13px] font-semibold tracking-wide text-[#173763] dark:text-[#a9c4e8]">
            增长快不快
          </p>
          <div className="relative mt-2" role="group" aria-label="增长快不快">
            <span
              aria-hidden
              className="absolute inset-x-3 top-[7px] h-px bg-[#dbe4f0] dark:bg-[#262a33]"
            />
            <div className="relative grid grid-cols-4">
              {growthScale.map((o) => {
                const selected = profile?.growthSpeed === o.key;
                return (
                  <button
                    key={o.key}
                    type="button"
                    aria-pressed={selected}
                    aria-label={`增长：${o.label}`}
                    className="flex min-h-10 flex-col items-center gap-1.5 transition active:scale-95"
                    onClick={() => patch({ growthSpeed: selected ? null : o.key })}
                  >
                    <span
                      aria-hidden
                      className={`rounded-full transition-all ${
                        selected
                          ? "h-[15px] w-[15px] bg-[#173763] ring-4 ring-[#173763]/25"
                          : "mt-[3px] h-[9px] w-[9px] bg-[#c3cedd] dark:bg-[#33415c]"
                      }`}
                    />
                    <span
                      className={`whitespace-nowrap text-xs leading-none ${
                        selected
                          ? "font-semibold text-[#173763] dark:text-[#a9c4e8]"
                          : "text-[var(--dim)]"
                      }`}
                    >
                      {o.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {editing === "growthNote" ? (
            <div className="mt-1.5">
              {renderEditor(
                "growthNote",
                "增长说明（可选）",
                FIELDS.saveSymbolProfile.growthNote,
                "补一句：增速大概多少、靠什么增长？",
                2,
              )}
            </div>
          ) : (
            <button
              type="button"
              aria-label="编辑：增长说明"
              className="mt-1 flex w-full items-center gap-1 text-left"
              onClick={() => startEdit("growthNote", profile?.growthNote ?? "")}
            >
              <span
                className={`min-w-0 flex-1 truncate text-[13px] leading-snug ${
                  profile?.growthNote ? "" : "text-[var(--dim)]/80"
                }`}
              >
                {profile?.growthNote || "补一句增速…"}
              </span>
              <Pencil size={12} className="shrink-0 text-[var(--dim)]/60" />
            </button>
          )}
        </div>

        <div className={`${plainCard} px-3.5 py-3`}>
          <p className="text-[13px] font-semibold tracking-wide text-[#173763] dark:text-[#a9c4e8]">
            懂不懂这个生意
          </p>
          <div className="mt-2 grid grid-cols-3 gap-1.5" role="group" aria-label="懂不懂这个生意">
            {understandScale.map((o) => {
              const selected = profile?.understandLevel === o.key;
              return (
                <button
                  key={o.key}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`懂不懂这个生意：${o.label}`}
                  className={`min-h-10 rounded-full text-sm ring-1 ring-inset transition active:scale-[0.96] ${
                    selected
                      ? o.selectedCls
                      : "bg-white/70 font-medium text-[var(--dim)] ring-[#e6e7ea] dark:bg-white/[0.04] dark:ring-[#262a33]"
                  }`}
                  onClick={() => patch({ understandLevel: selected ? null : o.key })}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
          {profile?.understandLevel === "dont_know" ? (
            <p
              role="alert"
              className="mt-2 flex items-center gap-1.5 text-xs font-medium leading-snug text-[#a63a2e] dark:text-[#e8a79c]"
            >
              <AlertTriangle size={12} className="shrink-0" />
              不懂的生意，先搞懂再加仓。
            </p>
          ) : (
            <p className="mt-2 truncate text-xs leading-snug text-[var(--dim)]/80">
              {profile?.understandLevel === "know"
                ? "懂的生意，才拿得住。"
                : profile?.understandLevel === "partial"
                  ? "半懂，仓位别下重。"
                  : "诚实选一档。"}
            </p>
          )}
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm text-[var(--warn)]">
          {error}
        </p>
      )}
    </section>
  );
}

/* ---------- 个股详情：盈亏总览 / 笔记 / 交易记录（一屏完整显示） ----------
   信息结构参考同花顺个股盈亏页，配色沿用深海军蓝 + 红涨绿跌。
   口径：浮动 =（现价−平均成本）×股数；当日参考 = 股数×（现价−昨收）；
   持股天数含建仓日当天；个股仓位 = 市值 ÷ 该市场全部持仓市值；
   总收益 = 浮动 + 实现 + 分红（税费已计入成本/实现，不重复扣）。 */

type TradeLabel = "建仓" | "买入" | "卖出" | "清仓";

interface SymbolTradeRow {
  trade: Trade;
  label: TradeLabel;
  qtyAfter: number;
  realized: number | null;
  cycleIndex: number;
}

interface SymbolCycle {
  index: number;
  startDate: string;
  endDate: string | null;
  rows: SymbolTradeRow[];
  realized: number;
  fees: number;
}

function analyzeSymbolTrades(
  allTrades: Trade[],
  holding: Holding,
): { rows: SymbolTradeRow[]; cycles: SymbolCycle[]; currentCycle: SymbolCycle | null } {
  const realizedByTrade = new Map<number, number>();
  for (const e of computePositions(allTrades).sellEvents) {
    realizedByTrade.set(e.trade.id, (realizedByTrade.get(e.trade.id) ?? 0) + e.realized);
  }
  const symbolTrades = allTrades
    .filter((t) => t.market === holding.market && t.symbol === holding.symbol)
    .sort((a, b) => (a.tradeDate === b.tradeDate ? a.id - b.id : a.tradeDate < b.tradeDate ? -1 : 1));
  const rows: SymbolTradeRow[] = [];
  const cycles: SymbolCycle[] = [];
  let qty = 0;
  let current: SymbolCycle | null = null;
  for (const t of symbolTrades) {
    const before = qty;
    const after = before + (t.side === "buy" ? t.quantity : -t.quantity);
    if (before === 0 || current === null) {
      current = {
        index: cycles.length + 1,
        startDate: t.tradeDate,
        endDate: null,
        rows: [],
        realized: 0,
        fees: 0,
      };
      cycles.push(current);
    }
    const label: TradeLabel =
      t.side === "buy" && before === 0
        ? "建仓"
        : t.side === "sell" && before > 0 && after === 0
          ? "清仓"
          : t.side === "buy"
            ? "买入"
            : "卖出";
    const realized = realizedByTrade.get(t.id) ?? null;
    const row: SymbolTradeRow = { trade: t, label, qtyAfter: after, realized, cycleIndex: current.index };
    rows.push(row);
    current.rows.push(row);
    current.realized += realized ?? 0;
    current.fees += t.fee;
    qty = after;
    if (after === 0) {
      current.endDate = t.tradeDate;
      current = null;
    } else if (before !== 0 && Math.sign(before) !== Math.sign(after)) {
      // 多空翻转：旧轮次结束，新轮次自这笔起算
      current.endDate = t.tradeDate;
      current = {
        index: cycles.length + 1,
        startDate: t.tradeDate,
        endDate: null,
        rows: [],
        realized: 0,
        fees: 0,
      };
      cycles.push(current);
    }
  }
  return { rows, cycles, currentCycle: qty !== 0 ? current : null };
}

function daysInclusive(startDate: string, endDate: string): number {
  const diff = Math.round(
    (new Date(`${endDate}T00:00:00`).getTime() - new Date(`${startDate}T00:00:00`).getTime()) /
      86_400_000,
  );
  return Math.max(1, diff + 1);
}

const slashDate = (d: string) => d.replaceAll("-", "/");

function SymbolOverview({
  holding,
  quote,
  analysis,
  dividends,
  positionPct,
}: {
  holding: Holding;
  quote: Quote | undefined;
  analysis: ReturnType<typeof analyzeSymbolTrades>;
  dividends: Dividend[];
  positionPct: number | null;
}) {
  const invalidate = useInvalidate();
  const [showDividendForm, setShowDividendForm] = useState(false);
  const [dividendDate, setDividendDate] = useState(todayStr());
  const [dividendAmount, setDividendAmount] = useState("");
  const [dividendNote, setDividendNote] = useState("");
  const [dividendError, setDividendError] = useState("");
  const [confirmDeleteDividendId, setConfirmDeleteDividendId] = useState<number | null>(null);
  useAutoDismiss(confirmDeleteDividendId, () => setConfirmDeleteDividendId(null));
  const [showCaliber, setShowCaliber] = useState(false);
  useAutoDismiss(showCaliber ? "caliber" : null, () => setShowCaliber(false));

  const market = holding.market;
  const price = quote?.currentPrice;
  const qty = holding.quantity;
  const floating = price !== undefined && qty !== 0 ? (price - holding.avgCost) * qty : qty === 0 ? 0 : null;
  const floatingPct =
    floating !== null && qty !== 0 && holding.avgCost > 0
      ? floating / (holding.avgCost * Math.abs(qty))
      : null;
  const prevClose =
    quote?.prevClose ??
    (price !== undefined && quote?.changePct !== null && quote?.changePct !== undefined && quote.changePct > -100
      ? price / (1 + quote.changePct / 100)
      : null);
  const dayPnl =
    price !== undefined && prevClose !== null && qty !== 0 ? qty * (price - prevClose) : null;
  const dayPct =
    quote?.changePct ??
    (price !== undefined && prevClose !== null && prevClose > 0
      ? ((price - prevClose) / prevClose) * 100
      : null);
  const dividendTotal = dividends.reduce((s, d) => s + d.amount, 0);
  const totalPnl = floating !== null ? floating + holding.realized + dividendTotal : null;

  const currentCycle = analysis.currentCycle;
  const lastCycle = analysis.cycles[analysis.cycles.length - 1];
  const rangeText = currentCycle
    ? `${slashDate(currentCycle.startDate)}–至今`
    : lastCycle?.endDate
      ? `${slashDate(lastCycle.startDate)}–${slashDate(lastCycle.endDate)}`
      : "";
  const holdDays = currentCycle
    ? daysInclusive(currentCycle.startDate, todayStr())
    : lastCycle?.endDate
      ? daysInclusive(lastCycle.startDate, lastCycle.endDate)
      : null;

  const addDividend = useMutation({
    mutationFn: () =>
      api.addDividend({
        market,
        symbol: holding.symbol,
        name: holding.name,
        amount: parseNum(dividendAmount) ?? 0,
        dividendDate,
        note: dividendNote.trim(),
      }),
    onSuccess: () => {
      invalidate();
      setShowDividendForm(false);
      setDividendAmount("");
      setDividendNote("");
      setDividendError("");
    },
    onError: (e) => setDividendError(`保存失败：${e.message}`),
  });
  const deleteDividend = useMutation({
    mutationFn: (id: number) => api.deleteDividend({ id }),
    onSuccess: () => {
      invalidate();
      setConfirmDeleteDividendId(null);
    },
    onError: (e) => setDividendError(`删除失败：${e.message}`),
  });

  const submitDividend = () => {
    const amount = parseNum(dividendAmount);
    if (amount === null || amount <= 0) return setDividendError("分红金额要大于 0。");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dividendDate)) return setDividendError("请选择分红日期。");
    setDividendError("");
    addDividend.mutate();
  };

  const metric = (label: string, value: React.ReactNode, extra?: React.ReactNode) => (
    <div className="flex items-baseline justify-between gap-2 py-[5px]">
      <span className="shrink-0 text-[#6b7280] dark:text-[#9aa1ad]">
        {label}
        {extra}
      </span>
      <span className="font-mono font-medium tabular-nums">{value}</span>
    </div>
  );

  return (
    <section
      aria-label="盈亏总览"
      className="rounded-2xl border border-[#e6e7ea] bg-white px-4 py-3.5 dark:border-[#262a33] dark:bg-[#17191f]"
    >
      <div className="grid grid-cols-2">
        <div className="min-w-0 pr-2">
          <p className="flex items-baseline gap-1.5 whitespace-nowrap text-[15px] font-semibold leading-[22px] text-[#171a21] dark:text-[#eceef2]">
            浮动盈亏
            {rangeText && (
              <span className="font-mono text-[10px] font-normal tabular-nums text-[#6b7280] dark:text-[#9aa1ad]">
                {rangeText}
              </span>
            )}
          </p>
          <p
            className={`mt-1 font-mono text-[clamp(22px,7vw,28px)] font-semibold leading-none tracking-tight tabular-nums ${
              floating !== null ? pnlClass(floating) : "text-[var(--dim)]"
            }`}
          >
            {floating !== null ? fmtMoney(floating, market, true) : "—"}
          </p>
          <p className={`mt-1 font-mono text-[13px] leading-[18px] tabular-nums ${floating !== null ? pnlClass(floating) : "text-[var(--dim)]"}`}>
            {qty === 0 ? "已清仓" : fmtPct(floatingPct)}
          </p>
        </div>
        <div className="relative min-w-0 pl-1">
          <p className="flex items-center gap-1 text-[15px] font-semibold leading-[22px] text-[#171a21] dark:text-[#eceef2]">
            当日盈亏参考
            <span className="relative" data-keep-confirm>
              <button
                type="button"
                aria-label="盈亏口径说明"
                aria-expanded={showCaliber}
                className="-my-0.5 flex h-6 w-6 min-h-0 items-center justify-center rounded-full text-[var(--dim)]/80 transition active:scale-95"
                onClick={() => setShowCaliber((v) => !v)}
              >
                <Info size={13} />
              </button>
              {showCaliber && (
                <span
                  role="note"
                  className="absolute right-0 top-7 z-30 block w-64 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-left text-xs leading-relaxed text-[var(--dim)] shadow-[0_16px_40px_-12px_rgba(10,33,66,0.35)]"
                >
                  当日盈亏参考 = 持仓股数 ×（现价 − 昨收{prevClose !== null ? ` ${fmtPrice(prevClose)}` : ""}），未计今日买卖与费用；
                  个股仓位 = 市值 ÷ 该市场全部持仓市值；总收益 = 浮动 + 实现 + 分红，税费已计入成本与实现盈亏，不重复扣。
                </span>
              )}
            </span>
          </p>
          <p
            className={`mt-1 font-mono text-[clamp(22px,7vw,28px)] font-semibold leading-none tracking-tight tabular-nums ${
              dayPnl !== null ? pnlClass(dayPnl) : "text-[var(--dim)]"
            }`}
          >
            {dayPnl !== null ? fmtMoney(dayPnl, market, true) : "—"}
          </p>
          <p className={`mt-1 font-mono text-[13px] leading-[18px] tabular-nums ${dayPnl !== null ? pnlClass(dayPnl) : "text-[var(--dim)]"}`}>
            {qty === 0
              ? "已清仓"
              : dayPnl !== null && dayPct !== null
                ? `${dayPct > 0 ? "+" : ""}${dayPct.toFixed(2)}%`
                : "昨收缺失，暂无法估算"}
          </p>
        </div>
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-x-4 border-t border-[#e6e7ea] pt-1.5 text-[13px] leading-5 dark:border-[#262a33]">
        {metric("持股天数", holdDays !== null ? `${holdDays} 天` : "—")}
        {metric(
          "实现盈亏",
          <span className={pnlClass(holding.realized)}>{fmtMoney(holding.realized, market, true)}</span>,
        )}
        {metric("交易税费", fmtMoney(holding.totalFees, market))}
        {metric("个股仓位", positionPct !== null ? `${positionPct.toFixed(1)}%` : "—")}
        {metric(
          "分红收益",
          fmtMoney(dividendTotal, market),
          <button
            type="button"
            aria-label="记一笔分红"
            aria-expanded={showDividendForm}
            className="ml-1 inline-flex min-h-0 items-center gap-0.5 whitespace-nowrap rounded-full bg-[#f2f3f5] px-1.5 py-0.5 align-middle text-[11px] font-medium leading-4 text-[#334155] transition active:scale-[0.97] dark:bg-[#1f222a] dark:text-[#c3cad4]"
            onClick={() => setShowDividendForm((v) => !v)}
          >
            <Plus size={10} /> 记一笔
          </button>,
        )}
        {metric(
          "总收益",
          totalPnl !== null ? (
            <span className={pnlClass(totalPnl)}>{fmtMoney(totalPnl, market, true)}</span>
          ) : (
            "—"
          ),
        )}
      </div>

      {showDividendForm && (
        <div className="mt-2.5 rounded-xl bg-[#f7f7f8] p-3 ring-1 ring-inset ring-[#e6e7ea] dark:bg-white/[0.04] dark:ring-[#262a33]">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls} htmlFor="dividend-date">分红日期</label>
              <input
                id="dividend-date"
                type="date"
                value={dividendDate}
                onChange={(e) => setDividendDate(e.target.value)}
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="dividend-amount">金额（{MARKETS[market].currency}）</label>
              <input
                {...FIELDS.addDividend.amount}
                id="dividend-amount"
                value={dividendAmount}
                onChange={(e) => setDividendAmount(e.target.value)}
                placeholder="0.00"
                inputMode="decimal"
                className={`${inputCls} font-mono tabular-nums`}
              />
            </div>
          </div>
          <input
            {...FIELDS.addDividend.note}
            value={dividendNote}
            onChange={(e) => setDividendNote(e.target.value)}
            placeholder="备注（可选），如 每股派 0.5 元"
            aria-label="分红备注"
            className={`${inputCls} mt-2`}
          />
          {dividendError && (
            <p role="alert" className="mt-2 text-xs text-[var(--warn)]">{dividendError}</p>
          )}
          <div className="mt-2.5 flex justify-end gap-2">
            <button
              type="button"
              className={`${btnGhost} min-h-9 rounded-full px-4`}
              onClick={() => setShowDividendForm(false)}
            >
              取消
            </button>
            <button
              type="button"
              className={`min-h-9 rounded-full px-5 text-sm font-medium text-white transition active:scale-[0.97] disabled:opacity-40 ${navyBg}`}
              disabled={addDividend.isPending}
              onClick={submitDividend}
            >
              {addDividend.isPending ? "保存中…" : "保存分红"}
            </button>
          </div>
        </div>
      )}

      {dividends.length > 0 && (
        <ul className={`mt-2.5 divide-y divide-[#e6e7ea] border-t dark:divide-[#262a33] ${plainHairline}`}>
          {dividends.map((d) => (
            <li key={d.id} className="flex items-center gap-2 py-1.5 text-[13px]">
              <span className="font-mono text-xs tabular-nums text-[var(--dim)]">{d.dividendDate}</span>
              <span className="min-w-0 flex-1 truncate text-[var(--dim)]">{d.note || "分红"}</span>
              <span className="font-mono font-medium tabular-nums">{fmtMoney(d.amount, market)}</span>
              {confirmDeleteDividendId === d.id ? (
                <button
                  type="button"
                  data-keep-confirm
                  className="shrink-0 rounded-lg bg-[var(--up)] px-2 py-1 text-xs font-medium text-white"
                  disabled={deleteDividend.isPending}
                  onClick={() => deleteDividend.mutate(d.id)}
                >
                  确认删除
                </button>
              ) : (
                <button
                  type="button"
                  data-keep-confirm
                  aria-label={`删除 ${d.dividendDate} 的分红记录`}
                  className="shrink-0 p-1.5 text-[var(--dim)]"
                  onClick={() => setConfirmDeleteDividendId(d.id)}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

    </section>
  );
}

/**
 * 个股笔记入口（尽量少占地方，配色不变）：
 * 空笔记时收成交易记录标题行右侧小胶囊「＋笔记」，不占独立行；
 * 已有笔记时在盈亏卡下方一行小字（约 28px）截断显示，点开编辑；
 * 编辑态沿用原笔记编辑卡。
 */
function SymbolPnlTab({
  holding,
  quote,
  analysis,
  dividends,
  positionPct,
  profile,
  floating,
  onEditTrade,
}: {
  holding: Holding;
  quote: Quote | undefined;
  analysis: ReturnType<typeof analyzeSymbolTrades>;
  dividends: Dividend[];
  positionPct: number | null;
  profile: SymbolProfile | undefined;
  floating: number | null;
  onEditTrade: (tradeId: number) => void;
}) {
  const { patch, error } = useSaveSymbolProfile(holding, profile);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const hasNote = Boolean(profile?.note);
  const openEditor = () => {
    setDraft(profile?.note ?? "");
    setEditing(true);
  };

  return (
    <div className="space-y-2">
      <SymbolOverview
        holding={holding}
        quote={quote}
        analysis={analysis}
        dividends={dividends}
        positionPct={positionPct}
      />
      {editing ? (
        <div className="flex items-center gap-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[#173763]/20 text-[#173763] ring-1 ring-inset ring-[#173763]/20 dark:text-[#a9c4e8]">
            <NotebookPen size={13} />
          </span>
          <div className="min-w-0 flex-1">
            <label className={labelCls} htmlFor={`symbol-note-${holding.key}`}>个股笔记</label>
            <textarea
              {...FIELDS.saveSymbolProfile.note}
              id={`symbol-note-${holding.key}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="如：每跌10块加仓1手，涨15卖出一手"
              aria-label="个股笔记"
              rows={2}
              autoFocus
              className={`${inputCls} resize-none leading-6`}
            />
            <div className="mt-2 flex justify-end gap-2">
              <button
                type="button"
                className={`${btnGhost} min-h-9 rounded-full px-4`}
                onClick={() => setEditing(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="min-h-9 rounded-full bg-[#173763] px-5 text-sm font-medium text-[#ffffff] transition active:scale-[0.97]"
                onClick={() => {
                  patch({ note: draft.trim() });
                  setEditing(false);
                }}
              >
                保存笔记
              </button>
            </div>
          </div>
        </div>
      ) : hasNote ? (
        <button
          type="button"
          aria-label="编辑个股笔记"
          className="flex h-7 min-h-0 w-full items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 text-left transition active:scale-[0.995]"
          onClick={openEditor}
        >
          <NotebookPen size={12} className="shrink-0 text-[#173763] dark:text-[#a9c4e8]" />
          <span className="min-w-0 flex-1 truncate text-xs leading-4">
            <span className="text-[#6b7280] dark:text-[#9aa1ad]">笔记：</span>
            {profile?.note}
          </span>
          <ChevronRight size={14} className="shrink-0 text-[#9aa1ad]" />
        </button>
      ) : null}
      {error && (
        <p role="alert" className="rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm text-[var(--warn)]">
          {error}
        </p>
      )}
      <SymbolTradesSection
        holding={holding}
        analysis={analysis}
        floating={floating}
        onEditTrade={onEditTrade}
        noteAction={
          !hasNote && !editing ? (
            <button
              type="button"
              aria-label="添加笔记"
              className="-my-1 inline-flex min-h-0 shrink-0 items-center gap-0.5 rounded-full bg-[#eef3fa]/80 px-2 py-[5px] text-[11px] font-medium leading-4 text-[#173763] ring-1 ring-inset ring-[#173763]/25 transition active:scale-[0.97] dark:bg-[#1c2a42] dark:text-[#a9c4e8]"
              onClick={openEditor}
            >
              <Plus size={10} /> 笔记
            </button>
          ) : undefined
        }
      />
    </div>
  );
}

function SymbolTradesSection({
  holding,
  analysis,
  floating,
  onEditTrade,
  noteAction,
}: {
  holding: Holding;
  analysis: ReturnType<typeof analyzeSymbolTrades>;
  floating: number | null;
  onEditTrade: (tradeId: number) => void;
  /** 空笔记时的小胶囊入口，与建清仓周期开关同行，不新增行高。 */
  noteAction?: React.ReactNode;
}) {
  const [groupByCycle, setGroupByCycle] = useState(true);
  const market = holding.market;

  /* 每笔三行网格（记录多时整页下滑看全部）：
     买入/建仓/卖出/清仓彩色字 + 日期 + 策略小字 + 编辑图标，
     右侧卖出显示已清仓盈亏、买入留空；
     价格/金额、数量/税费 两列对齐（TradeGridLines）。 */
  const renderRow = (row: SymbolTradeRow) => {
    const t = row.trade;
    return (
      <li key={t.id}>
        <button
          type="button"
          aria-label={`编辑${row.label}记录 ${t.tradeDate} ${holding.name || holding.symbol}`}
          className="block min-h-0 w-full py-2 text-left transition active:scale-[0.995]"
          onClick={() => onEditTrade(t.id)}
        >
          <span className="flex items-center gap-2">
            <span
              className={`shrink-0 text-sm font-semibold leading-5 ${
                t.side === "buy" ? "text-[var(--up)]" : "text-[var(--down)]"
              }`}
            >
              {row.label}
            </span>
            <span className="shrink-0 font-mono text-[13px] tabular-nums text-[#6b7280] dark:text-[#9aa1ad]">
              {t.tradeDate}
            </span>
            {t.strategy && (
              <span className="min-w-0 truncate text-[11px] leading-4 text-[#6b7280] dark:text-[#9aa1ad]">
                {t.strategy}
              </span>
            )}
            <Pencil size={12} aria-hidden className="shrink-0 text-[#9aa1ad]" />
            {row.realized !== null && (
              <span
                className={`ml-auto shrink-0 font-mono text-[15px] font-semibold leading-5 tabular-nums ${pnlClass(row.realized)}`}
              >
                {fmtMoney(row.realized, market, true)}
              </span>
            )}
          </span>
          <TradeGridLines
            side={t.side}
            price={t.price}
            quantity={t.quantity}
            fee={t.fee}
            market={market}
            compact
          />
        </button>
      </li>
    );
  };

  const listBody =
    analysis.rows.length === 0 ? (
      <p className="py-2.5 text-[13px] text-[var(--dim)]">暂无该标的的交易记录。</p>
    ) : groupByCycle ? (
      <div>
        {[...analysis.cycles].reverse().map((cycle) => {
          const rows = [...cycle.rows].reverse();
          const isOpen = cycle.endDate === null;
          const subtotal = cycle.realized + (isOpen && floating !== null ? floating : 0);
          return (
            <div key={cycle.index} className="mt-1">
              <div
                className="flex items-baseline justify-between gap-2 rounded-lg bg-[#eef3fa]/55 px-2 py-1 text-[11px] tabular-nums dark:bg-[#1c2a42]/70"
                title={`已实现 ${fmtMoney(cycle.realized, market, true)}${isOpen && floating !== null ? ` + 浮动 ${fmtMoney(floating, market, true)}` : ""} · 税费 ${fmtMoney(cycle.fees, market)}`}
              >
                <span className="min-w-0 truncate">
                  <span className="text-xs font-medium text-[#54677f] dark:text-[#a9b8cc]">
                    第 {cycle.index} 轮
                  </span>
                  <span className="ml-1.5 font-mono text-[#6b7280] dark:text-[#9aa1ad]">
                    {cycle.startDate}–{cycle.endDate ?? "至今"}
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap">
                  <span className="text-[#6b7280] dark:text-[#9aa1ad]">本轮盈亏 </span>
                  <span className={`font-mono text-xs font-semibold ${pnlClass(subtotal)}`}>
                    {fmtMoney(subtotal, market, true)}
                  </span>
                  {isOpen && floating === null && (
                    <span className="text-[var(--warn)]">（未计浮动）</span>
                  )}

                </span>
              </div>
              <ul className="divide-y divide-[#e6e7ea]/80 dark:divide-[#262a33]/80">
                {rows.map(renderRow)}
              </ul>
            </div>
          );
        })}
      </div>
    ) : (
      <ul className="mt-0.5 divide-y divide-[#e6e7ea]/80 dark:divide-[#262a33]/80">
        {[...analysis.rows].reverse().map(renderRow)}
      </ul>
    );

  return (
    <section aria-label="该标的交易记录" className={`${plainCardCls} px-3.5 py-2.5`}>
      <div className="flex items-center gap-2">
        <h3
          className="shrink-0 text-sm font-semibold leading-5 tracking-[0.18em] text-[#102c52] dark:text-[#eceef2]"
          style={serifFont}
        >
          交易记录
        </h3>
        <span
          aria-hidden
          className={`${eyebrowCls} ${noteAction ? "hidden min-[430px]:inline" : ""}`}
        >
          Trades
        </span>
        <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-[#6b7280] dark:text-[#9aa1ad]">
          共 {analysis.rows.length} 笔
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {noteAction}
          <span className="whitespace-nowrap text-[11px] text-[#6b7280] dark:text-[#9aa1ad]">建清仓周期</span>
          <Switch
            size="sm"
            checked={groupByCycle}
            label="建清仓周期分组开关"
            onChange={setGroupByCycle}
          />
        </span>
      </div>
      {listBody}
    </section>
  );
}

/** 个股详情分段页签：盈亏（一屏：总览→笔记→交易记录）/ 画像 / 计划。 */
type DetailTab = "pnl" | "profile" | "plan";

const DETAIL_TABS: { key: DetailTab; label: string }[] = [
  { key: "pnl", label: "盈亏" },
  { key: "profile", label: "画像" },
  { key: "plan", label: "计划" },
];

function PlanSheet({
  tab,
  onTabChange,
  holding,
  quote,
  plan,
  profile,
  dividends,
  positionPct,
  siblingIndex,
  siblingCount,
  onSwitchHolding,
  onEditTrade,
  trades,
  calcDefaults,
  emailConfig,
  onOpenAlertSettings,
  onClose,
}: {
  holding: Holding;
  quote: Quote | undefined;
  plan: Plan | undefined;
  profile: SymbolProfile | undefined;
  dividends: Dividend[];
  positionPct: number | null;
  siblingIndex: number;
  siblingCount: number;
  onSwitchHolding: (dir: 1 | -1) => void;
  onEditTrade: (tradeId: number) => void;
  trades: Trade[];
  calcDefaults: State["calcDefaults"];
  emailConfig: State["emailAlerts"]["config"];
  onOpenAlertSettings: () => void;
  onClose: () => void;
  /** 页签状态由父级持有：左右切换持仓时保持当前页签。 */
  tab: DetailTab;
  onTabChange: (tab: DetailTab) => void;
}) {
  const invalidate = useInvalidate();
  const marketStatus = useMarketStatus();
  const [mode, setMode] = useState<"view" | "edit">("view");
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [tab, holding.key, mode]);
  const [draft, setDraft] = useState<PlanDraft>(() => draftFromPlan(plan, holding));
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  useAutoDismiss(confirmDelete ? "plan-delete" : null, () => setConfirmDelete(false));
  /* 档位小菜单 / 执行抽屉 / 撤销确认：同一时间只开一个 */
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [menuConfirmDelete, setMenuConfirmDelete] = useState<string | null>(null);
  useAutoDismiss(menuKey, () => {
    setMenuKey(null);
    setMenuConfirmDelete(null);
  });
  const [executeTarget, setExecuteTarget] = useState<StepView | null>(null);
  const [undoTarget, setUndoTarget] = useState<StepView | null>(null);
  const [highlightStepId, setHighlightStepId] = useState<string | null>(null);
  const analysis = useMemo(() => analyzeSymbolTrades(trades, holding), [trades, holding]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 4500);
    return () => clearTimeout(t);
  }, [notice]);

  const market = holding.market;
  const price = quote?.currentPrice;
  const qty = holding.quantity;
  const marketValue = price !== undefined ? price * qty : null;
  const unrealized = price !== undefined ? (price - holding.avgCost) * qty : null;
  const unrealizedPct =
    price !== undefined && holding.avgCost > 0 ? (price - holding.avgCost) / holding.avgCost : null;
  const lot = calcDefaults[market]?.lotSize ?? MARKETS[market].defaultLot;
  /* 头部第四格：当日盈亏（浮动盈亏在「盈亏」页签大数字展示，头部不重复） */
  const headerPrevClose =
    quote?.prevClose ??
    (price !== undefined && quote?.changePct !== null && quote?.changePct !== undefined && quote.changePct > -100
      ? price / (1 + quote.changePct / 100)
      : null);
  const headerDayPnl =
    price !== undefined && headerPrevClose !== null && qty !== 0
      ? qty * (price - headerPrevClose)
      : null;

  const openEditor = (opts?: { highlightId?: string; addKind?: "tp" | "add" }) => {
    const next = draftFromPlan(plan, holding);
    let highlight = opts?.highlightId ?? null;
    if (opts?.addKind === "tp") {
      const row: TpDraft = {
        id: newStepId(), price: "", reducePct: "", reduceShares: "",
        executed: false, executedDate: null, executedTradeId: null,
        executedPrice: null, executedShares: null, alertedAt: null, alertFailCount: 0,
      };
      next.takeProfits = [...next.takeProfits, row];
      highlight = row.id;
    }
    if (opts?.addKind === "add") {
      const row: AddDraft = {
        id: newStepId(), triggerPrice: "", dropPct: "", shares: "", amount: "",
        executed: false, executedDate: null, executedTradeId: null,
        executedPrice: null, executedShares: null, alertedAt: null, alertFailCount: 0,
      };
      next.addSteps = [...next.addSteps, row];
      highlight = row.id;
    }
    setDraft(next);
    setHighlightStepId(highlight);
    setMenuKey(null);
    setError("");
    onTabChange("plan");
    setMode("edit");
  };

  const save = useMutation({
    mutationFn: (payload: ReturnType<typeof planPayload>) => api.savePlan(payload),
    onSuccess: () => {
      invalidate();
      setMode("view");
      setError("");
    },
    onError: (e) => setError(`保存失败：${e.message}`),
  });
  const remove = useMutation({
    mutationFn: () => api.deletePlan({ market, symbol: holding.symbol }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: (e) => setError(`删除失败：${e.message}`),
  });

  const saveDraft = () => {
    const posOrNull = (s: string, label: string): number | null | undefined => {
      if (s.trim() === "") return null;
      const v = parseNum(s);
      if (v === null || v <= 0) {
        setError(`${label}要填大于 0 的数字，或留空。`);
        return undefined;
      }
      return v;
    };
    const maxAmount = posOrNull(draft.maxAmount, "最高金额");
    const maxShares = posOrNull(draft.maxShares, "最高股数");
    const maxPct = posOrNull(draft.maxPct, "占总资金百分比");
    const totalCapital = posOrNull(draft.totalCapital, "总资金");
    const stopPrice = posOrNull(draft.stopPrice, "止损价");
    const maxLossAmount = posOrNull(draft.maxLossAmount, "最大亏损金额");
    const maxLossPct = posOrNull(draft.maxLossPct, "最大亏损比例");
    if (
      [maxAmount, maxShares, maxPct, totalCapital, stopPrice, maxLossAmount, maxLossPct].some(
        (v) => v === undefined,
      )
    )
      return;
    if ((maxPct ?? 0) > 100 || (maxLossPct ?? 0) > 100) {
      setError("百分比不能超过 100。");
      return;
    }
    const takeProfits: Plan["takeProfits"] = [];
    for (const s of draft.takeProfits) {
      if (s.price.trim() === "" && s.reducePct.trim() === "" && s.reduceShares.trim() === "") continue;
      const p = parseNum(s.price);
      if (p === null || p <= 0) {
        setError("每档减仓都要填大于 0 的目标价（整行留空则不保存该档）。");
        return;
      }
      takeProfits.push({
        id: s.id,
        price: p,
        reducePct: parseNum(s.reducePct),
        reduceShares: parseNum(s.reduceShares),
        executed: s.executed,
        executedDate: s.executedDate,
        executedTradeId: s.executedTradeId,
        executedPrice: s.executedPrice,
        executedShares: s.executedShares,
        alertedAt: s.alertedAt,
        alertFailCount: s.alertFailCount,
      });
    }
    const addSteps: Plan["addSteps"] = [];
    for (const s of draft.addSteps) {
      if (s.triggerPrice.trim() === "" && s.shares.trim() === "" && s.amount.trim() === "") continue;
      const p = parseNum(s.triggerPrice);
      if (p === null || p <= 0) {
        setError("每档加仓都要填大于 0 的触发价（整行留空则不保存该档）。");
        return;
      }
      addSteps.push({
        id: s.id,
        triggerPrice: p,
        shares: parseNum(s.shares),
        amount: parseNum(s.amount),
        executed: s.executed,
        executedDate: s.executedDate,
        executedTradeId: s.executedTradeId,
        executedPrice: s.executedPrice,
        executedShares: s.executedShares,
        alertedAt: s.alertedAt,
        alertFailCount: s.alertFailCount,
      });
    }
    takeProfits.sort((a, b) => a.price - b.price);
    addSteps.sort((a, b) => b.triggerPrice - a.triggerPrice);
    save.mutate({
      market,
      symbol: holding.symbol,
      name: holding.name,
      maxAmount: maxAmount ?? null,
      maxShares: maxShares ?? null,
      maxPct: maxPct ?? null,
      totalCapital: totalCapital ?? null,
      stopPrice: stopPrice ?? null,
      maxLossAmount: maxLossAmount ?? null,
      maxLossPct: maxLossPct ?? null,
      stopNote: draft.stopNote.trim(),
      logic: draft.logic.trim(),
      status: draft.status,
      takeProfits,
      addSteps,
      alertEnabled: plan?.alertEnabled ?? true,
      stopAlertedAt: plan?.stopAlertedAt ?? null,
      stopAlertFailCount: plan?.stopAlertFailCount ?? 0,
    });
  };

  /* 执行交互合并为一个主动作：「执行这档」打开成交抽屉，保存即记交易
     并自动打勾关联（服务端一步完成）；仅标记/撤销/删除走档位小菜单。 */
  const executeStep = useMutation({
    mutationFn: (args: {
      kind: "tp" | "add";
      stepId: string;
      price: number;
      quantity: number;
      fee: number;
      tradeDate: string;
    }) => api.executePlanStep({ market, symbol: holding.symbol, ...args }),
    onSuccess: (_data, args) => {
      invalidate();
      setExecuteTarget(null);
      setNotice(
        args.kind === "add"
          ? `已记录买入 ${fmtNum(args.quantity, 4)} 股，该加仓档已打勾。`
          : `已记录卖出 ${fmtNum(args.quantity, 4)} 股，该减仓档已打勾。`,
      );
    },
    onError: (e) => setError(`执行失败：${e.message}`),
  });
  const markStep = useMutation({
    mutationFn: (args: {
      kind: "tp" | "add";
      stepId: string;
      executed: boolean;
      deleteLinkedTrade?: boolean;
    }) =>
      api.markPlanStep({
        market,
        symbol: holding.symbol,
        kind: args.kind,
        stepId: args.stepId,
        executed: args.executed,
        date: todayStr(),
        deleteLinkedTrade: args.deleteLinkedTrade ?? false,
      }),
    onSuccess: (_data, args) => {
      invalidate();
      setMenuKey(null);
      setUndoTarget(null);
      setNotice(
        args.executed
          ? "已标记执行（未新增交易记录）。"
          : args.deleteLinkedTrade
            ? "已撤销执行，关联交易记录已删除。"
            : "已撤销执行，交易记录保留。",
      );
    },
    onError: (e) => setError(`操作失败：${e.message}`),
  });
  const deleteStep = (view: StepView) => {
    if (!plan) return;
    save.mutate(
      planPayload(plan, {
        takeProfits: view.kind === "tp" ? plan.takeProfits.filter((x) => x.id !== view.id) : plan.takeProfits,
        addSteps: view.kind === "add" ? plan.addSteps.filter((x) => x.id !== view.id) : plan.addSteps,
      }),
      {
        onSuccess: () => {
          setMenuKey(null);
          setMenuConfirmDelete(null);
          setNotice(`已删除${view.title}。`);
        },
      },
    );
  };

  const resetAlert = useMutation({
    mutationFn: (args: { kind: "tp" | "add" | "stop"; stepId: string | null }) =>
      api.resetStepAlert({ market, symbol: holding.symbol, ...args }),
    onSuccess: () => {
      invalidate();
      setMenuKey(null);
      setNotice("提醒已重置，价格仍到位时下次检查会重新发邮件。");
    },
    onError: (e) => setError(`重置提醒失败：${e.message}`),
  });

  const capAmount = plan ? effectiveCapAmount(plan, calcDefaults) : null;
  const capUsed = marketValue ?? (qty !== 0 ? holding.avgCost * qty : 0);
  /* 加仓/减仓分区：减仓档按目标价从低到高（最近的在前），加仓档按
     触发价从高到低（最近的在前）；现价/成本参考线分隔两区。 */
  const tpViews: StepView[] = [];
  const addViews: StepView[] = [];
  if (plan) {
    const tps = [...plan.takeProfits].sort((a, b) => a.price - b.price);
    const nextTpId = tps.find((x) => !x.executed)?.id;
    tps.forEach((step, i) => {
      const shares =
        step.reduceShares ??
        (step.reducePct !== null && qty > 0 ? Math.round((qty * step.reducePct) / 100) : null);
      tpViews.push({
        kind: "tp",
        id: step.id,
        title: `减仓 ${i + 1} 档`,
        planPrice: step.price,
        detail: [
          step.reducePct !== null ? `减仓 ${fmtNum(step.reducePct)}%` : "",
          shares !== null ? `约 ${fmtNum(shares, 4)} 股` : "",
          shares !== null ? `约 ${fmtMoney(shares * step.price, market)}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        tradeQty: shares,
        executed: step.executed,
        executedDate: step.executedDate,
        executedTradeId: step.executedTradeId,
        executedPrice: step.executedPrice,
        executedShares: step.executedShares,
        triggered: !step.executed && price !== undefined && price >= step.price,
        isNext: step.id === nextTpId,
        alertedAt: step.alertedAt,
        alertFailCount: step.alertFailCount,
      });
    });
    const adds = [...plan.addSteps].sort((a, b) => b.triggerPrice - a.triggerPrice);
    const nextAddId = adds.find((x) => !x.executed)?.id;
    adds.forEach((step, i) => {
      const shares = stepShares(step, lot);
      addViews.push({
        kind: "add",
        id: step.id,
        title: `加仓 ${i + 1} 档`,
        planPrice: step.triggerPrice,
        detail: [
          shares !== null ? `加 ${fmtNum(shares, 4)} 股` : "",
          step.amount !== null
            ? `约 ${fmtMoney(step.amount, market)}`
            : shares !== null
              ? `约 ${fmtMoney(shares * step.triggerPrice, market)}`
              : "",
          holding.avgCost > 0
            ? `较成本 ${(((step.triggerPrice - holding.avgCost) / holding.avgCost) * 100).toFixed(1)}%`
            : "",
        ]
          .filter(Boolean)
          .join(" · "),
        tradeQty: shares,
        executed: step.executed,
        executedDate: step.executedDate,
        executedTradeId: step.executedTradeId,
        executedPrice: step.executedPrice,
        executedShares: step.executedShares,
        triggered: !step.executed && price !== undefined && price <= step.triggerPrice,
        isNext: step.id === nextAddId,
        alertedAt: step.alertedAt,
        alertFailCount: step.alertFailCount,
      });
    });
  }
  const tradesById = new Map(trades.map((t) => [t.id, t]));

  const pendingAdds = plan?.addSteps.filter((s) => !s.executed) ?? [];
  const simShares = pendingAdds.reduce((sum, s) => sum + (stepShares(s, lot) ?? 0), 0);
  const simAmount = pendingAdds.reduce((sum, s) => {
    const shares = stepShares(s, lot);
    return sum + (s.amount ?? (shares !== null ? shares * s.triggerPrice : 0));
  }, 0);
  const simTotalShares = Math.max(0, qty) + simShares;
  const simInvested = Math.max(0, qty) * holding.avgCost + simAmount;
  const simAvg = simTotalShares > 0 ? simInvested / simTotalShares : null;

  /* 一档一行：左侧计划信息，右侧只有一个主动作「执行这档」；
     仅标记/撤销/编辑/删除收进 ... 小菜单，不再并排两个语义重叠的按钮。 */
  const stepRow = (view: StepView) => {
    const key = `${view.kind}-${view.id}`;
    const dist =
      price !== undefined && price > 0 ? ((view.planPrice - price) / price) * 100 : null;
    const linkedTrade = view.executedTradeId !== null ? tradesById.get(view.executedTradeId) : undefined;
    const actualPrice = linkedTrade?.price ?? view.executedPrice;
    const actualShares = linkedTrade?.quantity ?? view.executedShares;
    const actualDate = linkedTrade?.tradeDate ?? view.executedDate;
    const menuOpen = menuKey === key;
    const menuItemCls =
      "flex min-h-10 w-full items-center gap-2 px-3.5 text-left text-[13px] transition active:bg-[var(--surface-alt)] disabled:opacity-40";
    return (
      <li
        key={key}
        className={`relative flex items-center gap-2 px-3.5 py-3 ${
          view.triggered ? "bg-[#d92d20]/[0.05] dark:bg-[#d92d20]/10" : ""
        }`}
      >
        <div className={`min-w-0 flex-1 ${view.executed ? "opacity-55" : ""}`}>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            {view.executed && (
              <span className="flex h-4.5 w-4.5 shrink-0 translate-y-0.5 items-center justify-center self-center rounded-full bg-[#173763] text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]">
                <Check size={11} strokeWidth={3} />
              </span>
            )}
            <span className="text-sm font-medium">{view.title}</span>
            <span className="font-mono text-base font-semibold tabular-nums">
              {fmtPrice(view.planPrice)}
            </span>
            {dist !== null && !view.executed && (
              <span
                className={`font-mono text-xs tabular-nums ${
                  view.kind === "tp" ? pnlClass(dist) : "text-[var(--dim)]"
                }`}
              >
                距现价 {dist > 0 ? "+" : ""}
                {dist.toFixed(2)}%
              </span>
            )}
            {view.triggered && (
              <span className="rounded-full bg-[#d92d20] px-2 py-0.5 text-[11px] font-medium text-white">
                已触发
              </span>
            )}
            {!view.triggered && view.isNext && !view.executed && (
              <span className="rounded-full bg-[#173763] px-2 py-0.5 text-[11px] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]">
                下一档
              </span>
            )}
          </div>
          {view.detail && (
            <p className="mt-0.5 text-xs tabular-nums text-[var(--dim)]">{view.detail}</p>
          )}
          {!view.executed && view.alertedAt && (
            <p className="mt-0.5 flex items-center gap-1 text-[11px] tabular-nums text-[var(--dim)]">
              <Bell size={11} /> 已邮件提醒 {fmtClock(view.alertedAt)}
            </p>
          )}
          {!view.executed && !view.alertedAt && view.alertFailCount > 0 && (
            <p className="mt-0.5 flex items-center gap-1 text-[11px] tabular-nums text-[var(--warn)]">
              <Bell size={11} /> 提醒发送失败 {view.alertFailCount} 次
              {view.alertFailCount >= 3 ? "，已暂停重试（菜单里可重置）" : "，下次检查重试"}
            </p>
          )}
          {view.executed && (
            <p className="mt-0.5 text-xs tabular-nums text-[var(--dim)]">
              已执行{actualDate ? ` ${actualDate}` : ""}
              {actualPrice !== null && actualShares !== null
                ? ` · 实际 ${fmtPrice(actualPrice)} × ${fmtNum(actualShares, 4)} 股`
                : " · 仅标记，未关联交易"}
              {view.executedTradeId !== null && !linkedTrade ? " · 关联交易已删除" : ""}
            </p>
          )}
        </div>
        {!view.executed && (
          <button
            type="button"
            aria-label={`执行${view.title}`}
            className={`inline-flex min-h-10 shrink-0 items-center rounded-full px-3.5 text-[13px] font-medium transition active:scale-[0.97] ${
              view.triggered
                ? "bg-[#d92d20] text-white shadow-[0_6px_16px_-6px_rgba(217,45,32,0.7)]"
                : view.isNext
                  ? "bg-[#173763] text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                  : "border border-[var(--border)] text-[var(--dim)]"
            }`}
            onClick={() => {
              setMenuKey(null);
              setError("");
              setExecuteTarget(view);
            }}
          >
            {view.triggered ? "立即执行" : "执行这档"}
          </button>
        )}
        <div className="relative shrink-0" data-keep-confirm>
          <button
            type="button"
            aria-label={`${view.title}更多操作`}
            aria-expanded={menuOpen}
            className="flex h-10 w-9 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
            onClick={() => {
              setMenuConfirmDelete(null);
              setMenuKey(menuOpen ? null : key);
            }}
          >
            <MoreHorizontal size={18} />
          </button>
          {menuOpen && (
            <div
              role="menu"
              aria-label={`${view.title}操作菜单`}
              className="absolute right-0 top-11 z-30 w-56 overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-[0_16px_40px_-12px_rgba(10,33,66,0.35)]"
            >
              {!view.executed ? (
                <button
                  type="button"
                  role="menuitem"
                  className={menuItemCls}
                  disabled={markStep.isPending}
                  onClick={() => markStep.mutate({ kind: view.kind, stepId: view.id, executed: true })}
                >
                  <Check size={14} className="shrink-0 text-[var(--dim)]" />
                  已在别处记录，仅标记执行
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className={menuItemCls}
                  disabled={markStep.isPending}
                  onClick={() => {
                    setMenuKey(null);
                    setUndoTarget(view);
                  }}
                >
                  <RotateCcw size={14} className="shrink-0 text-[var(--dim)]" />
                  撤销执行
                </button>
              )}
              {(view.alertedAt || view.alertFailCount > 0) && (
                <button
                  type="button"
                  role="menuitem"
                  className={menuItemCls}
                  disabled={resetAlert.isPending}
                  onClick={() => resetAlert.mutate({ kind: view.kind, stepId: view.id })}
                >
                  <Bell size={14} className="shrink-0 text-[var(--dim)]" />
                  重置邮件提醒
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className={menuItemCls}
                onClick={() => openEditor({ highlightId: view.id })}
              >
                <Pencil size={14} className="shrink-0 text-[var(--dim)]" />
                编辑这一档
              </button>
              {menuConfirmDelete === key ? (
                <button
                  type="button"
                  role="menuitem"
                  className={`${menuItemCls} font-medium text-[var(--up)]`}
                  disabled={save.isPending}
                  onClick={() => deleteStep(view)}
                >
                  <Trash2 size={14} className="shrink-0" />
                  确认删除这一档{view.executedTradeId !== null ? "（交易保留）" : ""}
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className={`${menuItemCls} text-[var(--up)]`}
                  onClick={() => setMenuConfirmDelete(key)}
                >
                  <Trash2 size={14} className="shrink-0" />
                  删除这一档
                </button>
              )}
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div
      className="fixed inset-0 z-40 bg-[var(--surface)]"
      role="dialog"
      aria-modal="true"
      data-fullscreen="true"
      aria-label={`${holding.name || holding.symbol} 投资画像与交易计划`}
    >
      <div className="tab-fade relative mx-auto flex h-full w-full max-w-3xl flex-col bg-[var(--surface)]">
        {/* 整页自然下滑：深蓝头部随页面滚走消失，仅页签栏吸顶；
            记录再多也连续排布，滚回顶部头部自然回来。 */}
        <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* 深蓝头部（压缩版，约 130px）：名称行 + 现价/持仓行 + 仓位一行，
            让盈亏页签头部+页签+盈亏+笔记+交易记录一屏完整显示。 */}
        <div className={`relative overflow-hidden px-4 pb-3 pt-2.5 text-white ${navyBg}`}>
          <span aria-hidden className="pointer-events-none absolute -right-10 -top-16 h-32 w-32 rounded-full bg-white/10 blur-2xl" />
          <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
          <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[linear-gradient(90deg,transparent,#7aa2d6_25%,#dbe7f7_50%,#7aa2d6_75%,transparent)]" />
          <div className="relative flex items-start gap-1.5">
            <button
              type="button"
              aria-label="上一只持仓"
              disabled={siblingCount <= 1}
              className="mt-0.5 flex h-9 w-9 min-h-0 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition active:scale-95 disabled:opacity-30"
              onClick={() => onSwitchHolding(-1)}
            >
              <ChevronLeft size={16} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="min-w-0 truncate text-lg font-semibold leading-6">{holding.name || holding.symbol}</span>
                {siblingCount > 1 && (
                  <span className="shrink-0 text-xs tabular-nums text-white/45">
                    {siblingIndex + 1}/{siblingCount}
                  </span>
                )}
              </div>
              <div className="mt-1 flex items-center gap-1.5 overflow-hidden whitespace-nowrap">
                <span className="shrink-0 font-mono text-[11.5px] leading-4 text-white/60">
                  {holding.symbol} · {MARKETS[market].label} {MARKETS[market].currency}
                </span>
                {profileCategoryLabel(profile?.category ?? null) && (
                  <span className="rounded-full bg-white/[0.14] px-1.5 py-px text-[10.5px] font-medium leading-4 text-[#dbe7f7] ring-1 ring-inset ring-white/35">
                    {profileCategoryLabel(profile?.category ?? null)}
                  </span>
                )}
                {plan && (
                  <span className="rounded-full bg-white/15 px-1.5 py-px text-[10.5px] font-medium leading-4">
                    计划{PLAN_STATUS_LABEL[plan.status]}
                  </span>
                )}
                {qty === 0 && (
                  <span className="rounded-full bg-white/15 px-1.5 py-px text-[10.5px] leading-4">已平仓</span>
                )}
              </div>
            </div>
            <button
              type="button"
              aria-label="下一只持仓"
              disabled={siblingCount <= 1}
              className="mt-0.5 flex h-9 w-9 min-h-0 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition active:scale-95 disabled:opacity-30"
              onClick={() => onSwitchHolding(1)}
            >
              <ChevronRight size={16} />
            </button>
            <button
              type="button"
              aria-label="关闭"
              className="-mr-0.5 mt-0.5 flex h-9 w-9 min-h-0 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition active:scale-95"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
          <div className="relative mt-2 flex items-center justify-between gap-2 border-t border-white/12 pt-2">
            <div className="min-w-0 shrink">
              <div className="flex items-baseline gap-2 tabular-nums">
                <span className="font-mono text-[27px] font-semibold leading-none tracking-tight">
                  {price !== undefined ? fmtPrice(price) : "—"}
                </span>
                {quote && quote.changePct !== null && (
                  <span className={`font-mono text-[13px] font-medium ${pnlClassOnDark(quote.changePct)}`}>
                    {quote.changePct > 0 ? "+" : ""}
                    {quote.changePct.toFixed(2)}%
                  </span>
                )}
              </div>
              <p className="mt-1 truncate text-[11px] leading-4 text-white/50">
                {quote?.isManual
                  ? "手动价"
                  : quote
                    ? `${fmtClock(quote.updatedAt)} 更新${quote.source ? ` · ${quote.source}` : ""}${marketStatus[holding.market] ? "" : " · 休市"}`
                    : "现价获取中"}
              </p>
            </div>
            {/* 右侧规整 2×2：标签淡小字固定列、数字等宽右对齐、列间发丝线 */}
            <dl className="grid w-[216px] max-w-[60%] shrink-0 grid-cols-2 gap-y-2 text-xs leading-4 tabular-nums [&_dd]:whitespace-nowrap [&_dd]:text-right [&_dd]:font-mono [&_dd]:text-xs [&_dd]:font-medium [&_dt]:text-[11px] [&_dt]:tracking-[0.08em] [&_dt]:text-white/45">
              <div className="grid grid-cols-[26px_1fr] items-baseline gap-1 pr-2.5">
                <dt>持仓</dt>
                <dd>{fmtNum(qty, 4)} 股</dd>
              </div>
              <div className="grid grid-cols-[26px_1fr] items-baseline gap-1 border-l border-white/10 pl-2.5">
                <dt>市值</dt>
                <dd>{marketValue !== null ? fmtMoney(marketValue, market) : "—"}</dd>
              </div>
              <div className="grid grid-cols-[26px_1fr] items-baseline gap-1 pr-2.5">
                <dt>成本</dt>
                <dd>{qty !== 0 ? fmtPrice(holding.avgCost) : "—"}</dd>
              </div>
              <div className="grid grid-cols-[26px_1fr] items-baseline gap-1 border-l border-white/10 pl-2.5">
                <dt>当日</dt>
                <dd className={headerDayPnl !== null ? pnlClassOnDark(headerDayPnl) : ""}>
                  {headerDayPnl !== null ? fmtMoney(headerDayPnl, market, true) : "—"}
                </dd>
              </div>
            </dl>
          </div>
          {plan && (capAmount !== null || plan.maxShares !== null || plan.maxPct !== null) && (
            <div className="relative mt-2 border-t border-white/10 pt-2 text-xs leading-4 tabular-nums text-white/55">
              {capAmount !== null ? (
                (() => {
                  const pct = capAmount > 0 ? (capUsed / capAmount) * 100 : 0;
                  const over = pct > 100;
                  return (
                    <div className="flex items-baseline justify-between gap-2">
                      <span>
                        仓位上限已用{" "}
                        <span className={`font-mono font-medium ${over ? "text-[#ffa294]" : "text-white/90"}`}>
                          {pct.toFixed(1)}%
                        </span>
                      </span>
                      <span className={over ? "font-medium text-[#ffa294]" : ""}>
                        {over ? "已超 " : "还可加 "}
                        <span className={`font-mono font-medium ${over ? "" : "text-white/90"}`}>
                          {fmtMoney(over ? capUsed - capAmount : capAmount - capUsed, market)}
                        </span>
                      </span>
                    </div>
                  );
                })()
              ) : plan.maxShares !== null ? (
                <p>
                  股数上限已用 {fmtNum(qty, 4)} / {fmtNum(plan.maxShares, 4)} 股
                  {qty > plan.maxShares && (
                    <span className="font-medium text-[#ffa294]"> · 已超 {fmtNum(qty - plan.maxShares, 4)} 股</span>
                  )}
                </p>
              ) : (
                <p>仓位上限为总资金的 {plan.maxPct}%（未填总资金）</p>
              )}
            </div>
          )}
        </div>

        {mode === "view" && (
          <div className="sticky top-0 z-20 border-b border-[var(--border)] bg-[var(--surface)]/95 px-4 py-2 backdrop-blur">
            <div
              role="tablist"
              aria-label="个股详情页签"
              className="grid grid-cols-3 gap-1 rounded-full bg-[var(--surface-alt)] p-[3px]"
            >
              {DETAIL_TABS.map((t) => {
                const selected = tab === t.key;
                const showDot =
                  t.key === "plan" &&
                  plan !== undefined &&
                  (tpViews.some((v) => v.triggered) ||
                    addViews.some((v) => v.triggered) ||
                    (plan.stopPrice !== null && price !== undefined && price <= plan.stopPrice));
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-label={`${t.label}页签${showDot ? "（有档位已触发）" : ""}`}
                    className={`relative min-h-9 rounded-full text-[15px] leading-5 transition active:scale-[0.97] ${
                      selected
                        ? `font-semibold text-white shadow-[0_6px_16px_-8px_rgba(10,33,66,0.7)] ${navyBg}`
                        : "font-medium text-[var(--dim)]"
                    }`}
                    onClick={() => onTabChange(t.key)}
                  >
                    {t.label}
                    {showDot && (
                      <span
                        aria-hidden
                        className="absolute right-[calc(50%-22px)] top-1.5 h-1.5 w-1.5 rounded-full bg-[#d92d20]"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="px-4 pb-8 pt-2.5">
          {error && (
            <p role="alert" className="mb-3 rounded-xl bg-[var(--warn-bg)] px-3 py-2 text-sm text-[var(--warn)]">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="mb-3 flex items-center gap-1.5 rounded-xl bg-[#173763]/[0.07] px-3 py-2 text-sm text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]">
              <Check size={14} className="shrink-0" /> {notice}
            </p>
          )}
          {mode === "view" && tab === "pnl" && (
            <SymbolPnlTab
              key={holding.key}
              holding={holding}
              quote={quote}
              analysis={analysis}
              dividends={dividends}
              positionPct={positionPct}
              profile={profile}
              floating={unrealized}
              onEditTrade={onEditTrade}
            />
          )}
          {mode === "view" && tab === "profile" && (
            <SymbolProfileSection holding={holding} profile={profile} />
          )}
          {mode === "edit" ? (
            <PlanEditor
              highlightStepId={highlightStepId}
              draft={draft}
              setDraft={setDraft}
              holding={holding}
              price={price}
              lot={lot}
              calcCapital={calcDefaults[market]?.capital}
            />
          ) : tab !== "plan" ? null : !plan ? (
            <div className="px-2 py-4 text-center">
              <span className={`mx-auto flex h-14 w-14 items-center justify-center rounded-2xl text-white shadow-[0_10px_24px_-10px_rgba(10,33,66,0.6)] ${navyBg}`}>
                <Target size={26} />
              </span>
              <p className="mt-4 text-[15px] font-semibold">还没有为这只标的制定交易计划</p>
              <p className="mx-auto mt-1.5 max-w-xs text-sm leading-relaxed text-[var(--dim)]">
                把总仓位上限、目标位、跌到哪里加仓多少、止损线先写下来。之后每次点开这里，都能对照现价看计划走到哪一步。
              </p>
              <button
                type="button"
                className={`mt-5 inline-flex min-h-11 items-center gap-1.5 rounded-full px-5 text-sm font-medium text-white transition active:scale-[0.97] ${navyBg}`}
                onClick={() => openEditor()}
              >
                <Plus size={16} /> 制定交易计划
              </button>
            </div>
          ) : (
            <div className="space-y-5">
              {(capAmount !== null || plan.maxShares !== null || plan.maxPct !== null) && (
                <section aria-label="仓位上限" className="rounded-2xl bg-[var(--surface-alt)]/70 p-3.5">
                  <h3 className="text-[15px] font-semibold">仓位上限</h3>
                  {capAmount !== null &&
                    (() => {
                      const pct = capAmount > 0 ? (capUsed / capAmount) * 100 : 0;
                      const over = pct > 100;
                      return (
                        <>
                          <div className="mt-2 flex items-baseline justify-between gap-2 text-sm tabular-nums">
                            <span className="text-[var(--dim)]">
                              市值 {fmtMoney(capUsed, market)} / {fmtMoney(capAmount, market)}
                              {plan.maxAmount === null && plan.maxPct !== null
                                ? `（总资金 ${plan.maxPct}%）`
                                : ""}
                            </span>
                            <span className={`font-mono font-semibold ${over ? "text-[var(--up)]" : ""}`}>
                              {pct.toFixed(1)}%
                            </span>
                          </div>
                          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--border)]">
                            <div
                              className={`h-full rounded-full transition-[width] duration-500 ${over ? "bg-[#d92d20]" : "bg-[#173763]"}`}
                              style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                            />
                          </div>
                          <p className={`mt-1.5 text-xs tabular-nums ${over ? "font-medium text-[var(--up)]" : "text-[var(--dim)]"}`}>
                            {over
                              ? `已超上限 ${fmtMoney(capUsed - capAmount, market)}`
                              : `还可加 ${fmtMoney(capAmount - capUsed, market)}${price !== undefined && price > 0 ? ` · 约 ${fmtNum(Math.floor((capAmount - capUsed) / price / lot) * lot, 4)} 股` : ""}`}
                          </p>
                        </>
                      );
                    })()}
                  {plan.maxShares !== null && (
                    <p className="mt-1.5 text-[13px] tabular-nums text-[var(--dim)]">
                      股数上限 · 持仓 {fmtNum(qty, 4)} / {fmtNum(plan.maxShares, 4)} 股
                      {qty > plan.maxShares ? (
                        <span className="font-medium text-[var(--up)]"> · 已超 {fmtNum(qty - plan.maxShares, 4)} 股</span>
                      ) : (
                        <span> · 还可加 {fmtNum(plan.maxShares - qty, 4)} 股</span>
                      )}
                    </p>
                  )}
                  {capAmount === null && plan.maxPct !== null && (
                    <p className="mt-1.5 text-xs text-[var(--dim)]">
                      仓位上限为总资金的 {plan.maxPct}%（未填总资金，填上后显示进度）
                    </p>
                  )}
                </section>
              )}
              <div className="flex items-center gap-2.5 rounded-2xl border border-[var(--border)] px-3.5 py-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#173763]/[0.08] text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]">
                  <Bell size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">价格到位邮件提醒</p>
                  <p className="truncate text-xs text-[var(--dim)]">
                    {!emailConfig.to || !emailConfig.hasPassword
                      ? "还没配置邮箱，点右侧设置后生效"
                      : !emailConfig.enabled
                        ? "全局提醒已关闭"
                        : plan.alertEnabled
                          ? `加仓/减仓/止损到位发到 ${emailConfig.to}`
                          : "这只标的的提醒已关闭"}
                  </p>
                </div>
                <button
                  type="button"
                  className="shrink-0 text-sm font-medium text-[#173763] dark:text-[#a9c4e8]"
                  onClick={onOpenAlertSettings}
                >
                  设置
                </button>
                <Switch
                  checked={plan.alertEnabled}
                  label={`${holding.name || holding.symbol}邮件提醒开关`}
                  onChange={(v) => save.mutate(planPayload(plan, { alertEnabled: v }))}
                />
              </div>

              {/* 减仓区（上）：涨到目标价卖出 */}
              <section aria-label="减仓计划">
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#d92d20]/10 text-[var(--up)]">
                    <TrendingUp size={15} />
                  </span>
                  <h3 className="text-[15px] font-semibold">减仓计划</h3>
                  {tpViews.length > 0 && (
                    <span className="text-[13px] tabular-nums text-[var(--dim)]">
                      已执行 {tpViews.filter((v) => v.executed).length}/{tpViews.length} 档
                    </span>
                  )}
                  <span className="ml-auto text-xs text-[var(--dim)]">涨到目标价卖出</span>
                </div>
                {tpViews.length === 0 ? (
                  <div className="flex items-center justify-between gap-3 rounded-2xl border border-dashed border-[var(--border)] px-3.5 py-3">
                    <p className="text-sm text-[var(--dim)]">还没设减仓目标，涨到多少减多少先写下来。</p>
                    <button
                      type="button"
                      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-alt)] px-3 text-sm font-medium transition active:scale-[0.97]"
                      onClick={() => openEditor({ addKind: "tp" })}
                    >
                      <Plus size={13} /> 添加
                    </button>
                  </div>
                ) : (
                  <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)]">
                    {tpViews.map((view) => stepRow(view))}
                  </ul>
                )}
                {(plan.stopPrice !== null || plan.maxLossAmount !== null || plan.maxLossPct !== null) && (
                  <div className="mt-2 rounded-2xl bg-[#d92d20]/[0.05] px-3.5 py-2.5 text-sm leading-relaxed tabular-nums dark:bg-[#d92d20]/10">
                    {plan.stopPrice !== null && (
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className="flex items-center gap-1 font-medium text-[var(--up)]">
                          <AlertTriangle size={13} /> 止损线
                        </span>
                        <span className="font-mono font-semibold">{fmtPrice(plan.stopPrice)}</span>
                        {price !== undefined && price > 0 && (
                          <span className={`font-mono text-xs ${pnlClass(plan.stopPrice - price)}`}>
                            距现价 {(((plan.stopPrice - price) / price) * 100).toFixed(2)}%
                          </span>
                        )}
                        {price !== undefined && price <= plan.stopPrice && (
                          <span className="rounded-full bg-[#d92d20] px-2 py-0.5 text-xs font-medium text-white">
                            已触及
                          </span>
                        )}
                        {plan.stopNote && <span className="text-[var(--dim)]">{plan.stopNote}</span>}
                        {plan.stopAlertedAt && (
                          <span className="flex items-center gap-1 text-xs text-[var(--dim)]">
                            <Bell size={11} /> 已邮件提醒 {fmtClock(plan.stopAlertedAt)}
                          </span>
                        )}
                        {!plan.stopAlertedAt && plan.stopAlertFailCount > 0 && (
                          <span className="text-xs text-[var(--warn)]">
                            提醒发送失败 {plan.stopAlertFailCount} 次
                          </span>
                        )}
                        {(plan.stopAlertedAt || plan.stopAlertFailCount > 0) && (
                          <button
                            type="button"
                            className="text-xs font-medium text-[#173763] underline-offset-2 hover:underline dark:text-[#a9c4e8]"
                            disabled={resetAlert.isPending}
                            onClick={() => resetAlert.mutate({ kind: "stop", stepId: null })}
                          >
                            重置提醒
                          </button>
                        )}
                      </p>
                    )}
                    {plan.maxLossAmount !== null && (
                      <p className="text-[var(--dim)]">
                        最大亏损 {fmtMoney(plan.maxLossAmount, market)}
                        {unrealized !== null &&
                          (unrealized <= -plan.maxLossAmount ? (
                            <span className="font-medium text-[var(--up)]"> · 当前浮亏已达上限</span>
                          ) : (
                            <span> · 当前浮动 {fmtMoney(unrealized, market, true)}</span>
                          ))}
                      </p>
                    )}
                    {plan.maxLossPct !== null && (
                      <p className="text-[var(--dim)]">
                        最大亏损比例 {plan.maxLossPct}%
                        {unrealizedPct !== null && (
                          <span className={unrealizedPct * 100 <= -plan.maxLossPct ? "font-medium text-[var(--up)]" : ""}>
                            {" "}· 当前 {fmtPct(unrealizedPct)}
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                )}
              </section>

              {/* 现价 / 成本参考线：上方卖、下方买 */}
              <div className="flex items-center gap-2.5" aria-label="现价与成本参考">
                <span aria-hidden className="h-px flex-1 bg-[var(--border)]" />
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-full bg-[#173763]/[0.07] px-3 py-1.5 text-xs tabular-nums dark:bg-[#7aa2d6]/15">
                  <span className="font-medium">
                    现价 <span className="font-mono font-semibold">{price !== undefined ? fmtPrice(price) : "—"}</span>
                  </span>
                  {qty !== 0 && holding.avgCost > 0 && (
                    <span className="text-[var(--dim)]">
                      成本 <span className="font-mono">{fmtPrice(holding.avgCost)}</span>
                      {unrealizedPct !== null && (
                        <span className={`ml-1 font-mono ${pnlClass(unrealizedPct)}`}>{fmtPct(unrealizedPct)}</span>
                      )}
                    </span>
                  )}
                </span>
                <span aria-hidden className="h-px flex-1 bg-[var(--border)]" />
              </div>

              {/* 加仓区（下）：跌到触发价买入 */}
              <section aria-label="加仓计划">
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#173763]/[0.08] text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]">
                    <TrendingDown size={15} />
                  </span>
                  <h3 className="text-[15px] font-semibold">加仓计划</h3>
                  {addViews.length > 0 && (
                    <span className="text-[13px] tabular-nums text-[var(--dim)]">
                      已执行 {addViews.filter((v) => v.executed).length}/{addViews.length} 档
                    </span>
                  )}
                  <span className="ml-auto text-xs text-[var(--dim)]">跌到触发价买入</span>
                </div>
                {addViews.length === 0 ? (
                  <div className="flex items-center justify-between gap-3 rounded-2xl border border-dashed border-[var(--border)] px-3.5 py-3">
                    <p className="text-sm text-[var(--dim)]">还没设加仓阶梯，跌到多少加多少提前定好。</p>
                    <button
                      type="button"
                      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--surface-alt)] px-3 text-sm font-medium transition active:scale-[0.97]"
                      onClick={() => openEditor({ addKind: "add" })}
                    >
                      <Plus size={13} /> 添加
                    </button>
                  </div>
                ) : (
                  <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)]">
                    {addViews.map((view) => stepRow(view))}
                  </ul>
                )}
              </section>

              {pendingAdds.length > 0 && (
                <section aria-label="加仓执行完模拟" className="rounded-2xl bg-[var(--surface-alt)]/70 p-3.5">
                  <h3 className="text-[15px] font-semibold">全部加仓档执行完后（模拟）</h3>
                  <dl className="mt-2.5 grid grid-cols-3 gap-x-2 text-sm tabular-nums [&_dd]:whitespace-nowrap">
                    <div>
                      <dt className="text-xs text-[var(--dim)]">总股数</dt>
                      <dd className="mt-0.5 font-mono font-medium">{fmtNum(simTotalShares, 4)} 股</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--dim)]">摊薄后成本</dt>
                      <dd className="mt-0.5 font-mono font-medium">{simAvg !== null ? fmtPrice(simAvg) : "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--dim)]">总投入</dt>
                      <dd className="mt-0.5 font-mono font-medium">{fmtMoney(simInvested, market)}</dd>
                    </div>
                  </dl>
                  <p className="mt-2 text-xs leading-relaxed tabular-nums text-[var(--dim)]">
                    还需投入约 {fmtMoney(simAmount, market)}（{pendingAdds.length} 档未执行）
                    {capAmount !== null &&
                      (simInvested > capAmount ? (
                        <span className="font-medium text-[var(--up)]">
                          {" "}· 总投入将超上限 {fmtMoney(simInvested - capAmount, market)}
                        </span>
                      ) : (
                        <span> · 总投入占上限 {((simInvested / capAmount) * 100).toFixed(1)}%，不超限</span>
                      ))}
                    {plan.maxShares !== null && simTotalShares > plan.maxShares && (
                      <span className="font-medium text-[var(--up)]">
                        {" "}· 总股数将超上限 {fmtNum(simTotalShares - plan.maxShares, 4)} 股
                      </span>
                    )}
                  </p>
                </section>
              )}

              {plan.logic && (
                <section aria-label="持有逻辑">
                  <h3 className="mb-2 text-sm font-semibold">持有逻辑</h3>
                  <p className="whitespace-pre-wrap rounded-2xl border border-[var(--border)] p-3.5 text-sm leading-7">
                    {plan.logic}
                  </p>
                </section>
              )}

              <p className="text-[13px] tabular-nums text-[var(--dim)]">
                计划创建于 {plan.createdAt.slice(0, 10)} · 更新于 {plan.updatedAt.slice(0, 10)}{" "}
                {fmtClock(plan.updatedAt)}
              </p>
            </div>
          )}
        </div>
        </div>

        {(mode === "edit" || (tab === "plan" && plan)) && (
        <div className="shrink-0 border-t border-[var(--border)] px-4 py-3 pb-safe">
          {mode === "edit" ? (
            <div className="flex gap-2">
              <button type="button" className={`${btnGhost} min-h-11 rounded-full px-5`} onClick={() => setMode("view")}>
                取消
              </button>
              <button
                type="button"
                className={`min-h-11 flex-1 rounded-full text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40 ${navyBg}`}
                disabled={save.isPending}
                onClick={saveDraft}
              >
                {save.isPending ? "保存中…" : "保存交易计划"}
              </button>
            </div>
          ) : plan ? (
            <div className="flex items-center gap-2">
              {confirmDelete ? (
                <button
                  type="button"
                  data-keep-confirm
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-[#d92d20] px-4 text-sm font-medium text-white transition active:scale-[0.97] disabled:opacity-40"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  <Trash2 size={14} /> 确认删除计划
                </button>
              ) : (
                <button
                  type="button"
                  data-keep-confirm
                  aria-label="删除交易计划"
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={17} />
                </button>
              )}
              <button
                type="button"
                className={`min-h-11 flex-1 rounded-full text-sm font-medium text-white transition active:scale-[0.98] ${navyBg}`}
                onClick={() => openEditor()}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Pencil size={14} /> 编辑计划
                </span>
              </button>
            </div>
          ) : (
            <button type="button" className={`${btnGhost} min-h-11 w-full rounded-full`} onClick={onClose}>
              关闭
            </button>
          )}
        </div>
        )}
      </div>
      {executeTarget && (
        <ExecuteStepSheet
          view={executeTarget}
          holding={holding}
          price={price}
          lot={lot}
          pending={executeStep.isPending}
          onClose={() => setExecuteTarget(null)}
          onSubmit={(args) =>
            executeStep.mutate({ kind: executeTarget.kind, stepId: executeTarget.id, ...args })
          }
        />
      )}
      {undoTarget && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={`撤销${undoTarget.title}执行`}
        >
          <button
            type="button"
            aria-label="取消撤销"
            className="absolute inset-0 cursor-default"
            onClick={() => setUndoTarget(null)}
          />
          <div className="sheet-up relative w-full max-w-md rounded-t-3xl bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl">
            <h3 className="text-base font-semibold">撤销{undoTarget.title}的执行？</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
              {undoTarget.executedTradeId !== null
                ? "这一档关联了一笔交易记录。只撤销标记会保留那笔交易；同时删除则持仓与盈亏随之重算。"
                : "这一档只是标记执行、没有关联交易，撤销后恢复为未执行。"}
            </p>
            <div className="mt-4 space-y-2">
              <button
                type="button"
                className={`min-h-11 w-full rounded-full text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40 ${navyBg}`}
                disabled={markStep.isPending}
                onClick={() =>
                  markStep.mutate({ kind: undoTarget.kind, stepId: undoTarget.id, executed: false })
                }
              >
                {undoTarget.executedTradeId !== null ? "仅撤销标记（保留交易记录）" : "撤销执行"}
              </button>
              {undoTarget.executedTradeId !== null && (
                <button
                  type="button"
                  className="min-h-11 w-full rounded-full bg-[#d92d20] text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
                  disabled={markStep.isPending}
                  onClick={() =>
                    markStep.mutate({
                      kind: undoTarget.kind,
                      stepId: undoTarget.id,
                      executed: false,
                      deleteLinkedTrade: true,
                    })
                  }
                >
                  同时删除关联的交易记录
                </button>
              )}
              <button
                type="button"
                className={`${btnGhost} min-h-11 w-full rounded-full`}
                onClick={() => setUndoTarget(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 「执行这档」成交抽屉：方向与标的由档位决定，只核对实际成交价、
    数量、日期与费用；保存后记入交易记录并自动给该档打勾关联。 */
function ExecuteStepSheet({
  view,
  holding,
  price,
  lot,
  pending,
  onClose,
  onSubmit,
}: {
  view: StepView;
  holding: Holding;
  price: number | undefined;
  lot: number;
  pending: boolean;
  onClose: () => void;
  onSubmit: (args: { price: number; quantity: number; fee: number; tradeDate: string }) => void;
}) {
  const isAdd = view.kind === "add";
  const [execPrice, setExecPrice] = useState(() =>
    String(roundTo(view.triggered && price !== undefined ? price : view.planPrice, 4)),
  );
  const [execQty, setExecQty] = useState(() =>
    view.tradeQty !== null && view.tradeQty > 0 ? String(view.tradeQty) : "",
  );
  const [execFee, setExecFee] = useState("");
  const [execDate, setExecDate] = useState(todayStr());
  const [formError, setFormError] = useState("");
  const amount = (parseNum(execPrice) ?? 0) * (parseNum(execQty) ?? 0);
  const qtyNum = parseNum(execQty);
  const lotWarning =
    isAdd && lot > 1 && qtyNum !== null && qtyNum % lot !== 0
      ? `数量不是每手 ${lot} 股的整数倍，下单前核对。`
      : "";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const p = parseNum(execPrice);
    if (p === null || p <= 0) return setFormError("成交价要大于 0。");
    const q = parseNum(execQty);
    if (q === null || q <= 0) return setFormError("数量要大于 0。");
    const fee = parseNum(execFee);
    if (execFee.trim() !== "" && (fee === null || fee < 0)) return setFormError("费用不能为负数。");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(execDate)) return setFormError("请选择交易日期。");
    setFormError("");
    onSubmit({ price: p, quantity: q, fee: fee ?? 0, tradeDate: execDate });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={`执行${view.title}`}
    >
      <button type="button" aria-label="关闭执行抽屉" className="absolute inset-0 cursor-default" onClick={onClose} />
      <form
        onSubmit={submit}
        className="sheet-up relative w-full max-w-md rounded-t-3xl bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-base font-semibold">
              <span
                className={`rounded-md px-1.5 py-0.5 text-xs font-semibold text-white ${
                  isAdd ? "bg-[var(--up)]" : "bg-[var(--down)]"
                }`}
              >
                {isAdd ? "买入" : "卖出"}
              </span>
              执行{view.title}
            </h3>
            <p className="mt-1 text-[13px] tabular-nums text-[var(--dim)]">
              {holding.name || holding.symbol} {holding.symbol} · 计划价 {fmtPrice(view.planPrice)}
              {price !== undefined ? ` · 现价 ${fmtPrice(price)}` : ""}
              {view.detail ? ` · ${view.detail}` : ""}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface-alt)] text-[var(--dim)] transition active:scale-95"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="exec-price">
              实际成交价（{MARKETS[holding.market].currency}）*
            </label>
            <input
              id="exec-price"
              aria-label="实际成交价"
              value={execPrice}
              onChange={(e) => setExecPrice(e.target.value)}
              inputMode="decimal"
              autoFocus
              className={`${inputCls} font-mono tabular-nums`}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="exec-qty">
              {isAdd ? "加仓" : "减仓"}数量（股）*
            </label>
            <input
              id="exec-qty"
              aria-label="执行数量（股）"
              value={execQty}
              onChange={(e) => setExecQty(e.target.value)}
              placeholder="股数"
              inputMode="decimal"
              className={`${inputCls} font-mono tabular-nums`}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="exec-date">交易日期 *</label>
            <input
              id="exec-date"
              aria-label="交易日期"
              type="date"
              value={execDate}
              onChange={(e) => setExecDate(e.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="exec-fee">费用（佣金+税费）</label>
            <input
              id="exec-fee"
              aria-label="费用"
              value={execFee}
              onChange={(e) => setExecFee(e.target.value)}
              placeholder="0"
              inputMode="decimal"
              className={`${inputCls} font-mono tabular-nums`}
            />
          </div>
        </div>

        {lotWarning && <p className="mt-2 text-xs text-[var(--warn)]">{lotWarning}</p>}
        {amount > 0 && (
          <p className="mt-2.5 text-sm tabular-nums text-[var(--dim)]">
            成交金额约{" "}
            <span className="font-mono font-medium text-[var(--text)]">
              {fmtMoney(amount, holding.market)}
            </span>
          </p>
        )}
        {formError && (
          <p role="alert" className="mt-2 text-sm text-[var(--warn)]">
            {formError}
          </p>
        )}
        <button
          type="submit"
          disabled={pending}
          className={`mt-4 min-h-11 w-full rounded-full text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40 ${
            view.triggered ? "bg-[#d92d20]" : navyBg
          }`}
        >
          {pending ? "保存中…" : `保存${isAdd ? "买入" : "卖出"}并标记已执行`}
        </button>
        <p className="mt-2 text-center text-[11px] text-[var(--dim)]">
          保存后记入交易记录，这一档自动打勾，不用再手动标记。
        </p>
      </form>
    </div>
  );
}

function PlanField({
  label,
  value,
  onChange,
  placeholder,
  suffix,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  suffix?: string;
}) {
  return (
    <label className="block min-w-0">
      <span className={labelCls}>{label}</span>
      <span className="relative block">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          inputMode="decimal"
          aria-label={label}
          className={`${inputCls} font-mono tabular-nums ${suffix ? "pr-9" : ""}`}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[var(--dim)]">
            {suffix}
          </span>
        )}
      </span>
    </label>
  );
}

function PlanEditor({
  highlightStepId,
  draft,
  setDraft,
  holding,
  price,
  lot,
  calcCapital,
}: {
  highlightStepId: string | null;
  draft: PlanDraft;
  setDraft: (d: PlanDraft) => void;
  holding: Holding;
  price: number | undefined;
  lot: number;
  calcCapital: number | undefined;
}) {
  const market = holding.market;
  const currency = MARKETS[market].currency;
  const [gridOpen, setGridOpen] = useState(false);
  const [gridBase, setGridBase] = useState("");
  const [gridDrop, setGridDrop] = useState("");
  const [gridCount, setGridCount] = useState("");
  const [gridAmount, setGridAmount] = useState("");
  const [gridError, setGridError] = useState("");

  const set = (patch: Partial<PlanDraft>) => setDraft({ ...draft, ...patch });
  useEffect(() => {
    if (!highlightStepId) return;
    const t = setTimeout(() => {
      document
        .getElementById(`plan-step-${highlightStepId}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 60);
    return () => clearTimeout(t);
  }, [highlightStepId]);
  const dropOf = (trigger: number) =>
    holding.avgCost > 0 ? String(roundTo(((holding.avgCost - trigger) / holding.avgCost) * 100, 2)) : "";

  const patchTp = (id: string, patch: Partial<TpDraft>) =>
    set({ takeProfits: draft.takeProfits.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  const patchAdd = (id: string, patch: Partial<AddDraft>) =>
    set({ addSteps: draft.addSteps.map((s) => (s.id === id ? { ...s, ...patch } : s)) });

  const generateGrid = () => {
    const base = parseNum(gridBase) ?? price ?? (holding.avgCost > 0 ? holding.avgCost : null);
    const drop = parseNum(gridDrop);
    const count = Math.round(parseNum(gridCount) ?? 0);
    const amount = parseNum(gridAmount);
    if (base === null || base <= 0) return setGridError("填一下基准价（留空则用现价）。");
    if (drop === null || drop <= 0 || drop >= 100) return setGridError("每跌百分比要大于 0、小于 100。");
    if (count < 1 || count > 20) return setGridError("档数填 1–20。");
    if (amount === null || amount <= 0) return setGridError("填一下每档加仓金额。");
    setGridError("");
    const steps: AddDraft[] = [];
    for (let i = 1; i <= count; i++) {
      const trigger = roundTo(base * (1 - drop / 100) ** i, 4);
      const shares = Math.floor(amount / trigger / lot) * lot;
      steps.push({
        id: newStepId(),
        triggerPrice: String(trigger),
        dropPct: dropOf(trigger),
        shares: shares > 0 ? String(shares) : "",
        amount: String(amount),
        executed: false,
        executedDate: null,
        executedTradeId: null,
        executedPrice: null,
        executedShares: null,
        alertedAt: null,
        alertFailCount: 0,
      });
    }
    set({ addSteps: steps });
    setGridOpen(false);
  };

  const sectionTitle = (icon: React.ReactNode, text: string, extra?: React.ReactNode) => (
    <div className="mb-2.5 flex items-center justify-between gap-2">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold">
        <span className="text-[var(--dim)]">{icon}</span>
        {text}
      </h3>
      {extra}
    </div>
  );
  const addRowBtn = (label: string, onClick: () => void) => (
    <button
      type="button"
      className="inline-flex min-h-9 items-center gap-1 rounded-full bg-[var(--surface-alt)] px-3 text-[13px] font-medium transition active:scale-[0.97]"
      onClick={onClick}
    >
      <Plus size={13} /> {label}
    </button>
  );
  const removeRowBtn = (label: string, onClick: () => void) => (
    <button
      type="button"
      aria-label={label}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
      onClick={onClick}
    >
      <Trash2 size={15} />
    </button>
  );

  return (
    <div className="space-y-6">
      <div>
        {sectionTitle(<Target size={15} />, "计划状态")}
        <div className="flex rounded-xl bg-[var(--surface-alt)] p-1" role="group" aria-label="计划状态">
          {(Object.keys(PLAN_STATUS_LABEL) as PlanStatus[]).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={draft.status === s}
              onClick={() => set({ status: s })}
              className={`min-h-10 flex-1 rounded-lg text-sm transition active:scale-[0.98] ${
                draft.status === s
                  ? "bg-[var(--surface)] font-semibold shadow-sm"
                  : "font-medium text-[var(--dim)]"
              }`}
            >
              {PLAN_STATUS_LABEL[s]}
            </button>
          ))}
        </div>
      </div>

      <div>
        {sectionTitle(<Shield size={15} />, "总仓位上限")}
        <div className="grid grid-cols-2 gap-2.5">
          <PlanField
            label={`最高金额（${currency}）`}
            value={draft.maxAmount}
            onChange={(v) => set({ maxAmount: v })}
            placeholder="如 300000"
          />
          <PlanField
            label="最高股数"
            value={draft.maxShares}
            onChange={(v) => set({ maxShares: v })}
            placeholder="股"
            suffix="股"
          />
          <PlanField
            label="或占总资金"
            value={draft.maxPct}
            onChange={(v) => set({ maxPct: v })}
            placeholder="如 30"
            suffix="%"
          />
          <PlanField
            label={`总资金（${currency}）`}
            value={draft.totalCapital}
            onChange={(v) => set({ totalCapital: v })}
            placeholder={calcCapital ? `计算器已存 ${fmtNum(calcCapital, 0)}` : "配合百分比用"}
          />
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
          金额与股数可只填一个，也可都填；填了百分比时，总资金留空则用仓位计算器里该市场的已存资金。
        </p>
      </div>

      <div>
        {sectionTitle(
          <TrendingUp size={15} />,
          "减仓计划 · 目标位",
          addRowBtn("加一档", () =>
            set({
              takeProfits: [
                ...draft.takeProfits,
                { id: newStepId(), price: "", reducePct: "", reduceShares: "", executed: false, executedDate: null, executedTradeId: null, executedPrice: null, executedShares: null, alertedAt: null, alertFailCount: 0 },
              ],
            }),
          ),
        )}
        {draft.takeProfits.length === 0 ? (
          <p className="text-[13px] text-[var(--dim)]">还没设减仓目标。涨到多少减多少，先写下来。</p>
        ) : (
          <div className="space-y-2.5">
            {draft.takeProfits.map((s, i) => {
              const p = parseNum(s.price);
              return (
                <div
                  key={s.id}
                  id={`plan-step-${s.id}`}
                  className={`rounded-2xl border p-3 ${
                    highlightStepId === s.id
                      ? "border-[#173763]/50 ring-2 ring-[#173763]/25 dark:border-[#7aa2d6]/50 dark:ring-[#7aa2d6]/25"
                      : "border-[var(--border)]"
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[13px] font-medium tabular-nums">
                      减仓 {i + 1} 档
                      {p !== null && price !== undefined && price > 0 && (
                        <span className={`ml-2 font-mono text-xs ${pnlClass(p - price)}`}>
                          距现价 {(((p - price) / price) * 100).toFixed(2)}%
                        </span>
                      )}
                      {s.executed && (
                        <span className="ml-2 text-xs text-[var(--dim)]">
                          已执行{s.executedDate ? ` ${s.executedDate}` : ""}
                          {s.executedPrice !== null && s.executedShares !== null
                            ? ` · 实际 ${fmtPrice(s.executedPrice)} × ${fmtNum(s.executedShares, 4)} 股`
                            : ""}
                        </span>
                      )}
                    </span>
                    {removeRowBtn(`删除减仓 ${i + 1} 档`, () =>
                      set({ takeProfits: draft.takeProfits.filter((x) => x.id !== s.id) }),
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <PlanField label="目标价" value={s.price} onChange={(v) => patchTp(s.id, { price: v })} placeholder="价格" />
                    <PlanField
                      label="减仓比例"
                      value={s.reducePct}
                      suffix="%"
                      onChange={(v) => {
                        const pct = parseNum(v);
                        patchTp(s.id, {
                          reducePct: v,
                          reduceShares:
                            pct !== null && holding.quantity > 0
                              ? String(Math.round((holding.quantity * pct) / 100))
                              : s.reduceShares,
                        });
                      }}
                      placeholder="如 30"
                    />
                    <PlanField
                      label="减仓股数"
                      value={s.reduceShares}
                      suffix="股"
                      onChange={(v) => {
                        const shares = parseNum(v);
                        patchTp(s.id, {
                          reduceShares: v,
                          reducePct:
                            shares !== null && holding.quantity > 0
                              ? String(roundTo((shares / holding.quantity) * 100, 2))
                              : s.reducePct,
                        });
                      }}
                      placeholder="股"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        {sectionTitle(
          <TrendingDown size={15} />,
          "加仓计划 · 下跌阶梯",
          <span className="flex gap-1.5">
            <button
              type="button"
              aria-expanded={gridOpen}
              className="inline-flex min-h-9 items-center rounded-full bg-[#173763]/[0.08] px-3 text-[13px] font-medium text-[#173763] transition active:scale-[0.97] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]"
              onClick={() => setGridOpen((v) => !v)}
            >
              网格生成
            </button>
            {addRowBtn("加一档", () =>
              set({
                addSteps: [
                  ...draft.addSteps,
                  { id: newStepId(), triggerPrice: "", dropPct: "", shares: "", amount: "", executed: false, executedDate: null, executedTradeId: null, executedPrice: null, executedShares: null, alertedAt: null, alertFailCount: 0 },
                ],
              }),
            )}
          </span>,
        )}
        {gridOpen && (
          <div className="mb-2.5 rounded-2xl bg-[var(--surface-alt)]/70 p-3">
            <div className="grid grid-cols-2 gap-2">
              <PlanField
                label="基准价（留空用现价）"
                value={gridBase}
                onChange={setGridBase}
                placeholder={price !== undefined ? fmtPrice(price) : "价格"}
              />
              <PlanField label="每跌" value={gridDrop} onChange={setGridDrop} placeholder="如 5" suffix="%" />
              <PlanField label="共几档" value={gridCount} onChange={setGridCount} placeholder="如 3" suffix="档" />
              <PlanField label={`每档金额（${currency}）`} value={gridAmount} onChange={setGridAmount} placeholder="如 20000" />
            </div>
            {gridError && (
              <p role="alert" className="mt-2 text-[13px] text-[var(--warn)]">
                {gridError}
              </p>
            )}
            <button
              type="button"
              className={`mt-3 min-h-10 w-full rounded-full text-sm font-medium text-white transition active:scale-[0.98] ${navyBg}`}
              onClick={generateGrid}
            >
              生成阶梯（替换现有加仓档，生成后可逐档改）
            </button>
          </div>
        )}
        {draft.addSteps.length === 0 ? (
          <p className="text-[13px] text-[var(--dim)]">
            还没设加仓阶梯。跌到多少加多少，提前定好，跌的时候不用临时拍脑袋。
          </p>
        ) : (
          <div className="space-y-2.5">
            {draft.addSteps.map((s, i) => {
              const trigger = parseNum(s.triggerPrice);
              const shares = parseNum(s.shares);
              return (
                <div
                  key={s.id}
                  id={`plan-step-${s.id}`}
                  className={`rounded-2xl border p-3 ${
                    highlightStepId === s.id
                      ? "border-[#173763]/50 ring-2 ring-[#173763]/25 dark:border-[#7aa2d6]/50 dark:ring-[#7aa2d6]/25"
                      : "border-[var(--border)]"
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[13px] font-medium tabular-nums">
                      加仓 {i + 1} 档
                      {trigger !== null && price !== undefined && price > 0 && (
                        <span className="ml-2 font-mono text-xs text-[var(--dim)]">
                          距现价 {(((trigger - price) / price) * 100).toFixed(2)}%
                        </span>
                      )}
                      {s.executed && (
                        <span className="ml-2 text-xs text-[var(--dim)]">
                          已执行{s.executedDate ? ` ${s.executedDate}` : ""}
                          {s.executedPrice !== null && s.executedShares !== null
                            ? ` · 实际 ${fmtPrice(s.executedPrice)} × ${fmtNum(s.executedShares, 4)} 股`
                            : ""}
                        </span>
                      )}
                    </span>
                    {removeRowBtn(`删除加仓 ${i + 1} 档`, () =>
                      set({ addSteps: draft.addSteps.filter((x) => x.id !== s.id) }),
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <PlanField
                      label="触发价"
                      value={s.triggerPrice}
                      placeholder="价格"
                      onChange={(v) => {
                        const p = parseNum(v);
                        patchAdd(s.id, { triggerPrice: v, dropPct: p !== null ? dropOf(p) : s.dropPct });
                      }}
                    />
                    <PlanField
                      label="较成本跌幅"
                      value={s.dropPct}
                      suffix="%"
                      placeholder={holding.avgCost > 0 ? "如 5" : "无成本"}
                      onChange={(v) => {
                        const pct = parseNum(v);
                        patchAdd(s.id, {
                          dropPct: v,
                          triggerPrice:
                            pct !== null && holding.avgCost > 0
                              ? String(roundTo(holding.avgCost * (1 - pct / 100), 4))
                              : s.triggerPrice,
                        });
                      }}
                    />
                    <PlanField
                      label="加仓股数"
                      value={s.shares}
                      suffix="股"
                      placeholder="股"
                      onChange={(v) => {
                        const sh = parseNum(v);
                        patchAdd(s.id, {
                          shares: v,
                          amount:
                            sh !== null && trigger !== null ? String(roundTo(sh * trigger, 2)) : s.amount,
                        });
                      }}
                    />
                    <PlanField
                      label={`加仓金额（${currency}）`}
                      value={s.amount}
                      placeholder="金额"
                      onChange={(v) => {
                        const amt = parseNum(v);
                        patchAdd(s.id, {
                          amount: v,
                          shares:
                            amt !== null && trigger !== null && trigger > 0
                              ? String(Math.floor(amt / trigger / lot) * lot)
                              : s.shares,
                        });
                      }}
                    />
                  </div>
                  {shares !== null && lot > 1 && shares % lot !== 0 && (
                    <p className="mt-1.5 text-[11px] text-[var(--warn)]">
                      {shares} 股不是每手 {lot} 股的整数倍，下单前核对（按金额填会自动取整）。
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
          触发价与较成本跌幅互算；股数与金额互算，金额换股数按每手 {lot} 股向下取整。
        </p>
      </div>

      <div>
        {sectionTitle(<AlertTriangle size={15} />, "止损 / 风控（可选）")}
        <div className="grid grid-cols-3 gap-2">
          <PlanField label="止损价" value={draft.stopPrice} onChange={(v) => set({ stopPrice: v })} placeholder="价格" />
          <PlanField
            label={`最大亏损（${currency}）`}
            value={draft.maxLossAmount}
            onChange={(v) => set({ maxLossAmount: v })}
            placeholder="金额"
          />
          <PlanField
            label="最大亏损比例"
            value={draft.maxLossPct}
            suffix="%"
            onChange={(v) => set({ maxLossPct: v })}
            placeholder="如 10"
          />
        </div>
        <label className="mt-2.5 block">
          <span className={labelCls}>触发条件备注</span>
          <input
            value={draft.stopNote}
            onChange={(e) => set({ stopNote: e.target.value })}
            placeholder="如：收盘跌破才算触发，不看盘中"
            aria-label="止损触发条件备注"
            className={inputCls}
          />
        </label>
      </div>

      <div>
        {sectionTitle(<NotebookPen size={15} />, "持有逻辑 / 备注")}
        <div className="group relative">
          <textarea
            value={draft.logic}
            onChange={(e) => set({ logic: e.target.value })}
            placeholder="为什么买这只？什么情况加仓、什么情况离场？写给下跌时那个想改主意的自己。"
            aria-label="持有逻辑"
            rows={5}
            className="w-full resize-none bg-transparent text-[15px] leading-7 text-[var(--text)] outline-none placeholder:text-[var(--dim)]/55"
          />
          <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-[var(--border)]" />
          <span
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] origin-left scale-x-0 bg-[#173763] transition-transform duration-300 group-focus-within:scale-x-100 dark:bg-[#7aa2d6]"
          />
        </div>
      </div>
    </div>
  );
}

/** iOS 式开关。 */
function Switch({
  checked,
  label,
  onChange,
  size,
}: {
  checked: boolean;
  label: string;
  onChange: (v: boolean) => void;
  size?: "sm";
}) {
  const sm = size === "sm";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`relative shrink-0 rounded-full transition-colors duration-200 ${
        sm ? "h-5 w-9 min-h-0" : "h-7 w-12"
      } ${
        checked
          ? "bg-[#173763] dark:bg-[#7aa2d6]"
          : "bg-[var(--surface-alt)] ring-1 ring-inset ring-[var(--border)]"
      }`}
      onClick={() => onChange(!checked)}
    >
      <span
        aria-hidden
        className={`absolute top-0.5 rounded-full bg-white shadow transition-all duration-200 ${
          sm ? "h-4 w-4" : "h-6 w-6"
        } ${checked ? (sm ? "left-[18px]" : "left-[22px]") : "left-0.5"}`}
      />
    </button>
  );
}

const EMAIL_PRESETS: { label: string; host: string; port: number; secure: boolean; hint: string }[] = [
  { label: "QQ邮箱", host: "smtp.qq.com", port: 465, secure: true, hint: "授权码在 QQ邮箱设置 → 账号 → POP3/SMTP 服务里生成" },
  { label: "163邮箱", host: "smtp.163.com", port: 465, secure: true, hint: "授权码在 163邮箱设置 → POP3/SMTP/IMAP 里开启并生成" },
  { label: "Gmail", host: "smtp.gmail.com", port: 465, secure: true, hint: "需开启两步验证后生成应用专用密码" },
  { label: "Outlook", host: "smtp.office365.com", port: 587, secure: false, hint: "使用邮箱密码或应用密码" },
  { label: "iCloud", host: "smtp.mail.me.com", port: 587, secure: false, hint: "使用 Apple ID 的 App 专用密码" },
];

/** 邮件提醒设置：收件邮箱、SMTP、发件账号与授权码（只存服务端、
    不回显）、常用邮箱预设、测试发送、立即检查与发送日志。 */
function EmailAlertSheet({
  emailAlerts,
  onClose,
  onCheckNow,
}: {
  emailAlerts: State["emailAlerts"];
  onClose: () => void;
  onCheckNow: () => Promise<{ alertsSent: number; alertsFailed: number }>;
}) {
  const invalidate = useInvalidate();
  const saved = emailAlerts.config;
  const [enabled, setEnabled] = useState(saved.enabled);
  const [to, setTo] = useState(saved.to);
  const [host, setHost] = useState(saved.host);
  const [port, setPort] = useState(String(saved.port));
  const [secure, setSecure] = useState(saved.secure);
  const [user, setUser] = useState(saved.user);
  const [from, setFrom] = useState(saved.from);
  const [password, setPassword] = useState("");
  const [presetHint, setPresetHint] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);

  const formValues = () => ({
    to: to.trim(),
    host: host.trim(),
    port: parseNum(port) ?? 465,
    secure,
    user: user.trim(),
    from: from.trim(),
    password,
  });

  const saveConfig = useMutation({
    mutationFn: () => api.saveEmailConfig({ enabled, ...formValues(), clearPassword: false }),
    onSuccess: (r) => {
      invalidate();
      setPassword("");
      setMessage({
        ok: true,
        text: r.hasPassword ? "已保存，价格到位会自动发邮件提醒。" : "已保存，但还没填授权码，填上后才能发送。",
      });
    },
    onError: (e) => setMessage({ ok: false, text: `保存失败：${e.message}` }),
  });
  const testEmail = useMutation({
    mutationFn: () => api.sendTestEmail(formValues()),
    onSuccess: (r) => {
      invalidate();
      setMessage(
        r.ok
          ? { ok: true, text: `测试邮件已发送到 ${to.trim() || saved.to}，去收件箱看看（也查一下垃圾箱）。` }
          : { ok: false, text: `测试失败：${r.detail}` },
      );
    },
    onError: (e) => setMessage({ ok: false, text: `测试失败：${e.message}` }),
  });

  const checkNow = async () => {
    setChecking(true);
    try {
      const r = await onCheckNow();
      setMessage({
        ok: r.alertsFailed === 0,
        text:
          r.alertsSent > 0
            ? `已检查：${r.alertsSent} 档到位，提醒邮件已发送。`
            : r.alertsFailed > 0
              ? `已检查：${r.alertsFailed} 档到位但发送失败，看下方日志。`
              : "已检查：暂时没有档位价格到位。",
      });
    } catch (e) {
      setMessage({ ok: false, text: `检查失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setChecking(false);
    }
  };

  const field = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    opts?: { placeholder?: string; type?: string; mono?: boolean; autoComplete?: string },
  ) => (
    <label className="block min-w-0">
      <span className={labelCls}>{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={opts?.placeholder}
        type={opts?.type ?? "text"}
        autoComplete={opts?.autoComplete}
        aria-label={label}
        className={`${inputCls} ${opts?.mono ? "font-mono tabular-nums" : ""}`}
      />
    </label>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="邮件提醒设置"
    >
      <button type="button" aria-label="关闭提醒设置" className="absolute inset-0 cursor-default" onClick={onClose} />
      <div className="sheet-up relative flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl bg-[var(--surface)] shadow-[0_-12px_40px_rgba(10,33,66,0.22)] sm:rounded-3xl">
        <div className={`relative shrink-0 px-5 pb-4 pt-4 text-white ${navyBg}`}>
          <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
          <div className="relative flex items-start justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-2 text-lg font-semibold">
                <Bell size={18} /> 邮件提醒设置
              </h3>
              <p className="mt-1 text-[13px] leading-relaxed text-white/65">
                交易计划的加仓档、减仓档、止损线价格到位时，自动发邮件到你的邮箱。
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition active:scale-95"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div className="flex items-center gap-2.5 rounded-2xl border border-[var(--border)] px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">全局提醒</p>
              <p className="text-[11px] text-[var(--dim)]">关掉后所有标的都不发；单只标的可在其计划里单独开关</p>
            </div>
            <Switch checked={enabled} label="全局邮件提醒开关" onChange={setEnabled} />
          </div>

          <p className={`${labelCls} mt-4`}>常用邮箱（点选自动填服务器与端口）</p>
          <div className="flex flex-wrap gap-1.5">
            {EMAIL_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                aria-pressed={host === preset.host}
                className={`min-h-9 rounded-full px-3 text-[13px] transition active:scale-[0.97] ${
                  host === preset.host
                    ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
                onClick={() => {
                  setHost(preset.host);
                  setPort(String(preset.port));
                  setSecure(preset.secure);
                  setPresetHint(preset.hint);
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
          {presetHint && <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">{presetHint}</p>}

          <div className="mt-4 grid grid-cols-2 gap-3">
            <div className="col-span-2">
              {field("收件邮箱（提醒发到这里）", to, setTo, { placeholder: "如 me@qq.com", type: "email" })}
            </div>
            {field("发件账号（你的邮箱）", user, setUser, { placeholder: "如 me@qq.com", type: "email" })}
            {field("发件地址（留空同发件账号）", from, setFrom, { placeholder: "通常留空", type: "email" })}
            {field("SMTP 服务器", host, setHost, { placeholder: "如 smtp.qq.com", mono: true })}
            <div className="grid grid-cols-2 gap-2">
              {field("端口", port, setPort, { placeholder: "465", mono: true })}
              <label className="block min-w-0">
                <span className={labelCls}>加密方式</span>
                <select
                  value={secure ? "ssl" : "starttls"}
                  onChange={(e) => setSecure(e.target.value === "ssl")}
                  aria-label="加密方式"
                  className={inputCls}
                >
                  <option value="ssl">SSL 直连</option>
                  <option value="starttls">STARTTLS</option>
                </select>
              </label>
            </div>
            <div className="col-span-2">
              {field(
                saved.hasPassword ? "授权码（已保存，留空不修改）" : "授权码（邮箱设置里生成，不是登录密码）",
                password,
                setPassword,
                {
                  placeholder: saved.hasPassword ? "••••••••（已保存）" : "在邮箱设置里生成后填这里",
                  type: "password",
                  autoComplete: "new-password",
                },
              )}
              <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
                授权码只保存在服务端、不会回显，也不要发到聊天里。若发送时提示连接被拦截，去 Muse 设置 → 权限 →
                Direct network protocols 开启 email_smtp 后再试。
              </p>
            </div>
          </div>

          {message && (
            <p
              role={message.ok ? "status" : "alert"}
              className={`mt-3 rounded-xl px-3 py-2 text-sm leading-relaxed ${
                message.ok
                  ? "bg-[#173763]/[0.07] text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]"
                  : "bg-[var(--warn-bg)] text-[var(--warn)]"
              }`}
            >
              {message.text}
            </p>
          )}

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              className={`${btnGhost} min-h-11 flex-1 rounded-full`}
              disabled={testEmail.isPending}
              onClick={() => testEmail.mutate()}
            >
              {testEmail.isPending ? "发送中…" : "发送测试邮件"}
            </button>
            <button
              type="button"
              className={`${btnGhost} min-h-11 flex-1 rounded-full`}
              disabled={checking}
              onClick={() => void checkNow()}
            >
              {checking ? "检查中…" : "立即检查到位"}
            </button>
          </div>

          <h4 className="mt-5 text-sm font-semibold">发送日志</h4>
          {emailAlerts.logs.length === 0 ? (
            <p className="mt-1.5 text-[13px] text-[var(--dim)]">还没有发送记录。价格到位或发测试邮件后会出现在这里。</p>
          ) : (
            <ul className="mt-2 divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] px-3.5">
              {emailAlerts.logs.slice(0, 20).map((log, i) => (
                <li key={`${log.at}-${i}`} className="py-2.5 text-[13px]">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                        log.ok
                          ? "bg-[#067647]/10 text-[var(--down)]"
                          : "bg-[#d92d20]/10 text-[var(--up)]"
                      }`}
                    >
                      {log.ok ? "成功" : "失败"}
                    </span>
                    <span className="font-medium">
                      {log.symbol ? `${log.name || log.symbol} · ${log.stepLabel}` : log.stepLabel}
                    </span>
                    <span className="ml-auto font-mono text-[11px] text-[var(--dim)]">
                      {log.at.slice(5, 10)} {fmtClock(log.at)}
                    </span>
                  </div>
                  <p className="mt-0.5 break-words text-xs leading-relaxed text-[var(--dim)]">{log.detail}</p>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="shrink-0 border-t border-[var(--border)] px-4 py-3 pb-safe">
          <button
            type="button"
            className={`min-h-11 w-full rounded-full text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40 ${navyBg}`}
            disabled={saveConfig.isPending}
            onClick={() => saveConfig.mutate()}
          >
            {saveConfig.isPending ? "保存中…" : "保存提醒设置"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- 持仓（现价全自动，手动改价藏在菜单里） ---------- */

function HoldingsTab({
  trades,
  holdings,
  quoteMap,
  plans,
  profiles,
  dividends,
  onEditTrade,
  calcDefaults,
  refreshFailures,
  emailAlerts,
  onCheckAlerts,
  onRecordTrade,
  onRestoreAuto,
  onPrefill,
}: {
  trades: Trade[];
  holdings: Holding[];
  quoteMap: Map<string, Quote>;
  plans: Plan[];
  profiles: SymbolProfile[];
  dividends: Dividend[];
  onEditTrade: (tradeId: number) => void;
  calcDefaults: State["calcDefaults"];
  refreshFailures: Set<string>;
  emailAlerts: State["emailAlerts"];
  onCheckAlerts: () => Promise<{ alertsSent: number; alertsFailed: number }>;
  onRecordTrade: (market: Market) => void;
  onRestoreAuto: () => void;
  onPrefill: (p: Prefill) => void;
}) {
  const invalidate = useInvalidate();
  const queryClient = useQueryClient();
  const marketStatus = useMarketStatus();
  const planMap = useMemo(() => {
    const m = new Map<string, Plan>();
    for (const p of plans) m.set(`${p.market}|${p.symbol}`, p);
    return m;
  }, [plans]);
  const profileMap = useMemo(() => {
    const m = new Map<string, SymbolProfile>();
    for (const p of profiles) m.set(`${p.market}|${p.symbol}`, p);
    return m;
  }, [profiles]);
  const [planKey, setPlanKey] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("pnl");
  /* 个股详情全屏页：打开时锁住下层滚动（关闭后原滚动位置不变），
     并压入一条历史记录，让返回手势/浏览器返回先关详情而不是离开页面。
     切持仓只换 planKey、详情保持打开，不重复压栈。 */
  const detailOpen = planKey !== null;
  useEffect(() => {
    if (!detailOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    let popped = false;
    window.history.pushState({ symbolDetail: true }, "");
    const onPop = () => {
      popped = true;
      setPlanKey(null);
      setDetailTab("pnl");
    };
    window.addEventListener("popstate", onPop);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("popstate", onPop);
      if (!popped) window.history.back();
    };
  }, [detailOpen]);
  const [showAlertSettings, setShowAlertSettings] = useState(false);
  const planHolding = planKey ? holdings.find((h) => h.key === planKey) : undefined;
  const [menuKey, setMenuKey] = useState<string | null>(null);
  useAutoDismiss(menuKey, () => setMenuKey(null));
  const [manualKey, setManualKey] = useState<string | null>(null);
  const [manualDraft, setManualDraft] = useState("");
  const [notice, setNotice] = useState("");
  const open = holdings.filter((h) => h.quantity !== 0);
  const closed = holdings.filter((h) => h.quantity === 0 && (h.realized !== 0 || h.totalFees > 0));
  // 详情页左右切换顺序与页面展示一致：A股 → 港股 → 美股；已平仓在已平仓列表内切换
  const openOrdered = MARKET_KEYS.flatMap((m) => open.filter((h) => h.market === m));
  const siblings = planHolding
    ? planHolding.quantity !== 0
      ? openOrdered
      : closed
    : [];
  const siblingIndex = planHolding ? siblings.findIndex((h) => h.key === planHolding.key) : -1;
  const switchHolding = (dir: 1 | -1) => {
    if (siblings.length <= 1 || siblingIndex < 0) return;
    const next = siblings[(siblingIndex + dir + siblings.length) % siblings.length];
    if (next) setPlanKey(next.key);
  };
  // 个股仓位 = 该股市值 ÷ 同市场全部持仓市值（缺现价的持仓不计入分母）
  const planPositionPct = (() => {
    if (!planHolding || planHolding.quantity === 0) return null;
    const ownQuote = quoteMap.get(planHolding.key);
    if (!ownQuote) return null;
    let total = 0;
    for (const h of open) {
      if (h.market !== planHolding.market) continue;
      const q = quoteMap.get(h.key);
      if (q) total += q.currentPrice * h.quantity;
    }
    if (total <= 0) return null;
    return ((ownQuote.currentPrice * planHolding.quantity) / total) * 100;
  })();

  const setQuote = useMutation({
    mutationFn: (args: { market: Market; symbol: string; currentPrice: number | null }) => api.setQuote(args),
    // 乐观改价：保存瞬间现价/盈亏即重算，失败回滚
    onMutate: async (args) => {
      setManualKey(null);
      setMenuKey(null);
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const previous = queryClient.getQueryData<State>(["state"]);
      queryClient.setQueryData<State>(["state"], (old) => {
        if (!old) return old;
        const rest = old.quotes.filter(
          (q) => !(q.market === args.market && q.symbol === args.symbol),
        );
        if (args.currentPrice === null) return { ...old, quotes: rest };
        return {
          ...old,
          quotes: [
            ...rest,
            {
              market: args.market,
              symbol: args.symbol,
              currentPrice: args.currentPrice,
              changePct: null,
              prevClose:
                old.quotes.find((q) => q.market === args.market && q.symbol === args.symbol)
                  ?.prevClose ?? null,
              source: "手动",
              isManual: true,
              updatedAt: new Date().toISOString(),
            },
          ],
        };
      });
      return { previous };
    },
    onSuccess: (_data, args) => {
      invalidate();
      setManualKey(null);
      setMenuKey(null);
      if (args.currentPrice === null) {
        setNotice("已恢复自动取价。");
        onRestoreAuto();
      } else {
        setNotice("已设为手动价，自动更新不会覆盖它。");
      }
    },
    onError: (e, _args, context) => {
      if (context?.previous) queryClient.setQueryData(["state"], context.previous);
      setNotice(`保存失败：${e.message}`);
    },
  });

  const emailConfigured = Boolean(emailAlerts.config.to && emailAlerts.config.hasPassword);
  return (
    <div className="mt-3 space-y-5">
      {/* 工具栏行：左侧提示与右侧邮件提醒按钮同一基线居中对齐，
          上下间距与卡片节奏一致（各 20px），不用负边距、绝不与卡片重叠 */}
      <div className="flex min-h-9 items-center justify-between gap-4 px-1">
        <p className="min-w-0 truncate text-xs leading-none tracking-wide text-[var(--dim)]">
          点持仓看投资画像与交易计划
        </p>
        <button
          type="button"
          aria-label="打开邮件提醒设置"
          className="inline-flex h-9 min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--surface)] px-3.5 text-[13px] font-medium leading-none shadow-sm ring-1 ring-inset ring-[var(--border)] transition active:scale-[0.97]"
          onClick={() => setShowAlertSettings(true)}
        >
          <Bell size={14} className={emailConfigured && emailAlerts.config.enabled ? "text-[#173763] dark:text-[#a9c4e8]" : "text-[var(--dim)]"} />
          邮件提醒
          <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${emailConfigured && emailAlerts.config.enabled ? "bg-[var(--down)]" : "bg-[var(--dim)]/40"}`} />
        </button>
      </div>
      {MARKET_KEYS.map((market) => {
        const list = open.filter((h) => h.market === market);
        return (
          <section
            key={market}
            aria-label={`${MARKETS[market].label}持仓`}
            className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
          >
            <div className={`relative flex items-baseline justify-between gap-3 px-4 py-2.5 text-white ${navyBg}`}>
              <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
              <h2 className="relative text-sm font-semibold tracking-wide">
                {MARKETS[market].label}持仓
                <span className="ml-1.5 text-xs font-normal tracking-wider text-white/55">
                  {MARKETS[market].currency}
                </span>
              </h2>
              <span className="relative shrink-0 text-[11px] tabular-nums text-white/60">
                {list.length} 只持仓
                {list.length > 0 ? " · 点按看交易计划" : ""}
              </span>
            </div>
            {list.length === 0 ? (
              <div className="flex items-center justify-between gap-3 px-4 py-2">
                <p className="text-sm text-[var(--dim)]">暂无{MARKETS[market].label}持仓</p>
                <button
                  type="button"
                  aria-label={`记一笔${MARKETS[market].label}交易`}
                  className="inline-flex min-h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-sm font-medium text-[var(--text)] transition active:scale-[0.98]"
                  onClick={() => onRecordTrade(market)}
                >
                  <Plus size={15} /> 记一笔
                </button>
              </div>
            ) : (
            <div className="px-4">
              <ul className="divide-y divide-[var(--border)]">
                {list.map((h) => {
                  const q = quoteMap.get(h.key);
                  const price = q?.currentPrice;
                  const marketValue = price !== undefined ? price * h.quantity : null;
                  const unrealized = price !== undefined ? (price - h.avgCost) * h.quantity : null;
                  const unrealizedPct =
                    price !== undefined && h.avgCost > 0 ? (price - h.avgCost) / h.avgCost : null;
                  const failed = refreshFailures.has(h.key) && !q?.isManual;
                  const badge = planBadge(planMap.get(h.key), price);
                  const categoryLabel = profileCategoryLabel(
                    profileMap.get(h.key)?.category ?? null,
                  );
                  return (
                    <li
                      key={h.key}
                      className="relative cursor-pointer py-3.5"
                      onClick={() => setPlanKey(h.key)}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-x-2">
                            <button
                              type="button"
                              aria-label={`查看${h.name || h.symbol}投资画像与交易计划`}
                              className="min-h-6 text-left font-medium"
                            >
                              {h.name || h.symbol}
                            </button>
                            <span className="font-mono text-xs text-[var(--dim)]">{h.symbol}</span>
                            {h.quantity < 0 && <span className="text-xs text-[var(--warn)]">空头</span>}
                            {q?.isManual && (
                              <span className="rounded bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                                手动价
                              </span>
                            )}
                            {categoryLabel ? (
                              <span className="rounded-full bg-[#173763]/15 px-2 py-0.5 text-[11px] font-medium text-[#173763] ring-1 ring-inset ring-[#173763]/20 dark:text-[#a9c4e8]">
                                {categoryLabel}
                              </span>
                            ) : (
                              <span className="rounded-full px-2 py-0.5 text-[11px] text-[var(--dim)]/70 ring-1 ring-inset ring-[var(--border)]">
                                未分类
                              </span>
                            )}
                            {badge && (
                              <span
                                className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                                  badge.tone === "alert"
                                    ? "bg-[#d92d20] text-white"
                                    : badge.tone === "navy"
                                      ? "bg-[#173763]/[0.08] text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]"
                                      : "bg-[var(--surface-alt)] text-[var(--dim)]"
                                }`}
                              >
                                {badge.text}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 text-xs tabular-nums text-[var(--dim)]">
                            {price !== undefined ? (
                              <>
                                现价{" "}
                                <span className="font-mono text-sm font-medium text-[var(--text)]">
                                  {fmtNum(price, price < 10 ? 3 : 2)}
                                </span>
                                {q && q.changePct !== null && (
                                  <span className={`ml-1.5 font-mono ${pnlClass(q.changePct)}`}>
                                    {q.changePct > 0 ? "+" : ""}
                                    {q.changePct.toFixed(2)}%
                                  </span>
                                )}
                                <span className="ml-1.5">
                                  {q?.isManual
                                    ? "手动设置"
                                    : failed
                                      ? `更新失败，显示 ${q ? fmtClock(q.updatedAt) : ""} 的价格`
                                      : `${q ? fmtClock(q.updatedAt) : ""} 更新${q?.source ? ` · ${q.source}` : ""}${marketStatus[market] ? "" : " · 休市"}`}
                                </span>
                              </>
                            ) : (
                              <span>{failed ? "暂时取不到现价，稍后自动重试" : "正在自动获取现价…"}</span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-start gap-1">
                          <div className="text-right">
                            {unrealized !== null ? (
                              <>
                                <div className={`font-mono text-base font-semibold tabular-nums ${pnlClass(unrealized)}`}>
                                  {fmtMoney(unrealized, market, true)}
                                </div>
                                <div className={`font-mono text-xs tabular-nums ${pnlClass(unrealized)}`}>
                                  {fmtPct(unrealizedPct)}
                                </div>
                              </>
                            ) : (
                              <div className="font-mono text-base text-[var(--dim)]">—</div>
                            )}
                          </div>
                          <div className="relative" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              data-keep-confirm
                              aria-label={`${h.name || h.symbol} 更多操作`}
                              aria-expanded={menuKey === h.key}
                              className="flex h-9 w-8 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
                              onClick={() => setMenuKey(menuKey === h.key ? null : h.key)}
                            >
                              <MoreHorizontal size={18} />
                            </button>
                            {menuKey === h.key && (
                              <div data-keep-confirm className="absolute right-0 top-full z-30 w-40 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1 shadow-lg">
                                {h.quantity > 0 && (
                                  <button
                                    type="button"
                                    aria-label={`卖出${h.name || h.symbol}`}
                                    className="flex min-h-11 w-full items-center whitespace-nowrap rounded-lg px-3 text-left text-sm font-medium hover:bg-[var(--surface-alt)]"
                                    onClick={() => {
                                      setMenuKey(null);
                                      onPrefill({
                                        market: h.market,
                                        side: "sell",
                                        symbol: h.symbol,
                                        name: h.name,
                                        price: price !== undefined ? String(price) : "",
                                        quantity: "",
                                        maxSellQty: h.quantity,
                                        nonce: Date.now(),
                                        notice:
                                          price !== undefined
                                            ? `卖出${h.name || h.symbol}（${MARKETS[h.market].label} · ${MARKETS[h.market].currency}）：单价已预填现价 ${fmtNum(price, 4)}，当前持仓 ${fmtNum(h.quantity, 4)} 股，填数量或点「全部清仓」，都可修改。`
                                            : `卖出${h.name || h.symbol}（${MARKETS[h.market].label} · ${MARKETS[h.market].currency}）：暂时取不到现价，请填成交价；当前持仓 ${fmtNum(h.quantity, 4)} 股，填数量或点「全部清仓」。`,
                                      });
                                    }}
                                  >
                                    卖出
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="flex min-h-11 w-full items-center whitespace-nowrap rounded-lg px-3 text-left text-sm hover:bg-[var(--surface-alt)]"
                                  onClick={() => {
                                    setMenuKey(null);
                                    setPlanKey(h.key);
                                  }}
                                >
                                  投资画像与计划
                                </button>
                                <button
                                  type="button"
                                  className="flex min-h-11 w-full items-center whitespace-nowrap rounded-lg px-3 text-left text-sm hover:bg-[var(--surface-alt)]"
                                  onClick={() => {
                                    setManualKey(h.key);
                                    setManualDraft(price !== undefined ? String(price) : "");
                                    setMenuKey(null);
                                  }}
                                >
                                  手动改价
                                </button>
                                {q?.isManual && (
                                  <button
                                    type="button"
                                    className="flex min-h-11 w-full items-center whitespace-nowrap rounded-lg px-3 text-left text-sm hover:bg-[var(--surface-alt)]"
                                    disabled={setQuote.isPending}
                                    onClick={() =>
                                      setQuote.mutate({ market: h.market, symbol: h.symbol, currentPrice: null })
                                    }
                                  >
                                    恢复自动取价
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                      <dl className="mt-2 grid grid-cols-4 gap-x-2 text-[13px] tabular-nums [&_dd]:whitespace-nowrap">
                        <div>
                          <dt className="text-[11px] text-[var(--dim)]">数量</dt>
                          <dd className="font-mono">{fmtNum(h.quantity, 4)} 股</dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-[var(--dim)]">平均成本</dt>
                          <dd className="font-mono">{fmtNum(h.avgCost, 4)}</dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-[var(--dim)]">市值</dt>
                          <dd className="font-mono">{marketValue !== null ? fmtMoney(marketValue, market) : "—"}</dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-[var(--dim)]">已实现</dt>
                          <dd className={`font-mono ${pnlClass(h.realized)}`}>{fmtMoney(h.realized, market, true)}</dd>
                        </div>
                      </dl>
                      {manualKey === h.key && (
                        <form
                          className="mt-3 flex items-center gap-2"
                          onClick={(e) => e.stopPropagation()}
                          onSubmit={(e: FormEvent) => {
                            e.preventDefault();
                            const v = parseNum(manualDraft);
                            if (v !== null && v > 0) {
                              setQuote.mutate({ market: h.market, symbol: h.symbol, currentPrice: v });
                            }
                          }}
                        >
                          <label className="sr-only" htmlFor={`manual-${h.key}`}>
                            手动现价（{MARKETS[market].currency}）
                          </label>
                          <input
                            id={`manual-${h.key}`}
                            value={manualDraft}
                            onChange={(e) => setManualDraft(e.target.value)}
                            placeholder="手动现价"
                            inputMode="decimal"
                            autoFocus
                            className={`${inputCls} max-w-36 font-mono tabular-nums`}
                          />
                          <button
                            type="submit"
                            className={btnPrimary}
                            disabled={setQuote.isPending || (parseNum(manualDraft) ?? 0) <= 0}
                          >
                            保存
                          </button>
                          <button type="button" className={btnGhost} onClick={() => setManualKey(null)}>
                            取消
                          </button>
                          {q?.isManual && (
                            <button
                              type="button"
                              className="whitespace-nowrap px-1 text-sm text-[var(--dim)]"
                              disabled={setQuote.isPending}
                              onClick={() =>
                                setQuote.mutate({ market: h.market, symbol: h.symbol, currentPrice: null })
                              }
                            >
                              恢复自动
                            </button>
                          )}
                        </form>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
            )}
          </section>
        );
      })}

      {closed.length > 0 && (
        <section aria-label="已平仓股票">
          <h2 className="mb-1 px-1 text-sm font-semibold">已平仓</h2>
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4">
            <ul className="divide-y divide-[var(--border)]">
              {closed.map((h) => (
                <li
                  key={h.key}
                  className="flex cursor-pointer flex-wrap items-baseline justify-between gap-2 py-3 text-sm"
                  onClick={() => setPlanKey(h.key)}
                >
                  <span className="min-w-0">
                    <span className="font-medium">{h.name || h.symbol}</span>
                    <span className="ml-2 font-mono text-xs text-[var(--dim)]">
                      {h.symbol} · {MARKETS[h.market].label} · 最后交易 {h.lastDate}
                    </span>
                    {profileCategoryLabel(profileMap.get(h.key)?.category ?? null) && (
                      <span className="ml-2 rounded-full bg-[#173763]/15 px-2 py-0.5 text-[11px] font-medium text-[#173763] ring-1 ring-inset ring-[#173763]/20 dark:text-[#a9c4e8]">
                        {profileCategoryLabel(profileMap.get(h.key)?.category ?? null)}
                      </span>
                    )}
                    {planMap.has(h.key) && (
                      <span className="ml-2 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                        历史计划
                      </span>
                    )}
                  </span>
                  <span className={`font-mono tabular-nums ${pnlClass(h.realized)}`}>
                    已实现 {fmtMoney(h.realized, h.market, true)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
      {notice && (
        <p role="status" className="px-1 text-xs text-[var(--dim)]">
          {notice}
        </p>
      )}
      {planHolding && (
        <PlanSheet
          key={planHolding.key}
          tab={detailTab}
          onTabChange={setDetailTab}
          holding={planHolding}
          quote={quoteMap.get(planHolding.key)}
          plan={planMap.get(planHolding.key)}
          profile={profileMap.get(planHolding.key)}
          dividends={dividends.filter(
            (d) => d.market === planHolding.market && d.symbol === planHolding.symbol,
          )}
          positionPct={planPositionPct}
          siblingIndex={siblingIndex}
          siblingCount={siblings.length}
          onSwitchHolding={switchHolding}
          onEditTrade={onEditTrade}
          trades={trades}
          calcDefaults={calcDefaults}
          emailConfig={emailAlerts.config}
          onOpenAlertSettings={() => setShowAlertSettings(true)}
          onClose={() => {
            setPlanKey(null);
            setDetailTab("pnl");
          }}
        />
      )}
      {showAlertSettings && (
        <EmailAlertSheet
          emailAlerts={emailAlerts}
          onClose={() => setShowAlertSettings(false)}
          onCheckNow={onCheckAlerts}
        />
      )}
    </div>
  );
}

/* ---------- 复盘：列表优先 + 月份分组 + 编辑器抽屉 ----------
   默认视图是紧凑的历史列表（摘要压缩空白与提纲标题，一屏多条）；
   点一条手风琴展开全文（同时只展开一条）；写/改复盘走抽屉编辑器，
   保存按钮只在抽屉内吸底，列表页不出现。草稿自动暂存本地。 */

const REVIEW_CHIPS = ["做对了什么", "做错了什么", "偏离计划的交易", "下周一条纪律"];
const REVIEW_DRAFT_KEY = "gu-piao-review-draft";
const REVIEW_PAGE_SIZE = 20;

interface ReviewSummary {
  text: string;
  outline: string[];
  charCount: number;
}

/** 摘要压缩：去掉空白行与纯提纲标题行，只留有内容的文字；
    全是提纲（还没填）时把提纲名串成一行提示，不占半屏空白。 */
function reviewSummary(content: string): ReviewSummary {
  const outline: string[] = [];
  const bodyLines: string[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.match(/^【([^】]+)】\s*(.*)$/);
    if (heading) {
      outline.push(heading[1] ?? "");
      if (heading[2]?.trim()) bodyLines.push(heading[2].trim());
    } else {
      bodyLines.push(line);
    }
  }
  const text = bodyLines.join(" ").replace(/\s+/g, " ").trim();
  return {
    text: text || (outline.length > 0 ? `提纲待填写：${outline.join(" · ")}` : ""),
    outline,
    charCount: content.replace(/\s/g, "").length,
  };
}

/** 展开全文：提纲小标题带深蓝左色条，正文舒适行高，空白行收紧。 */
function ReviewContent({ content }: { content: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = content.split("\n");
  let paragraph: string[] = [];
  const flush = (key: string) => {
    if (paragraph.length === 0) return;
    blocks.push(
      <p key={key} className="whitespace-pre-wrap text-[15px] leading-7 text-[var(--text)]">
        {paragraph.join("\n")}
      </p>,
    );
    paragraph = [];
  };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const heading = line.match(/^【([^】]+)】\s*(.*)$/);
    if (heading) {
      flush(`p-${i}`);
      blocks.push(
        <h4
          key={`h-${i}`}
          className="mt-4 border-l-[3px] border-[#173763] pl-2.5 text-[13px] font-semibold tracking-wide text-[var(--text)] first:mt-0 dark:border-[#7aa2d6]"
        >
          {heading[1]}
        </h4>,
      );
      if (heading[2]?.trim()) paragraph.push(heading[2].trim());
    } else if (!line) {
      flush(`p-${i}`);
    } else {
      paragraph.push(raw.trimEnd());
    }
  });
  flush("p-end");
  if (blocks.length === 0) {
    return <p className="text-sm text-[var(--dim)]">（正文为空）</p>;
  }
  return <div className="space-y-2.5">{blocks}</div>;
}

/* ---------- 自动复盘：由实际交易记录自动计算 ----------
   移动平均成本口径与持仓一致，三市场货币分开不换算。已清仓卡与
   明细只计已结束建清仓周期的卖出（未清仓标的的部分卖出不计）；
   日历、盈利明细与排行仍按每笔卖出的已实现盈亏。 */

function AutoReview({
  trades,
  sellEvents,
  holdings,
  quoteMap,
  plans,
  profiles,
  dividends,
  cycleTags,
  calcDefaults,
  emailAlerts,
  onCheckAlerts,
  onEditTrade,
}: {
  trades: Trade[];
  sellEvents: SellEvent[];
  holdings: Holding[];
  quoteMap: Map<string, Quote>;
  plans: Plan[];
  profiles: SymbolProfile[];
  dividends: Dividend[];
  cycleTags: State["cycleTags"];
  calcDefaults: State["calcDefaults"];
  emailAlerts: State["emailAlerts"];
  onCheckAlerts: () => Promise<{ alertsSent: number; alertsFailed: number }>;
  onEditTrade: (tradeId: number) => void;
}) {
  const [showRealizedDetail, setShowRealizedDetail] = useState(false);
  const buys = trades.filter((t) => t.side === "buy");
  const sells = trades.filter((t) => t.side === "sell");
  /* 已清仓口径：只计已结束建清仓周期的卖出，当前仍持有的那一轮
     （含部分卖出）全部排除；卡与明细共用同一份事件。 */
  const closedSellEvents = sellEvents.filter((e) => e.cycleClosed);
  const wins = closedSellEvents.filter((e) => e.realized > 0);
  const losses = closedSellEvents.filter((e) => e.realized < 0);
  const winRate = closedSellEvents.length ? wins.length / closedSellEvents.length : null;
  const avgHoldDays = closedSellEvents.length
    ? closedSellEvents.reduce((sum, e) => sum + e.holdDays, 0) / closedSellEvents.length
    : null;

  const marketStats = MARKET_KEYS.map((market) => {
    const events = closedSellEvents.filter((e) => e.trade.market === market);
    const mWins = events.filter((e) => e.realized > 0);
    const mLosses = events.filter((e) => e.realized < 0);
    const grossWin = mWins.reduce((sum, e) => sum + e.realized, 0);
    const grossLoss = Math.abs(mLosses.reduce((sum, e) => sum + e.realized, 0));
    return {
      market,
      count: events.length,
      realized: events.reduce((sum, e) => sum + e.realized, 0),
      avgWin: mWins.length ? grossWin / mWins.length : null,
      avgLoss: mLosses.length ? grossLoss / mLosses.length : null,
      rr:
        mWins.length && mLosses.length
          ? grossWin / mWins.length / (grossLoss / mLosses.length)
          : null,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
      maxWin: mWins.length ? Math.max(...mWins.map((e) => e.realized)) : null,
      maxLoss: mLosses.length ? Math.min(...mLosses.map((e) => e.realized)) : null,
    };
  }).filter((m) => m.count > 0 || trades.some((t) => t.market === m.market));

  const openHoldings = holdings.filter((h) => h.quantity !== 0);

  return (
    <div className="space-y-5">
      {/* 已清仓总览：深蓝卡 */}
      <section aria-label="自动复盘总览" className={`relative overflow-hidden rounded-2xl px-4 py-4 text-white shadow-[0_10px_24px_-12px_rgba(10,33,66,0.55)] ring-1 ring-inset ring-white/10 ${navyBg}`}>
        <span aria-hidden className="pointer-events-none absolute -right-10 -top-16 h-32 w-32 rounded-full bg-white/10 blur-2xl" />
        <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
        {/* 整卡可点：覆盖按钮打开已清仓盈亏全屏明细 */}
        <button
          type="button"
          aria-label="查看已清仓盈亏明细"
          className="absolute inset-0 z-10 h-full w-full cursor-pointer rounded-2xl transition active:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60"
          onClick={() => setShowRealizedDetail(true)}
        />
        <div className="relative flex items-baseline justify-between gap-3">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <BarChart3 size={15} /> 已清仓盈亏
          </h3>
          <span className="text-[11px] tabular-nums text-white/55">
            买入 {buys.length} 笔 · 卖出 {sells.length} 笔 · 平仓 {closedSellEvents.length} 笔
          </span>
        </div>
        {/* 无已清仓时各已交易市场如实显示 0，胜率/平均持仓无样本显示 — */}
        <ul className="relative mt-3 space-y-1.5">
          {marketStats
            .filter((m) => closedSellEvents.length === 0 || m.count > 0)
            .map((m) => (
              <li key={m.market} className="flex items-baseline justify-between gap-3 tabular-nums">
                <span className="text-[13px] text-white/65">
                  {MARKETS[m.market].label} <span className="text-white/40">{MARKETS[m.market].currency}</span>
                </span>
                <span className={`font-mono text-xl font-semibold tracking-tight ${pnlClassOnDark(m.realized)}`}>
                  {fmtMoney(m.realized, m.market, true)}
                </span>
              </li>
            ))}
        </ul>
        <dl className="relative mt-3.5 grid grid-cols-3 gap-x-2 border-t border-white/12 pt-3 text-[13px] tabular-nums">
          <div>
            <dt className="text-[11px] text-white/50">胜率</dt>
            <dd className="mt-0.5 font-mono font-medium">
              {winRate !== null ? `${(winRate * 100).toFixed(1)}%` : "—"}
              <span className="ml-1 text-[11px] text-white/45">{wins.length}胜{losses.length}负</span>
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-white/50">平均持仓</dt>
            <dd className="mt-0.5 font-mono font-medium">
              {avgHoldDays !== null ? `${avgHoldDays.toFixed(1)} 天` : "—"}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-white/50">平仓笔数</dt>
            <dd className="mt-0.5 font-mono font-medium">{closedSellEvents.length} 笔</dd>
          </div>
        </dl>
        {closedSellEvents.length === 0 && (
          <p className="relative mt-2 text-[12px] leading-relaxed text-white/60">
            暂无已清仓，清仓后自动计入
          </p>
        )}
        <p aria-hidden className="relative mt-2.5 flex items-center justify-end gap-0.5 text-[11px] font-medium text-white/60">
          查看明细 <ChevronRight size={13} />
        </p>
      </section>
      {showRealizedDetail && (
        <RealizedPnlDetail
          trades={trades}
          closedSellEvents={closedSellEvents}
          holdings={holdings}
          quoteMap={quoteMap}
          plans={plans}
          profiles={profiles}
          dividends={dividends}
          cycleTags={cycleTags}
          calcDefaults={calcDefaults}
          emailAlerts={emailAlerts}
          onCheckAlerts={onCheckAlerts}
          onEditTrade={onEditTrade}
          onClose={() => setShowRealizedDetail(false)}
        />
      )}

      {/* 未平仓浮盈浮亏：与已清仓分开 */}
      {openHoldings.length > 0 && (
        <section aria-label="未平仓浮盈浮亏">
          <h3 className="mb-2 px-1 text-sm font-semibold">
            未平仓浮盈浮亏
            <span className="ml-1.5 text-xs font-normal text-[var(--dim)]">还没卖出的部分，不计入已清仓</span>
          </h3>
          <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4">
            {openHoldings.map((h) => {
              const q = quoteMap.get(h.key);
              const floating = q ? (q.currentPrice - h.avgCost) * h.quantity : null;
              const floatingPct =
                q && h.avgCost > 0 ? (q.currentPrice - h.avgCost) / h.avgCost : null;
              return (
                <li key={h.key} className="flex items-baseline justify-between gap-3 py-2.5 text-sm tabular-nums">
                  <span className="min-w-0">
                    <span className="font-medium">{h.name || h.symbol}</span>
                    <span className="ml-1.5 font-mono text-xs text-[var(--dim)]">
                      {h.symbol} · {fmtNum(h.quantity, 4)} 股 · 成本 {fmtPrice(h.avgCost)}
                      {q ? ` · 现价 ${fmtPrice(q.currentPrice)}` : " · 取价中"}
                    </span>
                  </span>
                  <span className={`shrink-0 text-right font-mono font-medium ${floating !== null ? pnlClass(floating) : "text-[var(--dim)]"}`}>
                    {floating !== null ? fmtMoney(floating, h.market, true) : "—"}
                    {floatingPct !== null && (
                      <span className="block text-[11px] leading-tight">{fmtPct(floatingPct)}</span>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <TradeCalendar trades={trades} sellEvents={sellEvents} onEditTrade={onEditTrade} />
      <ProfitDetails trades={trades} sellEvents={sellEvents} onEditTrade={onEditTrade} />
      <ReviewRankings sellEvents={sellEvents} />
    </div>
  );
}

/* ---------- 已清仓盈亏全屏明细 ----------
   点自动复盘深蓝卡打开：三市场大数字（空市场显示 0 不隐藏）、市场筛选、
   汇总指标、累计曲线（分货币不换算）、按月小计与每笔平仓三行网格。
   点一笔叠开该股详情盈亏页，关闭逐层返回，复盘页滚动位置不丢。
   口径与复盘卡一致：只计已结束建清仓周期的卖出（未清仓标的的
   部分卖出不计），移动平均成本，费用按平仓比例分摊。 */

/** 累计已清仓盈亏阶梯曲线：只在卖出日跳变，按日期横轴，零线虚线。 */
function CumulativeRealizedChart({ market, events }: { market: Market; events: SellEvent[] }) {
  const sorted = [...events].sort((a, b) =>
    a.trade.tradeDate === b.trade.tradeDate
      ? a.trade.id - b.trade.id
      : a.trade.tradeDate < b.trade.tradeDate
        ? -1
        : 1,
  );
  let cum = 0;
  const points = sorted.map((e) => {
    cum += e.realized;
    return { date: e.trade.tradeDate, cum };
  });
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return null;
  const W = 340;
  const H = 132;
  const padL = 6;
  const padR = 10;
  const padT = 16;
  const padB = 20;
  const values = [0, ...points.map((p) => p.cum)];
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const rangePad = (max - min) * 0.08;
  min -= rangePad;
  max += rangePad;
  const t0 = new Date(`${first.date}T00:00:00`).getTime();
  const t1 = new Date(`${last.date}T00:00:00`).getTime();
  const xOf = (date: string) => {
    if (t1 === t0) return W - padR;
    const t = new Date(`${date}T00:00:00`).getTime();
    return padL + ((t - t0) / (t1 - t0)) * (W - padL - padR);
  };
  const yOf = (v: number) => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);
  // 阶梯路径：先横移到卖出日，再竖跳到新累计值
  let line = `M ${padL} ${yOf(0)}`;
  let prevCum = 0;
  for (const p of points) {
    line += ` L ${xOf(p.date).toFixed(1)} ${yOf(prevCum).toFixed(1)} L ${xOf(p.date).toFixed(1)} ${yOf(p.cum).toFixed(1)}`;
    prevCum = p.cum;
  }
  const area = `${line} L ${xOf(last.date).toFixed(1)} ${yOf(0).toFixed(1)} L ${padL} ${yOf(0).toFixed(1)} Z`;
  const endCls = last.cum > 0 ? "fill-[var(--up)]" : last.cum < 0 ? "fill-[var(--down)]" : "fill-[var(--dim)]";
  return (
    <figure aria-label={`${MARKETS[market].label}累计已清仓盈亏曲线，最新 ${fmtMoney(last.cum, market, true)}`}>
      <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img">
        <path d={area} className="fill-[#173763]/[0.08] dark:fill-[#7aa2d6]/[0.12]" />
        <line
          x1={padL}
          x2={W - padR}
          y1={yOf(0)}
          y2={yOf(0)}
          strokeDasharray="3 3"
          className="stroke-[#c3cad4] dark:stroke-[#4b5563]"
          strokeWidth="1"
        />
        <path
          d={line}
          fill="none"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          className="stroke-[#173763] dark:stroke-[#7aa2d6]"
        />
        <circle cx={xOf(last.date)} cy={yOf(last.cum)} r="3.5" className={endCls} />
        <text x={padL} y={11} fontSize="9.5" className="fill-[#6b7280] font-mono dark:fill-[#9aa1ad]">
          {fmtMoney(Math.max(...values), market, true)}
        </text>
        <text x={padL} y={H - padB + 13} fontSize="9.5" className="fill-[#6b7280] font-mono dark:fill-[#9aa1ad]">
          {first.date}
        </text>
        {last.date !== first.date && (
          <text
            x={W - padR}
            y={H - padB + 13}
            fontSize="9.5"
            textAnchor="end"
            className="fill-[#6b7280] font-mono dark:fill-[#9aa1ad]"
          >
            {last.date}
          </text>
        )}
        <text
          x={W - padR}
          y={11}
          fontSize="9.5"
          textAnchor="end"
          className="fill-[#6b7280] font-mono dark:fill-[#9aa1ad]"
        >
          低 {fmtMoney(Math.min(...values), market, true)}
        </text>
      </svg>
    </figure>
  );
}

/* ---------- 已清仓明细新增：时间范围 / 热力图 / 排行榜 / 同期大盘 ----------
   参考清仓类页面的功能点，排版沿用工作台自家深蓝/白/灰与红涨绿跌；
   数据均为已结束建清仓周期的卖出，按移动平均成本统计。 */

type ClosedRangeKey = "month" | "quarter" | "halfYear" | "year" | "all" | "custom";
const CLOSED_RANGE_OPTIONS: { key: ClosedRangeKey; label: string }[] = [
  { key: "month", label: "本月" },
  { key: "quarter", label: "近三月" },
  { key: "halfYear", label: "近半年" },
  { key: "year", label: "今年" },
  { key: "all", label: "全部" },
  { key: "custom", label: "自定义" },
];

function shiftDateStrClient(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 时间范围按卖出日期过滤；近三月/近半年按自然月（含本月共 3/6 个月）。 */
function closedRangeBounds(
  range: ClosedRangeKey,
  customStart: string,
  customEnd: string,
): { start: string | null; end: string | null; label: string } {
  const today = todayStr();
  const [y = 2026, m = 1] = today.split("-").map(Number);
  const firstOfMonth = (offset: number) => {
    const d = new Date(y, m - 1 + offset, 1);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
  };
  switch (range) {
    case "month":
      return { start: firstOfMonth(0), end: today, label: `${firstOfMonth(0)} – 至今` };
    case "quarter":
      return { start: firstOfMonth(-2), end: today, label: `${firstOfMonth(-2)} – 至今` };
    case "halfYear":
      return { start: firstOfMonth(-5), end: today, label: `${firstOfMonth(-5)} – 至今` };
    case "year":
      return { start: `${y}-01-01`, end: today, label: `${y}-01-01 – 至今` };
    case "custom": {
      const start = customStart || null;
      const end = customEnd || null;
      return {
        start,
        end,
        label: `${start ?? "最早"} – ${end ?? "至今"}`,
      };
    }
    default:
      return { start: null, end: null, label: "全部时间" };
  }
}

const BENCHMARK_NAMES: Record<Market, string> = {
  A: "沪深300",
  HK: "恒生指数",
  US: "标普500",
};

/** 同期大盘涨跌：指数自建仓日前一交易日收盘至清仓日收盘的涨跌，
    含建仓日当天的涨跌（持有期每一天都算）。旧口径以建仓日收盘为起点，
    持有一两天时几乎必然算出 0.00%（如 2026-12-23 建仓、12-24 清仓：
    沪深300 两日收盘仅差 0.001%；美股清仓日按北京时间记、标普当日收盘
    尚未产生，终点回落到与起点同一点，恒为假 0）。
    基准点须在建仓日之前 10 天内，终点取清仓日或之前最近收盘且不早于
    建仓日（美股隔夜时清仓日收盘未产生，终点即建仓日那晚的收盘）；
    任一取不到返回 null，页面显示 —，绝不显示假 0.00%。 */
function benchmarkChange(
  points: { date: string; close: number }[],
  startDate: string,
  endDate: string,
): number | null {
  if (points.length === 0) return null;
  const gapDays = (from: string, to: string) =>
    (new Date(`${to}T00:00:00`).getTime() - new Date(`${from}T00:00:00`).getTime()) /
    86_400_000;
  let basePt: { date: string; close: number } | null = null;
  let endPt: { date: string; close: number } | null = null;
  for (const pt of points) {
    if (pt.date < startDate) basePt = pt;
    if (pt.date <= endDate) endPt = pt;
    else break;
  }
  if (!basePt || !endPt || basePt.close <= 0) return null;
  if (gapDays(basePt.date, startDate) > 10) return null;
  if (endPt.date < startDate || gapDays(endPt.date, endDate) > 10) return null;
  if (endPt.date <= basePt.date) return null;
  return endPt.close / basePt.close - 1;
}

/** 同期大盘百分比：真实值极小时多给一位小数，避免真值被四舍五入成 0.00%。 */
function fmtBenchmarkPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value !== 0 && Math.abs(value) < 0.00005) {
    return `${value > 0 ? "+" : "-"}${Math.abs(value * 100).toFixed(3)}%`;
  }
  return fmtPct(value);
}

/** 标的简称：去发行商后缀与冗余词，列表里单行显示。
    红利低波50ETF南方→红利低波，纳斯达克100指数ETF-Invesco→纳指100ETF，
    标普500ETF-Vanguard→标普500ETF；普通股票名基本原样（去公司后缀）。 */
function shortSymbolName(name: string, symbol: string): string {
  let s = (name || symbol).trim();
  if (!s) return symbol;
  s = s.split(/[-—–]/)[0]?.trim() || s;
  s = s.replace(/纳斯达克/g, "纳指").replace(/指数(?=ETF|LOF)/g, "");
  s = s.replace(
    /(南方|华夏|易方达|嘉实|广发|富国|博时|汇添富|招商|工银瑞信|工银|鹏华|华安|天弘|国泰|银华|平安|万家|景顺长城|大成|华宝|建信|中欧|兴证全球|Vanguard|Invesco|iShares|SPDR|BlackRock|Schwab)$/i,
    "",
  );
  const etfCount = s.match(/^([\u4e00-\u9fa5]{4,})50(ETF|LOF)$/i);
  if (etfCount?.[1]) s = etfCount[1];
  s = s.replace(/(股份有限公司|有限责任公司|有限公司)$/, "");
  return s || symbol;
}

interface ClosedStockAgg {
  key: string;
  market: Market;
  symbol: string;
  name: string;
  pnl: number;
  costAmount: number;
  pct: number | null;
  count: number;
}

function aggregateClosedByStock(events: SellEvent[]): ClosedStockAgg[] {
  const map = new Map<string, ClosedStockAgg>();
  for (const e of events) {
    const t = e.trade;
    const key = `${t.market}|${t.symbol}`;
    const agg =
      map.get(key) ??
      ({
        key,
        market: t.market,
        symbol: t.symbol,
        name: t.name || t.symbol,
        pnl: 0,
        costAmount: 0,
        pct: null,
        count: 0,
      } satisfies ClosedStockAgg);
    agg.pnl += e.realized;
    agg.costAmount += e.costBasis * e.closedQty;
    agg.count += 1;
    if (t.name) agg.name = t.name;
    map.set(key, agg);
  }
  const list = [...map.values()];
  for (const agg of list) agg.pct = agg.costAmount > 0 ? agg.pnl / agg.costAmount : null;
  return list;
}

interface TreemapRect {
  agg: ClosedStockAgg;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 矩形树图布局：按盈亏绝对值面积、权重均衡递归切分（长边方向切）。 */
function layoutTreemap(aggs: ClosedStockAgg[]): TreemapRect[] {
  const maxAbs = Math.max(...aggs.map((a) => Math.abs(a.pnl)), 1);
  const items = [...aggs]
    .sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl))
    .map((agg) => ({ agg, weight: Math.max(Math.abs(agg.pnl), maxAbs * 0.015) }));
  const out: TreemapRect[] = [];
  const place = (
    list: { agg: ClosedStockAgg; weight: number }[],
    x: number,
    y: number,
    w: number,
    h: number,
  ) => {
    const first = list[0];
    if (!first) return;
    if (list.length === 1) {
      out.push({ agg: first.agg, x, y, w, h });
      return;
    }
    const total = list.reduce((sum, i) => sum + i.weight, 0);
    let acc = 0;
    let split = 1;
    for (let i = 0; i < list.length - 1; i++) {
      acc += list[i]?.weight ?? 0;
      split = i + 1;
      if (acc >= total / 2) break;
    }
    const head = list.slice(0, split);
    const tail = list.slice(split);
    const headWeight = head.reduce((sum, i) => sum + i.weight, 0);
    const frac = headWeight / total;
    if (w >= h) {
      place(head, x, y, w * frac, h);
      place(tail, x + w * frac, y, w * (1 - frac), h);
    } else {
      place(head, x, y, w, h * frac);
      place(tail, x, y + h * frac, w, h * (1 - frac));
    }
  };
  place(items, 0, 0, 100, 100);
  return out;
}

function ClosedHeatmap({
  aggs,
  onOpen,
}: {
  aggs: ClosedStockAgg[];
  onOpen: (key: string) => void;
}) {
  const rects = layoutTreemap(aggs);
  const maxPct = Math.max(...aggs.map((a) => Math.abs(a.pct ?? 0)), 0.01);
  return (
    <div>
      <div
        className={`relative w-full overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] ${
          aggs.length <= 1 ? "h-[180px]" : aggs.length === 2 ? "h-[260px]" : "h-[430px]"
        }`}
        role="group"
        aria-label="股票热力图，按股票聚合已清仓盈亏"
      >
        {rects.map(({ agg, x, y, w, h }) => {
          const intensity = Math.min(1, Math.abs(agg.pct ?? 0) / maxPct);
          const alpha = agg.pnl === 0 ? 0.16 : 0.34 + intensity * 0.52;
          const bg =
            agg.pnl > 0
              ? `rgba(217,45,32,${alpha.toFixed(2)})`
              : agg.pnl < 0
                ? `rgba(6,118,71,${alpha.toFixed(2)})`
                : "rgba(107,114,128,0.22)";
          const darkText = alpha < 0.52;
          const textCls = darkText
            ? agg.pnl < 0
              ? "text-[#05603a]"
              : agg.pnl > 0
                ? "text-[#7a271a]"
                : "text-[var(--dim)]"
            : "text-white";
          const large = w >= 30 && h >= 24;
          const medium = w >= 17 && h >= 15;
          const small = w >= 10 && h >= 10;
          return (
            <div
              key={agg.key}
              className="absolute p-[1px]"
              style={{ left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%` }}
            >
              <button
                type="button"
                aria-label={`查看${agg.name}个股详情，已清仓盈亏 ${fmtMoney(agg.pnl, agg.market, true)}`}
                className={`flex h-full w-full flex-col items-center justify-center overflow-hidden rounded-[5px] px-1 text-center transition active:opacity-80 ${textCls}`}
                style={{ backgroundColor: bg }}
                onClick={() => onOpen(agg.key)}
              >
                <span
                  className={`max-w-full truncate font-medium leading-tight ${large ? "text-[15px]" : medium ? "text-[13px]" : "text-[11px]"}`}
                >
                  {shortSymbolName(agg.name, agg.symbol)}
                </span>
                {small && (
                  <span
                    className={`mt-0.5 font-mono tabular-nums leading-tight ${large ? "text-[13px]" : "text-[11px]"}`}
                  >
                    {large ? `盈亏比例 ${fmtPct(agg.pct)}` : fmtPct(agg.pct)}
                  </span>
                )}
                {medium && (
                  <span
                    className={`font-mono tabular-nums leading-tight ${large ? "text-[13px]" : "text-[11px]"}`}
                  >
                    {large
                      ? `盈亏金额 ${fmtMoney(agg.pnl, agg.market, true)}`
                      : fmtMoney(agg.pnl, agg.market, true)}
                  </span>
                )}
                {large && agg.count > 1 && (
                  <span className="mt-0.5 text-[11px] opacity-80">清仓 {agg.count} 笔</span>
                )}
              </button>
            </div>
          );
        })}
      </div>
      <p className="mt-2.5 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        块面积按盈亏金额绝对值，红盈绿亏、深浅按盈亏比例；点一块看该股详情。
      </p>
    </div>
  );
}

function ClosedRanking({
  aggs,
  sort,
  onSortChange,
  onOpen,
  showSort = true,
  showFooter = true,
}: {
  aggs: ClosedStockAgg[];
  sort: "amount" | "pct";
  onSortChange: (sort: "amount" | "pct") => void;
  onOpen: (key: string) => void;
  showSort?: boolean;
  showFooter?: boolean;
}) {
  const bySort = (dir: 1 | -1) => (a: ClosedStockAgg, b: ClosedStockAgg) => {
    const av = sort === "amount" ? a.pnl : (a.pct ?? 0);
    const bv = sort === "amount" ? b.pnl : (b.pct ?? 0);
    return (av - bv) * dir;
  };
  const profits = aggs.filter((a) => a.pnl > 0).sort(bySort(-1));
  const losses = aggs.filter((a) => a.pnl < 0).sort(bySort(1));
  const zeros = aggs.filter((a) => a.pnl === 0);
  const section = (title: string, list: ClosedStockAgg[], positive: boolean) => {
    if (list.length === 0) return null;
    const maxAbs = Math.max(...list.map((a) => Math.abs(a.pnl)), 1);
    return (
      <section
        aria-label={title}
        className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5"
      >
        <h4 className="mb-1 text-sm font-semibold">
          {title}
          <span className="ml-1.5 text-xs font-normal tabular-nums text-[var(--dim)]">
            {list.length} 只
          </span>
        </h4>
        <ul className="divide-y divide-[var(--border)]">
          {list.map((agg, i) => (
            <li key={agg.key}>
              <button
                type="button"
                aria-label={`查看${agg.name}个股详情`}
                className="flex w-full items-center gap-2.5 py-2.5 text-left transition active:opacity-70"
                onClick={() => onOpen(agg.key)}
              >
                <span
                  aria-hidden
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold tabular-nums ${
                    positive && i < 3
                      ? "bg-[#173763] text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                      : "bg-[var(--surface-alt)] text-[var(--dim)]"
                  }`}
                >
                  {i + 1}
                </span>
                <span className="w-[92px] shrink-0 min-w-0">
                  <span className="block truncate text-sm font-medium">{shortSymbolName(agg.name, agg.symbol)}</span>
                  <span className="block truncate font-mono text-[11px] tabular-nums text-[var(--dim)]">
                    {agg.symbol} · {MARKETS[agg.market].label}
                    {agg.count > 1 ? ` · ${agg.count}笔` : ""}
                  </span>
                </span>
                <span className="relative h-9 min-w-0 flex-1 overflow-hidden rounded-lg">
                  <span
                    aria-hidden
                    className={`absolute inset-y-0 left-0 rounded-lg ${
                      positive
                        ? "bg-[#d92d20]/[0.09] dark:bg-[#f97066]/[0.14]"
                        : "bg-[#067647]/[0.09] dark:bg-[#32d583]/[0.14]"
                    }`}
                    style={{ width: `${Math.max(4, (Math.abs(agg.pnl) / maxAbs) * 100)}%` }}
                  />
                  <span
                    className={`relative flex h-full items-center justify-end pr-2 font-mono text-sm font-semibold tabular-nums ${pnlClass(agg.pnl)}`}
                  >
                    {fmtMoney(agg.pnl, agg.market, true)}
                  </span>
                </span>
                <span
                  className={`w-[62px] shrink-0 text-right font-mono text-[13px] font-medium tabular-nums ${pnlClass(agg.pnl)}`}
                >
                  {fmtPct(agg.pct)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  };
  return (
    <div className="space-y-4">
      {showSort && (
      <div className="flex items-center gap-1.5 px-1" role="group" aria-label="排行榜排序">
        <span className="mr-0.5 text-xs text-[var(--dim)]">排序</span>
        {(
          [
            ["amount", "盈亏金额"],
            ["pct", "收益率"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={sort === key}
            aria-label={`按${label}排序排行榜`}
            className={`min-h-8 whitespace-nowrap rounded-full px-3 text-xs transition active:scale-[0.97] ${
              sort === key
                ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
            onClick={() => onSortChange(key)}
          >
            {label}
            {sort === key ? " ↓" : ""}
          </button>
        ))}
      </div>
      )}
      {section("盈利榜", profits, true)}
      {section("亏损榜", losses, false)}
      {zeros.length > 0 && (
        <p className="px-1 text-xs text-[var(--dim)]">
          另有 {zeros.length} 只盈亏为 0，未列入榜单。
        </p>
      )}
      {showFooter && (
        <p className="px-1 text-center text-[11px] text-[var(--dim)]">
          更多清仓数据请调整时间范围进行查看
        </p>
      )}
    </div>
  );
}

/* ---------- 清仓明细列表：一行一次清仓周期（月份分组 + 横滑列组） ----------
   周期由交易流水重放切分：持仓从 0 建仓、回到 0（或反手穿零）为一轮，
   同股多次清仓多行；实现盈亏/比例汇总该轮全部平仓卖出（移动平均成本），
   清仓均价为该轮平仓成交的量加权均价。左列股票名固定，右侧七列
   （实现盈亏/盈亏比例/同期大盘/清仓均价/现价/清仓后距今/标签）横向滑动，
   表头点按排序；「展开明细」打开后每行下方展开该轮买卖小行。 */

interface ClosedCycle {
  /** 清仓那笔交易 id（标签持久化键）。 */
  closingTradeId: number;
  market: Market;
  symbol: string;
  name: string;
  startDate: string;
  closeDate: string;
  trades: Trade[];
  events: SellEvent[];
  realized: number;
  pct: number | null;
  closeAvgPrice: number | null;
  /** 周期内交易自带的策略标签（无单独标签时回落显示）。 */
  strategyTag: string;
}

function buildClosedCycles(trades: Trade[], closedSellEvents: SellEvent[]): ClosedCycle[] {
  const eventByTradeId = new Map(closedSellEvents.map((e) => [e.trade.id, e]));
  const sorted = [...trades].sort((a, b) =>
    a.tradeDate === b.tradeDate ? a.id - b.id : a.tradeDate < b.tradeDate ? -1 : 1,
  );
  interface OpenCycle {
    market: Market;
    symbol: string;
    startDate: string;
    trades: Trade[];
    eventTradeIds: number[];
  }
  const stateByKey = new Map<string, { qty: number; current: OpenCycle | null }>();
  const cycles: ClosedCycle[] = [];
  const finishCycle = (open: OpenCycle, closing: Trade) => {
    const events = open.eventTradeIds
      .map((id) => eventByTradeId.get(id))
      .filter((e): e is SellEvent => e !== undefined);
    const realized = events.reduce((sum, e) => sum + e.realized, 0);
    const costAmount = events.reduce((sum, e) => sum + e.costBasis * e.closedQty, 0);
    const closedQty = events.reduce((sum, e) => sum + e.closedQty, 0);
    const name = [...open.trades].reverse().find((t) => t.name)?.name || open.symbol;
    const strategyTag =
      [...open.trades].reverse().find((t) => t.strategy.trim())?.strategy.trim() ?? "";
    cycles.push({
      closingTradeId: closing.id,
      market: open.market,
      symbol: open.symbol,
      name,
      startDate: open.startDate,
      closeDate: closing.tradeDate,
      trades: open.trades,
      events,
      realized,
      pct: costAmount > 0 ? realized / costAmount : null,
      closeAvgPrice:
        closedQty > 0
          ? events.reduce((sum, e) => sum + e.trade.price * e.closedQty, 0) / closedQty
          : null,
      strategyTag,
    });
  };
  for (const t of sorted) {
    const key = `${t.market}|${t.symbol}`;
    const state = stateByKey.get(key) ?? { qty: 0, current: null };
    stateByKey.set(key, state);
    const delta = t.side === "buy" ? t.quantity : -t.quantity;
    if (state.qty === 0 || state.current === null) {
      state.current = {
        market: t.market,
        symbol: t.symbol,
        startDate: t.tradeDate,
        trades: [t],
        eventTradeIds: [],
      };
      state.qty = delta;
      continue;
    }
    const current = state.current;
    current.trades.push(t);
    const isClosing = (state.qty > 0 && delta < 0) || (state.qty < 0 && delta > 0);
    if (isClosing) current.eventTradeIds.push(t.id);
    const nextQty = state.qty + delta;
    if (Math.abs(nextQty) <= 1e-9) {
      finishCycle(current, t);
      state.current = null;
      state.qty = 0;
    } else if ((state.qty > 0) !== (nextQty > 0)) {
      /* 反手穿零：旧轮以这笔清仓，新轮也以这笔建仓。 */
      finishCycle(current, t);
      state.current = {
        market: t.market,
        symbol: t.symbol,
        startDate: t.tradeDate,
        trades: [t],
        eventTradeIds: [],
      };
      state.qty = nextQty;
    } else {
      state.qty = nextQty;
    }
  }
  return cycles;
}

type ClosedCycleSortKey =
  | "pnl"
  | "pct"
  | "benchmark"
  | "closeAvg"
  | "current"
  | "sinceClose"
  | "tag";

const CLOSED_CYCLE_COLUMNS: { key: ClosedCycleSortKey; label: string }[] = [
  { key: "pnl", label: "实现盈亏" },
  { key: "pct", label: "盈亏比例" },
  { key: "benchmark", label: "同期大盘" },
  { key: "closeAvg", label: "清仓均价" },
  { key: "current", label: "现价" },
  { key: "sinceClose", label: "清仓后距今" },
  { key: "tag", label: "标签" },
];

/** 三组列的起始列下标：盈亏组 / 清仓价组 / 标签组。 */
const CLOSED_CYCLE_GROUPS = [
  { startCol: 0, label: "盈亏列" },
  { startCol: 3, label: "清仓价列" },
  { startCol: 4, label: "标签列" },
] as const;

function ClosedCycleTable({
  cycles,
  cycleTags,
  benchmarkFor,
  currentPriceFor,
  priceLoading,
  onOpen,
}: {
  cycles: ClosedCycle[];
  cycleTags: State["cycleTags"];
  benchmarkFor: (cycle: ClosedCycle) => { pct: number | null; loading: boolean };
  currentPriceFor: (cycle: ClosedCycle) => number | null;
  priceLoading: boolean;
  onOpen: (key: string) => void;
}) {
  const [expandDetails, setExpandDetails] = useState(false);
  const [collapsedMonths, setCollapsedMonths] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState<ClosedCycleSortKey | null>(null);
  const [sortDir, setSortDir] = useState<1 | -1>(-1);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [tagError, setTagError] = useState("");
  const [groupIdx, setGroupIdx] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerCellRefs = useRef<(HTMLDivElement | null)[]>([]);
  const queryClient = useQueryClient();

  const tagOf = (cycle: ClosedCycle): string => {
    const saved = cycleTags[String(cycle.closingTradeId)];
    return saved !== undefined ? saved : cycle.strategyTag;
  };
  const sinceCloseOf = (cycle: ClosedCycle): number | null => {
    const current = currentPriceFor(cycle);
    if (current === null || cycle.closeAvgPrice === null || cycle.closeAvgPrice <= 0) return null;
    return current / cycle.closeAvgPrice - 1;
  };
  const sortValue = (cycle: ClosedCycle, key: ClosedCycleSortKey): number | string | null => {
    switch (key) {
      case "pnl":
        return cycle.realized;
      case "pct":
        return cycle.pct;
      case "benchmark":
        return benchmarkFor(cycle).pct;
      case "closeAvg":
        return cycle.closeAvgPrice;
      case "current":
        return currentPriceFor(cycle);
      case "sinceClose":
        return sinceCloseOf(cycle);
      case "tag":
        return tagOf(cycle) || null;
    }
  };
  const compareCycles = (a: ClosedCycle, b: ClosedCycle): number => {
    if (sortKey !== null) {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      if (av === null && bv !== null) return 1;
      if (av !== null && bv === null) return -1;
      if (av !== null && bv !== null) {
        const diff =
          typeof av === "string" && typeof bv === "string"
            ? av.localeCompare(bv, "zh-CN")
            : Number(av) - Number(bv);
        if (diff !== 0) return diff * sortDir;
      }
    }
    return a.closeDate === b.closeDate
      ? b.closingTradeId - a.closingTradeId
      : a.closeDate < b.closeDate
        ? 1
        : -1;
  };
  const monthGroups = useMemo(() => {
    const map = new Map<string, ClosedCycle[]>();
    for (const cycle of cycles) {
      const month = cycle.closeDate.slice(0, 7);
      const list = map.get(month) ?? [];
      list.push(cycle);
      map.set(month, list);
    }
    return [...map.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([month, list]) => {
        const subtotals = MARKET_KEYS.map((market) => ({
          market,
          realized: list
            .filter((c) => c.market === market)
            .reduce((sum, c) => sum + c.realized, 0),
          count: list.filter((c) => c.market === market).length,
        })).filter((s) => s.count > 0);
        return { month, list, subtotals };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cycles]);

  const saveTag = useMutation({
    mutationFn: (args: { closingTradeId: number; tag: string }) => api.setCycleTag(args),
    onMutate: async (args) => {
      setTagError("");
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const previous = queryClient.getQueryData<State>(["state"]);
      queryClient.setQueryData<State>(["state"], (old) =>
        old
          ? { ...old, cycleTags: { ...old.cycleTags, [String(args.closingTradeId)]: args.tag } }
          : old,
      );
      return { previous };
    },
    onSuccess: () => {
      setEditingId(null);
      void queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e, _args, context) => {
      if (context?.previous) queryClient.setQueryData(["state"], context.previous);
      setTagError(`标签保存失败：${e.message}`);
    },
  });

  const groupScrollLeft = (group: number): number => {
    const col = CLOSED_CYCLE_GROUPS[group]?.startCol ?? 0;
    if (col === 0) return 0;
    const cell = headerCellRefs.current[col];
    return cell ? Math.max(0, cell.offsetLeft - 96) : 0;
  };
  const scrollToGroup = (group: number) => {
    setGroupIdx(group);
    scrollRef.current?.scrollTo({ left: groupScrollLeft(group), behavior: "smooth" });
  };
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    let nearest = 0;
    let best = Infinity;
    CLOSED_CYCLE_GROUPS.forEach((_, i) => {
      const dist = Math.abs(el.scrollLeft - groupScrollLeft(i));
      if (dist < best) {
        best = dist;
        nearest = i;
      }
    });
    setGroupIdx((prev) => (prev === nearest ? prev : nearest));
  };
  const toggleSort = (key: ClosedCycleSortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 1 ? -1 : 1));
    } else {
      setSortKey(key);
      setSortDir(key === "tag" ? 1 : -1);
    }
  };
  const toggleMonth = (month: string) =>
    setCollapsedMonths((prev) => {
      const next = new Set(prev);
      if (next.has(month)) next.delete(month);
      else next.add(month);
      return next;
    });
  const startEditTag = (cycle: ClosedCycle) => {
    setEditingId(cycle.closingTradeId);
    setDraft(tagOf(cycle));
    setTagError("");
  };

  /* 左列收窄到约手机宽 1/4（96px），名称用简称单行截断；右侧首组三列
     （实现盈亏/盈亏比例/同期大盘）在手机上完整显示，第四列露头提示横滑。 */
  const gridStyle = {
    gridTemplateColumns: "96px 108px 78px 78px 86px 86px 94px 86px",
  } as const;
  const leftCellCls =
    "sticky left-0 z-10 flex min-w-0 flex-col justify-center border-r border-[var(--border)]/70 bg-[var(--surface)] px-2 py-2";
  const dataCellCls =
    "flex min-w-0 items-center justify-end whitespace-nowrap px-2 py-2 text-right font-mono text-[13px] tabular-nums";

  const renderCycleRow = (cycle: ClosedCycle) => {
    const bench = benchmarkFor(cycle);
    const current = currentPriceFor(cycle);
    const sinceClose = sinceCloseOf(cycle);
    const tag = tagOf(cycle);
    const editing = editingId === cycle.closingTradeId;
    return (
      <div key={cycle.closingTradeId} className="border-b border-[var(--border)] last:border-b-0">
        <div
          className="grid min-h-[54px] cursor-pointer transition active:bg-[var(--surface-alt)]/60"
          style={gridStyle}
          onClick={() => onOpen(`${cycle.market}|${cycle.symbol}`)}
        >
          <div className={leftCellCls}>
            <button
              type="button"
              aria-label={`查看${cycle.name}（${cycle.symbol}）个股详情`}
              className="min-h-0 truncate whitespace-nowrap text-left text-[14px] font-medium leading-5"
              onClick={(e) => {
                e.stopPropagation();
                onOpen(`${cycle.market}|${cycle.symbol}`);
              }}
            >
              {shortSymbolName(cycle.name, cycle.symbol)}
            </button>
            <span className="truncate whitespace-nowrap text-[11px] leading-4 tracking-tight tabular-nums text-[var(--dim)]">
              {cycle.closeDate}清仓
            </span>
          </div>
          <div className={`${dataCellCls} font-semibold ${pnlClass(cycle.realized)}`}>
            {fmtMoney(cycle.realized, cycle.market, true)}
          </div>
          <div className={`${dataCellCls} ${cycle.pct !== null ? pnlClass(cycle.pct) : "text-[var(--dim)]"}`}>
            {fmtPct(cycle.pct)}
          </div>
          <div className={`${dataCellCls} ${bench.pct !== null ? pnlClass(bench.pct) : "text-[var(--dim)]"}`}>
            {bench.loading ? "…" : fmtBenchmarkPct(bench.pct)}
          </div>
          <div className={dataCellCls}>
            {cycle.closeAvgPrice !== null ? fmtPrice(cycle.closeAvgPrice) : "--"}
          </div>
          <div className={dataCellCls}>
            {current !== null ? fmtPrice(current) : priceLoading ? "…" : "--"}
          </div>
          <div className={`${dataCellCls} ${sinceClose !== null ? pnlClass(sinceClose) : "text-[var(--dim)]"}`}>
            {sinceClose !== null ? fmtPct(sinceClose) : "--"}
          </div>
          <div className="flex min-w-0 items-center justify-end px-2 py-2">
            {tag ? (
              <button
                type="button"
                aria-label={`编辑${cycle.name}清仓标签，当前${tag}`}
                className="min-h-0 max-w-full truncate rounded-full bg-[#173763]/[0.08] px-2 py-1 text-xs font-medium text-[#173763] transition active:scale-[0.97] dark:bg-[#7aa2d6]/[0.16] dark:text-[#a9c4e8]"
                onClick={(e) => {
                  e.stopPropagation();
                  startEditTag(cycle);
                }}
              >
                {tag}
              </button>
            ) : (
              <button
                type="button"
                aria-label={`为${cycle.name}添加清仓标签`}
                className="min-h-0 whitespace-nowrap px-1 py-1 text-[13px] font-medium text-[#173763] transition active:scale-[0.97] dark:text-[#a9c4e8]"
                onClick={(e) => {
                  e.stopPropagation();
                  startEditTag(cycle);
                }}
              >
                + 添加
              </button>
            )}
          </div>
        </div>
        {editing && (
          <div className="border-t border-dashed border-[var(--border)] bg-[var(--surface-alt)]/50">
            <div
              className="sticky left-0 px-3 py-2.5"
              style={{ width: "min(100vw, 768px)" }}
              onClick={(e) => e.stopPropagation()}
            >
              <label
                htmlFor={`cycle-tag-${cycle.closingTradeId}`}
                className="text-xs font-medium text-[var(--dim)]"
              >
                {cycle.name} · {cycle.closeDate}清仓标签
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  id={`cycle-tag-${cycle.closingTradeId}`}
                  aria-label={`${cycle.name}清仓标签`}
                  {...FIELDS.setCycleTag.tag}
                  className={`${inputCls} min-w-0 flex-1 py-1.5`}
                  value={draft}
                  placeholder="如 趋势突破"
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      saveTag.mutate({ closingTradeId: cycle.closingTradeId, tag: draft.trim() });
                    }
                  }}
                />
                <button
                  type="button"
                  aria-label="保存标签"
                  className="min-h-9 shrink-0 rounded-lg bg-[#173763] px-3.5 text-sm font-medium text-white transition active:scale-[0.97] disabled:opacity-40 dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                  disabled={saveTag.isPending}
                  onClick={() =>
                    saveTag.mutate({ closingTradeId: cycle.closingTradeId, tag: draft.trim() })
                  }
                >
                  {saveTag.isPending ? "保存中" : "保存"}
                </button>
                <button
                  type="button"
                  aria-label="取消编辑标签"
                  className="min-h-9 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm transition active:scale-[0.97]"
                  onClick={() => setEditingId(null)}
                >
                  取消
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {STRATEGY_SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-label={`标签填入${s}`}
                    className={`min-h-7 rounded-full px-2.5 text-xs transition active:scale-[0.97] ${
                      draft.trim() === s
                        ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                        : "bg-[var(--surface)] text-[var(--dim)] ring-1 ring-inset ring-[var(--border)]"
                    }`}
                    onClick={() => setDraft(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>
              {tagError ? (
                <p className="mt-1.5 text-xs text-[var(--up)]">{tagError}</p>
              ) : (
                <p className="mt-1.5 text-[11px] text-[var(--dim)]">清空后保存即移除标签。</p>
              )}
            </div>
          </div>
        )}
        {expandDetails && (
          <div className="border-t border-dashed border-[var(--border)] bg-[var(--surface-alt)]/40">
            <ul
              className="sticky left-0 space-y-1 px-3 py-2"
              style={{ width: "min(100vw, 768px)" }}
              aria-label={`${cycle.name}本轮买卖明细`}
            >
              {cycle.trades.map((t, i) => {
                const label =
                  i === 0
                    ? "建仓"
                    : i === cycle.trades.length - 1
                      ? "清仓"
                      : t.side === "buy"
                        ? "买入"
                        : "卖出";
                return (
                  <li
                    key={`${t.id}-${i}`}
                    className="flex items-baseline justify-between gap-3 text-xs tabular-nums"
                  >
                    <span className="min-w-0 truncate">
                      <span
                        className={`font-semibold ${t.side === "buy" ? "text-[var(--up)]" : "text-[var(--down)]"}`}
                      >
                        {label}
                      </span>
                      <span className="ml-1.5 text-[var(--dim)]">{t.tradeDate}</span>
                      <span className="ml-1.5 font-mono">
                        {fmtPrice(t.price)} × {fmtNum(t.quantity, 4)}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[var(--dim)]">
                      {fmtMoney(t.price * t.quantity, cycle.market)}
                      {t.fee > 0 ? ` · 费 ${fmtMoney(t.fee, cycle.market)}` : ""}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    );
  };

  return (
    <section aria-label="清仓明细列表">
      <div className="mb-2 flex items-center gap-2 px-1">
        <h3 className="text-sm font-semibold">
          清仓明细
          <span className="ml-1.5 text-xs font-normal tabular-nums text-[var(--dim)]">
            共 {cycles.length} 次清仓
          </span>
        </h3>
        <span className="ml-auto hidden text-[11px] text-[var(--dim)] min-[420px]:block">
          左右滑动看更多列
        </span>
        <div className="ml-auto flex items-center gap-1 min-[420px]:ml-2" role="group" aria-label="清仓明细列组">
          {CLOSED_CYCLE_GROUPS.map((g, i) => (
            <button
              key={g.label}
              type="button"
              aria-label={`滑动到${g.label}`}
              aria-pressed={groupIdx === i}
              className="flex h-7 w-7 items-center justify-center"
              onClick={() => scrollToGroup(i)}
            >
              <span
                aria-hidden
                className={`block h-1.5 rounded-full transition-all ${
                  groupIdx === i ? "w-4 bg-[#173763] dark:bg-[#7aa2d6]" : "w-1.5 bg-[var(--border)]"
                }`}
              />
            </button>
          ))}
        </div>
      </div>
      {cycles.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-8 text-center text-sm text-[var(--dim)]">
          这个范围里没有清仓记录，未清仓的不计入。
        </div>
      ) : (
        <div className="-mx-4 border-y border-[var(--border)] bg-[var(--surface)]">
          <div
            ref={scrollRef}
            className="overflow-x-auto overscroll-x-contain"
            onScroll={handleScroll}
          >
            <div className="relative min-w-[712px]">
              {/* 表头：左上展开明细开关，其余列点按排序 */}
              <div
                className="grid border-b border-[var(--border)] bg-[var(--surface-alt)]/70"
                style={gridStyle}
                role="row"
              >
                <div className="sticky left-0 z-20 flex items-center gap-1 border-r border-[var(--border)]/70 bg-[var(--surface-alt)] px-2 py-2">
                  <span className="whitespace-nowrap text-[11px] text-[var(--dim)]">展开明细</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={expandDetails}
                    aria-label="展开明细"
                    className={`relative h-[18px] min-h-0 w-8 shrink-0 rounded-full transition-colors ${
                      expandDetails ? "bg-[#173763] dark:bg-[#7aa2d6]" : "bg-[var(--border)]"
                    }`}
                    onClick={() => setExpandDetails((v) => !v)}
                  >
                    <span
                      aria-hidden
                      className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all ${
                        expandDetails ? "left-[16px]" : "left-[2px]"
                      }`}
                    />
                  </button>
                </div>
                {CLOSED_CYCLE_COLUMNS.map((col, i) => {
                  const active = sortKey === col.key;
                  return (
                    <div
                      key={col.key}
                      ref={(el) => {
                        headerCellRefs.current[i] = el;
                      }}
                      className="flex items-center justify-end px-1 py-1"
                    >
                      <button
                        type="button"
                        aria-label={`按${col.label}排序${active ? (sortDir === -1 ? "，当前降序" : "，当前升序") : ""}`}
                        aria-pressed={active}
                        className={`flex min-h-8 items-center justify-end gap-0.5 whitespace-nowrap px-1.5 text-xs transition active:scale-[0.97] ${
                          active
                            ? "font-semibold text-[#173763] dark:text-[#a9c4e8]"
                            : "text-[var(--dim)]"
                        }`}
                        onClick={() => toggleSort(col.key)}
                      >
                        {col.label}
                        <span aria-hidden className={`text-[10px] ${active ? "" : "opacity-45"}`}>
                          {active ? (sortDir === -1 ? "↓" : "↑") : "⇅"}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
              {monthGroups.map(({ month, list, subtotals }) => {
                const collapsed = collapsedMonths.has(month);
                return (
                  <div key={month}>
                    <div
                      className="grid min-h-[42px] border-b border-[var(--border)] bg-[var(--surface)]"
                      style={gridStyle}
                    >
                      <div className={leftCellCls}>
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          aria-label={`${month}清仓记录，${collapsed ? "点击展开" : "点击折叠"}`}
                          className="flex min-h-0 items-center gap-1 text-left"
                          onClick={() => toggleMonth(month)}
                        >
                          <ChevronDown
                            size={15}
                            aria-hidden
                            className={`shrink-0 text-[var(--dim)] transition-transform ${collapsed ? "-rotate-90" : "rotate-180"}`}
                          />
                          <span className="whitespace-nowrap font-mono text-[13px] font-semibold tabular-nums">
                            {month}
                          </span>
                        </button>
                      </div>
                      <div className="flex min-w-0 flex-col items-end justify-center overflow-visible px-2 py-1.5">
                        {subtotals.map((s) => (
                          <span
                            key={s.market}
                            className={`whitespace-nowrap font-mono text-[12.5px] font-semibold leading-5 tabular-nums ${pnlClass(s.realized)}`}
                          >
                            {fmtMoney(s.realized, s.market, true)}
                            {subtotals.length > 1 && (
                              <span className="ml-1 font-sans text-[10px] font-normal text-[var(--dim)]">
                                {MARKETS[s.market].label}
                              </span>
                            )}
                          </span>
                        ))}
                      </div>
                      <div aria-hidden />
                      <div aria-hidden />
                      <div aria-hidden />
                      <div aria-hidden />
                      <div aria-hidden />
                      <div aria-hidden />
                    </div>
                    {!collapsed && [...list].sort(compareCycles).map(renderCycleRow)}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
      <p className="mt-3 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        一行一次清仓周期，月份小计在实现盈亏列（分货币不合并）；同期大盘为对应指数（A股沪深300、港股恒生、美股标普500）自建仓日前一交易日收盘至清仓日收盘的涨跌（含建仓日），取不到显示
        —。现价为该股最新价，取不到显示 --；清仓后距今为现价相对清仓均价的涨跌。点表头排序，点股票看详情。
      </p>
    </section>
  );
}

function RealizedPnlDetail({
  trades,
  closedSellEvents,
  holdings,
  quoteMap,
  plans,
  profiles,
  dividends,
  cycleTags,
  calcDefaults,
  emailAlerts,
  onCheckAlerts,
  onEditTrade,
  onClose,
}: {
  trades: Trade[];
  closedSellEvents: SellEvent[];
  holdings: Holding[];
  quoteMap: Map<string, Quote>;
  plans: Plan[];
  profiles: SymbolProfile[];
  dividends: Dividend[];
  cycleTags: State["cycleTags"];
  calcDefaults: State["calcDefaults"];
  emailAlerts: State["emailAlerts"];
  onCheckAlerts: () => Promise<{ alertsSent: number; alertsFailed: number }>;
  onEditTrade: (tradeId: number) => void;
  onClose: () => void;
}) {
  const [filterMarket, setFilterMarket] = useState<"all" | Market>("all");
  const [range, setRange] = useState<ClosedRangeKey>("all");
  const [customStart, setCustomStart] = useState(() => `${todayStr().slice(0, 4)}-01-01`);
  const [customEnd, setCustomEnd] = useState(() => todayStr());
  const [view, setView] = useState<"list" | "heatmap" | "ranking">("list");
  const [rankSort, setRankSort] = useState<"amount" | "pct">("amount");
  const [symbolKey, setSymbolKey] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("pnl");
  const [showAlertSettings, setShowAlertSettings] = useState(false);

  /* 全屏层叠：本页一层、个股详情一层。打开锁下层滚动并压历史记录，
     返回手势先关个股、再关本页；按钮关闭用 suppress 标记区分，
     避免程序化 history.back() 把下一层也误关。 */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const symbolKeyRef = useRef<string | null>(null);
  const entriesRef = useRef(0);
  const suppressPopRef = useRef(0);
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.history.pushState({ realizedDetail: true }, "");
    entriesRef.current += 1;
    const onPop = () => {
      if (suppressPopRef.current > 0) {
        suppressPopRef.current -= 1;
        return;
      }
      entriesRef.current = Math.max(0, entriesRef.current - 1);
      if (symbolKeyRef.current) {
        symbolKeyRef.current = null;
        setSymbolKey(null);
        setDetailTab("pnl");
      } else {
        onCloseRef.current();
      }
    };
    window.addEventListener("popstate", onPop);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("popstate", onPop);
      if (entriesRef.current > 0) {
        window.history.go(-entriesRef.current);
        entriesRef.current = 0;
      }
    };
  }, []);
  const closeSelf = () => {
    if (entriesRef.current > 0) {
      suppressPopRef.current += 1;
      entriesRef.current -= 1;
      window.history.back();
    }
    onClose();
  };
  const openSymbol = (key: string) => {
    window.history.pushState({ realizedSymbolDetail: true }, "");
    entriesRef.current += 1;
    symbolKeyRef.current = key;
    setDetailTab("pnl");
    setSymbolKey(key);
  };
  const closeSymbol = () => {
    if (entriesRef.current > 0) {
      suppressPopRef.current += 1;
      entriesRef.current -= 1;
      window.history.back();
    }
    symbolKeyRef.current = null;
    setSymbolKey(null);
    setDetailTab("pnl");
  };
  const switchSymbol = (key: string) => {
    symbolKeyRef.current = key;
    setSymbolKey(key);
  };

  const bounds = closedRangeBounds(range, customStart, customEnd);
  const inRange = closedSellEvents.filter(
    (e) =>
      (bounds.start === null || e.trade.tradeDate >= bounds.start) &&
      (bounds.end === null || e.trade.tradeDate <= bounds.end),
  );
  const marketTotals = MARKET_KEYS.map((market) => {
    const events = inRange.filter((e) => e.trade.market === market);
    return { market, events, realized: events.reduce((sum, e) => sum + e.realized, 0) };
  });
  const filtered = inRange.filter(
    (e) => filterMarket === "all" || e.trade.market === filterMarket,
  );
  const stockAggs = aggregateClosedByStock(filtered);
  const summaryWins = filtered.filter((e) => e.realized > 0).length;
  const summaryLosses = filtered.filter((e) => e.realized < 0).length;

  /* 明细列表按清仓周期展示：时间范围按清仓日期、市场筛选照常作用。 */
  const allCycles = useMemo(
    () => buildClosedCycles(trades, closedSellEvents),
    [trades, closedSellEvents],
  );
  const filteredCycles = allCycles.filter(
    (c) =>
      (bounds.start === null || c.closeDate >= bounds.start) &&
      (bounds.end === null || c.closeDate <= bounds.end) &&
      (filterMarket === "all" || c.market === filterMarket),
  );

  /* 同期大盘：按市场取指数日收盘（自该市场最早建仓日起），取不到显示 — */
  const benchmarkFrom = (market: Market): string | null => {
    const starts = filteredCycles
      .filter((c) => c.market === market)
      .map((c) => c.startDate)
      .sort();
    return starts[0] ?? null;
  };
  const benchFromA = benchmarkFrom("A");
  const benchFromHK = benchmarkFrom("HK");
  const benchFromUS = benchmarkFrom("US");
  const benchQueryA = useQuery({
    queryKey: ["benchmarkCloses", "A", benchFromA],
    queryFn: () => api.getBenchmarkCloses({ market: "A", fromDate: benchFromA ?? todayStr() }),
    enabled: benchFromA !== null,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const benchQueryHK = useQuery({
    queryKey: ["benchmarkCloses", "HK", benchFromHK],
    queryFn: () => api.getBenchmarkCloses({ market: "HK", fromDate: benchFromHK ?? todayStr() }),
    enabled: benchFromHK !== null,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const benchQueryUS = useQuery({
    queryKey: ["benchmarkCloses", "US", benchFromUS],
    queryFn: () => api.getBenchmarkCloses({ market: "US", fromDate: benchFromUS ?? todayStr() }),
    enabled: benchFromUS !== null,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const benchQueries = { A: benchQueryA, HK: benchQueryHK, US: benchQueryUS };
  const benchmarkFor = (cycle: ClosedCycle): { pct: number | null; loading: boolean } => {
    const q = benchQueries[cycle.market];
    if (q.isLoading) return { pct: null, loading: true };
    const points = q.data?.points ?? [];
    return {
      pct: benchmarkChange(points, cycle.startDate, cycle.closeDate),
      loading: false,
    };
  };

  /* 现价：清仓标的批量取最新价（每批 12 只），取不到回落 24 小时内的
     已存报价，再取不到显示 --，不拿旧价冒充现价。 */
  const cyclePriceItems = useMemo(() => {
    const map = new Map<string, { market: Market; symbol: string }>();
    for (const c of filteredCycles) {
      map.set(`${c.market}|${c.symbol}`, { market: c.market, symbol: c.symbol });
    }
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredCycles.map((c) => `${c.market}|${c.symbol}`).join(",")]);
  const cyclePricesQuery = useQuery({
    queryKey: [
      "closedCyclePrices",
      cyclePriceItems.map((i) => `${i.market}|${i.symbol}`).join(","),
    ],
    queryFn: async () => {
      const chunks: { market: Market; symbol: string }[][] = [];
      for (let i = 0; i < cyclePriceItems.length; i += 12) {
        chunks.push(cyclePriceItems.slice(i, i + 12));
      }
      const results = await Promise.all(
        chunks.map((items) => api.getCandidateQuotes({ items })),
      );
      const map: Record<string, number | null> = {};
      for (const r of results) {
        for (const q of r.quotes) map[`${q.market}|${q.symbol}`] = q.price;
      }
      return map;
    },
    enabled: view === "list" && cyclePriceItems.length > 0,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const currentPriceFor = (cycle: ClosedCycle): number | null => {
    const fetched = cyclePricesQuery.data?.[`${cycle.market}|${cycle.symbol}`];
    if (fetched !== undefined && fetched !== null) return fetched;
    const stored = quoteMap.get(`${cycle.market}|${cycle.symbol}`);
    if (stored && Date.now() - new Date(stored.updatedAt).getTime() < 24 * 60 * 60_000) {
      return stored.currentPrice;
    }
    return null;
  };
  const monthRows = (() => {
    const map = new Map<string, { month: string; market: Market; count: number; realized: number }>();
    for (const e of filtered) {
      const month = e.trade.tradeDate.slice(0, 7);
      const key = `${month}|${e.trade.market}`;
      const row = map.get(key) ?? { month, market: e.trade.market, count: 0, realized: 0 };
      row.count += 1;
      row.realized += e.realized;
      map.set(key, row);
    }
    return [...map.values()].sort((a, b) =>
      a.month === b.month
        ? MARKET_KEYS.indexOf(a.market) - MARKET_KEYS.indexOf(b.market)
        : a.month < b.month
          ? 1
          : -1,
    );
  })();
  const chartMarkets = marketTotals.filter(
    (m) => m.events.length > 0 && (filterMarket === "all" || m.market === filterMarket),
  );

  const symbolHolding = symbolKey ? holdings.find((h) => h.key === symbolKey) : undefined;
  const openOrdered = MARKET_KEYS.flatMap((m) =>
    holdings.filter((h) => h.quantity !== 0 && h.market === m),
  );
  const closedHoldings = holdings.filter(
    (h) => h.quantity === 0 && (h.realized !== 0 || h.totalFees > 0),
  );
  const siblings = symbolHolding
    ? symbolHolding.quantity !== 0
      ? openOrdered
      : closedHoldings
    : [];
  const siblingIndex = symbolHolding
    ? siblings.findIndex((h) => h.key === symbolHolding.key)
    : -1;
  const positionPct = (() => {
    if (!symbolHolding || symbolHolding.quantity === 0) return null;
    const own = quoteMap.get(symbolHolding.key);
    if (!own) return null;
    let total = 0;
    for (const h of openOrdered) {
      if (h.market !== symbolHolding.market) continue;
      const q = quoteMap.get(h.key);
      if (q) total += q.currentPrice * h.quantity;
    }
    return total > 0 ? ((own.currentPrice * symbolHolding.quantity) / total) * 100 : null;
  })();

  const pill = (active: boolean) =>
    `min-h-9 whitespace-nowrap rounded-full px-3.5 py-1.5 text-[13px] transition active:scale-[0.97] ${
      active
        ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
        : "bg-[var(--surface-alt)] text-[var(--dim)]"
    }`;
  return (
    <div
      className="fixed inset-0 z-40 overflow-y-auto bg-[var(--bg)]"
      role="dialog"
      aria-modal="true"
      data-fullscreen="true"
      aria-label="已清仓盈亏明细"
    >
      {/* 深蓝头：三市场分行大数字，无平仓市场显示 0 不隐藏；点行切换筛选 */}
      <header className={`relative overflow-hidden text-white ${navyBg}`}>
        <span aria-hidden className="pointer-events-none absolute -right-10 -top-16 h-32 w-32 rounded-full bg-white/10 blur-2xl" />
        <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-white/25" />
        <div className="relative mx-auto w-full max-w-3xl px-4 pb-3 pt-safe">
          <div className="mt-6 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="flex items-center gap-1.5 text-[17px] font-semibold tracking-wide">
                <BarChart3 size={17} /> 已清仓盈亏
              </h2>
              <p className="mt-1 text-xs tabular-nums text-white/55">
                平仓 {inRange.length} 笔 · {bounds.label} · 三种货币分开统计
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭已清仓盈亏明细"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition active:scale-95"
              onClick={closeSelf}
            >
              <X size={18} />
            </button>
          </div>
          <ul className="mt-2 divide-y divide-white/10">
            {marketTotals.map(({ market, events, realized }) => (
              <li key={market}>
                <button
                  type="button"
                  aria-pressed={filterMarket === market}
                  aria-label={`只看${MARKETS[market].label}已清仓盈亏`}
                  className="flex w-full items-baseline justify-between gap-3 py-2 text-left transition active:opacity-75"
                  onClick={() => setFilterMarket(filterMarket === market ? "all" : market)}
                >
                  <span className="text-sm text-white/70">
                    {MARKETS[market].label}
                    <span className="ml-1.5 text-xs text-white/40">{MARKETS[market].currency}</span>
                    <span className="ml-2 text-[11px] tabular-nums text-white/45">
                      平仓 {events.length} 笔
                    </span>
                  </span>
                  <span
                    className={`font-mono text-[22px] font-semibold leading-none tracking-tight tabular-nums ${
                      events.length === 0 ? "text-white/75" : pnlClassOnDark(realized)
                    }`}
                  >
                    {fmtMoney(realized, market, true)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {/* 时间范围筛选：按卖出日期，默认全部 */}
          <div
            className="mt-2.5 flex gap-1.5 overflow-x-auto pb-0.5"
            role="group"
            aria-label="按时间范围筛选已清仓盈亏"
          >
            {CLOSED_RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                aria-pressed={range === opt.key}
                aria-label={`时间范围${opt.label}`}
                className={`min-h-8 shrink-0 whitespace-nowrap rounded-full px-3 text-[13px] transition active:scale-[0.97] ${
                  range === opt.key
                    ? "bg-white font-medium text-[#102c52]"
                    : "bg-white/10 text-white/70"
                }`}
                onClick={() => setRange(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* 市场筛选吸顶 */}
      <div className="sticky top-0 z-20 border-b border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur">
        <div
          className="mx-auto flex w-full max-w-3xl gap-1.5 overflow-x-auto px-4 py-2.5"
          role="group"
          aria-label="按市场筛选已清仓盈亏"
        >
          {([["all", "全部"], ...MARKET_KEYS.map((m) => [m, MARKETS[m].label] as const)] as const).map(
            ([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={filterMarket === v}
                className={pill(filterMarket === v)}
                onClick={() => setFilterMarket(v as "all" | Market)}
              >
                {label}
              </button>
            ),
          )}
          <span className="ml-auto shrink-0 self-center text-xs tabular-nums text-[var(--dim)]">
            {filtered.length} 笔平仓
          </span>
        </div>
      </div>

      <main className="mx-auto w-full max-w-3xl space-y-4 px-4 pb-36 pt-4">
        {range === "custom" && (
          <section
            aria-label="自定义时间范围"
            className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5"
          >
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="closed-range-start" className={labelCls}>
                  起始日期
                </label>
                <input
                  id="closed-range-start"
                  aria-label="自定义起始日期"
                  type="date"
                  className={inputCls}
                  value={customStart}
                  max={customEnd || undefined}
                  onChange={(e) => setCustomStart(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="closed-range-end" className={labelCls}>
                  结束日期
                </label>
                <input
                  id="closed-range-end"
                  aria-label="自定义结束日期"
                  type="date"
                  className={inputCls}
                  value={customEnd}
                  min={customStart || undefined}
                  onChange={(e) => setCustomEnd(e.target.value)}
                />
              </div>
            </div>
            {customStart && customEnd && customStart > customEnd && (
              <p className="mt-2 text-xs text-[var(--warn)]">起始日期晚于结束日期，这个范围里没有记录。</p>
            )}
          </section>
        )}

        {/* 汇总卡：市场筛选为「全部」时整卡隐藏；单独选 A股/港股/美股 时
            显示该市场的成功率/清仓次数/平均持股天数/交易股票数四项 */}
        {filterMarket !== "all" && (
        <section
          aria-label={`${MARKETS[filterMarket].label}已清仓汇总指标`}
          className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5"
        >
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 tabular-nums">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[13px] text-[var(--dim)]">成功率</dt>
              <dd className="font-mono text-[15px] font-semibold">
                {filtered.length > 0
                  ? `${((summaryWins / filtered.length) * 100).toFixed(0)}%`
                  : "—"}
                <span className="ml-1 font-sans text-[11px] font-normal text-[var(--dim)]">
                  {summaryWins}胜{summaryLosses}负
                </span>
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[13px] text-[var(--dim)]">清仓次数</dt>
              <dd className="font-mono text-[15px] font-semibold">{filtered.length} 次</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[13px] text-[var(--dim)]">平均持股天数</dt>
              <dd className="font-mono text-[15px] font-semibold">
                {filtered.length > 0
                  ? `${(
                      filtered.reduce((sum, e) => sum + e.holdDays, 0) / filtered.length
                    ).toFixed(1)} 天`
                  : "—"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[13px] text-[var(--dim)]">交易股票数</dt>
              <dd className="font-mono text-[15px] font-semibold">{stockAggs.length} 只</dd>
            </div>
          </dl>
          <p className="mt-2.5 border-t border-[var(--border)] pt-2 text-[11px] leading-relaxed text-[var(--dim)]">
            {MARKETS[filterMarket].label} · {bounds.label} · 仅已清仓周期计入，按清仓日期统计，移动平均成本口径。
          </p>
        </section>
        )}

        {filtered.length === 0 ? (
          <section
            aria-label="暂无平仓记录"
            className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-center"
          >
            <BarChart3 size={28} className="mx-auto text-[#173763] dark:text-[#7aa2d6]" />
            <p className="mt-3 text-sm font-medium">
              {filterMarket === "all"
                ? "还没有平仓记录"
                : `${MARKETS[filterMarket].label}暂无平仓记录`}
            </p>
            <p className="mx-auto mt-1 max-w-xs text-[13px] leading-relaxed text-[var(--dim)]">
              {closedSellEvents.length === 0
                ? "暂无已清仓，清仓后自动计入"
                : "换个市场或时间范围看看，或点「全部」看所有平仓。"}
            </p>
            <button type="button" className={`${btnGhost} mt-4 rounded-full px-5`} onClick={closeSelf}>
              返回自动复盘
            </button>
          </section>
        ) : (
          <>
            {/* 视图切换：明细列表（默认）/ 股票热力图 / 盈亏排行榜 */}
            <div
              className="flex rounded-2xl bg-[var(--surface-alt)] p-1"
              role="group"
              aria-label="已清仓盈亏视图切换"
            >
              {(
                [
                  ["list", "明细列表"],
                  ["heatmap", "股票热力图"],
                  ["ranking", "盈亏排行榜"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={view === key}
                  aria-label={`切换到${label}视图`}
                  className={`min-h-10 flex-1 whitespace-nowrap rounded-xl px-2 text-sm transition active:scale-[0.98] ${
                    view === key
                      ? "bg-[var(--surface)] font-semibold text-[var(--text)] shadow-sm"
                      : "text-[var(--dim)]"
                  }`}
                  onClick={() => setView(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {view === "heatmap" ? (
              /* 全部市场时按市场分开，货币不合并比较面积 */
              <div className="space-y-4">
                {MARKET_KEYS.filter((m) => stockAggs.some((a) => a.market === m)).map(
                  (m, i, arr) => (
                    <div key={m}>
                      {arr.length > 1 && (
                        <h4 className="mb-2 px-1 text-sm font-semibold">
                          {MARKETS[m].label}
                          <span className="ml-1.5 text-xs font-normal text-[var(--dim)]">
                            {MARKETS[m].currency}
                          </span>
                        </h4>
                      )}
                      <ClosedHeatmap
                        aggs={stockAggs.filter((a) => a.market === m)}
                        onOpen={openSymbol}
                      />
                    </div>
                  ),
                )}
              </div>
            ) : view === "ranking" ? (
              <div className="space-y-5">
                {MARKET_KEYS.filter((m) => stockAggs.some((a) => a.market === m)).map(
                  (m, i, arr) => (
                    <div key={m}>
                      {arr.length > 1 && (
                        <h4 className="mb-2 px-1 text-sm font-semibold">
                          {MARKETS[m].label}
                          <span className="ml-1.5 text-xs font-normal text-[var(--dim)]">
                            {MARKETS[m].currency}
                          </span>
                        </h4>
                      )}
                      <ClosedRanking
                        aggs={stockAggs.filter((a) => a.market === m)}
                        sort={rankSort}
                        onSortChange={setRankSort}
                        onOpen={openSymbol}
                        showSort={i === 0}
                        showFooter={i === arr.length - 1}
                      />
                    </div>
                  ),
                )}
              </div>
            ) : (
            /* 清仓明细列表：一行一次清仓周期，月份折叠 + 横滑列组 + 表头排序 */
            <ClosedCycleTable
              cycles={filteredCycles}
              cycleTags={cycleTags}
              benchmarkFor={benchmarkFor}
              currentPriceFor={currentPriceFor}
              priceLoading={cyclePricesQuery.isLoading}
              onOpen={openSymbol}
            />
            )}

            {/* 累计曲线：分货币小图，不做汇率合并 */}
            <section
              aria-label="累计已清仓盈亏曲线"
              className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5"
            >
              <div className="flex items-baseline justify-between gap-3">
                <h3 className="text-sm font-semibold">累计已清仓盈亏</h3>
                <span className="text-[11px] text-[var(--dim)]">按卖出日期累计</span>
              </div>
              {chartMarkets.map(({ market, events, realized }, i) => (
                <div key={market} className={i > 0 ? "mt-3 border-t border-[var(--border)] pt-3" : "mt-2"}>
                  <p className="mb-1 flex items-baseline justify-between gap-3 text-[13px] tabular-nums">
                    <span className="text-[var(--dim)]">
                      {MARKETS[market].label}
                      <span className="ml-1 text-[11px] text-[var(--dim)]/70">
                        {MARKETS[market].currency}
                      </span>
                    </span>
                    <span className={`font-mono font-semibold ${pnlClass(realized)}`}>
                      {fmtMoney(realized, market, true)}
                    </span>
                  </p>
                  <CumulativeRealizedChart market={market} events={events} />
                </div>
              ))}
            </section>

            {/* 按月小计 */}
            <section
              aria-label="按月已清仓盈亏小计"
              className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5"
            >
              <h3 className="text-sm font-semibold">按月小计</h3>
              <ul className="mt-1 divide-y divide-[var(--border)]">
                {monthRows.map((row) => {
                  const [y = "", m = ""] = row.month.split("-");
                  return (
                    <li
                      key={`${row.month}|${row.market}`}
                      className="flex items-baseline justify-between gap-3 py-2.5 text-sm tabular-nums"
                    >
                      <span>
                        {y} 年 {Number(m)} 月
                        <span className="ml-2 text-xs text-[var(--dim)]">
                          {MARKETS[row.market].label} · {row.count} 笔
                        </span>
                      </span>
                      <span className={`font-mono font-semibold ${pnlClass(row.realized)}`}>
                        {fmtMoney(row.realized, row.market, true)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          </>
        )}
      </main>

      {symbolHolding && (
        <PlanSheet
          key={symbolHolding.key}
          tab={detailTab}
          onTabChange={setDetailTab}
          holding={symbolHolding}
          quote={quoteMap.get(symbolHolding.key)}
          plan={plans.find(
            (p) => p.market === symbolHolding.market && p.symbol === symbolHolding.symbol,
          )}
          profile={profiles.find(
            (p) => p.market === symbolHolding.market && p.symbol === symbolHolding.symbol,
          )}
          dividends={dividends.filter(
            (d) => d.market === symbolHolding.market && d.symbol === symbolHolding.symbol,
          )}
          positionPct={positionPct}
          siblingIndex={siblingIndex}
          siblingCount={siblings.length}
          onSwitchHolding={(dir) => {
            if (siblings.length <= 1 || siblingIndex < 0) return;
            const next = siblings[(siblingIndex + dir + siblings.length) % siblings.length];
            if (next) switchSymbol(next.key);
          }}
          onEditTrade={onEditTrade}
          trades={trades}
          calcDefaults={calcDefaults}
          emailConfig={emailAlerts.config}
          onOpenAlertSettings={() => setShowAlertSettings(true)}
          onClose={closeSymbol}
        />
      )}
      {showAlertSettings && (
        <EmailAlertSheet
          emailAlerts={emailAlerts}
          onClose={() => setShowAlertSettings(false)}
          onCheckNow={onCheckAlerts}
        />
      )}
    </div>
  );
}

/** 买卖日历：月历标记买卖与当日已实现盈亏，点某天看明细。 */
function TradeCalendar({
  trades,
  sellEvents,
  onEditTrade,
}: {
  trades: Trade[];
  sellEvents: SellEvent[];
  onEditTrade: (tradeId: number) => void;
}) {
  const today = todayStr();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [year = 2026, monthNum = 1] = month.split("-").map(Number);
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const firstWeekday = (new Date(year, monthNum - 1, 1).getDay() + 6) % 7;

  const dayData = useMemo(() => {
    const map = new Map<
      string,
      { buys: Trade[]; sells: Trade[]; realized: Map<Market, number> }
    >();
    const blank = (): { buys: Trade[]; sells: Trade[]; realized: Map<Market, number> } => ({
      buys: [],
      sells: [],
      realized: new Map<Market, number>(),
    });
    for (const t of trades) {
      if (!t.tradeDate.startsWith(month)) continue;
      const row = map.get(t.tradeDate) ?? blank();
      if (t.side === "buy") row.buys.push(t);
      else row.sells.push(t);
      map.set(t.tradeDate, row);
    }
    for (const e of sellEvents) {
      if (!e.trade.tradeDate.startsWith(month)) continue;
      const row = map.get(e.trade.tradeDate) ?? blank();
      row.realized.set(e.trade.market, (row.realized.get(e.trade.market) ?? 0) + e.realized);
      map.set(e.trade.tradeDate, row);
    }
    return map;
  }, [trades, sellEvents, month]);

  const monthTrades = trades.filter((t) => t.tradeDate.startsWith(month));
  const monthEvents = sellEvents.filter((e) => e.trade.tradeDate.startsWith(month));
  const monthWins = monthEvents.filter((e) => e.realized > 0).length;
  const maxAbsByMarket = new Map<Market, number>();
  for (const row of dayData.values()) {
    for (const [m, v] of row.realized) {
      maxAbsByMarket.set(m, Math.max(maxAbsByMarket.get(m) ?? 0, Math.abs(v)));
    }
  }

  const shiftMonth = (delta: number) => {
    const d = new Date(year, monthNum - 1 + delta, 1);
    setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
    setSelectedDate(null);
  };

  const selected = selectedDate ? dayData.get(selectedDate) : undefined;
  const selectedEvents = selectedDate
    ? sellEvents.filter((e) => e.trade.tradeDate === selectedDate)
    : [];

  return (
    <section aria-label="买卖日历">
      <div className="mb-2 flex items-center gap-2 px-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <CalendarDays size={15} className="text-[var(--dim)]" /> 买卖日历
        </h3>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            aria-label="上个月"
            className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
            onClick={() => shiftMonth(-1)}
          >
            <ChevronLeft size={17} />
          </button>
          <span className="min-w-24 text-center text-sm font-medium tabular-nums">
            {year} 年 {monthNum} 月
          </span>
          <button
            type="button"
            aria-label="下个月"
            className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--dim)] transition active:scale-95"
            onClick={() => shiftMonth(1)}
          >
            <ChevronRight size={17} />
          </button>
          {month !== today.slice(0, 7) && (
            <button
              type="button"
              className="min-h-9 rounded-full bg-[var(--surface-alt)] px-2.5 text-xs font-medium transition active:scale-[0.97]"
              onClick={() => {
                setMonth(today.slice(0, 7));
                setSelectedDate(null);
              }}
            >
              本月
            </button>
          )}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3">
        <div className="grid grid-cols-7 text-center text-[11px] text-[var(--dim)]">
          {["一", "二", "三", "四", "五", "六", "日"].map((d) => (
            <span key={d} className="py-1">{d}</span>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {Array.from({ length: firstWeekday }, (_, i) => (
            <span key={`blank-${i}`} />
          ))}
          {Array.from({ length: daysInMonth }, (_, i) => {
            const day = i + 1;
            const date = `${month}-${String(day).padStart(2, "0")}`;
            const row = dayData.get(date);
            const realizedEntries = row ? [...row.realized.entries()] : [];
            const single = realizedEntries.length === 1 ? realizedEntries[0] : undefined;
            const alpha = single
              ? 0.07 + 0.2 * Math.min(1, Math.abs(single[1]) / (maxAbsByMarket.get(single[0]) || 1))
              : 0;
            const bg = single
              ? single[1] > 0
                ? `rgba(217,45,32,${alpha})`
                : single[1] < 0
                  ? `rgba(6,118,71,${alpha})`
                  : undefined
              : realizedEntries.length > 1
                ? "rgba(23,55,99,0.08)"
                : undefined;
            const isToday = date === today;
            const isSelected = date === selectedDate;
            return (
              <button
                key={date}
                type="button"
                aria-label={`${monthNum}月${day}日${row ? `，买入 ${row.buys.length} 笔，卖出 ${row.sells.length} 笔` : "，无交易"}`}
                aria-pressed={isSelected}
                className={`flex min-h-14 flex-col items-center rounded-xl px-0.5 py-1.5 transition active:scale-[0.97] ${
                  isSelected ? "ring-2 ring-[#173763] dark:ring-[#7aa2d6]" : ""
                } ${isToday && !isSelected ? "ring-1 ring-inset ring-[var(--border)]" : ""}`}
                style={bg ? { backgroundColor: bg } : undefined}
                onClick={() => setSelectedDate(isSelected ? null : date)}
              >
                <span className={`text-[13px] tabular-nums ${isToday ? "font-bold text-[#173763] dark:text-[#a9c4e8]" : ""}`}>
                  {day}
                </span>
                {row && (
                  <>
                    <span className="mt-0.5 flex items-center gap-1" aria-hidden>
                      {row.buys.length > 0 && (
                        <span className="flex items-center gap-0.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--up)]" />
                          {row.buys.length > 1 && <span className="text-[9px] tabular-nums text-[var(--dim)]">{row.buys.length}</span>}
                        </span>
                      )}
                      {row.sells.length > 0 && (
                        <span className="flex items-center gap-0.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--down)]" />
                          {row.sells.length > 1 && <span className="text-[9px] tabular-nums text-[var(--dim)]">{row.sells.length}</span>}
                        </span>
                      )}
                    </span>
                    {single && single[1] !== 0 && (
                      <span className={`mt-0.5 max-w-full truncate font-mono text-[9px] tabular-nums ${pnlClass(single[1])}`}>
                        {single[1] > 0 ? "+" : "-"}
                        {fmtNum(Math.abs(single[1]), 0)}
                      </span>
                    )}
                    {realizedEntries.length > 1 && (
                      <span className="mt-0.5 text-[9px] text-[var(--dim)]">多市场</span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)] pt-2.5 text-xs tabular-nums text-[var(--dim)]">
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--up)]" /> 买入 {monthTrades.filter((t) => t.side === "buy").length} 笔
          </span>
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--down)]" /> 卖出 {monthTrades.filter((t) => t.side === "sell").length} 笔
          </span>
          {MARKET_KEYS.map((m) => {
            const realized = monthEvents
              .filter((e) => e.trade.market === m)
              .reduce((sum, e) => sum + e.realized, 0);
            if (!monthEvents.some((e) => e.trade.market === m)) return null;
            return (
              <span key={m}>
                {MARKETS[m].label}已实现{" "}
                <span className={`font-mono font-medium ${pnlClass(realized)}`}>
                  {fmtMoney(realized, m, true)}
                </span>
              </span>
            );
          })}
          {monthEvents.length > 0 && (
            <span>胜率 {((monthWins / monthEvents.length) * 100).toFixed(0)}%</span>
          )}
          {monthTrades.length === 0 && <span>本月暂无交易</span>}
        </div>
      </div>

      {selectedDate && (
        <div className="mt-2 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
          <h4 className="text-sm font-semibold tabular-nums">
            {selectedDate.slice(5).replace("-", " 月 ")} 日明细
          </h4>
          {!selected || (selected.buys.length === 0 && selected.sells.length === 0) ? (
            <p className="mt-1.5 text-[13px] text-[var(--dim)]">这天没有交易。</p>
          ) : (
            <ul className="mt-1 divide-y divide-[var(--border)]">
              {[...selected.buys, ...selected.sells]
                .sort((a, b) => a.id - b.id)
                .map((t) => {
                  const event = selectedEvents.find((e) => e.trade.id === t.id);
                  return (
                    <li key={t.id}>
                      <button
                        type="button"
                        aria-label={`编辑 ${t.name || t.symbol} 这笔${t.side === "buy" ? "买入" : "卖出"}`}
                        className="flex w-full items-baseline justify-between gap-3 py-2.5 text-left text-sm tabular-nums transition active:opacity-70"
                        onClick={() => onEditTrade(t.id)}
                      >
                        <span className="min-w-0">
                          <span className={`mr-1.5 text-xs font-semibold ${t.side === "buy" ? "text-[var(--up)]" : "text-[var(--down)]"}`}>
                            {t.side === "buy" ? "买入" : "卖出"}
                          </span>
                          <span className="font-medium">{t.name || t.symbol}</span>
                          <span className="ml-1.5 font-mono text-xs text-[var(--dim)]">
                            {fmtNum(t.price, 4)} × {fmtNum(t.quantity, 4)} 股 = {fmtMoney(t.price * t.quantity, t.market)}
                          </span>
                        </span>
                        {event && (
                          <span className={`shrink-0 font-mono font-medium ${pnlClass(event.realized)}`}>
                            {fmtMoney(event.realized, t.market, true)}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** 盈利明细（每笔平仓一条）/ 买入明细切换，筛选与排序，点行编辑。 */
function ProfitDetails({
  trades,
  sellEvents,
  onEditTrade,
}: {
  trades: Trade[];
  sellEvents: SellEvent[];
  onEditTrade: (tradeId: number) => void;
}) {
  const [kind, setKind] = useState<"sell" | "buy">("sell");
  const [filterMarket, setFilterMarket] = useState<"all" | Market>("all");
  const [filterSymbol, setFilterSymbol] = useState("");
  const [sort, setSort] = useState<"dateDesc" | "dateAsc" | "pnlDesc" | "pnlAsc">("dateDesc");

  const symbols = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of trades) map.set(`${t.market}|${t.symbol}`, `${t.name || t.symbol} ${t.symbol}`);
    return [...map.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1));
  }, [trades]);

  const match = (t: Trade) =>
    (filterMarket === "all" || t.market === filterMarket) &&
    (!filterSymbol || `${t.market}|${t.symbol}` === filterSymbol);

  const filteredEvents = sellEvents
    .filter((e) => match(e.trade))
    .sort((a, b) => {
      if (sort === "pnlDesc") return b.realized - a.realized;
      if (sort === "pnlAsc") return a.realized - b.realized;
      const byDate =
        a.trade.tradeDate === b.trade.tradeDate
          ? a.trade.id - b.trade.id
          : a.trade.tradeDate < b.trade.tradeDate
            ? -1
            : 1;
      return sort === "dateAsc" ? byDate : -byDate;
    });
  const filteredBuys = trades
    .filter((t) => t.side === "buy" && match(t))
    .sort((a, b) => {
      const byDate =
        a.tradeDate === b.tradeDate ? a.id - b.id : a.tradeDate < b.tradeDate ? -1 : 1;
      return sort === "dateAsc" ? byDate : -byDate;
    });

  const pill = (active: boolean) =>
    `min-h-9 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] transition active:scale-[0.97] ${
      active
        ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
        : "bg-[var(--surface-alt)] text-[var(--dim)]"
    }`;

  return (
    <section aria-label="盈利明细">
      <div className="mb-2 flex items-center gap-2 px-1">
        <h3 className="text-sm font-semibold">交易明细</h3>
        <div className="ml-auto flex rounded-full bg-[var(--surface-alt)] p-0.5" role="group" aria-label="明细类型">
          {(
            [
              ["sell", "盈利明细"],
              ["buy", "买入明细"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={kind === key}
              className={`min-h-8 rounded-full px-3 text-[13px] transition active:scale-[0.97] ${
                kind === key ? "bg-[var(--surface)] font-semibold shadow-sm" : "text-[var(--dim)]"
              }`}
              onClick={() => setKind(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <div className="flex flex-wrap gap-1" role="group" aria-label="按市场筛选明细">
          {([["all", "全部"], ...MARKET_KEYS.map((m) => [m, MARKETS[m].label] as const)] as const).map(
            ([v, label]) => (
              <button
                key={v}
                type="button"
                aria-pressed={filterMarket === v}
                className={pill(filterMarket === v)}
                onClick={() => setFilterMarket(v as "all" | Market)}
              >
                {label}
              </button>
            ),
          )}
        </div>
        <select
          value={filterSymbol}
          onChange={(e) => setFilterSymbol(e.target.value)}
          aria-label="按标的筛选明细"
          className="min-h-9 max-w-44 rounded-full border border-transparent bg-[var(--surface-alt)] px-3 text-[13px] text-[var(--text)] outline-none"
        >
          <option value="">全部标的</option>
          {symbols.map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as typeof sort)}
          aria-label="明细排序"
          className="min-h-9 rounded-full border border-transparent bg-[var(--surface-alt)] px-3 text-[13px] text-[var(--text)] outline-none"
        >
          <option value="dateDesc">日期从新到旧</option>
          <option value="dateAsc">日期从旧到新</option>
          {kind === "sell" && <option value="pnlDesc">盈亏从高到低</option>}
          {kind === "sell" && <option value="pnlAsc">盈亏从低到高</option>}
        </select>
      </div>

      {kind === "sell" ? (
        filteredEvents.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-8 text-center">
            <p className="text-sm font-medium">暂无盈利明细</p>
            <p className="mx-auto mt-1 max-w-xs text-[13px] leading-relaxed text-[var(--dim)]">
              {sellEvents.length === 0
                ? "还没有卖出记录。完成第一笔卖出后，每笔的成本、盈亏和持仓天数会出现在这里。"
                : "没有符合筛选条件的平仓记录，换个市场或标的试试。"}
            </p>
          </div>
        ) : (
          <>
            <p className="mb-1.5 px-1 text-xs tabular-nums text-[var(--dim)]">
              共 {filteredEvents.length} 笔平仓
              {MARKET_KEYS.map((m) => {
                const rows = filteredEvents.filter((e) => e.trade.market === m);
                if (rows.length === 0) return null;
                const realized = rows.reduce((sum, e) => sum + e.realized, 0);
                return (
                  <span key={m}>
                    {" "}· {MARKETS[m].label}{" "}
                    <span className={`font-mono font-medium ${pnlClass(realized)}`}>
                      {fmtMoney(realized, m, true)}
                    </span>
                  </span>
                );
              })}
            </p>
            <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4">
              {filteredEvents.map((e) => {
                const t = e.trade;
                const returnPct =
                  e.costBasis > 0 && e.closedQty > 0
                    ? e.realized / (e.costBasis * e.closedQty)
                    : null;
                return (
                  <li key={`${t.id}-${e.closedQty}`}>
                    <button
                      type="button"
                      aria-label={`编辑 ${t.name || t.symbol} 这笔卖出记录`}
                      className="w-full py-3 text-left transition active:opacity-70"
                      onClick={() => onEditTrade(t.id)}
                    >
                      <span className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0">
                          <span className="font-medium">{t.name || t.symbol}</span>
                          <span className="ml-1.5 font-mono text-xs text-[var(--dim)]">
                            {t.symbol} · {MARKETS[t.market].label} · {t.tradeDate}
                          </span>
                        </span>
                        <span className={`shrink-0 text-right font-mono font-semibold tabular-nums ${pnlClass(e.realized)}`}>
                          {fmtMoney(e.realized, t.market, true)}
                          {returnPct !== null && (
                            <span className="block text-[11px] font-normal leading-tight">{fmtPct(returnPct)}</span>
                          )}
                        </span>
                      </span>
                      <span className="mt-1 block text-xs leading-relaxed tabular-nums text-[var(--dim)]">
                        卖价 {fmtNum(t.price, 4)} · 成本 {fmtNum(e.costBasis, 4)} · {fmtNum(e.closedQty, 4)} 股 ·
                        成交额 {fmtMoney(t.price * e.closedQty, t.market)}
                        {e.feeAllocated > 0 ? ` · 费用 ${fmtMoney(e.feeAllocated, t.market)}` : ""} ·
                        持有 {e.holdDays} 天
                        {t.strategy ? ` · ${t.strategy}` : ""}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )
      ) : filteredBuys.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-8 text-center">
          <p className="text-sm font-medium">暂无买入明细</p>
          <p className="mx-auto mt-1 max-w-xs text-[13px] text-[var(--dim)]">
            {trades.length === 0 ? "记下第一笔买入后会出现在这里。" : "没有符合筛选条件的买入记录。"}
          </p>
        </div>
      ) : (
        <>
          <p className="mb-1.5 px-1 text-xs tabular-nums text-[var(--dim)]">
            共 {filteredBuys.length} 笔买入
            {MARKET_KEYS.map((m) => {
              const rows = filteredBuys.filter((t) => t.market === m);
              if (rows.length === 0) return null;
              const amount = rows.reduce((sum, t) => sum + t.price * t.quantity, 0);
              return (
                <span key={m}>
                  {" "}· {MARKETS[m].label}投入{" "}
                  <span className="font-mono font-medium text-[var(--text)]">{fmtMoney(amount, m)}</span>
                </span>
              );
            })}
          </p>
          <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4">
            {filteredBuys.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  aria-label={`编辑 ${t.name || t.symbol} 这笔买入记录`}
                  className="w-full py-3 text-left transition active:opacity-70"
                  onClick={() => onEditTrade(t.id)}
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0">
                      <span className="font-medium">{t.name || t.symbol}</span>
                      <span className="ml-1.5 font-mono text-xs text-[var(--dim)]">
                        {t.symbol} · {MARKETS[t.market].label} · {t.tradeDate}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono font-medium tabular-nums">
                      {fmtMoney(t.price * t.quantity, t.market)}
                    </span>
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed tabular-nums text-[var(--dim)]">
                    {fmtNum(t.price, 4)} × {fmtNum(t.quantity, 4)} 股
                    {t.fee > 0 ? ` · 费用 ${fmtMoney(t.fee, t.market)}` : ""}
                    {t.strategy ? ` · ${t.strategy}` : ""}
                    {t.emotion ? ` · 情绪：${t.emotion}` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** 排行：按标的 / 策略 / 月份 / 市场看已实现盈亏与胜率（分市场列示）。 */
function ReviewRankings({ sellEvents }: { sellEvents: SellEvent[] }) {
  const [groupBy, setGroupBy] = useState<"symbol" | "strategy" | "month" | "market">("symbol");
  if (sellEvents.length === 0) return null;

  const keyOf = (e: SellEvent) =>
    groupBy === "symbol"
      ? `${e.trade.name || e.trade.symbol} ${e.trade.symbol}`
      : groupBy === "strategy"
        ? e.trade.strategy || "未标注策略"
        : groupBy === "month"
          ? e.trade.tradeDate.slice(0, 7)
          : MARKETS[e.trade.market].label;

  const rows: { label: string; market: Market; count: number; wins: number; realized: number }[] = [];
  const map = new Map<string, (typeof rows)[number]>();
  for (const e of sellEvents) {
    const label = keyOf(e);
    const key = `${label}|${e.trade.market}`;
    const row = map.get(key) ?? { label, market: e.trade.market, count: 0, wins: 0, realized: 0 };
    row.count += 1;
    if (e.realized > 0) row.wins += 1;
    row.realized += e.realized;
    map.set(key, row);
  }
  rows.push(...map.values());
  rows.sort((a, b) =>
    a.market === b.market
      ? groupBy === "month"
        ? a.label < b.label
          ? 1
          : -1
        : b.realized - a.realized
      : MARKET_KEYS.indexOf(a.market) - MARKET_KEYS.indexOf(b.market),
  );
  const maxAbs = Math.max(...rows.map((r) => Math.abs(r.realized)), 1);

  return (
    <section aria-label="盈亏排行">
      <div className="mb-2 flex items-center gap-2 px-1">
        <h3 className="text-sm font-semibold">盈亏排行</h3>
        <div className="ml-auto flex flex-wrap gap-1" role="group" aria-label="排行维度">
          {(
            [
              ["symbol", "按标的"],
              ["strategy", "按策略"],
              ["month", "按月份"],
              ["market", "按市场"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={groupBy === key}
              className={`min-h-8 rounded-full px-2.5 text-xs transition active:scale-[0.97] ${
                groupBy === key
                  ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
                  : "bg-[var(--surface-alt)] text-[var(--dim)]"
              }`}
              onClick={() => setGroupBy(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <ul className="divide-y divide-[var(--border)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4">
        {rows.map((r) => (
          <li key={`${r.label}|${r.market}`} className="py-2.5">
            <div className="flex items-baseline justify-between gap-3 text-sm tabular-nums">
              <span className="min-w-0">
                <span className="font-medium">{r.label}</span>
                <span className="ml-1.5 text-xs text-[var(--dim)]">
                  {groupBy !== "market" ? `${MARKETS[r.market].label} · ` : ""}
                  {r.count} 笔 · 胜率 {((r.wins / r.count) * 100).toFixed(0)}%
                </span>
              </span>
              <span className={`shrink-0 font-mono font-medium ${pnlClass(r.realized)}`}>
                {fmtMoney(r.realized, r.market, true)}
              </span>
            </div>
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-alt)]" aria-hidden>
              <div
                className={`h-full rounded-full ${r.realized >= 0 ? "bg-[var(--up)]/70" : "bg-[var(--down)]/70"}`}
                style={{ width: `${Math.max(2, (Math.abs(r.realized) / maxAbs) * 100)}%` }}
              />
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReviewTab({
  trades,
  sellEvents,
  holdings,
  quoteMap,
  reviews,
  plans,
  profiles,
  dividends,
  cycleTags,
  calcDefaults,
  emailAlerts,
  onCheckAlerts,
  onEditTrade,
}: {
  trades: Trade[];
  sellEvents: SellEvent[];
  holdings: Holding[];
  quoteMap: Map<string, Quote>;
  reviews: Review[];
  plans: Plan[];
  profiles: SymbolProfile[];
  dividends: Dividend[];
  cycleTags: State["cycleTags"];
  calcDefaults: State["calcDefaults"];
  emailAlerts: State["emailAlerts"];
  onCheckAlerts: () => Promise<{ alertsSent: number; alertsFailed: number }>;
  onEditTrade: (tradeId: number) => void;
}) {
  const [segment, setSegment] = useState<"auto" | "notes">(() => {
    try {
      return localStorage.getItem("gu-piao-review-segment") === "notes" ? "notes" : "auto";
    } catch {
      return "auto";
    }
  });
  const switchSegment = (next: "auto" | "notes") => {
    setSegment(next);
    try {
      localStorage.setItem("gu-piao-review-segment", next);
    } catch {
      /* ignore */
    }
  };
  const invalidate = useInvalidate();
  const queryClient = useQueryClient();
  const [date, setDate] = useState(todayStr());
  const [market, setMarket] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  useAutoDismiss(confirmDeleteId, () => setConfirmDeleteId(null));
  const { swipeOpenId, setSwipeOpenId } = useSwipeOpen();
  const [undoReview, setUndoReview] = useState<Review | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [filterMarket, setFilterMarket] = useState("");
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(REVIEW_PAGE_SIZE);
  const [notice, setNotice] = useState("");
  const [draftRestored, setDraftRestored] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const restoreDraft = (): boolean => {
    try {
      const raw = localStorage.getItem(REVIEW_DRAFT_KEY);
      if (!raw) return false;
      const d = JSON.parse(raw) as { date?: string; market?: string; title?: string; content?: string };
      if (!d.content && !d.title) return false;
      setDate(d.date || todayStr());
      setMarket(d.market || "");
      setTitle(d.title || "");
      setContent(d.content || "");
      setDraftRestored(true);
      return true;
    } catch {
      return false;
    }
  };

  // 草稿自动暂存本地，误切页面/刷新不丢（编辑已有笔记时不覆盖草稿）
  useEffect(() => {
    restoreDraft();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (editingId !== null) return;
    try {
      if (content || title) {
        localStorage.setItem(REVIEW_DRAFT_KEY, JSON.stringify({ date, market, title, content }));
      } else {
        localStorage.removeItem(REVIEW_DRAFT_KEY);
      }
    } catch {
      /* 本地存储不可用时静默 */
    }
  }, [date, market, title, content, editingId]);

  // 正文自适应高度（抽屉内封顶滚动）
  useEffect(() => {
    const el = textareaRef.current;
    if (el && editorOpen) {
      el.style.height = "auto";
      el.style.height = `${Math.min(Math.max(160, el.scrollHeight), window.innerHeight * 0.42)}px`;
    }
  }, [content, editorOpen]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    setVisibleCount(REVIEW_PAGE_SIZE);
  }, [filterMarket, search]);

  const clearEditorFields = () => {
    setEditingId(null);
    setTitle("");
    setContent("");
    setMarket("");
    setDate(todayStr());
    setDraftRestored(false);
  };

  const save = useMutation({
    mutationFn: async () => {
      const payload = { reviewDate: date, market, title: title.trim(), content: content.trim() };
      if (editingId !== null) return api.updateReview({ id: editingId, ...payload });
      return api.addReview(payload);
    },
    onSuccess: (data) => {
      const wasEditing = editingId;
      invalidate();
      setEditorOpen(false);
      setNotice(wasEditing !== null ? "修改已保存" : "复盘已保存");
      if (wasEditing !== null) {
        setExpandedId(wasEditing);
        clearEditorFields();
        restoreDraft();
      } else {
        if ("id" in data) setExpandedId(data.id);
        clearEditorFields();
        try {
          localStorage.removeItem(REVIEW_DRAFT_KEY);
        } catch {
          /* ignore */
        }
      }
    },
    onError: (e) => setNotice(`保存失败：${e.message}`),
  });

  const remove = useMutation({
    mutationFn: (args: { id: number; viaSwipe?: boolean }) => api.deleteReview({ id: args.id }),
    // 乐观删除：点确认/左滑删除瞬间条目消失，失败回滚
    onMutate: async (args) => {
      setConfirmDeleteId(null);
      setSwipeOpenId(null);
      setExpandedId(null);
      await queryClient.cancelQueries({ queryKey: ["state"] });
      const previous = queryClient.getQueryData<State>(["state"]);
      queryClient.setQueryData<State>(["state"], (old) =>
        old ? { ...old, reviews: old.reviews.filter((r) => r.id !== args.id) } : old,
      );
      return { previous };
    },
    onSuccess: (_data, args) => {
      invalidate();
      if (!args.viaSwipe) setNotice("复盘笔记已删除");
    },
    onError: (e, _args, context) => {
      if (context?.previous) queryClient.setQueryData(["state"], context.previous);
      setUndoReview(null);
      setNotice(`删除失败：${e.message}`);
    },
  });

  const undoDeleteReview = useMutation({
    mutationFn: (r: Review) =>
      api.addReview({ reviewDate: r.reviewDate, market: r.market, title: r.title, content: r.content }),
    onSuccess: () => {
      invalidate();
      setUndoReview(null);
      setNotice("已恢复该篇复盘");
    },
    onError: (e) => setNotice(`恢复失败：${e.message}`),
  });

  const insertChip = (chip: string) => {
    setContent((c) => {
      const prefix = c.trim() ? `${c.replace(/\n*$/, "\n\n")}` : "";
      return `${prefix}【${chip}】\n`;
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const openNewEditor = () => {
    if (editingId !== null) {
      clearEditorFields();
      restoreDraft();
    }
    setEditorOpen(true);
  };

  const startEdit = (r: Review) => {
    setEditingId(r.id);
    setDate(r.reviewDate);
    setMarket(r.market);
    setTitle(r.title);
    setContent(r.content);
    setConfirmDeleteId(null);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    if (editingId !== null) {
      // 放弃编辑：恢复未保存的新草稿（若有），不误删
      clearEditorFields();
      restoreDraft();
    }
  };

  const sortedReviews = useMemo(
    () =>
      [...reviews].sort((a, b) =>
        a.reviewDate === b.reviewDate ? b.id - a.id : a.reviewDate < b.reviewDate ? 1 : -1,
      ),
    [reviews],
  );
  const filteredReviews = sortedReviews.filter((r) => {
    if (filterMarket && r.market !== filterMarket) return false;
    const q = search.trim().toLowerCase();
    return !q || r.title.toLowerCase().includes(q) || r.content.toLowerCase().includes(q);
  });
  const visibleReviews = filteredReviews.slice(0, visibleCount);
  const monthGroups = useMemo(() => {
    const groups: { month: string; items: Review[] }[] = [];
    for (const r of visibleReviews) {
      const month = r.reviewDate.slice(0, 7);
      const last = groups[groups.length - 1];
      if (last && last.month === month) last.items.push(r);
      else groups.push({ month, items: [r] });
    }
    return groups;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleReviews.map((r) => r.id).join(",")]);

  const thisMonth = todayStr().slice(0, 7);
  const thisMonthCount = reviews.filter((r) => r.reviewDate.startsWith(thisMonth)).length;
  const hasDraft = editingId === null && Boolean(content.trim() || title.trim());

  const marketPills = (value: string, onChange: (v: string) => void, ariaLabel: string) => (
    <div className="flex flex-wrap gap-1" role="group" aria-label={ariaLabel}>
      {[
        ["", "全部"],
        ["A", "A股"],
        ["HK", "港股"],
        ["US", "美股"],
      ].map(([v, label]) => (
        <button
          key={v || "all"}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v ?? "")}
          className={`min-h-9 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] transition active:scale-[0.97] ${
            value === v
              ? "bg-[#173763] font-medium text-white dark:bg-[#7aa2d6] dark:text-[#0a2142]"
              : "bg-[var(--surface-alt)] text-[var(--dim)]"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );

  const monthLabel = (month: string) => {
    const [y = "", m = ""] = month.split("-");
    return `${y} 年 ${Number(m)} 月`;
  };

  return (
    <div className="mt-2 pb-20">
      {/* 分段：自动复盘（交易记录自动计算）/ 我的笔记（手写） */}
      <div className="mb-4 flex rounded-xl bg-[var(--surface-alt)] p-1" role="group" aria-label="复盘栏目">
        {(
          [
            ["auto", "自动复盘"],
            ["notes", "我的笔记"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={segment === key}
            onClick={() => switchSegment(key)}
            className={`flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg px-1 py-2 text-sm transition active:scale-[0.98] ${
              segment === key
                ? "bg-[var(--surface)] font-semibold text-[var(--text)] shadow-sm"
                : "font-medium text-[var(--dim)]"
            }`}
          >
            {key === "auto" ? <BarChart3 size={15} /> : <NotebookPen size={15} />}
            {label}
            {key === "notes" && reviews.length > 0 && (
              <span className="text-xs tabular-nums text-[var(--dim)]">{reviews.length}</span>
            )}
          </button>
        ))}
      </div>

      {segment === "auto" ? (
        <AutoReview
          trades={trades}
          sellEvents={sellEvents}
          holdings={holdings}
          quoteMap={quoteMap}
          plans={plans}
          profiles={profiles}
          dividends={dividends}
          cycleTags={cycleTags}
          calcDefaults={calcDefaults}
          emailAlerts={emailAlerts}
          onCheckAlerts={onCheckAlerts}
          onEditTrade={onEditTrade}
        />
      ) : (
        <>
      {/* 列表头：统计小字 + 写复盘入口 */}
      <div className="flex items-center justify-between gap-3 px-1">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">历史复盘</h2>
          <p className="mt-0.5 text-xs tabular-nums text-[var(--dim)]">
            {reviews.length > 0 ? `共 ${reviews.length} 篇 · 本月 ${thisMonthCount} 篇` : "收盘后花五分钟写下来"}
          </p>
        </div>
        <button
          type="button"
          onClick={openNewEditor}
          className={`inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-sm font-medium text-white shadow-[0_8px_20px_-8px_rgba(10,33,66,0.6)] transition active:scale-[0.97] ${navyBg}`}
        >
          <Plus size={16} /> 写复盘
          {hasDraft && <span className="rounded-full bg-white/20 px-1.5 py-0.5 text-[10px] leading-none">草稿</span>}
        </button>
      </div>

      {notice && (
        <p role="status" className="mt-2 px-1 text-xs text-[var(--dim)]">
          {notice}
        </p>
      )}

      {reviews.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索复盘标题或内容"
              aria-label="搜索复盘"
              className="w-full min-w-0 appearance-none rounded-full border border-transparent bg-[var(--surface)] py-2 pl-9 pr-3 text-[var(--text)] shadow-none outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-[var(--dim)]/55 focus:border-[#173763]/50 focus:shadow-[0_0_0_3px_rgba(23,55,99,0.10)] dark:focus:border-[#7aa2d6]/50 dark:focus:shadow-[0_0_0_3px_rgba(122,162,214,0.16)]"
            />
          </div>
          {marketPills(filterMarket, setFilterMarket, "按市场筛选复盘")}
        </div>
      )}

      {reviews.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-center">
          <NotebookPen size={28} className="mx-auto text-[#173763] dark:text-[#7aa2d6]" />
          <p className="mt-3 text-sm font-medium">还没有复盘笔记</p>
          <p className="mx-auto mt-1 max-w-xs text-[13px] leading-relaxed text-[var(--dim)]">
            做对了什么、做错了什么、下周只改一条纪律——写下来，比多看一根 K 线有用。
          </p>
          <button
            type="button"
            onClick={openNewEditor}
            className={`mt-4 inline-flex min-h-10 items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium text-white transition active:scale-[0.97] ${navyBg}`}
          >
            <Plus size={16} /> 写第一篇复盘
          </button>
        </div>
      ) : filteredReviews.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-center">
          <Search size={24} className="mx-auto text-[var(--dim)]" />
          <p className="mt-3 text-sm font-medium">没有符合条件的复盘</p>
          <p className="mt-1 text-[13px] text-[var(--dim)]">换个关键词，或清除市场筛选再看看。</p>
          <button
            type="button"
            className={`${btnGhost} mt-4 rounded-full`}
            onClick={() => {
              setSearch("");
              setFilterMarket("");
            }}
          >
            清除筛选
          </button>
        </div>
      ) : (
        <>
          {monthGroups.map((group) => (
            <section key={group.month} aria-label={`${monthLabel(group.month)}复盘`} className="mt-4">
              <h3 className="sticky top-16 z-10 -mx-1 bg-[var(--bg)] px-1 py-1.5 text-[13px] font-semibold tabular-nums text-[var(--dim)]">
                {monthLabel(group.month)}
                <span className="ml-1.5 font-normal">{group.items.length} 篇</span>
              </h3>
              <div className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
                <ul className="divide-y divide-[var(--border)]">
                  {group.items.map((r) => {
                    const expanded = expandedId === r.id;
                    const summary = reviewSummary(r.content);
                    const marketLabel =
                      r.market && MARKET_KEYS.includes(r.market as Market)
                        ? MARKETS[r.market as Market].label
                        : "全部市场";
                    return (
                      <li key={r.id}>
                        <SwipeDeleteRow
                          id={r.id}
                          openId={swipeOpenId}
                          setOpenId={setSwipeOpenId}
                          deleteLabel={`左滑删除复盘：${r.title || r.reviewDate}`}
                          onDelete={() => {
                            setUndoReview(r);
                            remove.mutate({ id: r.id, viaSwipe: true });
                          }}
                        >
                        <div className={expanded ? "bg-[var(--surface-alt)]/40" : ""}>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? "收起" : "展开"}复盘：${r.title || r.reviewDate}`}
                          className="block w-full px-4 py-3 text-left"
                          onClick={() => {
                            setExpandedId(expanded ? null : r.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          <span className="flex items-baseline justify-between gap-2">
                            <span className="min-w-0 truncate text-[15px] font-medium">
                              {r.title || "复盘"}
                            </span>
                            <ChevronDown
                              size={16}
                              className={`shrink-0 translate-y-0.5 text-[var(--dim)] transition-transform duration-200 ${
                                expanded ? "rotate-180" : ""
                              }`}
                            />
                          </span>
                          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--dim)]">
                            <span className="font-mono tabular-nums">{r.reviewDate.slice(5)}</span>
                            <span className="rounded bg-[#173763]/[0.08] px-1.5 py-0.5 font-medium text-[#173763] dark:bg-[#7aa2d6]/15 dark:text-[#a9c4e8]">
                              {marketLabel}
                            </span>
                            <span className="tabular-nums">{summary.charCount} 字</span>
                            {summary.outline.length > 0 && <span>提纲 {summary.outline.length} 项</span>}
                          </span>
                          {!expanded && summary.text && (
                            <span className="mt-1.5 line-clamp-2 text-sm leading-6 text-[var(--dim)]">
                              {summary.text}
                            </span>
                          )}
                        </button>
                        <div
                          className="grid transition-[grid-template-rows] duration-200 ease-out"
                          style={{ gridTemplateRows: expanded ? "1fr" : "0fr" }}
                        >
                          <div className="overflow-hidden">
                            {expanded && (
                              <div className="px-4 pb-4">
                                <div className="border-t border-[var(--border)] pt-3">
                                  <ReviewContent content={r.content} />
                                </div>
                                <div className="mt-4 flex items-center gap-2">
                                  <button
                                    type="button"
                                    className={`${btnGhost} min-h-10 rounded-full px-4`}
                                    onClick={() => startEdit(r)}
                                  >
                                    <Pencil size={14} /> 编辑
                                  </button>
                                  {confirmDeleteId === r.id ? (
                                    <button
                                      type="button"
                                      data-keep-confirm
                                      className="inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--up)] px-4 py-2 text-sm font-medium text-[var(--up)] transition active:scale-[0.97] disabled:opacity-40"
                                      disabled={remove.isPending}
                                      onClick={() => remove.mutate({ id: r.id })}
                                    >
                                      <Trash2 size={14} /> 确认删除
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      data-keep-confirm
                                      className="inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-2 text-sm text-[var(--dim)] transition active:scale-[0.97]"
                                      onClick={() => setConfirmDeleteId(r.id)}
                                    >
                                      <Trash2 size={14} /> 删除
                                    </button>
                                  )}
                                  <span className="ml-auto text-[11px] tabular-nums text-[var(--dim)]">
                                    {r.reviewDate} · {marketLabel}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                        </div>
                        </SwipeDeleteRow>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </section>
          ))}
          {filteredReviews.length > visibleCount && (
            <button
              type="button"
              className={`${btnGhost} mt-4 min-h-11 w-full rounded-full`}
              onClick={() => setVisibleCount((n) => n + REVIEW_PAGE_SIZE)}
            >
              加载更多（还剩 {filteredReviews.length - visibleCount} 篇）
            </button>
          )}
          {filteredReviews.length > REVIEW_PAGE_SIZE && filteredReviews.length <= visibleCount && (
            <p className="mt-4 text-center text-xs text-[var(--dim)]">已显示全部 {filteredReviews.length} 篇</p>
          )}
        </>
      )}

        </>
      )}

      {undoReview && (
        <UndoToast
          message={`已删除复盘「${undoReview.title || undoReview.reviewDate}」`}
          onUndo={() => undoDeleteReview.mutate(undoReview)}
          onDismiss={() => setUndoReview(null)}
        />
      )}

      {/* 悬浮写复盘（长列表滚动时拇指可达） */}
      {segment === "notes" && reviews.length > 0 && !editorOpen && (
        <button
          type="button"
          aria-label="写复盘"
          onClick={openNewEditor}
          className={`bottom-safe-offset-5 fixed right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full text-white shadow-[0_12px_28px_-8px_rgba(10,33,66,0.65)] ring-1 ring-inset ring-white/15 transition active:scale-95 sm:right-8 ${navyBg}`}
        >
          <Plus size={24} />
          {hasDraft && (
            <span aria-hidden className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-white" />
          )}
        </button>
      )}

      {/* 编辑器抽屉：保存按钮只在这里吸底 */}
      {editorOpen && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={editingId !== null ? "编辑复盘笔记" : "写复盘笔记"}
        >
          <button type="button" aria-label="关闭编辑器" className="absolute inset-0 cursor-default" onClick={closeEditor} />
          <div className="sheet-up relative flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl bg-[var(--surface)] shadow-[0_-12px_40px_rgba(10,33,66,0.18)] sm:rounded-3xl">
            <div aria-hidden className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-[var(--border)] sm:hidden" />
            <div className="flex items-center justify-between gap-2 px-5 pb-1 pt-3.5">
              <h2 className="flex items-center gap-2 text-[17px] font-semibold tracking-tight">
                <span className={`flex h-7 w-7 items-center justify-center rounded-lg text-white ${navyBg}`}>
                  <NotebookPen size={15} />
                </span>
                {editingId !== null ? "编辑复盘" : "写复盘"}
              </h2>
              <div className="flex items-center gap-2">
                {draftRestored && editingId === null && (
                  <span className="text-[11px] text-[var(--dim)]">已恢复草稿</span>
                )}
                <button
                  type="button"
                  aria-label="关闭复盘编辑器"
                  className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap px-2 text-sm text-[var(--dim)]"
                  onClick={closeEditor}
                >
                  <X size={15} /> 关闭
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
              {/* 标题：笔记式无边框，聚焦时一条深蓝细线从左展开 */}
              <div className="relative mt-1 border-b border-[var(--border)]/80 after:absolute after:-bottom-px after:left-0 after:h-[2px] after:w-full after:origin-left after:scale-x-0 after:rounded-full after:bg-[#173763] after:transition-transform after:duration-300 after:ease-out focus-within:after:scale-x-100 dark:after:bg-[#7aa2d6]">
                <input
                  {...FIELDS.addReview.title}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="给这篇复盘起个标题"
                  aria-label="复盘标题"
                  autoComplete="off"
                  className="w-full min-w-0 appearance-none rounded-none border-0 bg-transparent px-0 py-2.5 text-[22px] font-semibold leading-snug tracking-tight text-[var(--text)] shadow-none outline-none placeholder:font-normal placeholder:text-[var(--dim)]/45"
                />
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  aria-label="复盘日期"
                  className="min-h-9 min-w-0 shrink-0 rounded-full border border-transparent bg-[var(--surface-alt)] px-3 py-1.5 font-mono text-[13px] text-[var(--text)] shadow-none outline-none transition-[border-color,background-color] duration-150 focus:border-[#173763]/40 focus:bg-[var(--surface)] dark:focus:border-[#7aa2d6]/50"
                />
                {marketPills(market, setMarket, "复盘所属市场")}
              </div>
              <div className="mt-4 flex flex-wrap gap-1.5" aria-label="复盘提纲">
                {REVIEW_CHIPS.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => insertChip(chip)}
                    className="min-h-9 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-[13px] text-[var(--dim)] transition active:scale-[0.97] active:border-[#173763]/40 active:bg-[#173763]/[0.06] active:text-[#173763] dark:active:border-[#7aa2d6]/50 dark:active:bg-[#7aa2d6]/10 dark:active:text-[#a9c4e8]"
                  >
                    + {chip}
                  </button>
                ))}
              </div>
              <textarea
                {...FIELDS.addReview.content}
                ref={textareaRef}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="这周做对了什么、做错了什么？哪笔交易偏离了计划？下周只改一条纪律……"
                aria-label="复盘内容"
                rows={8}
                className="mt-3 w-full resize-none appearance-none overflow-y-auto rounded-none border-0 bg-transparent px-0 text-[15px] leading-8 text-[var(--text)] shadow-none outline-none placeholder:text-[var(--dim)]/50"
              />
              <div className="flex items-center justify-between text-[11px] text-[var(--dim)]">
                <span>{editingId === null && (content || title) ? "草稿已自动暂存，关掉也不丢" : ""}</span>
                <span className="tabular-nums">{content.trim().length} 字</span>
              </div>
            </div>
            <div className="border-t border-[var(--border)]/80 bg-[var(--surface)] px-5 pb-safe pt-3">
              <div className="flex gap-2.5 pb-2">
                <button
                  type="button"
                  className="inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2 text-sm text-[var(--text)] transition active:scale-[0.98]"
                  onClick={closeEditor}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={`inline-flex min-h-12 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-[15px] font-medium text-white transition active:scale-[0.98] ${
                    content.trim()
                      ? `shadow-[0_8px_20px_-8px_rgba(10,33,66,0.6)] ${navyBg}`
                      : "bg-[#173763]/45 text-white/95 dark:bg-[#7aa2d6]/40"
                  }`}
                  disabled={!content.trim() || save.isPending}
                  onClick={() => save.mutate()}
                >
                  {save.isPending ? (
                    <>
                      <Loader2 size={16} className="animate-spin" /> 保存中…
                    </>
                  ) : editingId !== null ? (
                    "保存修改"
                  ) : (
                    "保存复盘"
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
